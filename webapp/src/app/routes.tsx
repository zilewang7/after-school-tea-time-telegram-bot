import { Suspense, lazy, type ComponentType } from 'react';
import {
    Navigate,
    createBrowserRouter,
    createMemoryRouter,
    useParams,
    type RouteObject,
} from 'react-router';
import { Spinner } from '../ui';
import { AppErrorBoundary } from './app-error-boundary';
import { AppShell } from './app-shell';
import { isChunkLoadError, tryRecoverChunkLoadError } from './chunk-recovery';
import type { NavMode } from './nav-model';
import { fallbackBox } from './routes.module.css';

export interface PanelRouterOptions {
    readonly navMode?: NavMode;
    readonly isOwner?: boolean;
    readonly initialSidebarCollapsed?: boolean;
}

const lazyNamed = <TModule,>(
    loader: () => Promise<TModule>,
    pick: (module: TModule) => ComponentType
) =>
    lazy(async () => {
        try {
            return { default: pick(await loader()) };
        } catch (error: unknown) {
            if (isChunkLoadError(error) && tryRecoverChunkLoadError()) {
                return await new Promise<never>(() => {});
            }
            throw error;
        }
    });

const loadHomeFeature = () => import('../features/home');
const loadIssuesFeature = () => import('../features/issues');
const loadChatConfigFeature = () => import('../features/chat-config');
const loadTasksFeature = () => import('../features/tasks');

const HomePage = lazyNamed(loadHomeFeature, (mod) => mod.HomePage);
const LoginPage = lazyNamed(loadHomeFeature, (mod) => mod.LoginPage);
const NoAccessPage = lazyNamed(loadHomeFeature, (mod) => mod.NoAccessPage);
const AccountPage = lazyNamed(loadHomeFeature, (mod) => mod.AccountPage);
const AccountSessionsPage = lazyNamed(loadHomeFeature, (mod) => mod.AccountSessionsPage);
const CatalogPage = lazyNamed(loadHomeFeature, (mod) => mod.CatalogPage);
const ChatHubPage = lazyNamed(loadHomeFeature, (mod) => mod.ChatHubPage);
const TemplatesPage = lazyNamed(() => import('../features/templates'), (mod) => mod.TemplatesPage);
const IssuesPage = lazyNamed(loadIssuesFeature, (mod) => mod.IssuesPage);
const ChatIssuesPage = lazyNamed(loadIssuesFeature, (mod) => mod.ChatIssuesPage);
const IssueNewPage = lazyNamed(loadIssuesFeature, (mod) => mod.IssueNewPage);
const IssueDetailPage = lazyNamed(loadIssuesFeature, (mod) => mod.IssueDetailPage);
const ChatConfigPage = lazyNamed(loadChatConfigFeature, (mod) => mod.ChatConfigPage);
const ChatStatsPage = lazyNamed(loadChatConfigFeature, (mod) => mod.ChatStatsPage);
const ConversationsPage = lazyNamed(() => import('../features/conversations'), (mod) => mod.ConversationsPage);
const TasksPage = lazyNamed(loadTasksFeature, (mod) => mod.TasksPage);
const OpsTasksPage = lazyNamed(loadTasksFeature, (mod) => mod.OpsTasksPage);
const NotepadPage = lazyNamed(() => import('../features/notepad'), (mod) => mod.NotepadPage);
const SharesPage = lazyNamed(() => import('../features/shares'), (mod) => mod.SharesPage);
const HistoryPage = lazyNamed(() => import('../features/history'), (mod) => mod.HistoryPage);
const StudioPage = lazyNamed(() => import('../features/studio'), (mod) => mod.StudioPage);
const OpsPage = lazyNamed(() => import('../features/ops'), (mod) => mod.OpsPage);
const ToolsPage = lazyNamed(() => import('../features/tools'), (mod) => mod.ToolsPage);

const RouteFallback = () => (
    <div className={fallbackBox}>
        <Spinner size="sm" label="正在加载页面" />
        <span>正在加载…</span>
    </div>
);

const renderLazyRoute = (Component: ComponentType) => (
    <AppErrorBoundary>
        <Suspense fallback={<RouteFallback />}>
            <Component />
        </Suspense>
    </AppErrorBoundary>
);

const LegacyChatAuditRedirect = () => {
    const { chatId } = useParams();
    if (chatId === undefined || chatId.length === 0) {
        return <Navigate to="/" replace />;
    }
    return <Navigate to={`/c/${chatId}/settings/audit`} replace />;
};

