import { useCallback, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router';
import { match } from 'ts-pattern';
import {
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    thinkingEffortLabel,
    type ChatActiveReply,
    type ChatType,
    type ConversationListItem,
    type ConversationRoot,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi, usePanelRealtime } from '../../query';
import { useLiveResource, type RealtimeManager } from '../../realtime';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, EmptyState, ErrorState, Spinner } from '../../ui';
import {
    conversationQueryKeys,
    describeReadFailureMessage,
    fetchChatActiveReplies,
    fetchConversationsPage,
} from './conversation-api';
import { parseChatIdParam } from './conversation-format';
import {
    allChatsButton,
    chatPill,
    chatPillActive,
    chatPillStrip,
    chevron,
    convList,
    convListItem,
    convListRefreshing,
    convRowBadges,
    convRowLink,
    convRowMeta,
    convRowTitle,
    convRowTop,
    filterChip,
    filterChipActive,
    loadMoreRow,
    loadingRow,
    mainChatAvatar,
    mainChatHeader,
    mainChatIdentity,
    mainChatMeta,
    mainChatTitle,
    pageStack,
    pipelineMeta,
    pipelineModel,
    pipelineStrip,
    scopeTag,
    searchBox,
    streamHeaderRow,
    streamSectionTitle,
    textInput,
    toolbar,
} from './conversations.module.css';
import { GeneratingBanner } from './generating-banner';
import { LiveModeBadge } from './live-mode-badge';

const ACTIVE_REPLIES_POLL_INTERVAL_MS = 3_000;
const ACTIVE_REPLIES_MAX_POLL_INTERVAL_MS = 15_000;
const EMPTY_ACTIVE_REPLIES: readonly ChatActiveReply[] = [];
const initialBeforeCursor = (): string | null => null;

type StreamFilter = 'all' | 'live' | 'error';

const STREAM_FILTERS: readonly { readonly id: StreamFilter; readonly label: string }[] = [
    { id: 'all', label: '全部' },
    { id: 'live', label: '生成中' },
    { id: 'error', label: '出错' },
];

const chatTypeLabelOf = (type: ChatType | undefined): string =>
    match(type)
        .with('private', () => '私聊')
        .with('group', () => '群聊')
        .with('supergroup', () => '超级群')
        .with('channel', () => '频道')
        .with(undefined, () => '聊天')
        .exhaustive();

const chatInitialOf = (title: string): string => {
    const trimmed = title.trim();
    if (trimmed === '') return '#';
    return Array.from(trimmed)[0]?.toUpperCase() ?? '#';
};

const formatThinkingEffort = (effort: string | null | undefined): string => {
    if (effort === undefined || effort === null) return THINKING_EFFORT_DEFAULT_LABEL;
    if (effort === THINKING_EFFORT_OFF) return THINKING_EFFORT_OFF_LABEL;
    return thinkingEffortLabel(effort);
};

const rootTitleTextOf = (root: ConversationRoot): string => {
    if (root.kind === 'bot') return root.excerpt === '' ? 'bot 消息' : root.excerpt;
    if (root.redacted) return '用户消息（仅成员可见）';
    return `${root.author.name}：${root.excerpt === '' ? '（无正文）' : root.excerpt}`;
};

const matchesConversationQuery = (item: ConversationListItem, needle: string): boolean => {
    if (needle === '') return true;
    const parts: string[] = [rootTitleTextOf(item.root), String(item.rootId), `#${item.rootId}`];
    if (item.lastModel !== null) parts.push(item.lastModel);
    return parts.join(' ').toLowerCase().includes(needle);
};

const matchesStreamFilter = (item: ConversationListItem, filter: StreamFilter): boolean =>
    match(filter)
        .with('all', () => true)
        .with('live', () => item.generating)
        .with('error', () => item.hasError)
        .exhaustive();

export interface ConversationListPageProps {
    readonly chatId?: number;
    readonly realtimeManager?: RealtimeManager;
}

/**
 * Route page for `/c/:chatId/conv` (and `/c/:chatId`): Direction-A `Main` live group stream
 * with top pill chat switcher, compact group capability strip, live generating banner (Owner-only
 * emergency stop), status filters, and cursor-paginated conversation trees.
 */
