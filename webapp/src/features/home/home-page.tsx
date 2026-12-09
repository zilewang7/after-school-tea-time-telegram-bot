import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import { describeReadError, isPanelApiError } from '../../api';
import type { ChatSummary, StartTarget } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, ScopeBadge, SectionHeader, Spinner } from '../../ui';
import {
    accessLabel,
    chatNameOf,
    chatTypeLabel,
    chatUsernameOf,
    filterAndSortChats,
    isAnomalyChat,
    readPinnedChatIds,
    writePinnedChatIds,
    type ChatListFilter,
} from './chat-helpers';
import {
    avatarAccent,
    avatarJb,
    avatarLive,
    avatarNeutral,
    avatarSuccess,
    badgeRow,
    chatAvatar,
    chatGrid,
    chatItem,
    chatItemHead,
    chatItemPinned,
    chatLink,
    chatLinkInner,
    chatTitle,
    chatTitleGroup,
    chatTitleRow,
    chatUsername,
    filterChip,
    filterChipActive,
    filterCount,
    filterRow,
    loadingBox,
    metaLine,
    metaMuted,
    noticeWarning,
    page,
    pinButton,
    pinButtonActive,
    searchInput,
    searchRow,
    toolbar,
} from './home.module.css';

const startNoticeOf = (startTarget: StartTarget | null): string | null =>
    match(startTarget)
        .with({ kind: 'chat', access: 'unavailable' }, () => '暂时无法确认你是否是该聊天的成员，请稍后再试')
        .with({ kind: 'chat', access: 'none' }, () => '你不是该聊天的成员')
        .otherwise(() => null);

const AVATAR_TONES = [avatarAccent, avatarJb, avatarSuccess, avatarLive] as const;

const avatarToneOf = (chat: ChatSummary): string => {
    if (chat.access === 'observer') return avatarNeutral;
    const index = Math.abs(chat.chatId) % AVATAR_TONES.length;
    return AVATAR_TONES[index] ?? avatarAccent;
};

const initialCharOf = (label: string): string => {
    const trimmed = label.trim();
    if (trimmed.length === 0) return '#';
    return Array.from(trimmed)[0]?.toUpperCase() ?? '#';
};

interface ChatCardRowProps {
    readonly chat: ChatSummary;
    readonly globalDefaultModel: string;
    readonly isOwner: boolean;
    readonly pinned: boolean;
    readonly onTogglePin: (chatId: number) => void;
}

const ChatCardRow = ({ chat, globalDefaultModel, isOwner, pinned, onTogglePin }: ChatCardRowProps) => {
    const followsGlobal = chat.modelSource === 'global';
    const modelText = `${chat.model ?? globalDefaultModel} · ${followsGlobal ? '跟随全局' : '本聊天设置'}`;
    const username = chatUsernameOf(chat);
    const title = chatNameOf(chat);
    const avatarInitial = initialCharOf(title);
    const avatarClass = avatarToneOf(chat);

    const handlePinClick = useCallback(() => {
        onTogglePin(chat.chatId);
    }, [chat.chatId, onTogglePin]);

    return (
        <li className={joinClassNames(chatItem, pinned && chatItemPinned)}>
            <div className={chatItemHead}>
                <div className={chatTitleRow}>
                    <span className={joinClassNames(chatAvatar, avatarClass)} aria-hidden="true">
                        {avatarInitial}
                    </span>
                    <div className={chatTitleGroup}>
                        <span className={chatTitle}>{title}</span>
                        {username !== null ? <span className={chatUsername}>{username}</span> : null}
                    </div>
                </div>
                <button
                    type="button"
                    aria-pressed={pinned}
                    aria-label={pinned ? `取消置顶 ${title}` : `置顶 ${title}`}
                    className={joinClassNames(pinButton, pinned && pinButtonActive)}
                    onClick={handlePinClick}
                >
                    {pinned ? '已置顶' : '置顶'}
                </button>
            </div>

            <Link to={`/c/${chat.chatId}`} className={joinClassNames(chatLink, chatLinkInner)}>
                <div className={badgeRow}>
                    <Badge tone="neutral">{chatTypeLabel(chat.type)}</Badge>
                    {pinned ? <Badge tone="accent">置顶</Badge> : null}
                    {isOwner ? (
                        <Badge tone={chat.access === 'member' ? 'neutral' : 'accent'}>
                            {accessLabel(chat.access)}
                        </Badge>
                    ) : null}
                    {chat.paused ? <Badge tone="warning">已暂停</Badge> : null}
                    {chat.settingsLocked ? <Badge tone="neutral">已锁定</Badge> : null}
                    {chat.openIssues > 0 ? (
                        <Badge tone="danger">
                            {isOwner ? `${chat.openIssues} 个未关闭 issue` : `${chat.openIssues} 条未处理反馈`}
                        </Badge>
                    ) : null}
                </div>
                <span className={metaLine}>{modelText}</span>
                <span className={metaMuted}>
                    最近活动 {formatRelativeTime(chat.lastActivityAt)}（{formatDateTime(chat.lastActivityAt)}）
                </span>
            </Link>
        </li>
    );
};

interface FilterOption {
    readonly id: ChatListFilter;
    readonly label: string;
    readonly count: number;
}

