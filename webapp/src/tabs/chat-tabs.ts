import { ChatSettingsTab } from '../pages/chat-settings/chat-settings-tab';
import { ChatGeneratingBadge } from '../pages/conversations/chat-generating-badge';
import { ChatOpenIssuesBadge } from '../pages/issues/issue-tab-badges';
import { lazyPage } from './lazy-page';
import { CHAT_TAB_META } from './tab-meta';
import type { TabDefinition } from './tab-types';

/**
 * Tabs of the chat layer ("/c/:chatId"), in display order.
 * All 4 tabs (including 统计) remain open to ordinary group members;
 * the issues tab label softens to `反馈` for non-owners.
 *
 * A chat opens on its remembered tab, else 'conv', else 'settings' (tab-choice.ts).
 */
export const CHAT_TABS: readonly TabDefinition[] = [
    {
        ...CHAT_TAB_META.conv,
        page: lazyPage(
            () => import('../pages/conversations/conversation-list/conversation-list-tab'),
            'ChatConversationsTab'
        ),
        badge: ChatGeneratingBadge,
    },
    {
        ...CHAT_TAB_META.settings,
        // A direct-launch target: bundled, not lazy
        page: ChatSettingsTab,
    },
    {
        ...CHAT_TAB_META.stats,
        page: lazyPage(() => import('../pages/stats/stats-tabs'), 'ChatStatsTab'),
    },
    {
        ...CHAT_TAB_META.issues,
        page: lazyPage(() => import('../pages/issues/issue-list/issue-tabs'), 'ChatIssuesTab'),
        badge: ChatOpenIssuesBadge,
    },
];
