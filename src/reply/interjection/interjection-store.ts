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
import {
    consumePendingEditWhileProcessing,
    getRepliesInFlight,
    isBotReplyInFlight,
} from '../../state.js';
import type { LegendKey } from '../../shared/context-markers.js';
import type { ContextIndexEntry } from '../context-index.js';
import {
    snapshotOfContextMessage,
    type RenderedMessageSnapshot,
} from './interjection-edit-diff.js';

export type ChannelPhase = 'accepting' | 'closed';

export type SiblingReplyStatus = 'in_flight' | 'completed' | 'interrupted';

/** Whether a persisted bot reply row already carries visible body/media/widget content */
export const botReplyHasContent = (message: {
    readonly text: string | null;
    readonly file: Buffer | null;
    readonly fileUniqueId: string | null;
    readonly mediaHint: string | null;
}): boolean =>
    (message.text ?? '').trim().length > 0 ||
    message.file !== null ||
    message.fileUniqueId !== null ||
    Boolean(message.mediaHint?.startsWith('a file: ')) ||
    Boolean(message.mediaHint?.startsWith('a widget'));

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
    /** Messages committed to at least one model round (initial context + marked-injected drains) */
    readonly committedMessageIds: Set<number>;
    /** Mid-reply interjection messages successfully committed into at least one model round */
    readonly injectedMessageIds: Set<number>;
    /** Active trigger interjection anchor IDs (allowStandaloneFallback === true) committed into a model round */
    readonly activeInterjectionAnchorIds: Set<number>;
    /** Messages added by the latest drain, awaiting round commit via `markClaimedInterjectionsInjected` */
    readonly pendingDrainedMessageIds: Set<number>;
    /** Snapshots of messages already rendered into the model context (for mid-reply edit diffs) */
    readonly renderedSnapshots: Map<number, RenderedMessageSnapshot>;
    /** Context message IDs edited while this channel is accepting, awaiting next drain */
    readonly dirtyEditedMessageIds: Set<number>;
    /** Edit snapshots produced by the latest drain, committed on `markClaimedInterjectionsInjected` */
    readonly pendingEditDrainSnapshots: Map<number, RenderedMessageSnapshot>;
    /** Last reported live status of sibling bot replies already present in this context */
    readonly reportedSiblingReplyStatus: Map<number, SiblingReplyStatus>;
    /** Sibling bot reply statuses staged by the latest drain, committed on `markClaimedInterjectionsInjected` */
    readonly pendingSiblingReplyStatus: Map<number, SiblingReplyStatus>;
    /** Context user message IDs already reported as being answered by another session */
    readonly reportedInFlightUserMessageIds: Set<number>;
    /** In-flight user message IDs staged by the latest drain, committed on `markClaimedInterjectionsInjected` */
    readonly pendingInFlightUserMessageIds: Set<number>;
    /**
     * Messages delegated to another standalone session (user clicked `[单独回复]`
     * or rejected by session cap). Still included in incremental context so the
     * model sees them, marked with `[system] another session is already replying to #N.`
     */
    readonly delegatedMessageIds: Set<number>;
    /** Context numbering mutated in place as `#N+1` entries are appended */
    readonly contextNumbering: ContextNumbering;
    /**
     * Format legend entries the model has been given in this reply (the
     * initial runtime block, then every drain): a drain announces only what
     * its markers add beyond these.
     */
    readonly announcedLegendKeys: Set<LegendKey>;
    /** Mutable backing map shared with ReplyToolContext.contextIndex */
    readonly mutableContextIndex: Map<number, ContextIndexEntry>;
    /** `#N -> messageId` published via setContextNumbering for display links */
    readonly displayNumbering: Map<number, number>;
    /** Optional UI hook to flash a status line on the main reply when injected */
    readonly onInjectedStatus?: () => void;
    /** Optional hook called whenever committed mid-reply interjection IDs are updated */
    readonly onInjectedCommitted?: (injectedMessageIds: readonly number[]) => void;
    /** Optional hook called whenever committed active trigger interjection anchor IDs are updated */
    readonly onActiveInterjectionCommitted?: (anchorIds: readonly number[]) => void;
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
    /** Previously committed interjection IDs carried across a resumed checkpoint */
    readonly initialInjectedMessageIds?: readonly number[];
    /** Previously committed active trigger interjection anchor IDs carried across a resumed checkpoint */
    readonly initialActiveInterjectionAnchorIds?: readonly number[];
    /** Legend entries the initial context's runtime block already carries */
    readonly initialLegendKeys?: readonly LegendKey[];
    readonly contextNumbering: ContextNumbering;
    readonly mutableContextIndex: Map<number, ContextIndexEntry>;
    readonly displayNumbering: Map<number, number>;
    readonly onInjectedStatus?: () => void;
    readonly onInjectedCommitted?: (injectedMessageIds: readonly number[]) => void;
    readonly onActiveInterjectionCommitted?: (anchorIds: readonly number[]) => void;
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
    | { readonly accepted: true; readonly alreadyIncluded: false; readonly entry: InterjectionEntry }
    | { readonly accepted: true; readonly alreadyIncluded: true }
    | { readonly accepted: false; readonly reason: 'closed' | 'limit' };

