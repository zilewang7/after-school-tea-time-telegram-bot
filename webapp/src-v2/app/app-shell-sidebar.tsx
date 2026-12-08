import { useMemo } from 'react';
import { Link } from 'react-router';
import { joinClassNames } from '../shared';
import {
    drawerBackdrop,
    sidebar,
    sidebarBrand,
    sidebarCollapseButton,
    sidebarCollapsed,
    sidebarDrawerOpen,
    sidebarGroup,
    sidebarGroupTitle,
    sidebarHeader,
    sidebarLink,
    sidebarLinkActive,
    sidebarLinkLabel,
    sidebarList,
    sidebarNav,
    sidebarShortBadge,
} from './app-shell.module.css';
import { isNavItemActive, type SidebarGroup } from './nav-model';

export interface AppShellSidebarProps {
    readonly groups: readonly SidebarGroup[];
    readonly pathname: string;
    readonly collapsed: boolean;
    readonly drawerOpen: boolean;
    readonly onToggleCollapsed: () => void;
    readonly onCloseDrawer: () => void;
}

/** Collapsible desktop grouped sidebar (and tablet slide-over drawer). */
export const AppShellSidebar = ({
    groups,
    pathname,
    collapsed,
    drawerOpen,
    onToggleCollapsed,
    onCloseDrawer,
}: AppShellSidebarProps) => {
    const asideClassName = useMemo(
        () => joinClassNames(sidebar, collapsed && sidebarCollapsed, drawerOpen && sidebarDrawerOpen),
        [collapsed, drawerOpen]
    );

    return (
        <>
            {drawerOpen ? (
                <button
                    type="button"
                    aria-label="关闭导航抽屉"
                    className={drawerBackdrop}
                    onClick={onCloseDrawer}
                />
            ) : null}
            <aside
                aria-label="侧边导航"
                data-collapsed={collapsed ? 'true' : 'false'}
                className={asideClassName}
            >
                <div className={sidebarHeader}>
                    {!collapsed ? <span className={sidebarBrand}>k-on-bot v2</span> : null}
                    <button
                        type="button"
                        aria-label={collapsed ? '展开侧边栏' : '折叠侧边栏'}
                        aria-expanded={!collapsed}
                        className={sidebarCollapseButton}
                        onClick={onToggleCollapsed}
                    >
                        {collapsed ? '»' : '«'}
                    </button>
                </div>

                <nav aria-label="分组导航" className={sidebarNav}>
                    {groups.map((group) => (
                        <section
                            key={group.id}
                            aria-label={group.title}
                            data-sidebar-group={group.id}
                            className={sidebarGroup}
                        >
                            {!collapsed ? <h2 className={sidebarGroupTitle}>{group.title}</h2> : null}
                            <ul className={sidebarList}>
                                {group.items.map((item) => {
                                    const active = isNavItemActive(pathname, item);
                                    return (
                                        <li key={item.id}>
                                            <Link
                                                to={item.to}
                                                title={collapsed ? item.label : undefined}
                                                aria-current={active ? 'page' : undefined}
                                                className={joinClassNames(sidebarLink, active && sidebarLinkActive)}
                                                onClick={onCloseDrawer}
                                            >
                                                <span aria-hidden="true" className={sidebarShortBadge}>
                                                    {item.shortLabel}
                                                </span>
                                                {!collapsed ? (
                                                    <span className={sidebarLinkLabel}>{item.label}</span>
                                                ) : null}
                                            </Link>
                                        </li>
                                    );
                                })}
                            </ul>
                        </section>
                    ))}
                </nav>
            </aside>
        </>
    );
};
