import { useCallback, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import type { ChatActiveReply, ConversationListItem, ConversationRoot } from '../../contracts';
import { usePanelApi } from '../../query';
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
    chevron,
    convList,
    convListItem,
    convListRefreshing,
    convRowBadges,
    convRowLink,
    convRowMeta,
    convRowTitle,
    convRowTop,
    loadMoreRow,
    loadingRow,
    pageStack,
    searchBox,
    textInput,
    toolbar,
} from './conversations.module.css';
import { GeneratingBanner } from './generating-banner';
import { useConversationRealtimeManager } from './use-conversation-realtime';

const ACTIVE_REPLIES_POLL_INTERVAL_MS = 3_000;
const ACTIVE_REPLIES_MAX_POLL_INTERVAL_MS = 15_000;
const initialBeforeCursor = (): string | null => null;

const rootTitleTextOf = (root: ConversationRoot): string => {
    if (root.kind === 'bot') return root.excerpt === '' ? 'bot 消息' : root.excerpt;
    if (root.redacted) return '用户消息';
    return `${root.author.name}：${root.excerpt === '' ? '（无正文）' : root.excerpt}`;
};

const matchesConversationQuery = (item: ConversationListItem, needle: string): boolean => {
    if (needle === '') return true;
    const parts: string[] = [rootTitleTextOf(item.root), String(item.rootId)];
    if (item.lastModel !== null) parts.push(item.lastModel);
    return parts.join(' ').toLowerCase().includes(needle);
};

export interface ConversationListPageProps {
    readonly chatId?: number;
    readonly realtimeManager?: RealtimeManager;
}

/** Route page for `/c/:chatId/conv` (and `/c/:chatId`): cursor-paginated conversation list with live generating banner. */
export const ConversationListPage = ({
    chatId: chatIdProp,
    realtimeManager,
}: ConversationListPageProps = {}) => {
    const params = useParams();
    const api = usePanelApi();
    const queryClient = useQueryClient();
    const manager = useConversationRealtimeManager(api, realtimeManager);

    const chatId = chatIdProp ?? parseChatIdParam(params['chatId']);
    const [filterText, setFilterText] = useState('');
    const [activeReplies, setActiveReplies] = useState<readonly ChatActiveReply[]>([]);
    const hadActiveRef = useRef(false);

    const listQueryKey = useMemo(
        () => (chatId === null ? (['panel', 'conversations', 'invalid'] as const) : conversationQueryKeys.list(chatId)),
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
            const response = await fetchChatActiveReplies(api, chatId, signal);
            setActiveReplies(response.active);
            if (response.active.length > 0) {
                hadActiveRef.current = true;
            } else if (hadActiveRef.current) {
                hadActiveRef.current = false;
                void queryClient.invalidateQueries({ queryKey: listQueryKey });
            }
        },
        [api, chatId, queryClient, listQueryKey]
    );

    const handleRealtimeEvent = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: listQueryKey });
    }, [queryClient, listQueryKey]);

    useLiveResource({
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
            normalizedNeedle === ''
                ? items
                : items.filter((item) => matchesConversationQuery(item, normalizedNeedle)),
        [items, normalizedNeedle]
    );

    const handleFilterChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setFilterText(event.target.value);
    }, []);

    const handleRetry = useCallback(() => {
        void listQuery.refetch();
    }, [listQuery]);

    const handleLoadMore = useCallback(() => {
        void listQuery.fetchNextPage();
    }, [listQuery]);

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
            <GeneratingBanner replies={activeReplies} />

            <div className={toolbar}>
                <div className={searchBox}>
                    <input
                        type="search"
                        className={textInput}
                        value={filterText}
                        placeholder="筛选已加载会话（发起人 / 摘要 / 模型）"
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
                            : '请尝试更换筛选关键词或加载更多会话。'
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
                            `${item.messageCount} 条消息`,
                            `${item.replyCount} 次回复`,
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
                                            {item.hasError ? <Badge tone="warning">⚠</Badge> : null}
                                            {item.generating ? (
                                                <Badge tone="accent" pulse>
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
