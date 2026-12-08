import { useCallback } from 'react';
import { Link } from 'react-router';
import { useHostHaptics } from '../host';
import { joinClassNames } from '../shared';
import { tabBar, tabLabel, tabLink, tabLinkActive } from './app-shell.module.css';
import { isNavItemActive, type NavDomain, type NavItem, type NavMode } from './nav-model';

export interface AppShellTabBarProps {
    readonly items: readonly NavItem[];
    readonly pathname: string;
    readonly domain: NavDomain;
    readonly navMode: NavMode;
}

/** Compact mobile (<768px) bottom TabBar supporting Global (4), Chat (5 or 4), and Ops (4) layouts. */
export const AppShellTabBar = ({ items, pathname, domain, navMode }: AppShellTabBarProps) => {
    const haptics = useHostHaptics();
    const handleTabSelect = useCallback(() => {
        haptics.selection();
    }, [haptics]);

    if (items.length === 0) {
        return null;
    }

    return (
        <nav
            aria-label="底部导航"
            data-nav-domain={domain}
            data-nav-mode={navMode}
            className={tabBar}
        >
            {items.map((item) => {
                const active = isNavItemActive(pathname, item);
                return (
                    <Link
                        key={item.id}
                        to={item.to}
                        aria-current={active ? 'page' : undefined}
                        className={joinClassNames(tabLink, active && tabLinkActive)}
                        onClick={handleTabSelect}
                    >
                        <span className={tabLabel}>{item.label}</span>
                    </Link>
                );
            })}
        </nav>
    );
};
