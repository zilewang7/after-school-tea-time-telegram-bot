import { match } from 'ts-pattern';
import type { StartTarget } from '../contracts';

export type NavMode = 'five-tab-hub' | 'four-tab';
export type NavDomain = 'global' | 'chat' | 'ops' | 'public';
export type RouteAuthMode = 'public' | 'auth-entry' | 'authenticated';

export interface NavItem {
    readonly id: string;
    readonly label: string;
    readonly shortLabel: string;
    readonly to: string;
    readonly exact?: boolean;
    readonly matchPrefixes?: readonly string[];
}

export interface SidebarGroup {
    readonly id: 'global' | 'chat' | 'ops';
    readonly title: string;
    readonly items: readonly NavItem[];
}

const CHAT_PATH_RE = /^\/c\/([^/]+)(?:\/(.*))?$/;
const OPS_PATH_RE = /^\/ops(?:\/(.*))?$/;

const normalizePathname = (pathname: string): string => {
    if (pathname.length === 0) return '/';
    if (pathname.length > 1 && pathname.endsWith('/')) {
        return pathname.slice(0, -1);
    }
    return pathname;
};

/** Extracts `:chatId` from `/c/:chatId` or `/c/:chatId/...`. */
export const extractChatId = (pathname: string): string | null => {
    const normalized = normalizePathname(pathname);
    const matched = CHAT_PATH_RE.exec(normalized);
    return matched?.[1] ?? null;
};

/** Classifies a pathname's authentication policy (`public` allowlist for `/tools`, `auth-entry` for `/login` and `/no-access`). */
export const resolveRouteAuthMode = (pathname: string): RouteAuthMode => {
    const normalized = normalizePathname(pathname);
    if (normalized === '/tools') return 'public';
    if (normalized === '/login' || normalized === '/no-access') return 'auth-entry';
    return 'authenticated';
};

/** Builds `/login?next=<encodedPath>` preserving safe same-origin return targets. */
export const buildLoginRedirectHref = (pathname: string, search: string): string => {
    const cleanPath = pathname.length > 0 && pathname.startsWith('/') ? pathname : `/${pathname}`;
    if (cleanPath === '/login' || cleanPath.startsWith('//')) return '/login';
    const target = search.length > 0 ? `${cleanPath}${search.startsWith('?') ? search : `?${search}`}` : cleanPath;
    return target === '/' ? '/login' : `/login?next=${encodeURIComponent(target)}`;
};

/** Classifies a pathname into its primary navigation context domain. */
export const resolveNavDomain = (pathname: string): NavDomain => {
    const normalized = normalizePathname(pathname);
    if (normalized === '/login' || normalized === '/no-access') return 'public';
    if (OPS_PATH_RE.test(normalized)) return 'ops';
    if (CHAT_PATH_RE.test(normalized)) return 'chat';
    return 'global';
};

/** Builds the mobile bottom TabBar items for the active domain and Decision 5A/5B mode. */
export const getMobileTabItems = (
    domain: NavDomain,
    chatId: string | null,
    navMode: NavMode = 'five-tab-hub'
): readonly NavItem[] =>
    match(domain)
        .with('public', (): readonly NavItem[] => [])
        .with('global', (): readonly NavItem[] => [
            { id: 'global-chats', label: '聊天', shortLabel: '聊', to: '/', exact: true },
            { id: 'global-templates', label: '模板', shortLabel: '模', to: '/templates' },
            { id: 'global-issues', label: '反馈', shortLabel: '反', to: '/issues' },
            { id: 'global-account', label: '我的', shortLabel: '我', to: '/account' },
        ])
        .with('chat', (): readonly NavItem[] => {
            if (chatId === null) return [];
            const base = `/c/${chatId}`;
            const sessionTab: NavItem = {
                id: 'chat-session',
                label: '会话',
                shortLabel: '会',
                to: base,
                exact: true,
                matchPrefixes: [`${base}/conv`],
            };
            const hubTab: NavItem = {
                id: 'chat-hub',
                label: '能力',
                shortLabel: '能',
                to: `${base}/hub`,
                exact: true,
            };
            const statsTab: NavItem = {
                id: 'chat-stats',
                label: '统计',
                shortLabel: '统',
                to: `${base}/stats`,
            };
            const issuesTab: NavItem = {
                id: 'chat-issues',
                label: '反馈',
                shortLabel: '反',
                to: `${base}/issues`,
            };
            const settingsTab: NavItem = {
                id: 'chat-settings',
                label: '设置',
                shortLabel: '设',
                to: `${base}/settings`,
            };

            return navMode === 'five-tab-hub'
                ? [sessionTab, hubTab, statsTab, issuesTab, settingsTab]
                : [sessionTab, statsTab, issuesTab, settingsTab];
        })
        .with('ops', (): readonly NavItem[] => [
            { id: 'ops-status', label: '状态', shortLabel: '态', to: '/ops/status' },
            {
                id: 'ops-catalog',
                label: '模型',
                shortLabel: '模',
                to: '/ops/catalog',
                matchPrefixes: ['/ops/settings/model-catalog'],
            },
            { id: 'ops-stats', label: '统计', shortLabel: '统', to: '/ops/stats' },
            {
                id: 'ops-audit',
                label: '审计',
                shortLabel: '审',
                to: '/ops/audit',
                matchPrefixes: ['/ops/settings/audit'],
            },
        ])
        .exhaustive();

