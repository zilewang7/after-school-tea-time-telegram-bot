/**
 * Incremental reply-tree extraction and rendering for mid-reply interjections
 * (design 2026-1207-1510 §6).
 *
 * Combines:
 * 1. Actively claimed trigger interjections (`claimPendingInterjections`)
 * 2. Passively added non-trigger messages in the same reply tree (bounded cap)
 *
 * Waits up to `getInterjectionMediaWaitMs()` (abortable via session signal) for
 * pending media/preview/OCR, continues `#N` numbering, updates `contextIndex`
 * and `setContextNumbering`, and builds UnifiedMessage[] with wire neutralization.
 */
import type { UnifiedMessage } from '../../ai/types.js';
import {
    getInterjectionMaxPassivePerRound,
    getInterjectionMediaWaitMs,
} from '../../config/tuning.js';
import {
    findChildMessageIds,
    findChildMessages,
    getContextMessage,
    loadContextExclusions,
    type ContextMessage,
} from '../../db/queries/context-queries.js';
import { getRepliesHistory } from '../../services/context-history-service.js';
import { isRecentSummonCommand } from '../../shared/chat-command-parser.js';
import { isVideoMediaHint } from '../../shared/media-hint.js';
import {
    getRepliesInFlight,
    isAsyncFileSavePending,
    isAsyncOcrPending,
    isAsyncPreviewPending,
    setContextNumbering,
} from '../../state.js';
import { isSubImage } from '../context-assembly.js';
import { buildInterjectionUserTurns } from '../context-builder.js';
import {
    claimPendingInterjections,
    type InterjectionChannel,
    type InterjectionEntry,
} from './interjection-store.js';

const MEDIA_POLL_INTERVAL_MS = 100;

const INTERJECTION_INTRO_HEADER =
    '[system] 以下是在你处理当前回复期间，对话中新增的消息' +
    '（请结合这些新信息调整或补充你接下来的工具调用与最终回答）：\n';

/** Wait up to `timeoutMs` for pending media/preview/OCR on newly arrived messages */
const awaitBoundedInterjectionMedia = async (
    chatId: number,
    messageIds: readonly number[],
    signal: AbortSignal,
    awaitOcr: boolean
): Promise<void> => {
    if (messageIds.length === 0 || signal.aborted) return;

    const children = await findChildMessageIds(chatId, [...messageIds]);
    const allIds = [...new Set([...messageIds, ...children])];
    const hasPending = (): boolean =>
        allIds.some(
            (id) =>
                isAsyncFileSavePending(chatId, id) ||
                isAsyncPreviewPending(chatId, id) ||
                (awaitOcr && isAsyncOcrPending(chatId, id))
        );

    if (!hasPending()) return;

    const deadline = Date.now() + getInterjectionMediaWaitMs();
    while (!signal.aborted && Date.now() < deadline && hasPending()) {
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, MEDIA_POLL_INTERVAL_MS);
            const onAbort = (): void => {
                clearTimeout(timer);
                resolve();
            };
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }
};

/** Collect newly added non-trigger user messages in the channel's reply trees */
const collectPassiveTreeMessages = async (
    channel: InterjectionChannel,
    exclusions: ReadonlySet<number>,
    activeMessageIds: ReadonlySet<number>
): Promise<ContextMessage[]> => {
    const otherInFlight = new Set(
        getRepliesInFlight(channel.chatId).filter(
            (id) => id !== channel.userMessageId && !activeMessageIds.has(id)
        )
    );
    const candidatesById = new Map<number, ContextMessage>();

    for (const rootId of channel.conversationRootIds) {
        const treeMessages = await getRepliesHistory(channel.chatId, rootId, {
            excludeSelf: false,
            recover: false,
            exclusions,
        });
        for (const message of treeMessages) {
            if (message.fromBotSelf) continue;
            if (isSubImage(message)) continue;
            if (channel.includedMessageIds.has(message.messageId)) continue;
            if (channel.excludedFromPassiveScan.has(message.messageId)) continue;
            if (activeMessageIds.has(message.messageId)) continue;
            if (otherInFlight.has(message.messageId)) continue;
            candidatesById.set(message.messageId, message);
        }
    }

    const sorted = [...candidatesById.values()].sort((left, right) => left.messageId - right.messageId);
    const maxPassive = getInterjectionMaxPassivePerRound();
    return sorted.length > maxPassive ? sorted.slice(-maxPassive) : sorted;
};

