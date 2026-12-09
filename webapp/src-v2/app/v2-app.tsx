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
import { createV2BrowserRouter, createV2MemoryRouter } from './routes';

export type V2Router = ReturnType<typeof createV2BrowserRouter>;

export interface V2AppProps {
    readonly bridge?: HostBridge;
    readonly api?: PanelApiClient;
    readonly queryClient?: QueryClient;
    /** Shared realtime transport override (tests); PanelQueryProvider creates one otherwise. */
    readonly realtimeManager?: RealtimeManager;
    readonly navMode?: NavMode;
    readonly isOwner?: boolean;
    readonly initialSidebarCollapsed?: boolean;
    readonly router?: V2Router;
    /** When provided (e.g. offline tests), uses an in-memory router instead of browser history. */
    readonly initialEntries?: readonly string[];
    readonly autoStartThemeSync?: boolean;
    readonly autoReady?: boolean;
}

interface V2AppRuntimeProps {
    readonly api?: PanelApiClient;
    readonly queryClient?: QueryClient;
    readonly realtimeManager?: RealtimeManager;
    readonly navMode: NavMode;
    readonly isOwner: boolean;
    readonly initialSidebarCollapsed: boolean;
    readonly router?: V2Router;
    readonly initialEntries?: readonly string[];
}

const V2AppRuntime = ({
    api,
    queryClient,
    realtimeManager,
    navMode,
    isOwner,
    initialSidebarCollapsed,
    router,
    initialEntries,
}: V2AppRuntimeProps) => {
    const host = useHost();

    const resolvedApi = useMemo(
        () => api ?? createPanelApiClient({ getInitData: () => host.auth.getInitData() }),
        [api, host]
    );
    const resolvedQueryClient = useMemo(
        () => queryClient ?? createPanelQueryClient(),
        [queryClient]
    );

    // Release TanStack Query GC timers when V2App owns the QueryClient lifecycle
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
            return createV2MemoryRouter(initialEntries, routerOptions);
        }
        return createV2BrowserRouter(routerOptions);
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
 * Root v2 Mini App entry integrating ErrorBoundary, HostProvider, PanelQueryProvider,
 * HostConfirmBridge (<ConfirmDialog>), and React Router 8 Dual-Shell AppShell.
 */
export const V2App = ({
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
}: V2AppProps) => (
    <AppErrorBoundary>
        <HostProvider
            bridge={bridge}
            autoStartThemeSync={autoStartThemeSync}
            autoReady={autoReady}
        >
            <V2AppRuntime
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