/** Builds the SPA route tree with lazy F3 features and redirects for older bookmarked paths. */
export const createPanelRouteObjects = (options: PanelRouterOptions = {}): RouteObject[] => {
    const { navMode = 'five-tab-hub', isOwner = true, initialSidebarCollapsed = false } = options;

    return [
        {
            element: (
                <AppShell
                    navMode={navMode}
                    isOwner={isOwner}
                    initialSidebarCollapsed={initialSidebarCollapsed}
                />
            ),
            children: [
                // --- Global & Public Routes ---
                { path: '/', element: renderLazyRoute(HomePage) },
                { path: '/templates', element: renderLazyRoute(TemplatesPage) },
                { path: '/issues', element: renderLazyRoute(IssuesPage) },
                { path: '/issues/new', element: renderLazyRoute(IssueNewPage) },
                { path: '/issues/:issueId', element: renderLazyRoute(IssueDetailPage) },
                { path: '/account', element: renderLazyRoute(AccountPage) },
                { path: '/account/sessions', element: renderLazyRoute(AccountSessionsPage) },
                { path: '/shares', element: renderLazyRoute(SharesPage) },
                { path: '/catalog', element: renderLazyRoute(CatalogPage) },
                { path: '/tools', element: renderLazyRoute(ToolsPage), handle: { auth: 'public' } },
                { path: '/login', element: renderLazyRoute(LoginPage), handle: { auth: 'public' } },
                { path: '/no-access', element: renderLazyRoute(NoAccessPage), handle: { auth: 'public' } },

                // --- Chat Domain Routes ---
                { path: '/c/:chatId', element: renderLazyRoute(ConversationsPage) },
                { path: '/c/:chatId/conv', element: renderLazyRoute(ConversationsPage) },
                { path: '/c/:chatId/conv/:rootId', element: renderLazyRoute(ConversationsPage) },
                { path: '/c/:chatId/conv/:rootId/workspace', element: renderLazyRoute(ConversationsPage) },
                { path: '/c/:chatId/replies/:firstMessageId', element: renderLazyRoute(ConversationsPage) },
                { path: '/c/:chatId/jailbreak', element: renderLazyRoute(ConversationsPage) },
                { path: '/c/:chatId/hub', element: renderLazyRoute(ChatHubPage) },
                { path: '/c/:chatId/stats', element: renderLazyRoute(ChatStatsPage) },
                { path: '/c/:chatId/issues', element: renderLazyRoute(ChatIssuesPage) },
                { path: '/c/:chatId/issues/new', element: renderLazyRoute(IssueNewPage) },
                { path: '/c/:chatId/settings', element: renderLazyRoute(ChatConfigPage) },
                { path: '/c/:chatId/settings/*', element: renderLazyRoute(ChatConfigPage) },
                { path: '/c/:chatId/tasks', element: renderLazyRoute(TasksPage) },
                { path: '/c/:chatId/notepad', element: renderLazyRoute(NotepadPage) },
                { path: '/c/:chatId/shares', element: renderLazyRoute(SharesPage) },
                { path: '/c/:chatId/history', element: renderLazyRoute(HistoryPage) },
                { path: '/c/:chatId/studio', element: renderLazyRoute(StudioPage) },

                // --- Ops Domain Routes ---
                { path: '/ops', element: <Navigate to="/ops/status" replace /> },
                { path: '/ops/status', element: renderLazyRoute(OpsPage) },
                { path: '/ops/catalog', element: renderLazyRoute(OpsPage) },
                { path: '/ops/stats', element: renderLazyRoute(OpsPage) },
                { path: '/ops/audit', element: renderLazyRoute(OpsPage) },
                { path: '/ops/settings', element: renderLazyRoute(OpsPage) },
                { path: '/ops/settings/audit', element: renderLazyRoute(OpsPage) },
                { path: '/ops/settings/model-catalog', element: renderLazyRoute(OpsPage) },
                { path: '/ops/settings/*', element: renderLazyRoute(OpsPage) },
                { path: '/ops/issues', element: renderLazyRoute(OpsPage) },
                { path: '/ops/issues/:issueId', element: renderLazyRoute(OpsPage) },
                { path: '/ops/shares', element: renderLazyRoute(SharesPage) },
                { path: '/ops/tasks', element: renderLazyRoute(OpsTasksPage) },
                { path: '/ops/*', element: renderLazyRoute(OpsPage) },

                // --- Backward-Compat Redirects (Part 1 §3.2) ---
                { path: '/status', element: <Navigate to="/ops/status" replace /> },
                { path: '/stats', element: <Navigate to="/ops/stats" replace /> },
                { path: '/settings', element: <Navigate to="/ops/settings" replace /> },
                { path: '/global', element: <Navigate to="/ops/settings" replace /> },
                { path: '/settings/audit', element: <Navigate to="/ops/settings/audit" replace /> },
                { path: '/audit', element: <Navigate to="/ops/settings/audit" replace /> },
                {
                    path: '/settings/model-catalog',
                    element: <Navigate to="/ops/settings/model-catalog" replace />,
                },
                { path: '/c/:chatId/audit', element: <LegacyChatAuditRedirect /> },

                // --- Catch-all ---
                { path: '*', element: renderLazyRoute(HomePage) },
            ],
        },
    ];
};

export const createPanelBrowserRouter = (options: PanelRouterOptions = {}) =>
    createBrowserRouter(createPanelRouteObjects(options));

export const createPanelMemoryRouter = (
    initialEntries: readonly string[],
    options: PanelRouterOptions = {}
) =>
    createMemoryRouter(createPanelRouteObjects(options), {
        initialEntries: [...initialEntries],
    });
