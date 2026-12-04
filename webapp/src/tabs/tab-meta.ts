import type { TabVisibility } from './tab-types';

/** Pure, JSX-free metadata of one tab (single source of truth for labels, paths, and role visibility) */
export interface TabMeta {
    readonly id: string;
    readonly label: string | ((visibility: TabVisibility) => string);
    readonly path: string;
    readonly isVisible: (visibility: TabVisibility) => boolean;
}

export const resolveTabLabel = (tab: Pick<TabMeta, 'label'>, visibility: TabVisibility): string =>
    typeof tab.label === 'function' ? tab.label(visibility) : tab.label;

export interface VisibleTabEntry {
    readonly id: string;
    readonly label: string;
    readonly to: string;
}

export const visibleTabsOf = (
    tabs: readonly TabMeta[],
    visibility: TabVisibility,
    pathOf: (tabPath: string) => string
): VisibleTabEntry[] =>
    tabs
        .filter((tab) => tab.isVisible(visibility))
        .map((tab) => ({ id: tab.id, label: resolveTabLabel(tab, visibility), to: pathOf(tab.path) }));

/** Home layer ("/"): 4 concise tabs for everyone (Option 3A) */
export const HOME_TAB_META = {
    chats: { id: 'chats', label: '聊天', path: '', isVisible: () => true },
    templates: { id: 'templates', label: '模板', path: 'templates', isVisible: () => true },
    issues: { id: 'issues', label: '反馈', path: 'issues', isVisible: () => true },
    tools: { id: 'tools', label: '工具', path: 'tools', isVisible: () => true },
} as const satisfies Record<string, TabMeta>;

export const HOME_TAB_LIST: readonly TabMeta[] = [
    HOME_TAB_META.chats,
    HOME_TAB_META.templates,
    HOME_TAB_META.issues,
    HOME_TAB_META.tools,
];

/** Owner ops cockpit ("/ops/*"): 4 owner-only operational tabs */
export const OPS_TAB_META = {
    status: { id: 'status', label: '状态', path: 'status', isVisible: ({ isOwner }) => isOwner },
    stats: { id: 'stats', label: '统计', path: 'stats', isVisible: ({ isOwner }) => isOwner },
    issues: { id: 'issues', label: 'Issue 分诊', path: 'issues', isVisible: ({ isOwner }) => isOwner },
    settings: { id: 'settings', label: '全局设置', path: 'settings', isVisible: ({ isOwner }) => isOwner },
} as const satisfies Record<string, TabMeta>;

export const OPS_TAB_LIST: readonly TabMeta[] = [
    OPS_TAB_META.status,
    OPS_TAB_META.stats,
    OPS_TAB_META.issues,
    OPS_TAB_META.settings,
];

/** Chat layer ("/c/:chatId"): all 4 tabs (including 统计) open to everyone; Issue softened to 反馈 for non-owners */
export const CHAT_TAB_META = {
    conv: { id: 'conv', label: '会话', path: 'conv', isVisible: () => true },
    settings: { id: 'settings', label: '设置', path: 'settings', isVisible: () => true },
    stats: { id: 'stats', label: '统计', path: 'stats', isVisible: () => true },
    issues: {
        id: 'issues',
        label: ({ isOwner }: TabVisibility) => (isOwner ? 'Issue' : '反馈'),
        path: 'issues',
        isVisible: () => true,
    },
} as const satisfies Record<string, TabMeta>;

export const CHAT_TAB_LIST: readonly TabMeta[] = [
    CHAT_TAB_META.conv,
    CHAT_TAB_META.settings,
    CHAT_TAB_META.stats,
    CHAT_TAB_META.issues,
];
