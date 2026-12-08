import { Suspense, lazy, useMemo, type ComponentType } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { detectHostKind } from '../host';
import { createV2QueryClient } from '../query';
import { ShellFrame } from '../ui';

const lazyNamed = <TModule,>(
    loader: () => Promise<TModule>,
    pick: (module: TModule) => ComponentType
) => lazy(async () => ({ default: pick(await loader()) }));

const HomePage = lazyNamed(() => import('../features/home'), (mod) => mod.HomePage);
const ChatConfigPage = lazyNamed(() => import('../features/chat-config'), (mod) => mod.ChatConfigPage);
const ConversationsPage = lazyNamed(() => import('../features/conversations'), (mod) => mod.ConversationsPage);
const TasksPage = lazyNamed(() => import('../features/tasks'), (mod) => mod.TasksPage);
const NotepadPage = lazyNamed(() => import('../features/notepad'), (mod) => mod.NotepadPage);
const SharesPage = lazyNamed(() => import('../features/shares'), (mod) => mod.SharesPage);
const HistoryPage = lazyNamed(() => import('../features/history'), (mod) => mod.HistoryPage);
const StudioPage = lazyNamed(() => import('../features/studio'), (mod) => mod.StudioPage);
const OpsPage = lazyNamed(() => import('../features/ops'), (mod) => mod.OpsPage);
const ToolsPage = lazyNamed(() => import('../features/tools'), (mod) => mod.ToolsPage);

const RouteFallback = () => (
    <ShellFrame title="k-on-bot 控制面板 v2" subtitle={detectHostKind()}>
        <p>正在加载…</p>
    </ShellFrame>
);

const withSuspense = (Component: ComponentType) => (
    <Suspense fallback={<RouteFallback />}>
        <Component />
    </Suspense>
);

const createShellRouter = () =>
    createBrowserRouter([
        { path: '/', element: withSuspense(HomePage) },
        { path: '/tools', element: withSuspense(ToolsPage) },
        { path: '/shares', element: withSuspense(SharesPage) },
        { path: '/ops/*', element: withSuspense(OpsPage) },
        { path: '/c/:chatId/settings/*', element: withSuspense(ChatConfigPage) },
        { path: '/c/:chatId/conv/*', element: withSuspense(ConversationsPage) },
        { path: '/c/:chatId/tasks', element: withSuspense(TasksPage) },
        { path: '/c/:chatId/notepad', element: withSuspense(NotepadPage) },
        { path: '/c/:chatId/history', element: withSuspense(HistoryPage) },
        { path: '/c/:chatId/studio', element: withSuspense(StudioPage) },
        { path: '*', element: withSuspense(HomePage) },
    ]);

/** Minimal v2 application shell bootstrap (full HostBridge/AppShell arrives in Batch 0C). */
export const V2ShellApp = () => {
    const queryClient = useMemo(() => createV2QueryClient(), []);
    const router = useMemo(() => createShellRouter(), []);

    return (
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>
    );
};
