import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { match } from 'ts-pattern';
import { describeReadError, describeWriteError, isPanelApiError, type PanelApiError } from '../../api';
import {
    TOOL_GROUP_DOMAINS,
    TOOL_GROUP_DOMAIN_LABELS,
    isToolGroupKey,
    orderToolOverrides,
    toolGroupDomainOf,
    toolGroupHintOf,
    toolGroupLabelOf,
    type ToolGroupDomain,
    type ToolGroupEntry,
    type ToolGroupKey,
    type ToolOverrides,
} from '../../contracts';
import { useHost } from '../../host';
import { toggleToolGroupOverride, usePatchChatSettingsMutation } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, SectionHeader, Spinner, Toggle } from '../../ui';
import { useChatConfigQueries } from './chat-config-hooks';
import { chatLabelOf, parseChatIdParam } from './chat-config-utils';
import {
    badgesRow,
    banner,
    bannerDanger,
    bannerWarning,
    buttonRow,
    chevron,
    chevronOpen,
    chip,
    chipActive,
    chipGroup,
    collapsible,
    collapsibleBody,
    collapsibleHeader,
    collapsibleMeta,
    collapsibleTitle,
    collapsibleTitleGroup,
    errorText,
    hint,
    input,
    linkAction,
    loadingBox,
    page,
    stack,
    toolNamesMono,
    toolReason,
    toolRow,
    toolRowBlocked,
    toolRowHead,
    toolRowHighlighted,
    toolsGrid,
} from './chat-config.module.css';

type ToolFilter = 'all' | 'enabled' | 'overridden' | 'blocked';

const FILTER_OPTIONS: readonly { readonly value: ToolFilter; readonly label: string }[] = [
    { value: 'all', label: '全部' },
    { value: 'enabled', label: '已开启' },
    { value: 'overridden', label: '面板已覆盖' },
    { value: 'blocked', label: '环境受限' },
];

const removeSingleOverride = (
    currentOverrides: ToolOverrides | null,
    key: ToolGroupKey
): ToolOverrides | null => {
    if (currentOverrides === null) return null;
    const next: ToolOverrides = { ...currentOverrides };
    delete next[key];
    const ordered = orderToolOverrides(next);
    return Object.keys(ordered).length === 0 ? null : ordered;
};

const matchesToolFilter = (group: ToolGroupEntry, filter: ToolFilter): boolean =>
    match(filter)
        .with('all', () => true)
        .with('enabled', () => group.enabled)
        .with('overridden', () => group.override !== null)
        .with('blocked', () => group.blocked)
        .exhaustive();

const matchesToolQuery = (group: ToolGroupEntry, loweredQuery: string): boolean => {
    if (loweredQuery === '') return true;
    const label = toolGroupLabelOf(group.key).toLowerCase();
    const hintText = (toolGroupHintOf(group.key) ?? '').toLowerCase();
    if (label.includes(loweredQuery) || group.key.toLowerCase().includes(loweredQuery)) return true;
    if (hintText.includes(loweredQuery)) return true;
    return group.tools.some((toolName) => toolName.toLowerCase().includes(loweredQuery));
};

interface ToolRowItemProps {
    readonly group: ToolGroupEntry;
    readonly canToggle: boolean;
    readonly isOwner: boolean;
    readonly highlighted: boolean;
    readonly syncing: boolean;
    readonly onFlip: (group: ToolGroupEntry, nextEnabled: boolean) => void;
    readonly onResetOne: (group: ToolGroupEntry) => void;
}