export interface CloseInterjectionChannelOptions {
    /** When true, the reply ended via error/abort and must not suppress late flushes */
    readonly failed?: boolean;
}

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
/** Keep recently committed message IDs briefly so late mention-batcher flushes after normal close do not duplicate */
const RECENTLY_ABSORBED_TTL_MS = 30_000;
const MAX_RECENTLY_ABSORBED = 500;

interface RecentlyAbsorbedRecord {
    readonly sessionKey: string;
    readonly expiresAt: number;
}

const channelsBySessionKey = new Map<string, InterjectionChannel>();
const entriesById = new Map<string, { readonly channel: InterjectionChannel; readonly entry: InterjectionEntry }>();
const recentlyAbsorbedByKey = new Map<string, RecentlyAbsorbedRecord>();

const sessionKeyOf = (chatId: number, firstMessageId: number): string => `${chatId}:${firstMessageId}`;
const messageKeyOf = (chatId: number, messageId: number): string => `${chatId}:${messageId}`;

/** Check whether every message in a trigger burst is already in `included` */
export const allMessageIdsIncluded = (
    included: ReadonlySet<number>,
    anchorMessageId: number,
    earlierMessageIds: readonly number[]
): boolean => included.has(anchorMessageId) && earlierMessageIds.every((id) => included.has(id));

const pruneExpiredRecentlyAbsorbed = (now: number): void => {
    for (const [key, record] of recentlyAbsorbedByKey) {
        if (record.expiresAt <= now) {
            recentlyAbsorbedByKey.delete(key);
        }
    }
};

const recordRecentlyAbsorbed = (channel: InterjectionChannel): void => {
    if (channel.committedMessageIds.size === 0) return;
    const now = Date.now();
    pruneExpiredRecentlyAbsorbed(now);
    const expiresAt = now + RECENTLY_ABSORBED_TTL_MS;
    for (const messageId of channel.committedMessageIds) {
        const key = messageKeyOf(channel.chatId, messageId);
        // Refresh insertion order so eviction always drops the stalest entries first
        recentlyAbsorbedByKey.delete(key);
        recentlyAbsorbedByKey.set(key, { sessionKey: channel.sessionKey, expiresAt });
    }
    while (recentlyAbsorbedByKey.size > MAX_RECENTLY_ABSORBED) {
        const oldestKey = recentlyAbsorbedByKey.keys().next().value;
        if (oldestKey === undefined) break;
        recentlyAbsorbedByKey.delete(oldestKey);
    }
};

const revokeRecentlyAbsorbed = (sessionKey: string): void => {
    for (const [key, record] of recentlyAbsorbedByKey) {
        if (record.sessionKey === sessionKey) {
            recentlyAbsorbedByKey.delete(key);
        }
    }
};

/**
 * Return true when every message in `[anchorMessageId, ...earlierMessageIds]` was
 * committed by a recently completed, non-aborted channel in this chat.
 */
