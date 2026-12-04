/**
 * Shared panel domain enums, access levels, stats range keys, and pagination /
 * batch write limits.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export const CHAT_TYPES = ['private', 'group', 'supergroup', 'channel'] as const;
export type ChatType = (typeof CHAT_TYPES)[number];

/** Chat access levels visible to a requester on a chat they can open */
export const VISIBLE_CHAT_ACCESSES = ['member', 'observer'] as const;
export type VisibleChatAccess = (typeof VISIBLE_CHAT_ACCESSES)[number];

/** Full server-side chat access level including `none` */
export const CHAT_ACCESS_LEVELS = [...VISIBLE_CHAT_ACCESSES, 'none'] as const;
export type ChatAccessLevel = (typeof CHAT_ACCESS_LEVELS)[number];

/** `unavailable`: Telegram rate-limited the membership lookup; the chat page retries */
export type StartTargetAccess = ChatAccessLevel | 'unavailable';

// ---- Pagination & batch limits --------------------------------------------

export const AUDIT_PAGE_LIMIT_DEFAULT = 20;
export const AUDIT_PAGE_LIMIT_MAX = 100;
/** Page size requested by the Mini App audit list */
export const AUDIT_PANEL_PAGE_SIZE = 50;

export const CONVERSATION_PAGE_LIMIT_DEFAULT = 20;
export const CONVERSATION_PAGE_LIMIT_MAX = 50;

export const ISSUE_PAGE_LIMIT_DEFAULT = 20;
export const ISSUE_PAGE_LIMIT_MAX = 50;
export const ISSUE_PAGE_OFFSET_MAX = 100_000;
export const ISSUE_KEYWORD_MAX = 100;

/** Maximum message ids accepted by POST /api/chats/:chatId/exclusions */
export const EXCLUSION_BATCH_MAX = 100;

/** Maximum Telegram links accepted by POST /api/chats/:chatId/conversations/:rootId/links */
export const CONVERSATION_LINK_SPLICE_MAX = 20;

// ---- Statistics window keys -----------------------------------------------

export const STATS_RANGE_KEYS = ['24h', '7d', '30d', '90d', 'all'] as const;
export type StatsRangeKey = (typeof STATS_RANGE_KEYS)[number];

export type StatsBucket = 'hour' | 'day';

export const DEFAULT_STATS_RANGE: StatsRangeKey = '7d';

const STATS_RANGE_KEY_SET: ReadonlySet<string> = new Set(STATS_RANGE_KEYS);

export const isStatsRangeKey = (value: string): value is StatsRangeKey => STATS_RANGE_KEY_SET.has(value);

/** Parse a `range` query value; absent/empty returns DEFAULT_STATS_RANGE, unknown returns null */
export const parseStatsRangeKey = (raw: string | undefined): StatsRangeKey | null => {
    if (raw === undefined || raw === '') return DEFAULT_STATS_RANGE;
    return isStatsRangeKey(raw) ? raw : null;
};
