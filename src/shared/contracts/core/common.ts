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

/** Model platform identifiers resolved from model id prefix */
export type PlatformType = 'openai' | 'gemini' | 'deepseek' | 'grok' | 'anthropic';

/** Coarse error categories recorded in reply_metrics and status feeds */
export type ErrorKind =
    | 'rate_limit'
    | 'timeout'
    | 'network'
    | 'upstream'
    | 'content_filter'
    | 'pre_request'
    | 'other';

export type MediaKind = 'image' | 'video' | 'audio' | 'sticker' | 'file';

/** One attachment the panel renders; `url` is a short-lived signed `/m/…` path */
export interface MediaAttachment {
    kind: MediaKind;
    mimeType: string;
    sizeBytes: number | null;
    fileName: string | null;
    url: string;
    caption?: string | null;
    placement?: 'inline' | 'attachment';
    id?: string | null;
}

/** How a cost estimate treated one row or group */
export type PricingFlag = 'priced' | 'subscription' | 'unpriced' | 'no_usage';
/** A model across its routes: `partial` when some routes have a cost and others none */
export type ModelPricingFlag = PricingFlag | 'partial';

/** Wire representation of a Telegram user in `/api/me` and `/api/auth/code` (without `isOwner`) */
export interface PanelUser {
    id: number;
    firstName: string;
    lastName: string | null;
    username: string | null;
}

/**
 * Telegram long polling as the process sees it: `starting` until grammY has
 * fetched the bot and cleared the webhook, `running` while it takes updates,
 * `stopped` after a clean stop, `error` when grammY gave up (401, 409) or
 * startup failed before polling began. Nothing restarts polling on its own.
 */
export const POLLING_STATES = ['starting', 'running', 'stopped', 'error'] as const;
export type PollingState = (typeof POLLING_STATES)[number];

/**
 * One Hub lane breaker as GET /api/health reports it: the lane it guards and
 * its state, never a URL, a key or an error text (the route needs no auth).
 */
export interface HubCircuitHealth {
    /** The lane the breaker guards (hub, hub-secondary, large-media-hub, image-hub, image-endpoint) */
    readonly lane: string;
    readonly state: 'closed' | 'open' | 'half-open';
    readonly consecutiveFailures: number;
    /** When the breaker last opened (ISO 8601); null while closed */
    readonly openedAt: string | null;
    /**
     * The earliest time a half-open probe may go to the Hub (ISO 8601): the
     * end of the cooldown while open, the lost-probe deadline while a probe is
     * out, now when half-open with no probe out; null while closed. A time in
     * the past means the next request probes.
     */
    readonly nextProbeAt: string | null;
}

/** GET /api/health */
export interface HealthResponse {
    ok: boolean;
    startedAt: string;
    version: string | null;
    priceTableVersion: string;
    catalogVersion: string;
    settingsLoaded: boolean;
    resumableReplies: number;
    polling: PollingState;
    /** When polling entered its current state (ISO 8601) */
    pollingSince: string;
    /** The class of the last polling error, e.g. `GrammyError 409`; never its text */
    pollingErrorClass: string | null;
    /**
     * The Hub lane breakers: null until the Gemini platform is first used (no
     * breaker has seen a request yet), empty without a Hub or own Vertex
     */
    hubCircuits: readonly HubCircuitHealth[] | null;
}

/** GET /api/public/web-config */
export interface WebConfigResponse {
    webLoginEnabled: boolean;
    botUsername: string | null;
    miniAppUrl: string | null;
}

/** POST /api/auth/code */
export interface WebLoginResponse {
    user: PanelUser;
    isOwner: boolean;
    expiresAt: string;
    sessionId?: string;
}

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
