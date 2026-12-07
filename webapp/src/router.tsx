import { createBrowserRouter, Navigate } from 'react-router';
import { AppShell } from './components/app-shell';
import { ChatIndexRedirect, LegacyChatAuditRedirect } from './layers/chat-redirects';
import { ChatScopeRoute } from './layers/chat-scope';
import { ChatTabsLayout } from './layers/chat-tabs-layout';
import { HomeLayer } from './layers/home-layer';
import { OpsIndexRedirect, OpsLayer, OpsOwnerGuard } from './layers/ops-layer';
import type { LaunchState } from './launch';
import { NoAccessPage } from './pages/no-access-page';
import { NotFoundPage } from './pages/not-found-page';
import {
    OPS_AUDIT_PATH,
    OPS_MODEL_CATALOG_PATH,
    OPS_SETTINGS_PATH,
    OPS_STATS_PATH,
    OPS_STATUS_PATH,
} from './routing/paths';
import { CHAT_TABS } from './tabs/chat-tabs';
import { HOME_TABS } from './tabs/home-tabs';
import { OPS_TABS } from './tabs/ops-tabs';
import { lazyPage } from './tabs/lazy-page';
import { tabRoutesOf } from './tabs/tab-routes';

const GlobalAuditRoute = lazyPage(() => import('./pages/audit/audit-routes'), 'GlobalAuditRoute');
const ChatAuditRoute = lazyPage(() => import('./pages/audit/audit-routes'), 'ChatAuditRoute');
const ChatToolsPage = lazyPage(() => import('./pages/chat-tools/chat-tools-page'), 'ChatToolsPage');
const ChatTasksPage = lazyPage(() => import('./pages/chat-tasks/chat-tasks-page'), 'ChatTasksPage');
const ModelCatalogPage = lazyPage(() => import('./pages/model-catalog/model-catalog-page'), 'ModelCatalogPage');

/**
 * History routing only: Telegram puts #tgWebAppData in the URL hash, so hash routing would clobber it.
 * The bot serves index.html for these paths, which also makes Telegram's "reload page" work.
 *
 * Three tab layers: home ("/"), owner ops cockpit ("/ops"), and chat ("/c/:chatId").
 * Tab routes are derived from the registries (tabs/{home,ops,chat}-tabs.ts); drill-down pages
 * (full screen, no tab bar) are listed here.
 */
export const createAppRouter = (launch: LaunchState) =>
    createBrowserRouter([
        {
            path: '/',
            element: <AppShell launch={launch} />,
            children: [
                { element: <HomeLayer />, children: tabRoutesOf(HOME_TABS) },
                // Owner ops cockpit ("/ops/*")
                {
                    path: 'ops',
                    children: [
                        {
                            element: <OpsLayer />,
                            children: [{ index: true, element: <OpsIndexRedirect /> }, ...tabRoutesOf(OPS_TABS)],
                        },
                        {
                            path: 'settings/audit',
                            element: (
                                <OpsOwnerGuard>
                                    <GlobalAuditRoute />
                                </OpsOwnerGuard>
                            ),
                        },
                        {
                            path: 'settings/model-catalog',
                            element: (
                                <OpsOwnerGuard>
                                    <ModelCatalogPage />
                                </OpsOwnerGuard>
                            ),
                        },
                        { path: '*', element: <NotFoundPage /> },
                    ],
                },
                // Legacy owner top-level URLs -> /ops/* (preserving old bookmarks & lastRoute)
                { path: 'status', element: <Navigate replace to={OPS_STATUS_PATH} /> },
                { path: 'stats', element: <Navigate replace to={OPS_STATS_PATH} /> },
                { path: 'settings', element: <Navigate replace to={OPS_SETTINGS_PATH} /> },
                { path: 'settings/audit', element: <Navigate replace to={OPS_AUDIT_PATH} /> },
                { path: 'settings/model-catalog', element: <Navigate replace to={OPS_MODEL_CATALOG_PATH} /> },
                { path: 'global', element: <Navigate replace to={OPS_SETTINGS_PATH} /> },
                { path: 'audit', element: <Navigate replace to={OPS_AUDIT_PATH} /> },
                // Home drill-downs
                {
                    path: 'issues/:issueId',
                    Component: lazyPage(() => import('./pages/issues/issue-detail/issue-detail-route'), 'IssueDetailRoute'),
                },
                // The home issue list has no chat scope, so filing starts with a chat picker
                {
                    path: 'issues/new',
                    Component: lazyPage(
                        () => import('./pages/issues/issue-new/issue-new-chat-picker-page'),
                        'IssueNewChatPickerPage'
                    ),
                },
                // A startapp reply link the requester cannot open
                { path: 'no-access', element: <NoAccessPage /> },
                {
                    path: 'c/:chatId',
                    element: <ChatScopeRoute />,
                    children: [
                        {
                            element: <ChatTabsLayout />,
                            children: [{ index: true, element: <ChatIndexRedirect /> }, ...tabRoutesOf(CHAT_TABS)],
                        },
                        // Chat drill-downs
                        { path: 'settings/tools', element: <ChatToolsPage /> },
                        { path: 'settings/audit', element: <ChatAuditRoute /> },
                        { path: 'tasks', element: <ChatTasksPage /> },
                        {
                            path: 'notepad',
                            Component: lazyPage(
                                () => import('./pages/notepad/notepad-page'),
                                'ChatNotepadPage'
                            ),
                        },
                        {
                            path: 'conv/:rootId',
                            Component: lazyPage(
                                () => import('./pages/conversations/conversation-detail/conversation-detail-route'),
                                'ConversationDetailRoute'
                            ),
                        },
                        {
                            path: 'replies/:firstMessageId',
                            Component: lazyPage(
                                () => import('./pages/conversations/reply-detail/reply-detail-route'),
                                'ReplyDetailRoute'
                            ),
                        },
                        {
                            path: 'issues/new',
                            Component: lazyPage(() => import('./pages/issues/issue-new/issue-new-page'), 'IssueNewPage'),
                        },
                        // Phase 1 URL, possibly still in lastRoute
                        { path: 'audit', element: <LegacyChatAuditRedirect /> },
                        { path: '*', element: <NotFoundPage /> },
                    ],
                },
                { path: '*', element: <NotFoundPage /> },
            ],
        },
    ]);

export type AppRouter = ReturnType<typeof createAppRouter>;
