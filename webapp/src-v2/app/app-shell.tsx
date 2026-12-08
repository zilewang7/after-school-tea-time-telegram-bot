import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { match } from 'ts-pattern';
import { useHost, useHostBackButton, useHostTheme, type ThemePreference } from '../host';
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
    headerTitle,
    main,
    mainWithTabBar,
    shell,
    workspace,
} from './app-shell.module.css';
import {
    buildV1EscapeHref,
    extractChatId,
    getDesktopSidebarGroups,
    getMobileTabItems,
    resolveLogicalBackTarget,
    resolveNavDomain,
    resolveRouteTitle,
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
 * Dual-Shell Single-Route responsive AppShell (Part 1 §2):
 * - Mobile (<768px): compact bottom TabBar (Global 4 / Chat 5-or-4 / Ops 4)
 * - Tablet (768px-1023px): slide-over navigation drawer
 * - Desktop (>=1024px): collapsible grouped left sidebar + top header + workspace slot
 * - Integrates host.navigation BackButton, host.theme toggle (when canOverride), and `?ui=v1` escape hatch.
 */
export const AppShell = ({
    navMode = 'five-tab-hub',
    isOwner = true,
    initialSidebarCollapsed = false,
    children,
}: AppShellProps) => {
    const host = useHost();
    const theme = useHostTheme();
    const backButton = useHostBackButton();
    const location = useLocation();
    const navigate = useNavigate();

    const [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed);
    const [drawerOpen, setDrawerOpen] = useState(false);

    const pathname = location.pathname;
    const domain = useMemo(() => resolveNavDomain(pathname), [pathname]);
    const chatId = useMemo(() => extractChatId(pathname), [pathname]);
    const logicalBackTarget = useMemo(() => resolveLogicalBackTarget(pathname), [pathname]);
    const routeTitle = useMemo(() => resolveRouteTitle(pathname), [pathname]);
    const v1EscapeHref = useMemo(() => buildV1EscapeHref(pathname, location.search), [pathname, location.search]);

    const showTabBar = useMemo(() => shouldShowMobileTabBar(pathname, navMode), [pathname, navMode]);
    const mobileTabs = useMemo(
        () => (showTabBar ? getMobileTabItems(domain, chatId, navMode) : []),
        [chatId, domain, navMode, showTabBar]
    );
    const sidebarGroups = useMemo(() => getDesktopSidebarGroups(chatId, isOwner), [chatId, isOwner]);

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

    const mainClassName = useMemo(
        () => joinClassNames(main, mobileTabs.length > 0 && mainWithTabBar),
        [mobileTabs.length]
    );

    const drawerButtonClassName = useMemo(
        () => joinClassNames(headerButton, drawerToggleButton),
        []
    );

    return (
        <div className={shell} data-nav-domain={domain} data-nav-mode={navMode}>
            {domain !== 'public' ? (
                <AppShellSidebar
                    groups={sidebarGroups}
                    pathname={pathname}
                    collapsed={sidebarCollapsed}
                    drawerOpen={drawerOpen}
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
