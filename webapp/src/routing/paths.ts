// Path builders, so the shape of each route lives in one place.

export const HOME_PATH = '/';
export const TEMPLATES_PATH = '/templates';
export const OPS_ROOT_PATH = '/ops';
export const OPS_STATUS_PATH = '/ops/status';
export const OPS_STATS_PATH = '/ops/stats';
export const OPS_ISSUES_PATH = '/ops/issues';
export const OPS_SETTINGS_PATH = '/ops/settings';
export const OPS_AUDIT_PATH = '/ops/settings/audit';
export const OPS_MODEL_CATALOG_PATH = '/ops/settings/model-catalog';

export const GLOBAL_SETTINGS_PATH = OPS_SETTINGS_PATH;
export const GLOBAL_AUDIT_PATH = OPS_AUDIT_PATH;

/** The owner's read-only model catalog page (under the owner ops cockpit) */
export const GLOBAL_MODEL_CATALOG_PATH = OPS_MODEL_CATALOG_PATH;

/** The clipboard converter home tab: markdown ⇄ Telegram entities */
export const TOOLS_PATH = '/tools';

/** Where a startapp reply link lands when the requester cannot see the reply */
export const NO_ACCESS_PATH = '/no-access';

/** A home tab; '' is the chat list at "/" */
export const homeTabPath = (tabPath: string): string => (tabPath === '' ? HOME_PATH : `/${tabPath}`);

/** An owner ops cockpit tab under "/ops" */
export const opsTabPath = (tabPath: string): string => `${OPS_ROOT_PATH}/${tabPath}`;

/** The chat layer's root; it redirects to the remembered or default tab */
export const chatPath = (chatId: number): string => `/c/${chatId}`;

export const chatTabPath = (chatId: number, tabPath: string): string => `/c/${chatId}/${tabPath}`;

export const chatSettingsToolsPath = (chatId: number): string => `/c/${chatId}/settings/tools`;

export const chatSettingsAuditPath = (chatId: number): string => `/c/${chatId}/settings/audit`;

export const chatNotepadPath = (chatId: number): string => `/c/${chatId}/notepad`;

export const chatTasksPath = (chatId: number): string => `/c/${chatId}/tasks`;

/** The conversation list tab (the chat's default tab) */
export const chatConversationsPath = (chatId: number): string => chatTabPath(chatId, 'conv');

/** One conversation's tree and model view */
export const conversationPath = (chatId: number, rootId: number): string => `/c/${chatId}/conv/${rootId}`;

/** One bot reply's detail (versions and metrics) */
export const replyPath = (chatId: number, firstMessageId: number): string =>
    `/c/${chatId}/replies/${firstMessageId}`;

/** Query marker: the reply page scrolls its widget card into view */
export const FOCUS_WIDGET_PARAM = 'focus';
export const FOCUS_WIDGET_VALUE = 'widget';

/** The reply page of a share that has a widget: land on the card, not the top of the reply */
export const replyWidgetFocusPath = (chatId: number, firstMessageId: number): string =>
    `${replyPath(chatId, firstMessageId)}?${FOCUS_WIDGET_PARAM}=${FOCUS_WIDGET_VALUE}`;

/**
 * The public SSR share page (`/s/:token`), single source of truth for external
 * visitors and non-members. `fromMiniApp` hides the loop-back Mini App button.
 */
export const publicShareSsrPath = (token: string, options?: { fromMiniApp?: boolean }): string =>
    `/s/${encodeURIComponent(token)}${options?.fromMiniApp === true ? '?from=miniapp' : ''}`;

/** The public SSR thinking fast page (`/t/:token`), optionally syncing Mini App colorScheme */
export const publicThinkingSsrPath = (token: string, theme?: 'dark' | 'light'): string =>
    `/t/${encodeURIComponent(token)}${theme === undefined ? '' : `?theme=${theme}`}`;

/** Whether a launch target navigates out of the SPA onto a server-rendered public page */
export const isSsrRedirectPath = (path: string): boolean => path.startsWith('/s/') || path.startsWith('/t/');

/** An issue's detail page; it lives outside the chat layer because an issue may belong to no chat */
export const issuePath = (issueId: number): string => `/issues/${issueId}`;

/** The chat picker in front of the chat-scoped new-issue form */
export const ISSUE_NEW_CHAT_PICKER_PATH = '/issues/new';

/** The new-issue form of a chat */
export const chatIssueNewPath = (chatId: number): string => `/c/${chatId}/issues/new`;

/** Pathname split into its non-empty segments: "/c/1/settings" -> ["c", "1", "settings"] */
export const pathSegmentsOf = (pathname: string): string[] =>
    pathname.split('/').filter((segment) => segment !== '');