export const areMessagesRecentlyAbsorbed = (
    chatId: number,
    anchorMessageId: number,
    earlierMessageIds: readonly number[]
): boolean => {
    const now = Date.now();
    const isAbsorbed = (messageId: number): boolean => {
        const key = messageKeyOf(chatId, messageId);
        const record = recentlyAbsorbedByKey.get(key);
        if (record === undefined) return false;
        if (record.expiresAt <= now) {
            recentlyAbsorbedByKey.delete(key);
            return false;
        }
        return true;
    };
    return isAbsorbed(anchorMessageId) && earlierMessageIds.every(isAbsorbed);
};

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

    const reportedSiblingReplyStatus = new Map<number, SiblingReplyStatus>();
    const initialInFlightUserIds = new Set(getRepliesInFlight(input.chatId));
    const reportedInFlightUserMessageIds = new Set<number>();
    for (const [messageId, message] of input.contextNumbering.byId.entries()) {
        if (message.fromBotSelf) {
            if (messageId === input.firstMessageId) continue;
            const status: SiblingReplyStatus = isBotReplyInFlight(input.chatId, messageId)
                ? 'in_flight'
                : botReplyHasContent(message)
                  ? 'completed'
                  : 'interrupted';
            reportedSiblingReplyStatus.set(messageId, status);
        } else if (messageId !== input.userMessageId && initialInFlightUserIds.has(messageId)) {
            reportedInFlightUserMessageIds.add(messageId);
        }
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
        committedMessageIds: new Set(input.includedMessageIds),
        injectedMessageIds: new Set(input.initialInjectedMessageIds ?? []),
        activeInterjectionAnchorIds: new Set(input.initialActiveInterjectionAnchorIds ?? []),
        pendingDrainedMessageIds: new Set(),
        renderedSnapshots: new Map(
            [...input.contextNumbering.byId.entries()].map(
                ([messageId, message]) => [messageId, snapshotOfContextMessage(message)] as const
            )
        ),
        dirtyEditedMessageIds: new Set(),
        pendingEditDrainSnapshots: new Map(),
        reportedSiblingReplyStatus,
        pendingSiblingReplyStatus: new Map(),
        reportedInFlightUserMessageIds,
        pendingInFlightUserMessageIds: new Set(),
        delegatedMessageIds: new Set(),
        contextNumbering: input.contextNumbering,
        announcedLegendKeys: new Set(input.initialLegendKeys ?? []),
        mutableContextIndex: input.mutableContextIndex,
        displayNumbering: input.displayNumbering,
        onInjectedStatus: input.onInjectedStatus,
        onInjectedCommitted: input.onInjectedCommitted,
        onActiveInterjectionCommitted: input.onActiveInterjectionCommitted,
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
 * Returns `{ accepted: true, alreadyIncluded: true }` when every message in a
 * normal trigger burst was already absorbed into `channel.includedMessageIds`
 * (checked before the session cap so capped sessions never duplicate-reply).
 * Returns `{ accepted: false }` when the channel already closed or hit its cap.
 */
export const tryEnqueueInterjection = (
    channel: InterjectionChannel,
    input: EnqueueInterjectionInput
): EnqueueInterjectionResult => {
    if (channel.phase !== 'accepting') {
        return { accepted: false, reason: 'closed' };
    }

    const allowStandaloneFallback = input.allowStandaloneFallback ?? true;

    // Short-circuit only for normal triggers (`allowStandaloneFallback: true`):
    // `/add` rows may have been scanned passively before `dealChatCommand` wrote
    // their `message_links`, so they must still reach `expandActiveEntrySubtrees`.
    if (
        allowStandaloneFallback &&
        allMessageIdsIncluded(channel.includedMessageIds, input.anchorMessageId, input.earlierMessageIds)
    ) {
        return { accepted: true, alreadyIncluded: true };
    }

    if (channel.acceptedTriggerCount >= getInterjectionMaxPerSession()) {
        // Rejected normal triggers fall through to a standalone reply; mark them
        // as delegated so incremental context annotates them as handled elsewhere.
        if (allowStandaloneFallback) {
            channel.delegatedMessageIds.add(input.anchorMessageId);
            for (const earlierId of input.earlierMessageIds) {
                channel.delegatedMessageIds.add(earlierId);
            }
        }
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
        allowStandaloneFallback,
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

    return { accepted: true, alreadyIncluded: false, entry };
};

/**
 * Synchronously claim all currently `pending` trigger entries for the upcoming
 * tool round. Any concurrent `[单独回复]` click after this sees `claimed`.
 */
export const claimPendingInterjections = (
    channel: InterjectionChannel,
    roundNumber: number
): InterjectionEntry[] => {
    if (channel.phase !== 'accepting') return [];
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
 * Synchronously settle claimed entries that contributed zero new messages to
 * the upcoming round (`injected` when already in `includedMessageIds`, or
 * `cancelled` when deleted/excluded) and prune them from `lastClaimedEntries`.
 */
export const settleClaimedInterjections = (
    channel: InterjectionChannel,
    entries: readonly InterjectionEntry[],
    targetStatus: 'injected' | 'cancelled'
): InterjectionEntry[] => {
    const settled: InterjectionEntry[] = [];
    const settledIds = new Set<string>();
    for (const entry of entries) {
        if (entry.status !== 'claimed') continue;
        entry.status = targetStatus;
        settled.push(entry);
        settledIds.add(entry.id);
    }
    if (settledIds.size > 0) {
        channel.lastClaimedEntries = channel.lastClaimedEntries.filter(
            (entry) => !settledIds.has(entry.id)
        );
    }
    return settled;
};

/**
 * Synchronously record newly drained message IDs as included (pending round
 * commit via `markClaimedInterjectionsInjected`) and claim any `pending`
 * trigger entries that arrived during the async drain wait and are now fully
 * covered by `channel.includedMessageIds`.
 */
export const recordDrainedMessagesAndClaimCovered = (
    channel: InterjectionChannel,
    messageIds: readonly number[],
    roundNumber: number,
    delegatedIds?: ReadonlySet<number>
): InterjectionEntry[] => {
    for (const messageId of messageIds) {
        channel.includedMessageIds.add(messageId);
        // Messages handled by another session are recorded as included for dedupe,
        // but must not enter committedMessageIds / recentlyAbsorbedByKey.
        if (!delegatedIds?.has(messageId)) {
            channel.pendingDrainedMessageIds.add(messageId);
        }
    }
    if (channel.phase !== 'accepting') return [];

    const newlyClaimed: InterjectionEntry[] = [];
    for (const entry of channel.entries) {
        if (entry.status !== 'pending') continue;
        // Never auto-claim `/add` entries without walking their `message_links`
        if (!entry.allowStandaloneFallback) continue;
        if (
            allMessageIdsIncluded(
                channel.includedMessageIds,
                entry.anchorMessageId,
                entry.earlierMessageIds
            )
        ) {
            entry.status = 'claimed';
            entry.claimedAtRound = roundNumber;
            channel.lastClaimedEntries.push(entry);
            newlyClaimed.push(entry);
        }
    }
    return newlyClaimed;
};

/**
 * Synchronously mark the most recently claimed entries as `injected` once
 * committed into the next round request, and promote drained message IDs into
 * `committedMessageIds`. Returns the transitioned entries.
 */
/**
 * Record an edit to a message in `chatId`. Any accepting channel that already
 * included `messageId` in its context queues it for a compact diff injection on
 * the next tool round.
 */
export const recordContextMessageEdit = (chatId: number, messageId: number): number => {
    let matched = 0;
    for (const channel of channelsBySessionKey.values()) {
        if (channel.chatId !== chatId || channel.phase !== 'accepting') continue;
        if (messageId === channel.firstMessageId) continue;
        if (!channel.includedMessageIds.has(messageId)) continue;
        channel.dirtyEditedMessageIds.add(messageId);
        matched += 1;
    }
    return matched;
};

/** Synchronously take and clear all dirty edited message IDs queued on this channel */
export const takeDirtyEditedMessageIds = (channel: InterjectionChannel): number[] => {
    if (channel.phase !== 'accepting' || channel.dirtyEditedMessageIds.size === 0) return [];
    const ids = [...channel.dirtyEditedMessageIds].sort((left, right) => left - right);
    channel.dirtyEditedMessageIds.clear();
    return ids;
};

/** Stage edit snapshots from the latest drain until the round commits */
export const recordDrainedEdits = (
    channel: InterjectionChannel,
    snapshots: ReadonlyMap<number, RenderedMessageSnapshot>
): void => {
    for (const [messageId, snapshot] of snapshots) {
        channel.pendingEditDrainSnapshots.set(messageId, snapshot);
    }
};

/** Check whether the latest drain staged any context edit diffs awaiting commit */
export const hasPendingDrainedEdits = (channel: InterjectionChannel): boolean =>
    channel.pendingEditDrainSnapshots.size > 0;

/** Stage sibling reply status updates from the latest drain until the round commits */
export const recordDrainedSiblingReplyStatus = (
    channel: InterjectionChannel,
    botStatuses: ReadonlyMap<number, SiblingReplyStatus>,
    inFlightUserIds: ReadonlySet<number>
): void => {
    for (const [messageId, status] of botStatuses) {
        channel.pendingSiblingReplyStatus.set(messageId, status);
    }
    for (const messageId of inFlightUserIds) {
        channel.pendingInFlightUserMessageIds.add(messageId);
    }
};

/**
 * Synchronously mark the most recently claimed entries as `injected` once
 * committed into the next round request, promote drained message IDs into
 * `committedMessageIds`, and commit staged edit snapshots. Returns the
 * transitioned trigger entries.
 */
export const markClaimedInterjectionsInjected = (
    channel: InterjectionChannel
): InterjectionEntry[] => {
    const injected: InterjectionEntry[] = [];
    for (const entry of channel.lastClaimedEntries) {
        if (entry.status !== 'claimed') continue;
        entry.status = 'injected';
        injected.push(entry);
        if (entry.allowStandaloneFallback === true) {
            channel.activeInterjectionAnchorIds.add(entry.anchorMessageId);
        }
    }
    channel.lastClaimedEntries = [];
    for (const messageId of channel.pendingDrainedMessageIds) {
        channel.committedMessageIds.add(messageId);
        channel.injectedMessageIds.add(messageId);
    }
    channel.pendingDrainedMessageIds.clear();

    if (channel.pendingEditDrainSnapshots.size > 0) {
        const triggerEditedAndDelivered = channel.pendingEditDrainSnapshots.has(channel.userMessageId);
        for (const [messageId, snapshot] of channel.pendingEditDrainSnapshots) {
            channel.renderedSnapshots.set(messageId, snapshot);
        }
        channel.pendingEditDrainSnapshots.clear();
        // If the trigger message's edit was delivered and no newer edit arrived since,
        // clear the post-finalize "edit detected" retry button flag.
        if (triggerEditedAndDelivered && !channel.dirtyEditedMessageIds.has(channel.userMessageId)) {
            consumePendingEditWhileProcessing(channel.chatId, channel.userMessageId);
        }
    }
    if (channel.pendingSiblingReplyStatus.size > 0) {
        for (const [messageId, status] of channel.pendingSiblingReplyStatus) {
            channel.reportedSiblingReplyStatus.set(messageId, status);
        }
        channel.pendingSiblingReplyStatus.clear();
    }
    if (channel.pendingInFlightUserMessageIds.size > 0) {
        for (const messageId of channel.pendingInFlightUserMessageIds) {
            channel.reportedInFlightUserMessageIds.add(messageId);
        }
        channel.pendingInFlightUserMessageIds.clear();
    }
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
    channel.delegatedMessageIds.add(entry.anchorMessageId);
    for (const earlierId of entry.earlierMessageIds) {
        channel.delegatedMessageIds.add(earlierId);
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
export const closeInterjectionChannel = (
    channel: InterjectionChannel,
    options?: CloseInterjectionChannelOptions
): void => {
    const failed = options?.failed === true || channel.signal.aborted;
    if (failed) {
        revokeRecentlyAbsorbed(channel.sessionKey);
    }
    if (channel.phase === 'closed') return;
    channel.phase = 'closed';
    channelsBySessionKey.delete(channel.sessionKey);

    if (!failed) {
        recordRecentlyAbsorbed(channel);
    }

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
    channel.pendingDrainedMessageIds.clear();
    channel.dirtyEditedMessageIds.clear();
    channel.pendingEditDrainSnapshots.clear();
    channel.pendingSiblingReplyStatus.clear();
    channel.pendingInFlightUserMessageIds.clear();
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
    recentlyAbsorbedByKey.clear();
};
