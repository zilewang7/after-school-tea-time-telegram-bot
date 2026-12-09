import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { match } from 'ts-pattern';
import { isPanelApiError } from '../api';
import {
    useHost,
    useHostBackButton,
    useHostSettingsButton,
    useHostTheme,
    type ThemePreference,
} from '../host';
import { panelQueryKeys, usePanelApi } from '../query';
import { joinClassNames } from '../shared';
import { AppShellSidebar } from './app-shell-sidebar';
import { AppShellTabBar } from './app-shell-tabbar';
import {
    drawerToggleButton,
    escapeLink,
    header,
    headerActions,
    headerButton,
    headerLeading,
    headerLoginLink,
    headerOpsPill,
    headerTitle,
    main,
    mainWithTabBar,
    shell,
    shellWithTabBar,
    workspace,
} from './app-shell.module.css';
import {
    buildLoginRedirectHref,
    buildV1EscapeHref,
    extractChatId,
    getDesktopSidebarGroups,
    getMobileTabItems,
    resolveLogicalBackTarget,
    resolveNavDomain,
    resolveRouteAuthMode,
    resolveRouteTitle,
    resolveStartTargetRoute,
    shouldShowMobileTabBar,
    type NavMode,
} from './nav-model';

export interface AppShellProps {
    /** Navigation mode for Chat mobile bottom bar: Decision 5A ('five-tab-hub', default) or 5B ('four-tab'). */
    readonly navMode?: NavMode;
    /** Controls whether the Owner Ops section is displayed in desktop navigation. */
    readonly isOwner?: boolean;
    readonly initialSidebarCollapsed?: boolean;
    readonly children?: ReactNode;
}

const nextThemePreference = (current: ThemePreference): ThemePreference =>
    match(current)
        .with('system', (): ThemePreference => 'light')
        .with('light', (): ThemePreference => 'dark')
        .with('dark', (): ThemePreference => 'system')
        .exhaustive();

const themePreferenceLabel = (preference: ThemePreference): string =>
    match(preference)
        .with('system', () => '主题：自动')
        .with('light', () => '主题：浅色')
        .with('dark', () => '主题：深色')
        .exhaustive();

/**
 * Dual-Shell Single-Route responsive AppShell (Direction-A):
 * - Mobile (<768px): floating thumb-bar pill dock (Global 4 / Chat 5-or-4 / Ops 4), hidden on drill-down pages
 * - Tablet (768px-1023px): slide-over navigation drawer
 * - Desktop (>=1024px): collapsible grouped left sidebar + top header + wide workbench workspace
 * - Integrates host.navigation BackButton, host.theme toggle (when canOverride), and `?ui=v1` escape hatch.
 */
