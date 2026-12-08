/**
 * In-memory registry and synchronous CAS state machine for mid-reply
 * interjections (design 2026-1207-1510 §5).
 *
 * All state transitions run synchronously (zero awaits inside CAS helpers) so
 * single-threaded JS execution guarantees mutual exclusion between:
 * - tool-loop draining (`claimPendingInterjections` / `markClaimedInterjectionsInjected`)
 * - user clicking `[单独回复]` (`tryPromoteInterjectionToStandalone`)
 * - loop exit closing (`closeInterjectionChannel` / `takeFallbackInterjections`)
 */
import { randomBytes } from 'node:crypto';
import type { Context } from 'grammy';
import type { ModelCapabilities } from '../../ai/types.js';
import { getInterjectionMaxPerSession } from '../../config/tuning.js';
import type { ContextNumbering } from '../context-assembly.js';
import type { ContextIndexEntry } from '../context-index.js';

export type ChannelPhase = 'accepting' | 'closed';

export type InterjectionEntryStatus =
    | 'pending'
    | 'claimed'
    | 'injected'
    | 'promoted_standalone'
    | 'fallback_standalone'
    | 'cancelled';

export interface InterjectionEntry {
    readonly id: string;
    readonly chatId: number;
    readonly anchorCtx: Context;
    readonly anchorMessageId: number;
    readonly earlierMessageIds: readonly number[];
    readonly senderUserId: number;
    readonly enqueuedAt: number;
    /**
     * When false (e.g. `/add`), the entry steers the live reply if another tool
     * round runs, but never spawns a new standalone AI reply on channel close.
     */
    readonly allowStandaloneFallback: boolean;
    status: InterjectionEntryStatus;
    /** Transient status message id (never written to DB) */
    noticeMessageId: number | null;
    /** Resolves once the transient notice send finishes */
    noticeReady: Promise<number | null>;
    claimedAtRound?: number;
}

export interface InterjectionChannel {
    readonly sessionKey: string;
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly userMessageId: number;
    readonly rootId: number;
    readonly conversationRootIds: readonly number[];
    readonly createdAt: number;
    readonly capabilities: ModelCapabilities;
    readonly chatTitle: string | null;
    readonly signal: AbortSignal;
    /** Messages already included in the active reply context (prevents double injection) */
    readonly includedMessageIds: Set<number>;
    /** Messages explicitly promoted out via `单独回复` (excluded from passive tree scan) */
    readonly excludedFromPassiveScan: Set<number>;
    /** Context numbering mutated in place as `#N+1` entries are appended */
    readonly contextNumbering: ContextNumbering;
    /** Mutable backing map shared with ReplyToolContext.contextIndex */
    readonly mutableContextIndex: Map<number, ContextIndexEntry>;
    /** `#N -> messageId` published via setContextNumbering for display links */
    readonly displayNumbering: Map<number, number>;
    /** Optional UI hook to flash a status line on the main reply when injected */
    readonly onInjectedStatus?: () => void;
    /** Optional hook to sync updated numbering/contextIndex onto resumeFacts */
    readonly onResumeFactsSync?: () => void;
    phase: ChannelPhase;
    entries: InterjectionEntry[];
    fallbackQueue: InterjectionEntry[];
    /** Context-only entries (`/add`) that missed the final round and need notice cleanup + 👌 */
    missedContextOnlyQueue: InterjectionEntry[];
    acceptedTriggerCount: number;
    lastClaimedEntries: InterjectionEntry[];
}

export interface OpenInterjectionChannelInput {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly userMessageId: number;
    readonly rootId: number;
    readonly conversationRootIds: readonly number[];
    readonly capabilities: ModelCapabilities;
    readonly chatTitle: string | null;
    readonly signal: AbortSignal;
    readonly includedMessageIds: Set<number>;
    readonly contextNumbering: ContextNumbering;
    readonly mutableContextIndex: Map<number, ContextIndexEntry>;
    readonly displayNumbering: Map<number, number>;
    readonly onInjectedStatus?: () => void;
    readonly onResumeFactsSync?: () => void;
}

export interface EnqueueInterjectionInput {
    readonly anchorCtx: Context;
    readonly anchorMessageId: number;
    readonly earlierMessageIds: readonly number[];
    readonly senderUserId: number;
    /** Defaults to true; pass false for context-only commands like `/add` */
    readonly allowStandaloneFallback?: boolean;
    readonly startNoticeSend: (entryId: string) => Promise<number | null>;
}

export type EnqueueInterjectionResult =
    | { readonly accepted: true; readonly entry: InterjectionEntry }
    | { readonly accepted: false; readonly reason: 'closed' | 'limit' };