/** Builds the desktop grouped sidebar navigation sections (Global / Current Chat / Owner Ops). */
export const getDesktopSidebarGroups = (
    chatId: string | null,
    isOwner: boolean
): readonly SidebarGroup[] => {
    const groups: SidebarGroup[] = [
        {
            id: 'global',
            title: '全局与个人',
            items: [
                { id: 'side-chats', label: '聊天列表', shortLabel: '聊', to: '/', exact: true },
                { id: 'side-templates', label: '提示词模板', shortLabel: '模', to: '/templates' },
                { id: 'side-issues', label: '问题反馈', shortLabel: '反', to: '/issues' },
                { id: 'side-tools', label: '剪贴板工具', shortLabel: '具', to: '/tools' },
                { id: 'side-catalog', label: '技能与贴纸图鉴', shortLabel: '鉴', to: '/catalog' },
                { id: 'side-shares', label: '我的分享', shortLabel: '享', to: '/shares' },
                { id: 'side-sessions', label: '登录设备', shortLabel: '备', to: '/account/sessions' },
                { id: 'side-account', label: '我的与偏好', shortLabel: '我', to: '/account', exact: true },
            ],
        },
    ];

    if (chatId !== null) {
        const base = `/c/${chatId}`;
        groups.push({
            id: 'chat',
            title: `当前群聊 #${chatId}`,
            items: [
                {
                    id: 'side-chat-conv',
                    label: '会话',
                    shortLabel: '会',
                    to: base,
                    exact: true,
                    matchPrefixes: [`${base}/conv`],
                },
                { id: 'side-chat-hub', label: '能力中枢', shortLabel: '能', to: `${base}/hub`, exact: true },
                { id: 'side-chat-studio', label: '视觉工坊', shortLabel: '工', to: `${base}/studio` },
                { id: 'side-chat-history', label: '历史归档', shortLabel: '档', to: `${base}/history` },
                { id: 'side-chat-notepad', label: '小本本', shortLabel: '本', to: `${base}/notepad` },
                { id: 'side-chat-tasks', label: '定时任务', shortLabel: '定', to: `${base}/tasks` },
                { id: 'side-chat-shares', label: '本群分享', shortLabel: '享', to: `${base}/shares` },
                { id: 'side-chat-stats', label: '群统计', shortLabel: '统', to: `${base}/stats` },
                { id: 'side-chat-issues', label: '群反馈', shortLabel: '反', to: `${base}/issues` },
                { id: 'side-chat-settings', label: '群设置', shortLabel: '设', to: `${base}/settings` },
            ],
        });
    }

    if (isOwner) {
        groups.push({
            id: 'ops',
            title: '机主运维舱',
            items: [
                { id: 'side-ops-status', label: '运行状态', shortLabel: '态', to: '/ops/status' },
                {
                    id: 'side-ops-catalog',
                    label: '模型目录',
                    shortLabel: '模',
                    to: '/ops/catalog',
                    matchPrefixes: ['/ops/settings/model-catalog'],
                },
                { id: 'side-ops-stats', label: '全站统计', shortLabel: '统', to: '/ops/stats' },
                {
                    id: 'side-ops-audit',
                    label: '全局审计',
                    shortLabel: '审',
                    to: '/ops/audit',
                    matchPrefixes: ['/ops/settings/audit'],
                },
                { id: 'side-ops-issues', label: '问题分诊', shortLabel: '诊', to: '/ops/issues' },
                { id: 'side-ops-tasks', label: '全站定时任务', shortLabel: '任', to: '/ops/tasks' },
                { id: 'side-ops-shares', label: '全站分享监控', shortLabel: '享', to: '/ops/shares' },
                { id: 'side-ops-settings', label: '全局治理', shortLabel: '治', to: '/ops/settings', exact: true },
            ],
        });
    }

    return groups;
};

