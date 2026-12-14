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
import { renderFormatLegend } from '../../ai/system-prompt/format-legend.js';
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
import type { LegendKey } from '../../shared/context-markers.js';
import { isVideoMediaHint } from '../../shared/media-hint.js';
import {
    getRepliesInFlight,
    isAsyncFileSavePending,
    isBotReplyInFlight,
    isAsyncOcrPending,
    isAsyncPreviewPending,
    setContextNumbering,
} from '../../state.js';
import { isSubImage } from '../context-assembly.js';
import { buildInterjectionEditTurns, buildInterjectionUserTurns, type InterjectionEditItem } from '../context-builder.js';
import {
    computeMessageEditDiff,
    snapshotOfContextMessage,
    type RenderedMessageSnapshot,
} from './interjection-edit-diff.js';
import {
    allMessageIdsIncluded,
    botReplyHasContent,
    claimPendingInterjections,
    recordDrainedEdits,
    recordDrainedMessagesAndClaimCovered,
    recordDrainedSiblingReplyStatus,
    settleClaimedInterjections,
    takeDirtyEditedMessageIds,
    type InterjectionChannel,
    type InterjectionEntry,
    type SiblingReplyStatus,
} from './interjection-store.js';

export interface DrainInterjectionCallbacks {
    /** Called when claimed entries are settled as already-included (`injected`) during drain */
    readonly onEntriesAlreadyIncluded?: (entries: readonly InterjectionEntry[]) => void;
    /** Called when claimed entries have no deliverable messages (deleted/excluded -> `cancelled`) */
    readonly onEntriesCancelled?: (entries: readonly InterjectionEntry[]) => void;
}

const MEDIA_POLL_INTERVAL_MS = 100;

const INTERJECTION_INTRO_HEADER =
    '[system] 以下是在你处理当前回复期间，对话中新增的消息' +
    '（仅作上下文补充，请按各条消息的标注决定如何使用或回应）：\n';

const ACTIVE_INTERJECTION_NOTE =
    '[system] 这条插话直接针对你正在生成的回复，请在后续工具调用或最终回答中回应它或使用其中的信息。';

/**
 * The drain's turns with the legend entries its markers call for that this
 * reply has not announced yet (in the initial runtime block or an earlier
 * drain), appended to the last turn and remembered on the channel.
 */
const withNewLegendEntries = (
    channel: InterjectionChannel,
    messages: readonly UnifiedMessage[],
    legendKeys: readonly LegendKey[]
): UnifiedMessage[] => {
    const freshKeys = legendKeys.filter((key) => !channel.announcedLegendKeys.has(key));
    const legend = renderFormatLegend(freshKeys);
    const last = messages.at(-1);
    if (legend === null || last === undefined) return [...messages];
    for (const key of freshKeys) channel.announcedLegendKeys.add(key);
    return [
        ...messages.slice(0, -1),
        { ...last, content: [...last.content, { type: 'text', text: legend }] },
    ];
};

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

interface TreeDeltaScan {
    /** Passive non-trigger tree additions (bounded by maxPassivePerRound) */
    readonly passiveMessages: readonly ContextMessage[];
    /** Tree messages already handled by another session (delegated or concurrent in-flight) */
    readonly delegatedMessages: readonly ContextMessage[];
}

/**
 * Scan the channel's reply trees for newly arrived user messages not yet in
 * `includedMessageIds`. Messages handled by another session are kept in
 * `delegatedMessages` (exempt from the passive cap) so they still enter context
 * with `[system] another session is already replying to #N.`
 */
const collectTreeDeltaMessages = async (
    channel: InterjectionChannel,
    exclusions: ReadonlySet<number>,
    activeMessageIds: ReadonlySet<number>
): Promise<TreeDeltaScan> => {
    const otherInFlight = new Set(
        getRepliesInFlight(channel.chatId).filter(
            (id) => id !== channel.userMessageId && !activeMessageIds.has(id)
        )
    );
    const passiveById = new Map<number, ContextMessage>();
    const delegatedById = new Map<number, ContextMessage>();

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
            if (activeMessageIds.has(message.messageId)) continue;
            if (
                channel.delegatedMessageIds.has(message.messageId) ||
                otherInFlight.has(message.messageId)
            ) {
                delegatedById.set(message.messageId, message);
                continue;
            }
            passiveById.set(message.messageId, message);
        }
    }

    const sortedPassive = [...passiveById.values()].sort(
        (left, right) => left.messageId - right.messageId
    );
    const maxPassive = getInterjectionMaxPassivePerRound();
    const passiveMessages =
        sortedPassive.length > maxPassive ? sortedPassive.slice(-maxPassive) : sortedPassive;
    const delegatedMessages = [...delegatedById.values()].sort(
        (left, right) => left.messageId - right.messageId
    );
    return { passiveMessages, delegatedMessages };
};