export type PromoteInterjectionResult =
    | { readonly kind: 'promoted'; readonly entry: InterjectionEntry; readonly channel: InterjectionChannel }
    | { readonly kind: 'forbidden' }
    | { readonly kind: 'expired' }
    | {
          readonly kind: 'already_handled';
          readonly status: Exclude<InterjectionEntryStatus, 'pending'>;
          readonly entry: InterjectionEntry;
      };

/** Bounded recent entry table so rapid repeat clicks still see an accurate status toast */
const MAX_TRACKED_ENTRIES = 500;

const channelsBySessionKey = new Map<string, InterjectionChannel>();
const entriesById = new Map<string, { readonly channel: InterjectionChannel; readonly entry: InterjectionEntry }>();

const sessionKeyOf = (chatId: number, firstMessageId: number): string => `${chatId}:${firstMessageId}`;

/** 10 hex chars = 40 bits of entropy; `itj:solo:<10>` is 19 bytes (well under 64B limit) */
const generateEntryId = (): string => randomBytes(5).toString('hex');

const rememberEntry = (channel: InterjectionChannel, entry: InterjectionEntry): void => {
    if (entriesById.size >= MAX_TRACKED_ENTRIES) {
        const oldestKey = entriesById.keys().next().value;
        if (oldestKey !== undefined) entriesById.delete(oldestKey);
    }
    entriesById.set(entry.id, { channel, entry });
};

/** Register a new accepting interjection channel for an active tool-capable chat session */
export const openInterjectionChannel = (input: OpenInterjectionChannelInput): InterjectionChannel => {
    const sessionKey = sessionKeyOf(input.chatId, input.firstMessageId);
    const existing = channelsBySessionKey.get(sessionKey);
    if (existing !== undefined) {
        closeInterjectionChannel(existing);
    }

    const channel: InterjectionChannel = {
        sessionKey,
        chatId: input.chatId,
        firstMessageId: input.firstMessageId,
        userMessageId: input.userMessageId,
        rootId: input.rootId,
        conversationRootIds:
            input.conversationRootIds.length > 0 ? [...input.conversationRootIds] : [input.rootId],
        createdAt: Date.now(),
        capabilities: input.capabilities,
        chatTitle: input.chatTitle,
        signal: input.signal,
        includedMessageIds: input.includedMessageIds,
        excludedFromPassiveScan: new Set(),
        contextNumbering: input.contextNumbering,
        mutableContextIndex: input.mutableContextIndex,
        displayNumbering: input.displayNumbering,
        onInjectedStatus: input.onInjectedStatus,
        onResumeFactsSync: input.onResumeFactsSync,
        phase: 'accepting',
        entries: [],
        fallbackQueue: [],
        missedContextOnlyQueue: [],
        acceptedTriggerCount: 0,
        lastClaimedEntries: [],
    };
    channelsBySessionKey.set(sessionKey, channel);
    return channel;
};

/** Lookup an accepting channel by its BotMessageSession key */
export const getAcceptingChannelBySession = (
    chatId: number,
    firstMessageId: number
): InterjectionChannel | null => {
    const channel = channelsBySessionKey.get(sessionKeyOf(chatId, firstMessageId));
    return channel !== undefined && channel.phase === 'accepting' ? channel : null;
};

/** List all accepting channels in a chat */
export const listAcceptingChannels = (chatId: number): InterjectionChannel[] => {
    const result: InterjectionChannel[] = [];
    for (const channel of channelsBySessionKey.values()) {
        if (channel.chatId === chatId && channel.phase === 'accepting') {
            result.push(channel);
        }
    }
    return result;
};

/**
 * Synchronously enqueue a trigger interjection into an accepting channel.
 * Returns `{ accepted: false }` when the channel already closed or hit its cap.
 */
export const tryEnqueueInterjection = (
    channel: InterjectionChannel,
    input: EnqueueInterjectionInput
): EnqueueInterjectionResult => {
    if (channel.phase !== 'accepting') {
        return { accepted: false, reason: 'closed' };
    }
    if (channel.acceptedTriggerCount >= getInterjectionMaxPerSession()) {
        return { accepted: false, reason: 'limit' };
    }

    const id = generateEntryId();
    const entry: InterjectionEntry = {
        id,
        chatId: channel.chatId,
        anchorCtx: input.anchorCtx,
        anchorMessageId: input.anchorMessageId,
        earlierMessageIds: [...input.earlierMessageIds],
        senderUserId: input.senderUserId,
        enqueuedAt: Date.now(),
        allowStandaloneFallback: input.allowStandaloneFallback ?? true,
        status: 'pending',
        noticeMessageId: null,
        noticeReady: Promise.resolve(null),
    };

    channel.acceptedTriggerCount += 1;
    channel.entries.push(entry);
    rememberEntry(channel, entry);

    // Kick off transient notice delivery after synchronous enrollment
    entry.noticeReady = input
        .startNoticeSend(id)
        .then((messageId) => {
            entry.noticeMessageId = messageId;
            return messageId;
        })
        .catch(() => null);

    return { accepted: true, entry };
};