const ToolRowItem = ({
    group,
    canToggle,
    isOwner,
    highlighted,
    syncing,
    onFlip,
    onResetOne,
}: ToolRowItemProps) => {
    const checked = group.override ?? group.defaultEnabled;
    const smsOwnerOnly = group.key === 'sms' && !isOwner;
    const restricted = group.blocked || smsOwnerOnly;
    const switchDisabled = !canToggle || restricted;
    const description = toolGroupHintOf(group.key);

    const handleToggle = useCallback(
        (nextChecked: boolean) => {
            onFlip(group, nextChecked);
        },
        [group, onFlip]
    );

    const handleReset = useCallback(() => {
        onResetOne(group);
    }, [group, onResetOne]);

    const rowClasses = useMemo(
        () => joinClassNames(toolRow, restricted && toolRowBlocked, highlighted && toolRowHighlighted),
        [highlighted, restricted]
    );

    return (
        <li className={rowClasses} data-tool-key={group.key}>
            {canToggle ? (
                <Toggle
                    checked={checked}
                    onChange={handleToggle}
                    disabled={switchDisabled}
                    pending={syncing}
                    label={toolGroupLabelOf(group.key)}
                    description={group.tools.join(' · ')}
                />
            ) : (
                <div className={toolRowHead}>
                    <div className={stack}>
                        <strong>{toolGroupLabelOf(group.key)}</strong>
                        <span className={toolNamesMono}>{group.tools.join(' · ')}</span>
                    </div>
                    <Badge tone={group.enabled ? 'success' : 'neutral'}>
                        {group.enabled ? '开' : '关'}
                    </Badge>
                </div>
            )}

            <div className={badgesRow}>
                {group.override !== null ? (
                    <Badge tone="accent">面板{group.override ? '开' : '关'}</Badge>
                ) : (
                    <Badge tone={group.defaultEnabled ? 'success' : 'neutral'}>
                        跟随环境 · {group.defaultEnabled ? '开' : '关'}
                    </Badge>
                )}
                {group.blocked ? <Badge tone="warning">受限</Badge> : null}
            </div>

            {description !== null ? <p className={hint}>{description}</p> : null}
            {group.reason !== null ? <p className={toolReason}>{group.reason}</p> : null}
            {smsOwnerOnly ? <p className={toolReason}>短信工具仅机主可开关</p> : null}

            {canToggle && !restricted && group.override !== null ? (
                <div className={buttonRow}>
                    <button type="button" className={linkAction} onClick={handleReset}>
                        恢复跟随环境（默认{group.defaultEnabled ? '开' : '关'}）
                    </button>
                </div>
            ) : null}
        </li>
    );
};

/**
 * Per-chat tools matrix (/c/:chatId/settings/tools):
 * Organizes all 15 tool groups into 4 risk domains with collapsible sections,
 * one-click reset to defaults, and FIFO serialized mutations (`scope.id`) to eliminate 409 races.
 */