export const ConversationListPage = ({
    chatId: chatIdProp,
    realtimeManager,
}: ConversationListPageProps = {}) => {
    const params = useParams();
    const navigate = useNavigate();
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();
    const sharedRealtimeManager = usePanelRealtime();
    const manager = realtimeManager ?? sharedRealtimeManager;

    const chatId = chatIdProp ?? parseChatIdParam(params['chatId']);
    const safeChatId = chatId ?? 0;

    const [filterText, setFilterText] = useState('');
    const [streamFilter, setStreamFilter] = useState<StreamFilter>('all');
    const [activeRepliesState, setActiveRepliesState] = useState<{
        readonly chatId: number | null;
        readonly replies: readonly ChatActiveReply[];
    }>({ chatId: null, replies: EMPTY_ACTIVE_REPLIES });
    const hadActiveChatIdRef = useRef<number | null>(null);

    const activeReplies =
        chatId !== null && activeRepliesState.chatId === chatId
            ? activeRepliesState.replies
            : EMPTY_ACTIVE_REPLIES;

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
        retry: false,
    });

    const chatDetailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(safeChatId),
        enabled: chatId !== null,
        queryFn: ({ signal }) => api.getChatDetail(safeChatId, signal),
        retry: false,
    });

    const listQueryKey = useMemo(
        () =>
            chatId === null
                ? (['panel', 'conversations', 'invalid'] as const)
                : conversationQueryKeys.list(chatId),
        [chatId]
    );

    const listQuery = useInfiniteQuery({
        queryKey: listQueryKey,
        enabled: chatId !== null,
        initialPageParam: initialBeforeCursor(),
        queryFn: ({ pageParam, signal }) =>
            fetchConversationsPage(api, chatId ?? 0, pageParam, signal),
        getNextPageParam: (lastPage) => lastPage.nextBefore ?? undefined,
    });

    const items = useMemo(
        () => listQuery.data?.pages.flatMap((page) => page.conversations) ?? [],
        [listQuery.data]
    );

    const hasGenerating = useMemo(
        () => activeReplies.length > 0 || items.some((item) => item.generating),
        [activeReplies.length, items]
    );

    const handlePollActiveReplies = useCallback(
        async (signal: AbortSignal) => {
            if (chatId === null) return;
            const requestedChatId = chatId;
            const response = await fetchChatActiveReplies(api, requestedChatId, signal);
            if (signal.aborted) return;
            const scoped = response.active.filter((entry) => entry.chatId === requestedChatId);
            setActiveRepliesState({ chatId: requestedChatId, replies: scoped });
            if (scoped.length > 0) {
                hadActiveChatIdRef.current = requestedChatId;
            } else if (hadActiveChatIdRef.current === requestedChatId) {
                hadActiveChatIdRef.current = null;
                void queryClient.invalidateQueries({ queryKey: listQueryKey });
            }
        },
        [api, chatId, queryClient, listQueryKey]
    );

    const handleRealtimeEvent = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: listQueryKey });
    }, [queryClient, listQueryKey]);

    const activeRepliesLive = useLiveResource({
        manager,
        topic: 'reply',
        chatId,
        enabled: chatId !== null && hasGenerating,
        pollIntervalMs: ACTIVE_REPLIES_POLL_INTERVAL_MS,
        maxPollIntervalMs: ACTIVE_REPLIES_MAX_POLL_INTERVAL_MS,
        immediatePoll: true,
        onPoll: handlePollActiveReplies,
        onEvent: handleRealtimeEvent,
        onSyncRequired: handleRealtimeEvent,
    });

    const normalizedNeedle = filterText.trim().toLowerCase();
    const filteredItems = useMemo(
        () =>
            items.filter(
                (item) =>
                    matchesStreamFilter(item, streamFilter) &&
                    matchesConversationQuery(item, normalizedNeedle)
            ),
        [items, normalizedNeedle, streamFilter]
    );

    const handleFilterChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setFilterText(event.target.value);
    }, []);

    const handleSelectStreamFilter = useCallback(
        (next: StreamFilter) => {
            host.ui.haptic.selection();
            setStreamFilter(next);
        },
        [host]
    );

    const handleSwitchChat = useCallback(
        (targetChatId: number) => {
            if (targetChatId === chatId) return;
            host.ui.haptic.selection();
            hadActiveChatIdRef.current = null;
            setActiveRepliesState({ chatId: targetChatId, replies: EMPTY_ACTIVE_REPLIES });
            setStreamFilter('all');
            void navigate(`/c/${targetChatId}/conv`);
        },
        [chatId, host, navigate]
    );

    const handleRetry = useCallback(() => {
        void listQuery.refetch();
    }, [listQuery]);

    const handleLoadMore = useCallback(() => {
        void listQuery.fetchNextPage();
    }, [listQuery]);

    const detail = chatDetailQuery.data;
    const isOwner = meQuery.data?.isOwner === true;
    const availableChats = useMemo(() => meQuery.data?.chats ?? [], [meQuery.data]);

    const currentChatSummary = useMemo(
        () => availableChats.find((entry) => entry.chatId === chatId) ?? null,
        [availableChats, chatId]
    );

    const chatTitle =
        detail?.chat.title ??
        currentChatSummary?.title ??
        (detail?.chat.username !== null && detail?.chat.username !== undefined
            ? `@${detail.chat.username}`
            : `聊天 ${chatId ?? ''}`);

    const chatMetaText = useMemo(() => {
        const typeLabel = chatTypeLabelOf(detail?.chat.type ?? currentChatSummary?.type);
        const access = detail?.chat.access ?? currentChatSummary?.access;
        const parts = [typeLabel, access === 'observer' ? '观察者只读' : '成员'];
        if (detail?.settings.paused === true || currentChatSummary?.paused === true) {
            parts.push('已暂停');
        }
        if (detail?.settings.settingsLocked === true || currentChatSummary?.settingsLocked === true) {
            parts.push('设置已锁定');
        }
        return parts.join(' · ');
    }, [currentChatSummary, detail]);

    const enabledToolsCount = useMemo(
        () => (detail === undefined ? null : detail.tools.filter((entry) => entry.enabled).length),
        [detail]
    );

    if (chatId === null) {
        return <EmptyState title="无效的聊天地址" description="请从聊天列表进入。" />;
    }

    if (listQuery.isPending) {
        return (
            <div className={loadingRow}>
                <Spinner size="sm" label="加载会话列表" />
                <span>正在加载最近会话…</span>
            </div>
        );
    }

    if (listQuery.isError && items.length === 0) {
        return (
            <ErrorState
                title="无法加载会话列表"
                message={describeReadFailureMessage(listQuery.error)}
                onRetry={handleRetry}
                retrying={listQuery.isFetching}
            />
        );
    }

    return (
        <div className={pageStack}>
            {/* Direction-A Chat Identity Header */}
            <header className={mainChatHeader}>
                <div className={mainChatAvatar} aria-hidden="true">
                    {chatInitialOf(chatTitle)}
                </div>
                <div className={mainChatIdentity}>
                    <h2 className={mainChatTitle}>{chatTitle}</h2>
                    <p className={mainChatMeta}>{chatMetaText}</p>
                </div>
                <Link to="/" className={allChatsButton} aria-label="全部聊天" title="全部聊天">
                    <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1.8}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <path d="M4 6h16M4 12h16M4 18h10" />
                    </svg>
                </Link>
            </header>

            {/* Top Pill Chat Switcher (Main.dc.html) */}
            {availableChats.length > 1 ? (
                <div className={chatPillStrip} role="navigation" aria-label="快速切换聊天">
                    {availableChats.slice(0, 12).map((chat) => {
                        const active = chat.chatId === chatId;
                        const label =
                            chat.title ??
                            (chat.username !== null ? `@${chat.username}` : `聊天 ${chat.chatId}`);
                        return (
                            <button
                                key={chat.chatId}
                                type="button"
                                className={joinClassNames(chatPill, active && chatPillActive)}
                                aria-current={active ? 'page' : undefined}
                                onClick={() => handleSwitchChat(chat.chatId)}
                            >
                                <span>{label}</span>
                                {chat.access === 'observer' ? <span>· 观察</span> : null}
                            </button>
                        );
                    })}
                </div>
            ) : null}

            {/* Group Pipeline Compact Strip */}
            {detail !== undefined ? (
                <Link to={`/c/${chatId}/settings`} className={pipelineStrip}>
                    <span className={scopeTag}>群级</span>
                    <span className={pipelineModel}>{detail.effectiveModel}</span>
                    <span className={pipelineMeta}>
                        思考 {formatThinkingEffort(detail.settings.thinkingEffort)}
                        {enabledToolsCount !== null
                            ? ` · 工具 ${enabledToolsCount}/${detail.tools.length}`
                            : ''}
                    </span>
                    <span className={chevron} aria-hidden="true">
                        ›
                    </span>
                </Link>
            ) : null}

            {/* Live Generating Replies Banner (Owner-only emergency stop; read-only for members) */}
            <GeneratingBanner
                key={chatId}
                replies={activeReplies}
                isOwner={isOwner}
                onStopped={handleRealtimeEvent}
            />

            {/* Stream Section Header + Status Filter Chips */}
            <div className={streamHeaderRow}>
                <h3 className={streamSectionTitle}>对话树</h3>
                {hasGenerating ? <LiveModeBadge mode={activeRepliesLive.mode} /> : null}
                <div role="tablist" aria-label="按状态筛选对话树" style={{ display: 'flex', gap: '4px' }}>
                    {STREAM_FILTERS.map((entry) => {
                        const active = streamFilter === entry.id;
                        return (
                            <button
                                key={entry.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                className={joinClassNames(filterChip, active && filterChipActive)}
                                onClick={() => handleSelectStreamFilter(entry.id)}
                            >
                                {entry.label}
                            </button>
                        );
                    })}
                </div>
            </div>

            <div className={toolbar}>
                <div className={searchBox}>
                    <input
                        type="search"
                        className={textInput}
                        value={filterText}
                        placeholder="筛选已加载会话（发起人 / 摘要 / 模型 / #ID）"
                        aria-label="筛选会话"
                        onChange={handleFilterChange}
                    />
                </div>
                <Button
                    variant="secondary"
                    size="sm"
                    loading={listQuery.isRefetching}
                    onClick={handleRetry}
                >
                    刷新
                </Button>
            </div>

            {filteredItems.length === 0 ? (
                <EmptyState
                    title={items.length === 0 ? '最近 7 天还没有会话' : '没有匹配的会话'}
                    description={
                        items.length === 0
                            ? '在群里向 bot 提问后，会话会自动出现在这里。'
                            : '请尝试切换状态筛选、更换关键词或加载更多会话。'
                    }
                />
            ) : (
                <ul
                    className={joinClassNames(
                        convList,
                        listQuery.isRefetching && convListRefreshing
                    )}
                    aria-busy={listQuery.isRefetching}
                >
                    {filteredItems.map((item) => {
                        const metaParts = [
                            `#${item.rootId}`,
                            `${item.messageCount} 条`,
                            `${item.replyCount} 回复`,
                            item.lastModel,
                            formatDateTime(item.lastActivityAt),
                        ].filter((part): part is string => part !== null && part !== '');

                        return (
                            <li key={item.rootId} className={convListItem}>
                                <Link
                                    className={convRowLink}
                                    to={`/c/${chatId}/conv/${item.rootId}`}
                                >
                                    <span className={convRowTop}>
                                        <span className={convRowTitle}>{rootTitleTextOf(item.root)}</span>
                                        <span className={convRowBadges}>
                                            {item.hasError ? <Badge tone="danger">出错</Badge> : null}
                                            {item.generating ? (
                                                <Badge tone="warning" pulse>
                                                    生成中
                                                </Badge>
                                            ) : null}
                                            <span className={chevron} aria-hidden="true">
                                                ›
                                            </span>
                                        </span>
                                    </span>
                                    <span className={convRowMeta}>{metaParts.join(' · ')}</span>
                                </Link>
                            </li>
                        );
                    })}
                </ul>
            )}

            {listQuery.isFetchNextPageError ? (
                <ErrorState
                    title="加载更多失败"
                    message={describeReadFailureMessage(listQuery.error)}
                    onRetry={handleLoadMore}
                    retrying={listQuery.isFetchingNextPage}
                />
            ) : null}

            {listQuery.hasNextPage ? (
                <div className={loadMoreRow}>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={listQuery.isFetchingNextPage}
                        onClick={handleLoadMore}
                    >
                        加载更多
                    </Button>
                </div>
            ) : null}
        </div>
    );
};