/** Checks whether a navigation item matches the active route pathname. */
export const isNavItemActive = (pathname: string, item: NavItem): boolean => {
    const normalized = normalizePathname(pathname);
    const target = normalizePathname(item.to);
    if (normalized === target) return true;
    if (!item.exact && target !== '/' && normalized.startsWith(`${target}/`)) {
        return true;
    }
    if (item.matchPrefixes !== undefined) {
        for (const prefix of item.matchPrefixes) {
            const cleanPrefix = normalizePathname(prefix);
            if (normalized === cleanPrefix || normalized.startsWith(`${cleanPrefix}/`)) {
                return true;
            }
        }
    }
    return false;
};

/** Determines whether the mobile bottom TabBar should be visible on this route. */
export const shouldShowMobileTabBar = (pathname: string, navMode: NavMode = 'five-tab-hub'): boolean => {
    const normalized = normalizePathname(pathname);
    const domain = resolveNavDomain(normalized);
    if (domain === 'public') return false;

    if (domain === 'global') {
        return (
            normalized === '/' ||
            normalized === '/templates' ||
            normalized === '/issues' ||
            normalized === '/account' ||
            normalized === '/tools'
        );
    }

    if (domain === 'chat') {
        const chatId = extractChatId(normalized);
        if (chatId === null) return false;
        const base = `/c/${chatId}`;
        if (
            normalized === base ||
            normalized === `${base}/conv` ||
            normalized === `${base}/stats` ||
            normalized === `${base}/issues` ||
            normalized === `${base}/settings`
        ) {
            return true;
        }
        return navMode === 'five-tab-hub' && normalized === `${base}/hub`;
    }

    // Ops domain top-level tabs
    return (
        normalized === '/ops' ||
        normalized === '/ops/status' ||
        normalized === '/ops/catalog' ||
        normalized === '/ops/stats' ||
        normalized === '/ops/audit' ||
        normalized === '/ops/settings' ||
        normalized === '/ops/issues'
    );
};

/** Resolves the deterministic logical parent route for BackButton (Part 1 §3.1). */
export const resolveLogicalBackTarget = (pathname: string): string | null => {
    const normalized = normalizePathname(pathname);

    if (
        normalized === '/' ||
        normalized === '/templates' ||
        normalized === '/issues' ||
        normalized === '/account' ||
        normalized === '/tools' ||
        normalized === '/login'
    ) {
        return null;
    }

    if (normalized === '/no-access') return '/';
    if (normalized.startsWith('/issues/')) return '/issues';
    if (normalized === '/shares' || normalized === '/account/sessions') return '/account';
    if (normalized === '/catalog') return '/tools';

    const chatMatch = CHAT_PATH_RE.exec(normalized);
    if (chatMatch !== null) {
        const chatId = chatMatch[1];
        const rest = chatMatch[2] ?? '';
        const base = `/c/${chatId}`;

        if (
            rest === '' ||
            rest === 'conv' ||
            rest === 'hub' ||
            rest === 'stats' ||
            rest === 'issues' ||
            rest === 'settings'
        ) {
            return '/';
        }

        const workspaceMatch = /^conv\/([^/]+)\/workspace$/.exec(rest);
        if (workspaceMatch?.[1] !== undefined) {
            return `${base}/conv/${workspaceMatch[1]}`;
        }
        if (rest.startsWith('conv/') || rest.startsWith('replies/')) {
            return `${base}/conv`;
        }
        if (rest.startsWith('settings/')) {
            return `${base}/settings`;
        }
        if (rest.startsWith('issues/')) {
            return `${base}/issues`;
        }
        if (
            rest === 'studio' ||
            rest === 'history' ||
            rest === 'notepad' ||
            rest === 'tasks' ||
            rest === 'shares' ||
            rest === 'jailbreak'
        ) {
            return `${base}/hub`;
        }
        return base;
    }

    if (OPS_PATH_RE.test(normalized)) {
        if (
            normalized === '/ops/settings/model-catalog' ||
            normalized === '/ops/settings/audit' ||
            normalized === '/ops/shares' ||
            normalized === '/ops/tasks'
        ) {
            return '/ops/settings';
        }
        return '/';
    }

    return '/';
};