export const ChatToolsPage = () => {
    const { chatId: rawChatId } = useParams();
    const [searchParams] = useSearchParams();
    const host = useHost();

    const chatId = useMemo(() => parseChatIdParam(rawChatId), [rawChatId]);
    const highlightParam = searchParams.get('highlight');
    const highlightedKey: ToolGroupKey | null =
        highlightParam !== null && isToolGroupKey(highlightParam) ? highlightParam : null;
    const highlightedDomain: ToolGroupDomain | null =
        highlightedKey === null ? null : toolGroupDomainOf(highlightedKey);

    const { meQuery, detailQuery } = useChatConfigQueries(chatId);

    const [searchText, setSearchText] = useState('');
    const [filter, setFilter] = useState<ToolFilter>('all');
    const [collapsedDomains, setCollapsedDomains] = useState<ReadonlySet<ToolGroupDomain>>(() => {
        const initial = new Set<ToolGroupDomain>();
        // Keep high_risk_cost and highlighted domain expanded by default
        for (const domain of TOOL_GROUP_DOMAINS) {
            if (domain !== 'high_risk_cost' && domain !== highlightedDomain) {
                initial.add(domain);
            }
        }
        return initial;
    });
    const [pendingCountsByKey, setPendingCountsByKey] = useState<Readonly<Partial<Record<ToolGroupKey, number>>>>({});
    const [errorBanner, setErrorBanner] = useState<{
        readonly message: string;
        readonly suggestRefresh: boolean;
    } | null>(null);

    const handleRefresh = useCallback(() => {
        setErrorBanner(null);
        void detailQuery.refetch();
    }, [detailQuery]);

    const handleMutationSuccess = useCallback(() => {
        setErrorBanner(null);
        host.ui.haptic.notify('success');
    }, [host]);

    const handleMutationConflict = useCallback(
        (error: PanelApiError) => {
            const view = describeWriteError(error);
            setErrorBanner({ message: view.message, suggestRefresh: true });
            host.ui.haptic.notify('error');
        },
        [host]
    );

    const handleMutationError = useCallback(
        (error: PanelApiError) => {
            const view = describeWriteError(error);
            setErrorBanner({ message: view.message, suggestRefresh: view.suggestRefresh });
            host.ui.haptic.notify('error');
        },
        [host]
    );

    const patchMutation = usePatchChatSettingsMutation(chatId ?? 0, {
        onSuccess: handleMutationSuccess,
        onConflict: handleMutationConflict,
        onError: handleMutationError,
    });

    const adjustPendingKey = useCallback((key: ToolGroupKey, delta: number) => {
        setPendingCountsByKey((current) => {
            const nextCount = Math.max(0, (current[key] ?? 0) + delta);
            const next: Partial<Record<ToolGroupKey, number>> = { ...current };
            if (nextCount === 0) {
                delete next[key];
            } else {
                next[key] = nextCount;
            }
            return next;
        });
    }, []);

    const handleFlipGroup = useCallback(
        (group: ToolGroupEntry, nextEnabled: boolean) => {
            setErrorBanner(null);
            host.ui.haptic.selection();
            adjustPendingKey(group.key, 1);
            // Functional updater executes in FIFO order against the latest authoritative cache state
            patchMutation.mutate(
                (current) => ({
                    toolOverrides: toggleToolGroupOverride(
                        current?.settings.toolOverrides ?? null,
                        group,
                        nextEnabled
                    ),
                }),
                {
                    onSettled: () => adjustPendingKey(group.key, -1),
                }
            );
        },
        [adjustPendingKey, host.ui.haptic, patchMutation]
    );

    const handleResetGroup = useCallback(
        (group: ToolGroupEntry) => {
            setErrorBanner(null);
            host.ui.haptic.selection();
            adjustPendingKey(group.key, 1);
            patchMutation.mutate(
                (current) => ({
                    toolOverrides: removeSingleOverride(current?.settings.toolOverrides ?? null, group.key),
                }),
                {
                    onSettled: () => adjustPendingKey(group.key, -1),
                }
            );
        },
        [adjustPendingKey, host.ui.haptic, patchMutation]
    );

    const handleResetAll = useCallback(() => {
        void host.ui
            .confirm({
                title: '全部恢复跟随环境',
                message: '将清除本聊天在面板上的全部工具覆盖，所有 15 个工具组恢复跟随环境默认配置。确定继续？',
                confirmLabel: '全部恢复',
                cancelLabel: '取消',
                intent: 'destructive',
                level: 'L2',
            })
            .then((result) => {
                if (!result.confirmed) return;
                setErrorBanner(null);
                patchMutation.mutate(
                    { toolOverrides: null },
                    {
                        onSuccess: () => {
                            host.ui.toast({ message: '已全部恢复跟随环境配置', tone: 'success' });
                        },
                    }
                );
            });
    }, [host.ui, patchMutation]);

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setSearchText(event.target.value);
    }, []);

    const handleToggleDomain = useCallback((domain: ToolGroupDomain) => {
        setCollapsedDomains((current) => {
            const next = new Set(current);
            if (next.has(domain)) {
                next.delete(domain);
            } else {
                next.add(domain);
            }
            return next;
        });
    }, []);

    const loweredQuery = useMemo(() => searchText.trim().toLowerCase(), [searchText]);
    const isFiltering = loweredQuery !== '' || filter !== 'all';

    const groupedByDomain = useMemo(() => {
        const tools = detailQuery.data?.tools ?? [];
        const groups = new Map<ToolGroupDomain, ToolGroupEntry[]>();
        for (const domain of TOOL_GROUP_DOMAINS) {
            groups.set(domain, []);
        }
        for (const entry of tools) {
            if (!matchesToolFilter(entry, filter) || !matchesToolQuery(entry, loweredQuery)) continue;
            const domain = toolGroupDomainOf(entry.key);
            groups.get(domain)?.push(entry);
        }
        return TOOL_GROUP_DOMAINS.map((domain) => ({
            domain,
            label: TOOL_GROUP_DOMAIN_LABELS[domain],
            entries: groups.get(domain) ?? [],
        }));
    }, [detailQuery.data?.tools, filter, loweredQuery]);

    if (chatId === null) {
        return (
            <section className={page} aria-label="工具矩阵">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    if (detailQuery.isPending || meQuery.isPending) {
        return (
            <section className={page} aria-label="工具矩阵">
                <SectionHeader title="工具矩阵" subtitle={`聊天 ${chatId}`} />
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载工具矩阵" />
                    <span>正在加载工具开关…</span>
                </div>
            </section>
        );
    }

    if (detailQuery.isError || meQuery.isError || detailQuery.data === undefined || meQuery.data === undefined) {
        const error = detailQuery.error ?? meQuery.error;
        const message = isPanelApiError(error) ? describeReadError(error) : '加载工具矩阵失败';
        return (
            <section className={page} aria-label="工具矩阵">
                <SectionHeader title="工具矩阵" subtitle={`聊天 ${chatId}`} />
                <ErrorState message={message} onRetry={handleRefresh} />
            </section>
        );
    }

    const detail = detailQuery.data;
    const isOwner = meQuery.data.isOwner;
    const isObserver = detail.chat.access === 'observer';
    const canToggle = !isObserver && (!detail.settings.settingsLocked || isOwner);
    const totalVisible = groupedByDomain.reduce((sum, item) => sum + item.entries.length, 0);
    const totalEnabled = detail.tools.filter((item) => item.enabled).length;
    const totalOverrides = detail.tools.filter((item) => item.override !== null).length;

    return (
        <section className={page} aria-label="工具矩阵">
            <SectionHeader
                title="工具矩阵"
                subtitle={`${chatLabelOf(detail.chat)} · 模型 ${detail.effectiveModel}`}
                action={
                    canToggle && totalOverrides > 0 ? (
                        <Button
                            variant="ghost"
                            size="sm"
                            loading={patchMutation.isPending}
                            onClick={handleResetAll}
                        >
                            全部恢复默认
                        </Button>
                    ) : null
                }
            />

            {isObserver ? (
                <div className={`${banner} ${bannerWarning}`}>
                    <p className={hint}>当前为只读观察者模式，无法修改本聊天工具开关。</p>
                </div>
            ) : !canToggle ? (
                <div className={`${banner} ${bannerWarning}`}>
                    <p className={hint}>本聊天设置已被机主锁定，工具开关当前只读。</p>
                </div>
            ) : null}

            {errorBanner !== null ? (
                <div className={`${banner} ${bannerDanger}`} role="alert">
                    <div className={stack}>
                        <p className={errorText}>{errorBanner.message}</p>
                        {errorBanner.suggestRefresh ? (
                            <div>
                                <Button variant="secondary" size="sm" onClick={handleRefresh}>
                                    拉取最新配置
                                </Button>
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : null}

            <Card variant="default" padding="md">
                <div className={stack}>
                    <p className={hint}>
                        共 {detail.tools.length} 个工具组，已开启 {totalEnabled} 组
                        {totalOverrides > 0 ? `，面板覆盖 ${totalOverrides} 项` : '，全部跟随环境默认'}。
                        开关即时生效，连续拨动会自动按序排队提交。
                    </p>
                    <input
                        type="search"
                        className={input}
                        value={searchText}
                        onChange={handleSearchChange}
                        placeholder="搜索工具名称或英文工具标识（如 scheduler、crop_image）…"
                        aria-label="搜索工具"
                    />
                    <div className={chipGroup} role="radiogroup" aria-label="筛选工具状态">
                        {FILTER_OPTIONS.map((option) => {
                            const active = filter === option.value;
                            return (
                                <button
                                    key={option.value}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    className={joinClassNames(chip, active && chipActive)}
                                    onClick={() => setFilter(option.value)}
                                >
                                    {option.label}
                                </button>
                            );
                        })}
                    </div>
                </div>
            </Card>

            {totalVisible === 0 ? (
                <EmptyState
                    title="没有匹配的工具组"
                    description="尝试清空搜索词或切换状态筛选。"
                    action={
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                                setSearchText('');
                                setFilter('all');
                            }}
                        >
                            重置筛选
                        </Button>
                    }
                />
            ) : (
                groupedByDomain.map(({ domain, label, entries }) => {
                    if (entries.length === 0) return null;
                    const expanded = isFiltering || !collapsedDomains.has(domain);
                    const enabledInDomain = entries.filter((item) => item.enabled).length;
                    const overridesInDomain = entries.filter((item) => item.override !== null).length;

                    return (
                        <div key={domain} className={collapsible} data-tool-domain={domain}>
                            <button
                                type="button"
                                className={collapsibleHeader}
                                aria-expanded={expanded}
                                onClick={() => handleToggleDomain(domain)}
                            >
                                <span className={collapsibleTitleGroup}>
                                    <span className={collapsibleTitle}>{label}</span>
                                    {domain === 'high_risk_cost' ? (
                                        <Badge tone="warning">高风险 / 计费</Badge>
                                    ) : null}
                                    <span className={collapsibleMeta}>
                                        {enabledInDomain}/{entries.length} 开启
                                        {overridesInDomain > 0 ? ` · ${overridesInDomain} 覆盖` : ''}
                                    </span>
                                </span>
                                <span
                                    className={joinClassNames(chevron, expanded && chevronOpen)}
                                    aria-hidden="true"
                                >
                                    ›
                                </span>
                            </button>

                            {expanded ? (
                                <div className={collapsibleBody}>
                                    <ul className={toolsGrid}>
                                        {entries.map((entry) => (
                                            <ToolRowItem
                                                key={entry.key}
                                                group={entry}
                                                canToggle={canToggle}
                                                isOwner={isOwner}
                                                highlighted={highlightedKey === entry.key}
                                                syncing={(pendingCountsByKey[entry.key] ?? 0) > 0}
                                                onFlip={handleFlipGroup}
                                                onResetOne={handleResetGroup}
                                            />
                                        ))}
                                    </ul>
                                </div>
                            ) : null}
                        </div>
                    );
                })
            )}
        </section>
    );
};
