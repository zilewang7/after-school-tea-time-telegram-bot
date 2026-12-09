import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { panelQueryKeys, usePanelApi } from '../../query';
import type { RealtimeManager } from '../../realtime';
import { joinClassNames } from '../../shared';
import { EmptyState } from '../../ui';
import { parseChatIdParam, parsePositiveIntParam } from './conversation-format';
import {
    breadcrumbLink,
    headerTitleGroup,
    inlineRow,
    monoText,
    pageStack,
    pageSubtitle,
    pageTitle,
    scopeTag,
    scopeTagReply,
    topHeader,
} from './conversations.module.css';
import { ReplyDetailContent } from './reply-detail-content';

export interface ReplyDetailPageProps {
    readonly chatId?: number;
    readonly firstMessageId?: number;
    readonly focusWidget?: boolean;
    readonly realtimeManager?: RealtimeManager;
}

/** Standalone route page for `/c/:chatId/replies/:firstMessageId` matching `Reply.dc.html`. */
export const ReplyDetailPage = ({
    chatId: chatIdProp,
    firstMessageId: firstMessageIdProp,
    focusWidget: focusWidgetProp,
    realtimeManager,
}: ReplyDetailPageProps = {}) => {
    const params = useParams();
    const [searchParams] = useSearchParams();
    const api = usePanelApi();

    const chatId = chatIdProp ?? parseChatIdParam(params['chatId']);
    const firstMessageId = firstMessageIdProp ?? parsePositiveIntParam(params['firstMessageId']);
    const focusWidget = focusWidgetProp ?? searchParams.get('focus') === 'widget';

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const isOwner = meQuery.data?.isOwner ?? false;
    const matchedChat = useMemo(
        () => (chatId === null ? undefined : meQuery.data?.chats.find((chat) => chat.chatId === chatId)),
        [meQuery.data, chatId]
    );
    const member = matchedChat?.access === 'member';
    const chatName = useMemo(() => {
        if (chatId === null) return '';
        return (
            matchedChat?.title ??
            (matchedChat?.username !== null && matchedChat?.username !== undefined
                ? `@${matchedChat.username}`
                : `聊天 ${chatId}`)
        );
    }, [matchedChat, chatId]);

    if (chatId === null || firstMessageId === null) {
        return <EmptyState title="无效的回复地址" description="请返回会话列表重新选择。" />;
    }

    return (
        <div className={pageStack}>
            <header className={topHeader}>
                <div className={headerTitleGroup}>
                    <Link to={`/c/${chatId}/conv`} className={breadcrumbLink}>
                        {chatName} › 回复 <span className={monoText}>#{firstMessageId}</span>
                    </Link>
                    <div className={inlineRow}>
                        <h2 className={pageTitle}>回复详情</h2>
                        <span className={joinClassNames(scopeTag, scopeTagReply)}>回复级</span>
                    </div>
                    <p className={joinClassNames(pageSubtitle, monoText)}>
                        firstMessageId #{firstMessageId}
                    </p>
                </div>
            </header>

            <ReplyDetailContent
                key={`${chatId}:${firstMessageId}`}
                chatId={chatId}
                firstMessageId={firstMessageId}
                chatName={chatName}
                isOwner={isOwner}
                member={member}
                focusWidget={focusWidget}
                showParentConversationLink
                realtimeManager={realtimeManager}
            />
        </div>
    );
};