/**
 * Synchronously claim all currently `pending` trigger entries for the upcoming
 * tool round. Any concurrent `[单独回复]` click after this sees `claimed`.
 */
export const claimPendingInterjections = (
    channel: InterjectionChannel,
    roundNumber: number
): InterjectionEntry[] => {
    const claimed: InterjectionEntry[] = [];
    for (const entry of channel.entries) {
        if (entry.status !== 'pending') continue;
        entry.status = 'claimed';
        entry.claimedAtRound = roundNumber;
        claimed.push(entry);
    }
    channel.lastClaimedEntries = claimed;
    return claimed;
};

/**
 * Synchronously mark the most recently claimed entries as `injected` once
 * committed into the next round request. Returns the transitioned entries.
 */
export const markClaimedInterjectionsInjected = (
    channel: InterjectionChannel
): InterjectionEntry[] => {
    const injected: InterjectionEntry[] = [];
    for (const entry of channel.lastClaimedEntries) {
        if (entry.status !== 'claimed') continue;
        entry.status = 'injected';
        injected.push(entry);
    }
    channel.lastClaimedEntries = [];
    return injected;
};

/**
 * Synchronously attempt to promote a pending interjection to a standalone reply
 * when a user clicks `[单独回复]`.
 */
export const tryPromoteInterjectionToStandalone = (
    entryId: string,
    clickerUserId: number | undefined,
    isGroup: boolean,
    isOwner: boolean
): PromoteInterjectionResult => {
    const record = entriesById.get(entryId);
    if (record === undefined) {
        return { kind: 'expired' };
    }

    const { channel, entry } = record;
    if (!entry.allowStandaloneFallback) {
        return { kind: 'expired' };
    }
    if (isGroup && clickerUserId !== entry.senderUserId && !isOwner) {
        return { kind: 'forbidden' };
    }

    if (entry.status !== 'pending') {
        return {
            kind: 'already_handled',
            status: entry.status,
            entry,
        };
    }

    entry.status = 'promoted_standalone';
    channel.excludedFromPassiveScan.add(entry.anchorMessageId);
    for (const earlierId of entry.earlierMessageIds) {
        channel.excludedFromPassiveScan.add(earlierId);
    }
    return { kind: 'promoted', entry, channel };
};

/**
 * Synchronously close an interjection channel when no further tool round can
 * happen (final round, loop error, user stop, or pre-stream failure).
 *
 * Any entry still in `pending` or `claimed` (claimed but never committed as
 * `injected`) is atomically moved to `fallback_standalone` so no trigger is
 * ever swallowed. Idempotent.
 */
export const closeInterjectionChannel = (channel: InterjectionChannel): void => {
    if (channel.phase === 'closed') return;
    channel.phase = 'closed';
    channelsBySessionKey.delete(channel.sessionKey);

    for (const entry of channel.entries) {
        if (entry.status === 'pending' || entry.status === 'claimed') {
            if (entry.allowStandaloneFallback) {
                entry.status = 'fallback_standalone';
                channel.fallbackQueue.push(entry);
            } else {
                entry.status = 'cancelled';
                channel.missedContextOnlyQueue.push(entry);
            }
        }
    }
    channel.lastClaimedEntries = [];
};

/** Synchronously drain the entries that missed the last round for fallback dispatch */
export const takeFallbackInterjections = (channel: InterjectionChannel): InterjectionEntry[] => {
    if (channel.fallbackQueue.length === 0) return [];
    const items = channel.fallbackQueue;
    channel.fallbackQueue = [];
    return items;
};

/** Synchronously drain context-only entries (`/add`) that missed the last round */
export const takeMissedContextOnlyInterjections = (
    channel: InterjectionChannel
): InterjectionEntry[] => {
    if (channel.missedContextOnlyQueue.length === 0) return [];
    const items = channel.missedContextOnlyQueue;
    channel.missedContextOnlyQueue = [];
    return items;
};

/** Reset in-memory registries (offline tests only) */
export const clearInterjectionStoreForTests = (): void => {
    channelsBySessionKey.clear();
    entriesById.clear();
};
