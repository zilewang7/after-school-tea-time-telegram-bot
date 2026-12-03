/**
 * Types of the long-thinking view (design §5): the stored link row, the live
 * in-memory stream entry, the page document and the public API response.
 *
 * Only `ThinkingLinkRef` leaves this module boundary — it is what the bot renders
 * into the link message (design §7). Everything else is read by the two public
 * entries and the page renderer here.
 */

export type { ThinkingAttemptInput, ThinkingLinkRef } from '../../shared/thinking-page.js';
export type { ThinkingStreamEntry } from '../../services/thinking-stream.js';

/** One row of the raw `thinking_links` table (design §5.1) */
export interface ThinkingLinkRow {
    token: string;
    chatId: number;
    firstMessageId: number;
    /** 1-based version id, the same value as `ResponseVersion.versionId` */
    versionId: number;
    model: string | null;
    /** ISO timestamp */
    createdAt: string;
}

/** Creating (or reusing) the link of one reply version */
export interface BeginThinkingLinkInput {
    chatId: number;
    firstMessageId: number;
    versionId: number;
    model: string;
}

/** How the page and the API describe the thinking stream (design §5.4) */
export type ThinkingStatus = 'generating' | 'done' | 'interrupted' | 'unavailable';

/** What `GET /api/public/thinking/<token>` answers */
export interface PublicThinkingResponse {
    token: string;
    model: string | null;
    /** ISO timestamp of the link, not of the reference */
    createdAt: string;
    /** The thinking stream has ended */
    done: boolean;
    status: ThinkingStatus;
    /** The version's error line (stopped / failed) when it has one */
    errorMessage: string | null;
    /** Full text, only when the request carries no `after` */
    text: string;
    /** Increment, only when the request carries an in-range `after` */
    delta?: string;
    /** The `after` to poll with next time */
    next: number;
    /** The caller's `after` was out of range: replace the whole text instead */
    reset?: boolean;
}

/** Everything the SSR page needs: the stored link plus the current text */
export interface ThinkingDocument {
    row: ThinkingLinkRow;
    model: string | null;
    createdAt: string;
    done: boolean;
    status: ThinkingStatus;
    errorMessage: string | null;
    text: string;
}
