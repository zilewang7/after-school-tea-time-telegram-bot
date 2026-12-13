import { useInfiniteQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import {
    AUDIT_PANEL_PAGE_SIZE,
    CHAT_SETTING_LABELS,
    isChatSettingKey,
    type AuditEntry,
    type ChatSummary,
    type MeResponse,
} from '../../contracts';
import { useHostHaptics } from '../../host';
import { usePanelApi } from '../../query';
import { formatDateTime, formatRelativeTime } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import { formatOpsChatLabel, formatOpsCount } from './ops-format';
import { OpsOwnerGuard } from './ops-owner-guard';
import {
    badgeRow,
    facts,
    factTerm,
    factValue,
    filterBar,
    hintText,
    input,
    itemLink,
    list,
    listItem,
    loadingCenter,
    monoText,
    rowBetween,
    rowWrap,
    select,
    stack,
} from './ops-shared.module.css';

const formatAuditKeyLabel = (key: string): string => {
    if (isChatSettingKey(key)) return CHAT_SETTING_LABELS[key];
    if (key === 'defaultModel') return '全局默认模型';
    if (key === 'defaultGeminiPriority') return '全局 Priority PayGo';
    if (key === 'keepVideosInContext') return '上下文保留视频';
    if (key === 'modelCatalogRefresh') return '模型目录刷新';
    return key;
};

const formatAuditValue = (raw: string | null): string => {
    if (raw === null) return '（未设置）';
    const trimmed = raw.trim();
    if (trimmed === '') return '（空）';
    return trimmed;
};

const parseScopeChatId = (scope: string): number | null => {
    if (!scope.startsWith('chat:')) return null;
    const numeric = Number(scope.slice('chat:'.length));
    return Number.isSafeInteger(numeric) ? numeric : null;
};

const initialAuditPageParam = (): number | null => null;

const OpsAuditContent = ({ me }: { readonly me: MeResponse }) => {
    const api = usePanelApi();
    const haptics = useHostHaptics();

    const [chatFilter, setChatFilter] = useState<number | null>(null);
    const [keyword, setKeyword] = useState('');

    const chatById = useMemo(() => {
        const map = new Map<number, ChatSummary>();
        for (const chat of me.chats) {
            map.set(chat.chatId, chat);
        }
        return map;
    }, [me.chats]);

    const auditQuery = useInfiniteQuery({
        queryKey: opsQueryKeys.audit(chatFilter),
        initialPageParam: initialAuditPageParam(),
        queryFn: ({ pageParam, signal }) =>
            api.getAudit(
                {
                    chatId: chatFilter,
                    beforeId: pageParam,
                    limit: AUDIT_PANEL_PAGE_SIZE,
                },
                signal
            ),
        getNextPageParam: (lastPage): number | null | undefined => lastPage.nextBeforeId ?? undefined,
    });

    const allEntries = useMemo<readonly AuditEntry[]>(() => {
        if (auditQuery.data === undefined) return [];
        const seen = new Set<number>();
        const merged: AuditEntry[] = [];
        for (const pageData of auditQuery.data.pages) {
            for (const entry of pageData.entries) {
                if (seen.has(entry.id)) continue;
                seen.add(entry.id);
                merged.push(entry);
            }
        }
        return merged;
    }, [auditQuery.data]);

    const filteredEntries = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        if (query === '') return allEntries;
        return allEntries.filter((entry) => {
            const label = formatAuditKeyLabel(entry.key).toLowerCase();
            return (
                entry.key.toLowerCase().includes(query) ||
                label.includes(query) ||
                entry.actorName.toLowerCase().includes(query) ||
                entry.scope.toLowerCase().includes(query) ||
                (entry.oldValue?.toLowerCase().includes(query) ?? false) ||
                (entry.newValue?.toLowerCase().includes(query) ?? false)
            );
        });
    }, [allEntries, keyword]);

    const handleChatFilterChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            haptics.selection();
            const raw = event.target.value;
            if (raw === 'all') {
                setChatFilter(null);
            } else {
                const parsed = Number(raw);
                setChatFilter(Number.isSafeInteger(parsed) ? parsed : null);
            }
        },
        [haptics]
    );

    const handleKeywordChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setKeyword(event.target.value);
    }, []);

    const handleRefresh = useCallback(() => {
        haptics.impact('light');
        void auditQuery.refetch();
    }, [auditQuery, haptics]);

    const handleLoadMore = useCallback(() => {
        haptics.impact('light');
        void auditQuery.fetchNextPage();
    }, [auditQuery, haptics]);

    return (
        <div className={stack}>
            <Card>
                <div className={stack}>
                    <SectionHeader
                        title="全局设置改动审计"
                        subtitle="按游标翻页查看全局及各聊天配置改动前后快照"
                        action={
                            <Button
                                variant="secondary"
                                size="sm"
                                loading={auditQuery.isFetching && !auditQuery.isFetchingNextPage}
                                onClick={handleRefresh}
                            >
                                刷新
                            </Button>
                        }
                    />
                    <div className={filterBar}>
                        <input
                            type="search"
                            aria-label="过滤已加载审计记录"
                            className={input}
                            value={keyword}
                            placeholder="过滤字段名、操作者或变更内容…"
                            onChange={handleKeywordChange}
                        />
                        <select
                            aria-label="按聊天筛选"
                            className={select}
                            value={chatFilter === null ? 'all' : String(chatFilter)}
                            onChange={handleChatFilterChange}
                        >
                            <option value="all">范围：全部（全局 + 所有聊天）</option>
                            {me.chats.map((chat) => (
                                <option key={chat.chatId} value={String(chat.chatId)}>
                                    {formatOpsChatLabel(chat)}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>
            </Card>

            {auditQuery.isPending ? (
                <Card>
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在加载审计日志" />
                        <span>正在读取设置改动历史…</span>
                    </div>
                </Card>
            ) : auditQuery.isError ? (
                <Card>
                    <ErrorState
                        title="审计日志加载失败"
                        message={
                            isPanelApiError(auditQuery.error)
                                ? describeReadError(auditQuery.error)
                                : '无法加载审计日志'
                        }
                        retrying={auditQuery.isFetching}
                        onRetry={handleRefresh}
                    />
                </Card>
            ) : filteredEntries.length === 0 ? (
                <Card>
                    <EmptyState
                        title="暂无匹配的审计记录"
                        description={
                            keyword.trim() !== ''
                                ? '尝试清空关键词过滤，或加载更早的审计记录。'
                                : '当前范围内还没有记录到配置改动。'
                        }
                    />
                </Card>
            ) : (
                <Card>
                    <div className={stack}>
                        <p className={hintText}>
                            已展示 {formatOpsCount(filteredEntries.length)} 条
                            {keyword.trim() !== '' ? `（已加载 ${formatOpsCount(allEntries.length)} 条）` : ''}
                        </p>
                        <ul className={list}>
                            {filteredEntries.map((entry) => {
                                const scopeChatId = parseScopeChatId(entry.scope);
                                const chatInfo = scopeChatId === null ? undefined : chatById.get(scopeChatId);

                                return (
                                    <li key={entry.id} className={listItem}>
                                        <div className={rowBetween}>
                                            <div className={badgeRow}>
                                                <Badge tone={scopeChatId === null ? 'accent' : 'neutral'}>
                                                    {scopeChatId === null ? '全局' : '聊天'}
                                                </Badge>
                                                <strong>{formatAuditKeyLabel(entry.key)}</strong>
                                                <span className={monoText}>{entry.key}</span>
                                            </div>
                                            <span className={hintText}>
                                                {formatRelativeTime(entry.createdAt)} · {formatDateTime(entry.createdAt)}
                                            </span>
                                        </div>

                                        <div className={rowWrap}>
                                            <span className={hintText}>操作者：{entry.actorName}</span>
                                            {scopeChatId !== null ? (
                                                <Link className={itemLink} to={`/c/${scopeChatId}/settings`}>
                                                    {chatInfo !== undefined
                                                        ? formatOpsChatLabel(chatInfo)
                                                        : `Chat #${scopeChatId}`}{' '}
                                                    ›
                                                </Link>
                                            ) : null}
                                        </div>

                                        <dl className={facts}>
                                            <dt className={factTerm}>改前</dt>
                                            <dd className={`${factValue} ${monoText}`}>
                                                {formatAuditValue(entry.oldValue)}
                                            </dd>
                                            <dt className={factTerm}>改后</dt>
                                            <dd className={`${factValue} ${monoText}`}>
                                                {formatAuditValue(entry.newValue)}
                                            </dd>
                                        </dl>
                                    </li>
                                );
                            })}
                        </ul>

                        {auditQuery.hasNextPage ? (
                            <Button
                                variant="secondary"
                                size="sm"
                                fullWidth
                                loading={auditQuery.isFetchingNextPage}
                                onClick={handleLoadMore}
                            >
                                加载更早改动
                            </Button>
                        ) : (
                            <p className={hintText}>已显示全部历史记录</p>
                        )}
                    </div>
                </Card>
            )}
        </div>
    );
};

export interface OpsAuditPageProps {
    readonly showSubnav?: boolean;
}

/** `/ops/settings/audit` & `/ops/audit`: owner cursor-paginated global audit timeline. */
export const OpsAuditPage = ({ showSubnav = true }: OpsAuditPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>
        {(me) => <OpsAuditContent me={me} />}
    </OpsOwnerGuard>
);
