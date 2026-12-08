/**
 * Luoxu group chat history archive search, context expansion, sender lookup,
 * and Owner-only read-only SQL DTOs shared between the panel API and Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export const HISTORY_PANEL_SEARCH_DEFAULT_LIMIT = 30;
export const HISTORY_PANEL_SEARCH_MAX_LIMIT = 100;
export const HISTORY_PANEL_AROUND_DEFAULT = 10;
export const HISTORY_PANEL_AROUND_MAX = 25;
export const HISTORY_PANEL_SQL_DEFAULT_LIMIT = 50;
export const HISTORY_PANEL_SQL_MAX_LIMIT = 200;
export const HISTORY_PANEL_SQL_MAX_CHARS = 4000;
export const HISTORY_PANEL_QUERY_MAX_CHARS = 500;
export const HISTORY_PANEL_SENDER_QUERY_MAX_CHARS = 100;

export interface HistoryHighlightSegment {
    readonly text: string;
    readonly highlight: boolean;
}

export interface HistoryStatsResponse {
    readonly chatId: number;
    readonly channelId: number | null;
    readonly indexed: boolean;
    readonly groupName: string | null;
    readonly messages: number;
    readonly firstTimestamp: string | null;
    readonly lastTimestamp: string | null;
    readonly canIncludeDeleted: boolean;
    readonly canRunSql: boolean;
}

export interface HistorySearchHitView {
    readonly messageId: number;
    readonly timestamp: string;
    readonly fromId: number | null;
    readonly fromName: string;
    readonly segments: readonly HistoryHighlightSegment[];
    readonly editedAt: string | null;
    /** Strictly omitted for non-Owner responses (Decision 3A). */
    readonly deletedAt?: string | null;
    readonly hasOcr: boolean;
    readonly telegramUrl: string | null;
}

export interface HistorySearchResponse {
    readonly chatId: number;
    readonly hits: readonly HistorySearchHitView[];
    readonly hasMore: boolean;
    readonly nextEndTimestamp: number | null;
    readonly includeDeleted: boolean;
}

export interface HistoryAroundMediaView {
    readonly type: string;
    readonly mime: string | null;
    readonly size: number | null;
    readonly duration: number | null;
    readonly fileName: string | null;
    readonly imageCount: number | null;
}

export interface HistoryAroundMessageView {
    readonly messageId: number;
    readonly date: string | null;
    readonly senderId: number | null;
    readonly senderName: string;
    readonly senderIsBot: boolean;
    readonly text: string;
    readonly ocrExcerpt: string | null;
    readonly replyToId: number | null;
    readonly media: HistoryAroundMediaView | null;
    readonly deleted: boolean;
    readonly telegramUrl: string | null;
}

export interface HistoryAroundResponse {
    readonly chatId: number;
    readonly anchorMessageId: number;
    readonly messages: readonly HistoryAroundMessageView[];
}

export interface HistorySenderView {
    readonly uid: number;
    readonly name: string;
}

export interface HistorySendersResponse {
    readonly chatId: number;
    readonly senders: readonly HistorySenderView[];
}

export interface HistoryMessageImageView {
    readonly which: string;
    readonly source: 'media' | 'rich' | 'preview' | 'page';
    readonly kind: string;
    readonly mime: string;
    readonly size: number | null;
    readonly width: number | null;
    readonly height: number | null;
    readonly duration: number | null;
    readonly fileName: string | null;
}

export interface HistoryMessageImagesResponse {
    readonly chatId: number;
    readonly messageId: number;
    readonly images: readonly HistoryMessageImageView[];
    readonly media: HistoryAroundMediaView | null;
}

export type HistorySqlScope = 'chat' | 'all';

export interface HistorySqlRequest {
    readonly sql: string;
    readonly scope?: HistorySqlScope;
    readonly limit?: number;
}

export interface HistorySqlResponse {
    readonly columns: readonly string[];
    readonly rows: readonly (readonly unknown[])[];
    readonly truncated: boolean;
    readonly elapsedMs: number;
}