/** Collect all message IDs owned by one claimed active entry */
const messageIdsOfEntry = (entry: InterjectionEntry): number[] => {
    const ids = new Set<number>(entry.earlierMessageIds);
    ids.add(entry.anchorMessageId);
    return [...ids];
};

/**
 * Synchronously settle claimed entries that contributed zero unincluded
 * messages to the upcoming round so they never linger in `claimed` and trigger
 * duplicate fallback replies on channel close.
 */
const settleEmptyClaimedEntries = (
    channel: InterjectionChannel,
    entries: readonly InterjectionEntry[],
    callbacks: DrainInterjectionCallbacks | undefined
): void => {
    if (entries.length === 0 || channel.signal.aborted || channel.phase !== 'accepting') return;

    const alreadyIncluded: InterjectionEntry[] = [];
    const undeliverable: InterjectionEntry[] = [];
    for (const entry of entries) {
        if (entry.status !== 'claimed') continue;
        if (
            allMessageIdsIncluded(
                channel.includedMessageIds,
                entry.anchorMessageId,
                entry.earlierMessageIds
            )
        ) {
            alreadyIncluded.push(entry);
        } else {
            undeliverable.push(entry);
        }
    }

    if (alreadyIncluded.length > 0) {
        const settled = settleClaimedInterjections(channel, alreadyIncluded, 'injected');
        if (settled.length > 0) {
            callbacks?.onEntriesAlreadyIncluded?.(settled);
        }
    }
    if (undeliverable.length > 0) {
        const settled = settleClaimedInterjections(channel, undeliverable, 'cancelled');
        if (settled.length > 0) {
            callbacks?.onEntriesCancelled?.(settled);
        }
    }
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

interface SiblingReplyStatusDelta {
    readonly lines: readonly string[];
    readonly stagedBotStatuses: ReadonlyMap<number, SiblingReplyStatus>;
    readonly stagedInFlightUserIds: ReadonlySet<number>;
}

/**
 * Detect live lifecycle transitions of sibling bot replies (and user messages
 * without a bot reply row) already in this channel's context: e.g. an earlier
 * interrupted reply manually resumed or completed while this tool loop is
 * still running, or an in-flight sibling reply that failed/completed.
 */
const collectSiblingReplyStatusUpdates = async (
    channel: InterjectionChannel,
    exclusions: ReadonlySet<number>
): Promise<SiblingReplyStatusDelta> => {
    const lines: string[] = [];
    const stagedBotStatuses = new Map<number, SiblingReplyStatus>();
    const stagedInFlightUserIds = new Set<number>();
    const coveredUserIds = new Set<number>();

    const sortedBotIds = [...channel.reportedSiblingReplyStatus.keys()].sort((a, b) => a - b);
    for (const botMessageId of sortedBotIds) {
        if (exclusions.has(botMessageId)) continue;
        const reportedStatus = channel.reportedSiblingReplyStatus.get(botMessageId);
        if (reportedStatus === undefined) continue;
        const contextNumber = channel.contextNumbering.numberOf.get(botMessageId);
        if (contextNumber === undefined) continue;

        const existingRow = channel.contextNumbering.byId.get(botMessageId);
        const replyToId = existingRow?.replyToId ?? null;
        if (replyToId !== null) {
            coveredUserIds.add(replyToId);
        }

        let liveStatus: SiblingReplyStatus;
        if (isBotReplyInFlight(channel.chatId, botMessageId)) {
            liveStatus = 'in_flight';
        } else if (reportedStatus === 'completed') {
            liveStatus = 'completed';
        } else {
            const fresh = await getContextMessage(channel.chatId, botMessageId);
            if (channel.signal.aborted || channel.phase !== 'accepting') {
                return { lines: [], stagedBotStatuses: new Map(), stagedInFlightUserIds: new Set() };
            }
            liveStatus = fresh !== null && botReplyHasContent(fresh) ? 'completed' : 'interrupted';
        }

        if (liveStatus === reportedStatus) continue;

        const targetNumber =
            replyToId === null ? undefined : channel.contextNumbering.numberOf.get(replyToId);
        const targetLabel =
            targetNumber === undefined
                ? `#${contextNumber} `
                : `#${contextNumber}（回复 #${targetNumber}）`;

        if (liveStatus === 'in_flight') {
            lines.push(
                reportedStatus === 'interrupted'
                    ? `[system] 之前中断的回复 ${targetLabel}已由用户重新继续，目前正由另一会话生成中，无需在本次回复中代为补答。`
                    : `[system] 上下文中的回复 ${targetLabel}正在由另一会话重新生成中。`
            );
        } else if (liveStatus === 'completed') {
            lines.push(
                `[system] 上下文中的回复 ${targetLabel}已由另一会话生成并发送完成，无需在本次回复中代为补答。`
            );
        } else {
            lines.push(
                `[system] 此前正在生成的回复 ${targetLabel}已中断，尚未发出正文。`
            );
        }
        stagedBotStatuses.set(botMessageId, liveStatus);
    }

    const inFlightUserIds = getRepliesInFlight(channel.chatId).sort((a, b) => a - b);
    for (const userMessageId of inFlightUserIds) {
        if (userMessageId === channel.userMessageId) continue;
        if (exclusions.has(userMessageId)) continue;
        if (coveredUserIds.has(userMessageId)) continue;
        if (!channel.includedMessageIds.has(userMessageId)) continue;
        if (channel.reportedInFlightUserMessageIds.has(userMessageId)) continue;
        const userNumber = channel.contextNumbering.numberOf.get(userMessageId);
        if (userNumber === undefined) continue;
        lines.push(
            `[system] 上下文中的消息 #${userNumber} 目前正由另一会话生成回复，无需在本次回复中代为回答。`
        );
        stagedInFlightUserIds.add(userMessageId);
    }

    return { lines, stagedBotStatuses, stagedInFlightUserIds };
};

/**
 * Drain active interjections + passive reply-tree additions for the upcoming
 * tool round. Returns an empty array when nothing new arrived.
 */
export const drainInterjectionsForNextRound = async (
    channel: InterjectionChannel,
    roundNumber: number,
    callbacks?: DrainInterjectionCallbacks
): Promise<readonly UnifiedMessage[]> => {
    if (channel.signal.aborted || channel.phase !== 'accepting') return [];

    // Synchronous CAS: claims all currently pending trigger entries
    const claimedEntries = claimPendingInterjections(channel, roundNumber);

    const exclusions = await loadContextExclusions(channel.chatId);
    const activeIds = new Set<number>();
    const activeTriggerIds = new Set<number>();
    const activeRecentOmittedVideoIds = new Set<number>();
    const contributedIdsByEntry = new Map<InterjectionEntry, ReadonlySet<number>>();
    const emptyClaimedEntries: InterjectionEntry[] = [];

    for (const entry of claimedEntries) {
        const entryMessageIds = messageIdsOfEntry(entry);
        const expansion = await expandActiveEntrySubtrees(channel, entryMessageIds, exclusions);
        contributedIdsByEntry.set(entry, expansion.ids);
        if (expansion.ids.size === 0) {
            emptyClaimedEntries.push(entry);
            continue;
        }
        for (const id of expansion.ids) {
            activeIds.add(id);
        }
        // Only trigger interjections (not context-only `/add` or linked background
        // messages) receive the direct-interjection response directive.
        if (entry.allowStandaloneFallback) {
            for (const id of entryMessageIds) {
                if (expansion.ids.has(id)) {
                    activeTriggerIds.add(id);
                }
            }
        }
        for (const omittedId of expansion.recentOmittedVideoIds) {
            activeRecentOmittedVideoIds.add(omittedId);
        }
    }

    if (channel.signal.aborted || channel.phase !== 'accepting') return [];

    // Settle already-included / undeliverable entries before waiting on media
    // so they never stay stranded in `claimed` if drain returns `[]` or a later
    // round aborts.
    settleEmptyClaimedEntries(channel, emptyClaimedEntries, callbacks);

    const treeDelta = await collectTreeDeltaMessages(channel, exclusions, activeIds);

    const candidateIds = new Set<number>(activeIds);
    const recentOmittedIds = new Set<number>(activeRecentOmittedVideoIds);
    for (const passive of treeDelta.passiveMessages) {
        candidateIds.add(passive.messageId);
        if (passive.mediaOmitted) {
            recentOmittedIds.add(passive.messageId);
        }
    }
    for (const delegated of treeDelta.delegatedMessages) {
        candidateIds.add(delegated.messageId);
    }
    // Include delegated messages even when replying directly to an unpersisted
    // streaming bot message (unreachable via `getRepliesHistory`).
    for (const delegatedId of channel.delegatedMessageIds) {
        if (
            delegatedId !== channel.firstMessageId &&
            !channel.includedMessageIds.has(delegatedId) &&
            !exclusions.has(delegatedId)
        ) {
            candidateIds.add(delegatedId);
        }
    }

    const dirtyEditIds = takeDirtyEditedMessageIds(channel).filter(
        (id) =>
            id !== channel.firstMessageId &&
            !exclusions.has(id) &&
            channel.includedMessageIds.has(id) &&
            !candidateIds.has(id)
    );

    const orderedIds = [...candidateIds].sort((left, right) => left - right);

    if (orderedIds.length > 0 || dirtyEditIds.length > 0) {
        // Bounded wait for freshly arrived or edited media/preview/OCR before reading rows;
        // skip messages whose video media is omitted (`/add r` / `/chat r`).
        const mediaWaitIds = [
            ...orderedIds.filter((id) => !recentOmittedIds.has(id)),
            ...dirtyEditIds,
        ];
        await awaitBoundedInterjectionMedia(
            channel.chatId,
            mediaWaitIds,
            channel.signal,
            !channel.capabilities.supportsImageInput
        );
        if (channel.signal.aborted || channel.phase !== 'accepting') return [];
    }

    // Re-read fresh rows from DB so edits and newly downloaded media are visible.
    // Explicitly attached active subtrees (e.g. `/add <link>`) may include
    // historical bot turns from the spliced thread; passive/delegated scans never do.
    const freshMessages: ContextMessage[] = [];
    for (const messageId of orderedIds) {
        if (channel.includedMessageIds.has(messageId) || exclusions.has(messageId)) continue;
        const fresh = await getContextMessage(channel.chatId, messageId);
        if (fresh === null || isSubImage(fresh)) continue;
        if (fresh.fromBotSelf && !activeIds.has(messageId)) continue;
        if (fresh.messageId === channel.firstMessageId) continue;
        if (recentOmittedIds.has(messageId) && isVideoMediaHint(fresh.mediaHint)) {
            fresh.mediaOmitted = true;
        }
        freshMessages.push(fresh);
    }

    // Re-read edited context messages and compute compact diffs against rendered snapshots
    const editItems: InterjectionEditItem[] = [];
    const stagedEditSnapshots = new Map<number, RenderedMessageSnapshot>();
    const editedFreshById = new Map<number, ContextMessage>();
    for (const editId of dirtyEditIds) {
        if (exclusions.has(editId)) continue;
        const contextNumber = channel.contextNumbering.numberOf.get(editId);
        if (contextNumber === undefined) continue;
        const fresh = await getContextMessage(channel.chatId, editId);
        if (fresh === null || fresh.fromBotSelf || isSubImage(fresh)) continue;
        const diff = computeMessageEditDiff(
            channel.renderedSnapshots.get(editId),
            fresh,
            contextNumber
        );
        if (diff === null) continue;
        editItems.push({
            message: fresh,
            contextNumber,
            summaryText: diff.summaryText,
            mediaChanged: diff.mediaChanged,
        });
        stagedEditSnapshots.set(editId, diff.nextSnapshot);
        editedFreshById.set(editId, fresh);
    }
    if (channel.signal.aborted || channel.phase !== 'accepting') return [];

    const freshIdSet = new Set(freshMessages.map((message) => message.messageId));
    const emptiedAfterRead = claimedEntries.filter((entry) => {
        if (entry.status !== 'claimed') return false;
        const contributed = contributedIdsByEntry.get(entry);
        if (contributed === undefined || contributed.size === 0) return true;
        for (const id of contributed) {
            if (freshIdSet.has(id)) return false;
        }
        return true;
    });
    settleEmptyClaimedEntries(channel, emptiedAfterRead, callbacks);
    const siblingStatus = await collectSiblingReplyStatusUpdates(channel, exclusions);
    if (channel.signal.aborted || channel.phase !== 'accepting') return [];
    if (
        freshMessages.length === 0 &&
        editItems.length === 0 &&
        siblingStatus.lines.length === 0
    ) {
        return [];
    }

    const combinedMessages: UnifiedMessage[] = [];
    let indexChanged = false;

    if (editItems.length > 0) {
        const builtEdits = await buildInterjectionEditTurns({
            chatId: channel.chatId,
            edits: editItems,
            capabilities: channel.capabilities,
        });
        if (channel.signal.aborted || channel.phase !== 'accepting') return [];
        combinedMessages.push(...builtEdits.messages);
        recordDrainedEdits(channel, stagedEditSnapshots);
        for (const [editId, fresh] of editedFreshById) {
            channel.contextNumbering.byId.set(editId, fresh);
        }
        for (const [contextNumber, images] of builtEdits.updatedImagesByNumber) {
            const existingEntry = channel.mutableContextIndex.get(contextNumber);
            if (existingEntry !== undefined) {
                channel.mutableContextIndex.set(contextNumber, {
                    ...existingEntry,
                    images,
                    imageCount: images.length,
                });
                indexChanged = true;
            }
        }
    }

    if (freshMessages.length > 0) {
        // Classify every drained message right before rendering (post-await) so any
        // concurrent `[单独回复]` click or sibling reply starting during media wait
        // is reflected accurately without race windows.
        // Precedence: handled_elsewhere > active_interjection > passive_context.
        const answeredElsewhereIds = new Set<number>();
        for (const delegatedId of channel.delegatedMessageIds) {
            if (freshIdSet.has(delegatedId) && !activeTriggerIds.has(delegatedId)) {
                answeredElsewhereIds.add(delegatedId);
            }
        }
        for (const inFlightId of getRepliesInFlight(channel.chatId)) {
            if (
                inFlightId !== channel.userMessageId &&
                freshIdSet.has(inFlightId) &&
                !activeTriggerIds.has(inFlightId)
            ) {
                answeredElsewhereIds.add(inFlightId);
            }
        }

        const activeInterjectionIds = new Set<number>();
        for (const triggerId of activeTriggerIds) {
            if (freshIdSet.has(triggerId) && !answeredElsewhereIds.has(triggerId)) {
                activeInterjectionIds.add(triggerId);
            }
        }

        const built = await buildInterjectionUserTurns({
            chatId: channel.chatId,
            messages: freshMessages,
            numbering: channel.contextNumbering,
            exclusions,
            capabilities: channel.capabilities,
            chatTitle: channel.chatTitle,
            introText: INTERJECTION_INTRO_HEADER,
            answeredElsewhereIds,
            activeInterjectionIds,
            activeInterjectionNote: ACTIVE_INTERJECTION_NOTE,
        });
        if (channel.signal.aborted || channel.phase !== 'accepting') return [];
        if (built.messages.length === 0) {
            settleEmptyClaimedEntries(channel, claimedEntries, callbacks);
        } else {
            // Commit drained IDs and reconcile any pending trigger entries that flushed
            // from mention-batcher while this drain was awaiting media/build.
            recordDrainedMessagesAndClaimCovered(
                channel,
                freshMessages.map((message) => message.messageId),
                roundNumber,
                answeredElsewhereIds
            );
            for (const fresh of freshMessages) {
                channel.renderedSnapshots.set(fresh.messageId, snapshotOfContextMessage(fresh));
            }

            // Update shared contextIndex and published `#N -> messageId` links in place
            for (const entry of built.appendedEntries) {
                channel.mutableContextIndex.set(entry.number, entry);
                channel.displayNumbering.set(entry.number, entry.messageId);
            }
            setContextNumbering(
                channel.chatId,
                channel.userMessageId,
                new Map(channel.displayNumbering)
            );
            if (answeredElsewhereIds.size > 0) {
                recordDrainedSiblingReplyStatus(channel, new Map(), answeredElsewhereIds);
            }
            indexChanged = true;
            combinedMessages.push(...withNewLegendEntries(channel, built.messages, built.legendKeys));
        }
    }

    if (siblingStatus.lines.length > 0) {
        combinedMessages.push({
            role: 'user',
            content: [{ type: 'text', text: siblingStatus.lines.join('\n') }],
        });
        recordDrainedSiblingReplyStatus(
            channel,
            siblingStatus.stagedBotStatuses,
            siblingStatus.stagedInFlightUserIds
        );
    }

    if (indexChanged) {
        channel.onResumeFactsSync?.();
    }

    return combinedMessages;
};
