export { AppErrorBoundary, type AppErrorBoundaryProps } from './app-error-boundary';
export { AppShell, type AppShellProps } from './app-shell';
export { AppShellSidebar, type AppShellSidebarProps } from './app-shell-sidebar';
export { AppShellTabBar, type AppShellTabBarProps } from './app-shell-tabbar';
export { HostConfirmBridge } from './host-confirm-bridge';
export {
    buildLoginRedirectHref,
    buildV1EscapeHref,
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
    createV2BrowserRouter,
    createV2MemoryRouter,
    createV2RouteObjects,
    type V2RouterOptions,
} from './routes';
export { V2App, V2App as V2ShellApp, type V2AppProps, type V2Router } from './v2-app';
