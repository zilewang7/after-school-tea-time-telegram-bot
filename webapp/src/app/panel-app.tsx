import { useEffect, useMemo } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { RouterProvider } from 'react-router';
import { createPanelApiClient, type PanelApiClient } from '../api';
import { HostProvider, useHost, type HostBridge } from '../host';
import { PanelQueryProvider, createPanelQueryClient } from '../query';
import type { RealtimeManager } from '../realtime';
import { AppErrorBoundary } from './app-error-boundary';
import { HostConfirmBridge } from './host-confirm-bridge';
import type { NavMode } from './nav-model';
import { createPanelBrowserRouter, createPanelMemoryRouter } from './routes';

export type PanelRouter = ReturnType<typeof createPanelBrowserRouter>;

export interface PanelAppProps {
    readonly bridge?: HostBridge;
    readonly api?: PanelApiClient;
    readonly queryClient?: QueryClient;
    /** Shared realtime transport override (tests); PanelQueryProvider creates one otherwise. */
    readonly realtimeManager?: RealtimeManager;
    readonly navMode?: NavMode;
    readonly isOwner?: boolean;
    readonly initialSidebarCollapsed?: boolean;
    readonly router?: PanelRouter;
    /** When provided (e.g. offline tests), uses an in-memory router instead of browser history. */
    readonly initialEntries?: readonly string[];
    readonly autoStartThemeSync?: boolean;
    readonly autoReady?: boolean;
}

interface PanelAppRuntimeProps {
    readonly api?: PanelApiClient;
    readonly queryClient?: QueryClient;
    readonly realtimeManager?: RealtimeManager;
    readonly navMode: NavMode;
    readonly isOwner: boolean;
    readonly initialSidebarCollapsed: boolean;
    readonly router?: PanelRouter;
    readonly initialEntries?: readonly string[];
}

const PanelAppRuntime = ({
    api,
    queryClient,
    realtimeManager,
    navMode,
    isOwner,
    initialSidebarCollapsed,
    router,
    initialEntries,
}: PanelAppRuntimeProps) => {
    const host = useHost();

    const resolvedApi = useMemo(
        () => api ?? createPanelApiClient({ getInitData: () => host.auth.getInitData() }),
        [api, host]
    );
    const resolvedQueryClient = useMemo(
        () => queryClient ?? createPanelQueryClient(),
        [queryClient]
    );

    // Release TanStack Query GC timers when PanelApp owns the QueryClient lifecycle
    useEffect(() => {
        if (queryClient !== undefined) return undefined;
        return () => {
            resolvedQueryClient.clear();
        };
    }, [queryClient, resolvedQueryClient]);
    const resolvedRouter = useMemo(() => {
        if (router !== undefined) return router;
        const routerOptions = { navMode, isOwner, initialSidebarCollapsed };
        if (initialEntries !== undefined) {
            return createPanelMemoryRouter(initialEntries, routerOptions);
        }
        return createPanelBrowserRouter(routerOptions);
    }, [initialEntries, initialSidebarCollapsed, isOwner, navMode, router]);

    return (
        <PanelQueryProvider
            queryClient={resolvedQueryClient}
            api={resolvedApi}
            realtimeManager={realtimeManager}
        >
            <HostConfirmBridge />
            <RouterProvider router={resolvedRouter} />
        </PanelQueryProvider>
    );
};

/**
 * Root Mini App entry integrating ErrorBoundary, HostProvider, PanelQueryProvider,
 * HostConfirmBridge (<ConfirmDialog>), and React Router 8 Dual-Shell AppShell.
 */
export const PanelApp = ({
    bridge,
    api,
    queryClient,
    realtimeManager,
    navMode = 'five-tab-hub',
    isOwner = true,
    initialSidebarCollapsed = false,
    router,
    initialEntries,
    autoStartThemeSync = true,
    autoReady = true,
}: PanelAppProps) => (
    <AppErrorBoundary>
        <HostProvider
            bridge={bridge}
            autoStartThemeSync={autoStartThemeSync}
            autoReady={autoReady}
        >
            <PanelAppRuntime
                api={api}
                queryClient={queryClient}
                realtimeManager={realtimeManager}
                navMode={navMode}
                isOwner={isOwner}
                initialSidebarCollapsed={initialSidebarCollapsed}
                router={router}
                initialEntries={initialEntries}
            />
        </HostProvider>
    </AppErrorBoundary>
);
