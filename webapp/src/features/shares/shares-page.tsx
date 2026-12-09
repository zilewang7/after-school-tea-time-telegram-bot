import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useParams } from 'react-router';
import { match } from 'ts-pattern';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type {
    ShareBatchRevokeResponse,
    ShareKind,
    ShareListItem,
    ShareListScope,
    ShareStatusFilter,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { copyPlainText, joinClassNames } from '../../shared';
import { Button, Card, EmptyState, ErrorState, ScopeBadge, SectionHeader, Spinner } from '../../ui';
import { useShareItemForward, type ShareItemForwardOutcome } from './share-forward';
import { ShareItemCard } from './share-item-card';
import {
    batchActions,
    batchBar,
    batchInfo,
    chatSelect,
    filterChip,
    filterChipActive,
    filterGroup,
    loadingBox,
    loadMoreRow,
    noticeError,
    noticeSuccess,
    page,
    ruleNote,
    shareList,
    summaryCard,
    summaryGrid,
    summaryLabel,
    summaryValue,
    toolbar,
} from './shares.module.css';

const CHAT_ID_PATTERN = /^-?\d+$/;

const parseChatIdParam = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

const STATUS_OPTIONS: readonly { readonly value: ShareStatusFilter; readonly label: string }[] = [
    { value: 'active', label: '有效链接' },
    { value: 'revoked', label: '已撤销' },
    { value: 'all', label: '全部状态' },
];

const KIND_OPTIONS: readonly { readonly value: ShareKind | 'all'; readonly label: string }[] = [
    { value: 'all', label: '全部类型' },
    { value: 'reply', label: '单条回复' },
    { value: 'conversation', label: '整棵树' },
];

const formatBatchRevokeSummary = (result: ShareBatchRevokeResponse): string => {
    const parts: string[] = [];
    if (result.revoked.length > 0) parts.push(`已撤销 ${result.revoked.length} 条`);
    if (result.alreadyRevoked.length > 0) parts.push(`已提前撤销 ${result.alreadyRevoked.length} 条`);
    if (result.forbidden.length > 0) parts.push(`无权限跳过 ${result.forbidden.length} 条`);
    if (result.notFound.length > 0) parts.push(`不存在 ${result.notFound.length} 条`);
    return parts.length > 0 ? `批量撤销完成：${parts.join('，')}。` : '未处理任何分享链接。';
};

/**
 * Share Links Management Center covering:
 * - `/shares` (`scope=mine`)
 * - `/c/:chatId/shares` (`scope=chat`)
 * - `/ops/shares` (`scope=all`, Owner-only)
 */
export const SharesPage = () => {
    const location = useLocation();
    const { chatId: rawChatId } = useParams();
    const host = useHost();
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const scope: ShareListScope = useMemo(() => {
        if (location.pathname.startsWith('/ops/shares')) return 'all';
        if (location.pathname.startsWith('/c/')) return 'chat';
        return 'mine';
    }, [location.pathname]);

    const routeChatId = useMemo(
        () => (scope === 'chat' ? parseChatIdParam(rawChatId) : null),
        [rawChatId, scope]
    );

    const [status, setStatus] = useState<ShareStatusFilter>('active');
    const [kind, setKind] = useState<ShareKind | 'all'>('all');
    const [selectedChatFilter, setSelectedChatFilter] = useState<number | null>(null);
    const [extraPagesState, setExtraPagesState] = useState<{
        readonly key: string;
        readonly items: readonly ShareListItem[];
        readonly nextBeforeId: number | null | undefined;
    }>({ key: '', items: [], nextBeforeId: undefined });
    const [loadingMore, setLoadingMore] = useState(false);
    const [selectionState, setSelectionState] = useState<{
        readonly key: string;
        readonly tokens: readonly string[];
    }>({ key: '', tokens: [] });
    const [copiedToken, setCopiedToken] = useState<string | null>(null);
    const [feedback, setFeedback] = useState<{ readonly tone: 'success' | 'error'; readonly text: string } | null>(
        null
    );
    const [revokingToken, setRevokingToken] = useState<string | null>(null);

    const effectiveChatId = scope === 'chat' ? routeChatId : selectedChatFilter;
    const effectiveKind = kind === 'all' ? null : kind;
    const filterResetKey = `${scope}:${String(effectiveChatId)}:${status}:${String(effectiveKind)}`;

    const extraPages = useMemo(
        () => (extraPagesState.key === filterResetKey ? extraPagesState.items : []),
        [extraPagesState, filterResetKey]
    );
    const cursorNextBeforeId =
        extraPagesState.key === filterResetKey ? extraPagesState.nextBeforeId : undefined;
    const selectedTokens = useMemo(
        () => (selectionState.key === filterResetKey ? selectionState.tokens : []),
        [filterResetKey, selectionState]
    );

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const isOwner = meQuery.data?.isOwner === true;
    const opsForbidden = scope === 'all' && meQuery.data !== undefined && !isOwner;
    const invalidChatRoute = scope === 'chat' && routeChatId === null;

    const queryFilter = useMemo(
        () => ({
            scope,
            chatId: effectiveChatId,
            status,
            kind: effectiveKind,
        }),
        [effectiveChatId, effectiveKind, scope, status]
    );

    const sharesQuery = useQuery({
        queryKey: panelQueryKeys.sharesList(queryFilter),
        queryFn: ({ signal }) => api.listShares(queryFilter, signal),
        enabled: !opsForbidden && !invalidChatRoute && (scope !== 'all' || meQuery.data !== undefined),
    });

    const shares = useMemo(() => {
        const firstPage = sharesQuery.data?.shares ?? [];
        if (extraPages.length === 0) return firstPage;
        const seen = new Set(firstPage.map((item) => item.token));
        const merged = [...firstPage];
        for (const item of extraPages) {
            if (!seen.has(item.token)) {
                seen.add(item.token);
                merged.push(item);
            }
        }
        return merged;
    }, [extraPages, sharesQuery.data?.shares]);

    const nextBeforeId =
        cursorNextBeforeId !== undefined ? cursorNextBeforeId : (sharesQuery.data?.nextBeforeId ?? null);

    const revocableTokens = useMemo(
        () => shares.filter((item) => item.canRevoke).map((item) => item.token),
        [shares]
    );

    const selectedSet = useMemo(() => new Set(selectedTokens), [selectedTokens]);

    const invalidateShares = useCallback(async () => {
        setExtraPagesState({ key: filterResetKey, items: [], nextBeforeId: undefined });
        await queryClient.invalidateQueries({ queryKey: ['panel', 'shares'] });
    }, [filterResetKey, queryClient]);

    const singleRevokeMutation = useMutation({
        mutationFn: (token: string) => api.revokeShare(token),
        onSuccess: async (_res, token) => {
            host.ui.haptic.notify('success');
            setRevokingToken(null);
            setSelectionState((prev) => ({
                key: filterResetKey,
                tokens:
                    prev.key === filterResetKey ? prev.tokens.filter((item) => item !== token) : [],
            }));
            setFeedback({ tone: 'success', text: '分享链接已撤销，外部页面已立即失效。' });
            await invalidateShares();
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setRevokingToken(null);
            setFeedback({
                tone: 'error',
                text: isPanelApiError(error) ? describeWriteError(error).message : '撤销分享链接失败',
            });
        },
    });

    const batchRevokeMutation = useMutation({
        mutationFn: (tokens: readonly string[]) => api.batchRevokeShares(tokens),
        onSuccess: async (result) => {
            host.ui.haptic.notify(result.revoked.length > 0 ? 'success' : 'warning');
            setSelectionState({ key: filterResetKey, tokens: [] });
            setFeedback({
                tone: result.forbidden.length > 0 && result.revoked.length === 0 ? 'error' : 'success',
                text: formatBatchRevokeSummary(result),
            });
            await invalidateShares();
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setFeedback({
                tone: 'error',
                text: isPanelApiError(error) ? describeWriteError(error).message : '批量撤销分享失败',
            });
        },
    });

    const handleToggleSelect = useCallback(
        (token: string) => {
            host.ui.haptic.selection();
            setSelectionState((prev) => {
                const current = prev.key === filterResetKey ? prev.tokens : [];
                return {
                    key: filterResetKey,
                    tokens: current.includes(token)
                        ? current.filter((item) => item !== token)
                        : [...current, token],
                };
            });
        },
        [filterResetKey, host]
    );

    const handleSelectAllRevocable = useCallback(() => {
        host.ui.haptic.selection();
        setSelectionState({ key: filterResetKey, tokens: revocableTokens });
    }, [filterResetKey, host, revocableTokens]);

    const handleClearSelection = useCallback(() => {
        host.ui.haptic.selection();
        setSelectionState({ key: filterResetKey, tokens: [] });
    }, [filterResetKey, host]);

    const handleCopyUrl = useCallback(
        (item: ShareListItem) => {
            void copyPlainText(item.url).then((ok) => {
                if (ok) {
                    host.ui.haptic.impact('light');
                    setCopiedToken(item.token);
                    setFeedback({ tone: 'success', text: `已复制分享链接：${item.targetLabel}` });
                } else {
                    host.ui.haptic.notify('error');
                    setFeedback({ tone: 'error', text: '无法写入剪贴板，请手动长按上方链接复制。' });
                }
            });
        },
        [host]
    );

    const handleOpenUrl = useCallback(
        (item: ShareListItem) => {
            host.ui.haptic.impact('light');
            host.navigation.openUrl(item.url);
        },
        [host]
    );

    const { pendingToken: forwardingToken, forward } = useShareItemForward();
    const handleForward = useCallback(
        (item: ShareListItem) => {
            void forward(item).then((outcome: ShareItemForwardOutcome) => {
                match(outcome)
                    .with({ kind: 'shared' }, () => {
                        setFeedback({ tone: 'success', text: `已转发分享卡片：${item.targetLabel}` });
                    })
                    .with({ kind: 'cancelled' }, () => undefined)
                    .with({ kind: 'gone' }, () => {
                        setFeedback({ tone: 'error', text: '该分享链接已撤销或不存在，列表已刷新。' });
                        void invalidateShares();
                    })
                    .with({ kind: 'fallback' }, (fallback) => {
                        if (fallback.copied) setCopiedToken(item.token);
                        const copiedHint = fallback.copied ? '链接已复制，' : '';
                        setFeedback({
                            tone: fallback.reason === null ? 'success' : 'error',
                            text: `${fallback.reason === null ? '' : `${fallback.reason}。`}${copiedHint}可在 Telegram 分享页选择聊天转发。`,
                        });
                    })
                    .exhaustive();
            });
        },
        [forward, invalidateShares]
    );

    const handleSingleRevoke = useCallback(
        (item: ShareListItem) => {
            if (singleRevokeMutation.isPending || batchRevokeMutation.isPending) return;
            host.ui.haptic.notify('warning');
            void host.ui
                .confirm({
                    level: 'L2',
                    intent: 'destructive',
                    title: '撤销分享链接',
                    message: `确定撤销「${item.targetLabel}」的公开分享链接吗？撤销后任何持有该链接的人将立即无法访问。`,
                    confirmLabel: '确认撤销',
                    cancelLabel: '取消',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    setRevokingToken(item.token);
                    singleRevokeMutation.mutate(item.token);
                });
        },
        [batchRevokeMutation.isPending, host, singleRevokeMutation]
    );

    const handleBatchRevoke = useCallback(() => {
        if (selectedTokens.length === 0 || batchRevokeMutation.isPending || singleRevokeMutation.isPending) {
            return;
        }
        const tokensToRevoke = [...selectedTokens];
        host.ui.haptic.notify('warning');
        void host.ui
            .confirm({
                level: 'L2',
                intent: 'destructive',
                title: '批量撤销分享链接',
                message: `确定批量撤销已选中的 ${tokensToRevoke.length} 条公开分享链接吗？撤销后外部访问将立即失效且不可恢复。`,
                confirmLabel: `撤销 ${tokensToRevoke.length} 条`,
                cancelLabel: '取消',
            })
            .then((result) => {
                if (!result.confirmed) return;
                batchRevokeMutation.mutate(tokensToRevoke);
            });
    }, [batchRevokeMutation, host, selectedTokens, singleRevokeMutation.isPending]);

    const handleLoadMore = useCallback(() => {
        if (nextBeforeId === null || loadingMore) return;
        const activeKey = filterResetKey;
        setLoadingMore(true);
        void api
            .listShares({ ...queryFilter, beforeId: nextBeforeId })
            .then((pageData) => {
                setExtraPagesState((prev) => ({
                    key: activeKey,
                    items: prev.key === activeKey ? [...prev.items, ...pageData.shares] : [...pageData.shares],
                    nextBeforeId: pageData.nextBeforeId,
                }));
            })
            .catch((error: unknown) => {
                setFeedback({
                    tone: 'error',
                    text: isPanelApiError(error) ? describeReadError(error) : '加载更多分享失败',
                });
            })
            .finally(() => {
                setLoadingMore(false);
            });
    }, [api, filterResetKey, loadingMore, nextBeforeId, queryFilter]);

    const handleChatFilterChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            host.ui.haptic.selection();
            const raw = event.target.value;
            if (raw === '') {
                setSelectedChatFilter(null);
                return;
            }
            const parsed = Number(raw);
            setSelectedChatFilter(Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null);
        },
        [host]
    );

    const handleRetry = useCallback(() => {
        void sharesQuery.refetch();
    }, [sharesQuery]);

    const headerCopy = useMemo(() => {
        if (scope === 'all') {
            return {
                title: '全站分享监控',
                subtitle: '查看并管控全站所有公开分享链接，机主可单条或批量撤销任意链接。',
            };
        }
        if (scope === 'chat') {
            const chat = meQuery.data?.chats.find((item) => item.chatId === routeChatId);
            const chatName = chat?.title ?? (routeChatId !== null ? `聊天 ${routeChatId}` : '本群');
            return {
                title: '本群分享',
                subtitle: `${chatName} · 管理本群公开分享链接（成员仅可撤销本人创建的链接）`,
            };
        }
        return {
            title: '我的分享',
            subtitle: '管理我创建的全部跨群公开分享链接、查看浏览统计与一键撤销。',
        };
    }, [meQuery.data, routeChatId, scope]);

    if (invalidChatRoute) {
        return (
            <ErrorState
                title="无效的聊天标识"
                message="未能识别当前 URL 中的聊天 ID，请返回聊天列表重新进入。"
            />
        );
    }

    if (opsForbidden) {
        return (
            <Card>
                <EmptyState
                    title="仅机主可访问全站分享监控"
                    description="普通成员可在「我的分享」管理本人创建的链接，或在具体群聊的「本群分享」查看群内公开链接。"
                    action={
                        <Link to="/shares">
                            <Button variant="secondary" size="sm">
                                前往我的分享
                            </Button>
                        </Link>
                    }
                />
            </Card>
        );
    }

    const summary = sharesQuery.data?.summary;

    return (
        <div className={page} data-testid={`shares-page-${scope}`}>
            <SectionHeader
                title={headerCopy.title}
                subtitle={headerCopy.subtitle}
                action={
                    scope === 'all' ? (
                        <ScopeBadge scope="owner" label="仅机主 · 全站" />
                    ) : scope === 'chat' ? (
                        <ScopeBadge scope="chat" label="群级" />
                    ) : (
                        <ScopeBadge scope="personal" label="个人" />
                    )
                }
            />

            <p className={ruleNote}>
                单条回复分享观察者也可创建；整棵树分享含成员名字与发言，仅群成员可创建。普通成员仅可撤销本人创建的分享，机主可撤销任意一条。
            </p>

            <div className={summaryGrid} aria-label="分享汇总">
                <div className={summaryCard}>
                    <span className={summaryLabel}>当前有效分享</span>
                    <span className={summaryValue} data-testid="shares-active-count">
                        {summary === undefined ? '—' : String(summary.activeCount)}
                    </span>
                </div>
                <div className={summaryCard}>
                    <span className={summaryLabel}>累计公开浏览</span>
                    <span className={summaryValue} data-testid="shares-total-views">
                        {summary === undefined ? '—' : String(summary.totalViews)}
                    </span>
                </div>
            </div>

            <Card padding="sm">
                <div className={toolbar}>
                    <div className={filterGroup} role="group" aria-label="状态筛选">
                        {STATUS_OPTIONS.map((option) => (
                            <button
                                key={option.value}
                                type="button"
                                aria-pressed={status === option.value}
                                className={joinClassNames(
                                    filterChip,
                                    status === option.value && filterChipActive
                                )}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setStatus(option.value);
                                }}
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>

                    <div className={filterGroup} role="group" aria-label="类型筛选">
                        {KIND_OPTIONS.map((option) => (
                            <button
                                key={option.value}
                                type="button"
                                aria-pressed={kind === option.value}
                                className={joinClassNames(
                                    filterChip,
                                    kind === option.value && filterChipActive
                                )}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setKind(option.value);
                                }}
                            >
                                {option.label}
                            </button>
                        ))}

                        {scope !== 'chat' && (meQuery.data?.chats.length ?? 0) > 0 ? (
                            <select
                                aria-label="按聊天筛选"
                                className={chatSelect}
                                value={selectedChatFilter === null ? '' : String(selectedChatFilter)}
                                onChange={handleChatFilterChange}
                            >
                                <option value="">全部聊天</option>
                                {(meQuery.data?.chats ?? []).map((chat) => (
                                    <option key={chat.chatId} value={String(chat.chatId)}>
                                        {chat.title ?? `聊天 ${chat.chatId}`}
                                    </option>
                                ))}
                            </select>
                        ) : null}
                    </div>
                </div>
            </Card>

            {revocableTokens.length > 0 ? (
                <div className={batchBar} data-testid="shares-batch-bar">
                    <span className={batchInfo}>
                        已选 {selectedTokens.length} / {revocableTokens.length} 条可撤销链接
                    </span>
                    <div className={batchActions}>
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={selectedTokens.length === revocableTokens.length}
                            onClick={handleSelectAllRevocable}
                        >
                            全选当前页
                        </Button>
                        {selectedTokens.length > 0 ? (
                            <Button variant="ghost" size="sm" onClick={handleClearSelection}>
                                取消选择
                            </Button>
                        ) : null}
                        <Button
                            variant="danger"
                            size="sm"
                            disabled={selectedTokens.length === 0 || singleRevokeMutation.isPending}
                            loading={batchRevokeMutation.isPending}
                            onClick={handleBatchRevoke}
                        >
                            批量撤销{selectedTokens.length > 0 ? ` (${selectedTokens.length})` : ''}
                        </Button>
                    </div>
                </div>
            ) : null}

            {feedback !== null ? (
                <p
                    role={feedback.tone === 'error' ? 'alert' : 'status'}
                    className={feedback.tone === 'error' ? noticeError : noticeSuccess}
                >
                    {feedback.text}
                </p>
            ) : null}

            {sharesQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="sm" label="正在加载分享列表" />
                    <span>正在加载分享列表…</span>
                </div>
            ) : sharesQuery.isError ? (
                <ErrorState
                    title="加载分享列表失败"
                    message={
                        isPanelApiError(sharesQuery.error)
                            ? describeReadError(sharesQuery.error)
                            : '无法获取分享列表'
                    }
                    retrying={sharesQuery.isFetching}
                    onRetry={handleRetry}
                />
            ) : shares.length === 0 ? (
                <Card>
                    <EmptyState
                        title="暂无符合条件的分享链接"
                        description={
                            status === 'active'
                                ? '当前范围内没有生效中的公开分享链接。'
                                : '尝试切换状态或类型筛选条件查看其他记录。'
                        }
                    />
                </Card>
            ) : (
                <>
                    <ul className={shareList}>
                        {shares.map((item) => (
                            <ShareItemCard
                                key={item.token}
                                item={item}
                                showChatTitle={scope !== 'chat'}
                                selected={selectedSet.has(item.token)}
                                copied={copiedToken === item.token}
                                revoking={
                                    revokingToken === item.token && singleRevokeMutation.isPending
                                }
                                forwarding={forwardingToken === item.token}
                                onToggleSelect={handleToggleSelect}
                                onCopyUrl={handleCopyUrl}
                                onOpenUrl={handleOpenUrl}
                                onForward={handleForward}
                                onRevoke={handleSingleRevoke}
                            />
                        ))}
                    </ul>

                    {nextBeforeId !== null ? (
                        <div className={loadMoreRow}>
                            <Button
                                variant="secondary"
                                size="sm"
                                loading={loadingMore}
                                onClick={handleLoadMore}
                            >
                                加载更多
                            </Button>
                        </div>
                    ) : null}
                </>
            )}
        </div>
    );
};