/** Collect all message IDs owned by the claimed active entries */
const messageIdsOfEntries = (entries: readonly InterjectionEntry[]): number[] => {
    const ids = new Set<number>();
    for (const entry of entries) {
        for (const earlierId of entry.earlierMessageIds) {
            ids.add(earlierId);
        }
        ids.add(entry.anchorMessageId);
    }
    return [...ids];
};

interface ActiveExpansion {
    /** All active message ids (anchors, earlier burst members, and linked subtrees) */
    readonly ids: Set<number>;
    /** Linked messages pulled by `/chat r` or `/add r` whose video media stays omitted */
    readonly recentOmittedVideoIds: Set<number>;
}

/**
 * Expand claimed active entries across their outgoing `message_links` and child
 * subtrees so `/add N`, `/add a`, `/add r`, and `/add <link>` deliver every
 * attached message even when replying directly to an unpersisted streaming bot
 * message or when more than `maxPassivePerRound` messages were attached.
 */
const expandActiveEntrySubtrees = async (
    channel: InterjectionChannel,
    seedIds: readonly number[],
    exclusions: ReadonlySet<number>
): Promise<ActiveExpansion> => {
    const ids = new Set<number>();
    const recentLinkedIds = new Set<number>();
    const recentOmittedVideoIds = new Set<number>();
    if (seedIds.length === 0) return { ids, recentOmittedVideoIds };

    const visited = new Set<number>();
    const commandByMessageId = new Map<number, string | null>();
    let level: number[] = [];

    for (const seedId of seedIds) {
        if (visited.has(seedId) || seedId === channel.firstMessageId) continue;
        visited.add(seedId);
        const seedRow = await getContextMessage(channel.chatId, seedId);
        if (seedRow !== null) {
            commandByMessageId.set(seedId, seedRow.chatCommand);
            if (!channel.includedMessageIds.has(seedId) && !exclusions.has(seedId)) {
                ids.add(seedId);
            }
            // Keep the command's reply target in the active set if it has not
            // entered the context yet (so passive caps cannot drop `/add N`'s anchor).
            if (
                seedRow.chatCommand !== null &&
                seedRow.replyToId !== null &&
                seedRow.replyToId !== channel.firstMessageId &&
                !channel.includedMessageIds.has(seedRow.replyToId) &&
                !exclusions.has(seedRow.replyToId)
            ) {
                const targetRow = await getContextMessage(channel.chatId, seedRow.replyToId);
                if (targetRow !== null && !isSubImage(targetRow)) {
                    ids.add(targetRow.messageId);
                    if (
                        isRecentSummonCommand(seedRow.chatCommand) &&
                        isVideoMediaHint(targetRow.mediaHint)
                    ) {
                        recentOmittedVideoIds.add(targetRow.messageId);
                    }
                }
            }
            level.push(seedId);
        }
    }

    while (level.length > 0) {
        const children = await findChildMessages(channel.chatId, level, commandByMessageId);
        for (const recentId of children.recentLinkedIds) {
            recentLinkedIds.add(recentId);
        }

        const nextLevel: number[] = [];
        for (const childId of children.ids) {
            if (visited.has(childId) || childId === channel.firstMessageId) continue;
            visited.add(childId);
            const childRow = await getContextMessage(channel.chatId, childId);
            if (childRow === null) continue;
            commandByMessageId.set(childId, childRow.chatCommand);
            if (!channel.includedMessageIds.has(childId) && !exclusions.has(childId)) {
                ids.add(childId);
            }
            if (recentLinkedIds.has(childId) && isVideoMediaHint(childRow.mediaHint)) {
                recentOmittedVideoIds.add(childId);
            }
            nextLevel.push(childId);
        }
        level = nextLevel;
    }

    return { ids, recentOmittedVideoIds };
};

