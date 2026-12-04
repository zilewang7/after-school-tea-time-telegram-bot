import { HomeOpenIssuesBadge } from '../pages/issues/issue-tab-badges';
import { lazyPage } from './lazy-page';
import { OPS_TAB_META } from './tab-meta';
import type { TabDefinition } from './tab-types';

/**
 * Tabs of the owner-only ops cockpit ("/ops/*"), in display order:
 * 4 tabs that fit a 375px phone screen with zero horizontal overflow.
 */
export const OPS_TABS: readonly TabDefinition[] = [
    {
        ...OPS_TAB_META.status,
        page: lazyPage(() => import('../pages/status/status-tab'), 'HomeStatusTab'),
    },
    {
        ...OPS_TAB_META.stats,
        page: lazyPage(() => import('../pages/stats/stats-tabs'), 'HomeStatsTab'),
    },
    {
        ...OPS_TAB_META.issues,
        page: lazyPage(() => import('../pages/issues/issue-list/issue-tabs'), 'HomeIssuesTab'),
        badge: HomeOpenIssuesBadge,
    },
    {
        ...OPS_TAB_META.settings,
        page: lazyPage(() => import('../pages/home-settings/home-settings-tab'), 'HomeSettingsTab'),
    },
];
