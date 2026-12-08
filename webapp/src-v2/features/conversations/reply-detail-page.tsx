import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router';
import { panelQueryKeys, usePanelApi } from '../../query';
import type { RealtimeManager } from '../../realtime';
import { EmptyState } from '../../ui';
import { parseChatIdParam, parsePositiveIntParam } from './conversation-format';
import { headerTitleGroup, pageStack, pageSubtitle, pageTitle, topHeader } from './conversations.module.css';
import { ReplyDetailContent } from './reply-detail-content';

export interface ReplyDetailPageProps {
    readonly chatId?: number;
    readonly firstMessageId?: number;
    readonly focusWidget?: boolean;
    readonly realtimeManager?: RealtimeManager;
}

/** Standalone route page for `/c/:chatId/replies/:firstMessageId`. */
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
    const chatName = useMemo(() => {
        if (chatId === null) return '';
        const matched = meQuery.data?.chats.find((chat) => chat.chatId === chatId);
        return matched?.title ?? (matched?.username !== null && matched?.username !== undefined ? `@${matched.username}` : `聊天 ${chatId}`);
    }, [meQuery.data, chatId]);

    if (chatId === null || firstMessageId === null) {
        return <EmptyState title="无效的回复地址" description="请返回会话列表重新选择。" />;
    }

    return (
        <div className={pageStack}>
            <header className={topHeader}>
                <div className={headerTitleGroup}>
                    <h2 className={pageTitle}>回复 · #{firstMessageId}</h2>
                    <p className={pageSubtitle}>{chatName}</p>
                </div>
            </header>

            <ReplyDetailContent
                key={`${chatId}:${firstMessageId}`}
                chatId={chatId}
                firstMessageId={firstMessageId}
                chatName={chatName}
                isOwner={isOwner}
                focusWidget={focusWidget}
                showParentConversationLink
                realtimeManager={realtimeManager}
            />
        </div>
    );
};