export const AppShell = ({
    navMode = 'five-tab-hub',
    isOwner = true,
    initialSidebarCollapsed = false,
    children,
}: AppShellProps) => {
    const host = useHost();
    const api = usePanelApi();
    const theme = useHostTheme();
    const backButton = useHostBackButton();
    const settingsButton = useHostSettingsButton();
    const location = useLocation();
    const navigate = useNavigate();

    const [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const appliedStartTargetRef = useRef(false);

    const pathname = location.pathname;
    const authMode = useMemo(() => resolveRouteAuthMode(pathname), [pathname]);

    // Passive /api/me probe: never blocks /tools, redirects to /login?next= on HTTP 401 for protected routes
    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
        enabled: authMode !== 'auth-entry',
        retry: false,
    });

    const isUnauthorized =
        meQuery.isError && isPanelApiError(meQuery.error) && meQuery.error.isUnauthorized();
    const isPublicGuest = authMode === 'public' && isUnauthorized;
    const effectiveIsOwner = meQuery.data?.isOwner ?? isOwner;

    const domain = useMemo(
        () => (isPublicGuest ? 'public' : resolveNavDomain(pathname)),
        [isPublicGuest, pathname]
    );
    const chatId = useMemo(() => extractChatId(pathname), [pathname]);
    const activeChatTitle = useMemo(() => {
        if (chatId === null || meQuery.data === undefined) return null;
        const found = meQuery.data.chats.find((chat) => String(chat.chatId) === chatId);
        return found?.title ?? null;
    }, [chatId, meQuery.data]);
    const logicalBackTarget = useMemo(() => resolveLogicalBackTarget(pathname), [pathname]);
    const routeTitle = useMemo(() => resolveRouteTitle(pathname), [pathname]);
    const v1EscapeHref = useMemo(() => buildV1EscapeHref(pathname, location.search), [pathname, location.search]);
    const loginHref = useMemo(
        () => buildLoginRedirectHref(pathname, location.search),
        [pathname, location.search]
    );

    const showTabBar = useMemo(
        () => !isPublicGuest && shouldShowMobileTabBar(pathname, navMode),
        [isPublicGuest, pathname, navMode]
    );
    const mobileTabs = useMemo(
        () => (showTabBar ? getMobileTabItems(domain, chatId, navMode) : []),
        [chatId, domain, navMode, showTabBar]
    );
    const sidebarGroups = useMemo(
        () => getDesktopSidebarGroups(chatId, effectiveIsOwner),
        [chatId, effectiveIsOwner]
    );

    // Redirect unauthenticated browser users from protected routes to /login?next=...
    useEffect(() => {
        if (authMode !== 'authenticated' || !isUnauthorized) return;
        void navigate(loginHref, { replace: true });
    }, [authMode, isUnauthorized, loginHref, navigate]);

    // Honor server-resolved `startapp` deep-link target (e.g. startapp=sessions -> /account/sessions) once on `/`
    useEffect(() => {
        if (appliedStartTargetRef.current || pathname !== '/') return;
        const targetRoute = resolveStartTargetRoute(meQuery.data?.startTarget ?? null);
        if (targetRoute === null || targetRoute === '/') return;
        appliedStartTargetRef.current = true;
        void navigate(targetRoute, { replace: true });
    }, [meQuery.data?.startTarget, navigate, pathname]);

    // Wire route-level logical back handler into HostBridge.navigation
    useEffect(() => {
        if (logicalBackTarget === null) {
            host.navigation.setRouteBackHandler(null);
            return undefined;
        }
        host.navigation.setRouteBackHandler(() => {
            void navigate(logicalBackTarget);
        });
        return () => {
            host.navigation.setRouteBackHandler(null);
        };
    }, [host, logicalBackTarget, navigate]);

    // Sync Telegram bottom bar chrome color (>= 7.10) with canvas/floating dock backdrop
    useEffect(() => {
        host.theme.setBottomBarColor(mobileTabs.length > 0 ? 'secondary_bg_color' : 'bg_color');
    }, [host, mobileTabs.length]);

    // Wire site-wide Telegram SettingsButton (>= 7.0) outside /ops/* (OpsOwnerGuard owns /ops/*)
    const shellSettingsTarget = useMemo((): string | null => {
        if (domain === 'ops' || domain === 'public') return null;
        if (domain === 'chat' && chatId !== null) {
            return pathname.startsWith(`/c/${chatId}/settings`) ? null : `/c/${chatId}/settings`;
        }
        return pathname === '/account' || pathname.startsWith('/account/') ? null : '/account';
    }, [chatId, domain, pathname]);

    useEffect(() => {
        if (domain === 'ops') return undefined;
        if (shellSettingsTarget === null) {
            host.navigation.setSettingsButton(null);
            return undefined;
        }
        host.navigation.setSettingsButton({
            visible: true,
            onClick: () => {
                void navigate(shellSettingsTarget);
            },
        });
        return () => {
            host.navigation.setSettingsButton(null);
        };
    }, [domain, host, navigate, shellSettingsTarget]);

    const handleToggleSidebarCollapsed = useCallback(() => {
        setSidebarCollapsed((prev) => !prev);
    }, []);

    const handleToggleDrawer = useCallback(() => {
        setDrawerOpen((prev) => !prev);
    }, []);

    const handleCloseDrawer = useCallback(() => {
        setDrawerOpen(false);
    }, []);

    const handleCycleTheme = useCallback(() => {
        host.theme.setPreference(nextThemePreference(theme.preference));
    }, [host, theme.preference]);

    const handleBackClick = useCallback(() => {
        backButton.trigger();
    }, [backButton]);

    const handleSettingsClick = useCallback(() => {
        settingsButton.trigger();
    }, [settingsButton]);

    // Browser mirrors Telegram's ⋯ → 设置 in the header; TG < 7.0 relies on in-page settings tabs
    const showHeaderSettings = settingsButton.visible && !settingsButton.native && host.env.kind === 'browser';

    const hasMobileTabBar = mobileTabs.length > 0;
    const shellClassName = useMemo(
        () => joinClassNames(shell, hasMobileTabBar && shellWithTabBar),
        [hasMobileTabBar]
    );
    const mainClassName = useMemo(
        () => joinClassNames(main, hasMobileTabBar && mainWithTabBar),
        [hasMobileTabBar]
    );
    const drawerButtonClassName = useMemo(
        () => joinClassNames(headerButton, drawerToggleButton),
        []
    );
    const showHeaderOpsPill = effectiveIsOwner && domain === 'global' && !isPublicGuest;

    return (
        <div className={shellClassName} data-nav-domain={domain} data-nav-mode={navMode}>
            {domain !== 'public' ? (
                <AppShellSidebar
                    groups={sidebarGroups}
                    pathname={pathname}
                    collapsed={sidebarCollapsed}
                    drawerOpen={drawerOpen}
                    activeChatTitle={activeChatTitle}
                    onToggleCollapsed={handleToggleSidebarCollapsed}
                    onCloseDrawer={handleCloseDrawer}
                />
            ) : null}

            <div className={workspace}>
                <header className={header}>
                    <div className={headerLeading}>
                        {backButton.visible && !backButton.native ? (
                            <button
                                type="button"
                                aria-label="返回"
                                className={headerButton}
                                onClick={handleBackClick}
                            >
                                ← 返回
                            </button>
                        ) : null}
                        {domain !== 'public' ? (
                            <button
                                type="button"
                                aria-label="打开导航菜单"
                                aria-expanded={drawerOpen}
                                className={drawerButtonClassName}
                                onClick={handleToggleDrawer}
                            >
                                菜单
                            </button>
                        ) : null}
                        <h1 className={headerTitle}>{routeTitle}</h1>
                    </div>

                    <div className={headerActions}>
                        {showHeaderOpsPill ? (
                            <Link to="/ops/status" className={headerOpsPill}>
                                运维舱
                            </Link>
                        ) : null}
                        {isPublicGuest ? (
                            <Link to={loginHref} className={headerLoginLink}>
                                登录面板
                            </Link>
                        ) : null}
                        {showHeaderSettings ? (
                            <button
                                type="button"
                                aria-label="设置"
                                className={headerButton}
                                onClick={handleSettingsClick}
                            >
                                设置
                            </button>
                        ) : null}
                        {theme.canOverride ? (
                            <button
                                type="button"
                                aria-label="切换主题"
                                className={headerButton}
                                onClick={handleCycleTheme}
                            >
                                {themePreferenceLabel(theme.preference)}
                            </button>
                        ) : null}
                        <a href={v1EscapeHref} className={escapeLink}>
                            切回旧版
                        </a>
                    </div>
                </header>

                <main className={mainClassName}>
                    {children ?? <Outlet />}
                </main>

                <AppShellTabBar
                    items={mobileTabs}
                    pathname={pathname}
                    domain={domain}
                    navMode={navMode}
                />
            </div>
        </div>
    );
};
