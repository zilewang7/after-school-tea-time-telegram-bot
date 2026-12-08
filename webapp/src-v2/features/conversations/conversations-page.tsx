import { useLocation, useParams } from 'react-router';
import type { RealtimeManager } from '../../realtime';
import { ConversationDetailPage } from './conversation-detail-page';
import { ConversationListPage } from './conversation-list-page';
import { ReplyDetailPage } from './reply-detail-page';

export interface ConversationsPageProps {
    readonly realtimeManager?: RealtimeManager;
}

/**
 * Route-aware conversations domain entry dispatching `/c/:chatId/conv`,
 * `/c/:chatId/conv/:rootId`, `/c/:chatId/conv/:rootId/workspace`, and
 * `/c/:chatId/replies/:firstMessageId` cleanly while individual pages are
 * also exported for direct route wiring.
 */
export const ConversationsPage = ({ realtimeManager }: ConversationsPageProps = {}) => {
    const params = useParams();
    const location = useLocation();
    if (params['firstMessageId'] !== undefined && params['firstMessageId'] !== '') {
        return <ReplyDetailPage realtimeManager={realtimeManager} />;
    }
    if (params['rootId'] !== undefined && params['rootId'] !== '') {
        const isWorkspaceRoute = /\/workspace\/?$/.test(location.pathname);
        return (
            <ConversationDetailPage
                initialSegment={isWorkspaceRoute ? 'workspace' : undefined}
                realtimeManager={realtimeManager}
            />
        );
    }
    return <ConversationListPage realtimeManager={realtimeManager} />;
};