/**
 * Drain active interjections + passive reply-tree additions for the upcoming
 * tool round. Returns an empty array when nothing new arrived.
 */
export const drainInterjectionsForNextRound = async (
    channel: InterjectionChannel,
    roundNumber: number
): Promise<readonly UnifiedMessage[]> => {
    if (channel.signal.aborted) return [];

    // Synchronous CAS: claims all currently pending trigger entries
    const claimedEntries = claimPendingInterjections(channel, roundNumber);
    const seedActiveIds = messageIdsOfEntries(claimedEntries);

    const exclusions = await loadContextExclusions(channel.chatId);
    const activeExpansion = await expandActiveEntrySubtrees(channel, seedActiveIds, exclusions);
    const passiveMessages = await collectPassiveTreeMessages(
        channel,
        exclusions,
        activeExpansion.ids
    );

    const candidateIds = new Set<number>(activeExpansion.ids);
    const recentOmittedIds = new Set<number>(activeExpansion.recentOmittedVideoIds);
    for (const passive of passiveMessages) {
        candidateIds.add(passive.messageId);
        if (passive.mediaOmitted) {
            recentOmittedIds.add(passive.messageId);
        }
    }

    if (candidateIds.size === 0) return [];

    const orderedIds = [...candidateIds].sort((left, right) => left - right);

    // Bounded wait for freshly arrived media/preview/OCR before reading rows;
    // skip messages whose video media is omitted (`/add r` / `/chat r`).
    const mediaWaitIds = orderedIds.filter((id) => !recentOmittedIds.has(id));
    await awaitBoundedInterjectionMedia(
        channel.chatId,
        mediaWaitIds,
        channel.signal,
        !channel.capabilities.supportsImageInput
    );
    if (channel.signal.aborted) return [];

    // Re-read fresh rows from DB so edits and newly downloaded media are visible.
    // Passive messages never include bot rows; explicitly attached active subtrees
    // (e.g. `/add <link>`) may include historical bot turns from the spliced thread.
    const freshMessages: ContextMessage[] = [];
    for (const messageId of orderedIds) {
        const fresh = await getContextMessage(channel.chatId, messageId);
        if (fresh === null || isSubImage(fresh)) continue;
        if (fresh.fromBotSelf && !activeExpansion.ids.has(messageId)) continue;
        if (fresh.messageId === channel.firstMessageId) continue;
        if (recentOmittedIds.has(messageId) && isVideoMediaHint(fresh.mediaHint)) {
            fresh.mediaOmitted = true;
        }
        freshMessages.push(fresh);
    }
    if (freshMessages.length === 0) return [];

    for (const message of freshMessages) {
        channel.includedMessageIds.add(message.messageId);
    }

    const built = await buildInterjectionUserTurns({
        chatId: channel.chatId,
        messages: freshMessages,
        numbering: channel.contextNumbering,
        exclusions,
        capabilities: channel.capabilities,
        chatTitle: channel.chatTitle,
        introText: INTERJECTION_INTRO_HEADER,
    });

    // Update shared contextIndex and published `#N -> messageId` links in place
    for (const entry of built.appendedEntries) {
        channel.mutableContextIndex.set(entry.number, entry);
        channel.displayNumbering.set(entry.number, entry.messageId);
    }
    setContextNumbering(channel.chatId, channel.userMessageId, new Map(channel.displayNumbering));
    channel.onResumeFactsSync?.();

    return built.messages;
};
