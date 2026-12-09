import { useParams } from 'react-router';
import { match } from 'ts-pattern';
import { ChatAuditPage } from './chat-audit-page';
import { ChatSettingsPage } from './chat-settings-page';
import { ChatToolsPage } from './chat-tools-page';

/**
 * Dispatcher for `/c/:chatId/settings` and `/c/:chatId/settings/*` routes.
 * Individual page components (`ChatSettingsPage`, `ChatToolsPage`, `ChatAuditPage`, `ChatStatsPage`)
 * are also exported directly for explicit route registration.
 */
export const ChatConfigPage = () => {
    const params = useParams();
    const splat = (params['*'] ?? '').replace(/^\/+|\/+$/g, '');

    return match(splat)
        .with('tools', () => <ChatToolsPage />)
        .with('audit', () => <ChatAuditPage />)
        .otherwise(() => <ChatSettingsPage />);
};
