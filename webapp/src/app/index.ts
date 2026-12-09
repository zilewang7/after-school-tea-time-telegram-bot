export { AppErrorBoundary, type AppErrorBoundaryProps } from './app-error-boundary';
export { AppShell, type AppShellProps } from './app-shell';
export { AppShellSidebar, type AppShellSidebarProps } from './app-shell-sidebar';
export { AppShellTabBar, type AppShellTabBarProps } from './app-shell-tabbar';
export { HostConfirmBridge } from './host-confirm-bridge';
export {
    buildLoginRedirectHref,
    extractChatId,
    getDesktopSidebarGroups,
    getMobileTabItems,
    isNavItemActive,
    resolveLogicalBackTarget,
    resolveNavDomain,
    resolveRouteAuthMode,
    resolveRouteTitle,
    resolveStartTargetRoute,
    shouldShowMobileTabBar,
    type NavDomain,
    type NavItem,
    type NavMode,
    type RouteAuthMode,
    type SidebarGroup,
} from './nav-model';
export {
    createPanelBrowserRouter,
    createPanelMemoryRouter,
    createPanelRouteObjects,
    type PanelRouterOptions,
} from './routes';
export { PanelApp, type PanelAppProps, type PanelRouter } from './panel-app';
export {
    CHUNK_RELOAD_COOLDOWN_MS,
    CHUNK_RELOAD_STORAGE_KEY,
    installChunkPreloadErrorRecovery,
    isChunkLoadError,
    reloadPageForChunkRecovery,
    tryRecoverChunkLoadError,
    type ChunkRecoveryOptions,
} from './chunk-recovery';
