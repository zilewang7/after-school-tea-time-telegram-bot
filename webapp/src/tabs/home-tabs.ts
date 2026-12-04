import { ChatListPage } from '../pages/chat-list/chat-list-page';
import { HomeOpenIssuesBadge } from '../pages/issues/issue-tab-badges';
import { lazyPage } from './lazy-page';
import { HOME_TAB_META } from './tab-meta';
import type { TabDefinition } from './tab-types';

const PromptTemplatesTab = lazyPage(
    () => import('../pages/prompt-templates/prompt-templates-tab'),
    'PromptTemplatesTab'
);

/**
 * Tabs of the home layer ("/"), in display order (Option 3A):
 * 4 concise tabs that fit a 375px phone screen with zero horizontal overflow.
 * Owner-only operational views live in the dedicated `/ops/*` cockpit.
 */
export const HOME_TABS: readonly TabDefinition[] = [
    {
        ...HOME_TAB_META.chats,
        // First screen: bundled, not lazy
        page: ChatListPage,
    },
    {
        ...HOME_TAB_META.templates,
        page: PromptTemplatesTab,
    },
    {
        ...HOME_TAB_META.issues,
        page: lazyPage(() => import('../pages/issues/issue-list/issue-tabs'), 'HomeIssuesTab'),
        badge: HomeOpenIssuesBadge,
    },
    {
        ...HOME_TAB_META.tools,
        page: lazyPage(() => import('../pages/tools/tools-tab'), 'ToolsTab'),
    },
];