/** `/`: authenticated user's accessible chats with always-visible search, status filters, pinning, and anomaly badges. */
export const HomePage = () => {
    const host = useHost();
    const api = usePanelApi();
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState<ChatListFilter>('all');
    const [pinnedIds, setPinnedIds] = useState<readonly number[]>(() => readPinnedChatIds(host.storage));

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const handleQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setQuery(event.target.value);
    }, []);

    const handleClearQuery = useCallback(() => {
        setQuery('');
    }, []);

    const handleTogglePin = useCallback(
        (chatId: number) => {
            host.ui.haptic.selection();
            setPinnedIds((prev) => {
                const next = prev.includes(chatId) ? prev.filter((id) => id !== chatId) : [chatId, ...prev];
                writePinnedChatIds(host.storage, next);
                return next;
            });
        },
        [host]
    );

    const handleRetry = useCallback(() => {
        void meQuery.refetch();
    }, [meQuery]);

    const chats = useMemo(() => meQuery.data?.chats ?? [], [meQuery.data?.chats]);
    const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

    const filterOptions = useMemo<readonly FilterOption[]>(() => {
        let pinnedCount = 0;
        let anomalyCount = 0;
        let issueCount = 0;
        let pausedCount = 0;
        let lockedCount = 0;
        for (const chat of chats) {
            if (pinnedSet.has(chat.chatId)) pinnedCount += 1;
            if (isAnomalyChat(chat)) anomalyCount += 1;
            if (chat.openIssues > 0) issueCount += 1;
            if (chat.paused) pausedCount += 1;
            if (chat.settingsLocked) lockedCount += 1;
        }
        return [
            { id: 'all', label: '全部', count: chats.length },
            { id: 'pinned', label: '置顶', count: pinnedCount },
            { id: 'anomaly', label: '异常', count: anomalyCount },
            { id: 'issues', label: '有反馈', count: issueCount },
            { id: 'paused', label: '已暂停', count: pausedCount },
            { id: 'locked', label: '已锁定', count: lockedCount },
        ];
    }, [chats, pinnedSet]);

    const shownChats = useMemo(
        () => filterAndSortChats(chats, { query, filter, pinnedIds }),
        [chats, query, filter, pinnedIds]
    );

    const startNotice = useMemo(() => startNoticeOf(meQuery.data?.startTarget ?? null), [meQuery.data?.startTarget]);

    const handleResetFilters = useCallback(() => {
        setQuery('');
        setFilter('all');
    }, []);

    if (meQuery.isPending) {
        return (
            <div className={loadingBox}>
                <Spinner size="sm" label="正在加载聊天列表" />
                <span>正在加载聊天列表…</span>
            </div>
        );
    }

    if (meQuery.isError) {
        const message = isPanelApiError(meQuery.error) ? describeReadError(meQuery.error) : '加载聊天列表失败';
        return <ErrorState title="无法加载聊天列表" message={message} onRetry={handleRetry} />;
    }

    const me = meQuery.data;

    return (
        <div className={page} data-testid="home-chat-list">
            <SectionHeader
                title="聊天列表"
                subtitle={`共 ${chats.length} 个可访问聊天 · 全局默认模型 ${me.globalDefaultModel}`}
                action={<ScopeBadge scope={me.isOwner ? 'owner' : 'personal'} label={me.isOwner ? '机主视图' : '全部聊天'} />}
            />

            {startNotice !== null ? <p className={noticeWarning}>{startNotice}</p> : null}

            <Card padding="sm">
                <div className={toolbar}>
                    <div className={searchRow}>
                        <input
                            type="search"
                            className={searchInput}
                            value={query}
                            placeholder="搜索聊天：名称、@username 或 chatId"
                            autoCapitalize="off"
                            autoCorrect="off"
                            spellCheck={false}
                            aria-label="搜索聊天"
                            onChange={handleQueryChange}
                        />
                        {query !== '' ? (
                            <Button variant="ghost" size="sm" onClick={handleClearQuery}>
                                清空
                            </Button>
                        ) : null}
                    </div>

                    <div className={filterRow} role="group" aria-label="聊天状态筛选">
                        {filterOptions.map((option) => (
                            <button
                                key={option.id}
                                type="button"
                                aria-pressed={filter === option.id}
                                className={joinClassNames(filterChip, filter === option.id && filterChipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setFilter(option.id);
                                }}
                            >
                                <span>{option.label}</span>
                                <span className={filterCount}>{option.count}</span>
                            </button>
                        ))}
                    </div>
                </div>
            </Card>

            {chats.length === 0 ? (
                <Card>
                    <EmptyState
                        title="还没有可以查看的聊天"
                        description="在群聊或私聊里发送 /panel，即可从 Telegram 打开对应聊天面板。"
                    />
                </Card>
            ) : shownChats.length === 0 ? (
                <Card>
                    <EmptyState
                        title="没有匹配的聊天"
                        description="请调整搜索关键词或状态筛选条件。"
                        action={
                            <Button variant="secondary" size="sm" onClick={handleResetFilters}>
                                重置筛选
                            </Button>
                        }
                    />
                </Card>
            ) : (
                <ul className={chatGrid}>
                    {shownChats.map((chat) => (
                        <ChatCardRow
                            key={chat.chatId}
                            chat={chat}
                            globalDefaultModel={me.globalDefaultModel}
                            isOwner={me.isOwner}
                            pinned={pinnedSet.has(chat.chatId)}
                            onTogglePin={handleTogglePin}
                        />
                    ))}
                </ul>
            )}
        </div>
    );
};