/** Resolves a concise Chinese header title for the active route. */
export const resolveRouteTitle = (pathname: string): string => {
    const normalized = normalizePathname(pathname);
    if (normalized === '/') return '聊天列表';
    if (normalized === '/templates') return '提示词模板';
    if (normalized === '/issues' || normalized.startsWith('/issues/')) return '问题反馈';
    if (normalized === '/account/sessions') return '已登录设备';
    if (normalized === '/account' || normalized.startsWith('/account/')) return '我的与偏好';
    if (normalized === '/tools') return '剪贴板工具';
    if (normalized === '/shares') return '我的分享';
    if (normalized === '/catalog') return '能力图鉴';
    if (normalized === '/login') return '登录面板';
    if (normalized === '/no-access') return '暂无访问权限';

    const chatMatch = CHAT_PATH_RE.exec(normalized);
    if (chatMatch !== null) {
        const rest = chatMatch[2] ?? '';
        if (rest === '' || rest === 'conv' || rest.startsWith('conv/') || rest.startsWith('replies/')) {
            return '群聊会话';
        }
        if (rest === 'hub') return '群能力中枢';
        if (rest === 'studio') return '视觉工坊';
        if (rest === 'history') return '历史归档';
        if (rest === 'notepad') return '小本本';
        if (rest === 'tasks') return '定时任务';
        if (rest === 'shares') return '本群分享';
        if (rest === 'jailbreak') return '破甲会话';
        if (rest === 'stats') return '群统计';
        if (rest === 'issues' || rest.startsWith('issues/')) return '群反馈';
        if (rest === 'settings' || rest.startsWith('settings/')) return '群设置';
    }

    if (normalized === '/ops/status' || normalized === '/ops') return '运行状态';
    if (normalized === '/ops/catalog' || normalized === '/ops/settings/model-catalog') return '模型目录';
    if (normalized === '/ops/stats') return '全站统计';
    if (normalized === '/ops/audit' || normalized === '/ops/settings/audit') return '全局审计';
    if (normalized === '/ops/issues') return '问题分诊';
    if (normalized === '/ops/settings') return '全局治理';
    if (normalized === '/ops/shares') return '全站分享';
    if (normalized === '/ops/tasks') return '全站定时任务';

    return 'k-on-bot 控制面板';
};

/** Builds a full-document escape hatch URL preserving the current path and switching to `?ui=v1`. */
export const buildV1EscapeHref = (pathname: string, search: string): string => {
    const cleanPath = pathname.length > 0 && pathname.startsWith('/') ? pathname : `/${pathname}`;
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    params.set('ui', 'v1');
    const queryString = params.toString();
    return queryString.length > 0 ? `${cleanPath}?${queryString}` : `${cleanPath}?ui=v1`;
};

/** Maps a server-resolved `startTarget` (from `startapp=...`) to its canonical v2 SPA route. */
export const resolveStartTargetRoute = (startTarget: StartTarget | null): string | null =>
    match(startTarget)
        .with(null, () => null)
        .with({ kind: 'tools' }, () => '/tools')
        .with({ kind: 'templates' }, () => '/templates')
        .with({ kind: 'myShares' }, () => '/shares')
        .with({ kind: 'sessions' }, () => '/account/sessions')
        .with({ kind: 'ops' }, ({ subtab }) => {
            if (subtab === undefined) return '/ops/status';
            if (subtab === 'catalog') return '/ops/settings/model-catalog';
            return `/ops/${subtab}`;
        })
        .with({ kind: 'chat' }, ({ chatId, access }) =>
            access === 'member' || access === 'observer' ? `/c/${chatId}` : null
        )
        .with({ kind: 'chatSub' }, ({ chatId, page, access }) =>
            access === 'member' || access === 'observer'
                ? page === 'tools'
                    ? `/c/${chatId}/settings/tools`
                    : `/c/${chatId}/${page}`
                : access === 'none'
                  ? '/no-access'
                  : null
        )
        .with({ kind: 'conversation' }, ({ chatId, rootId, access }) =>
            access === 'member' || access === 'observer'
                ? `/c/${chatId}/conv/${rootId}`
                : access === 'none'
                  ? '/no-access'
                  : null
        )
        .with({ kind: 'workspace' }, ({ chatId, rootId, access }) =>
            access === 'member' || access === 'observer'
                ? `/c/${chatId}/conv/${rootId}/workspace`
                : access === 'none'
                  ? '/no-access'
                  : null
        )
        .with({ kind: 'reply' }, ({ chatId, firstMessageId, access, focusWidget }) =>
            access === 'member' || access === 'observer'
                ? `/c/${chatId}/replies/${firstMessageId}${focusWidget ? '?focus=widget' : ''}`
                : access === 'none'
                  ? '/no-access'
                  : null
        )
        .with({ kind: 'issue' }, ({ issueId, access }) =>
            access === 'member' || access === 'observer'
                ? `/issues/${issueId}`
                : access === 'none'
                  ? '/no-access'
                  : null
        )
        .with({ kind: 'share' }, { kind: 'thinking' }, { kind: 'search' }, { kind: 'toolLog' }, () => null)
        .exhaustive();
