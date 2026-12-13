/**
 * Conversation tree orchestration with optional luoxu history backfill (L2).
 *
 * Walks reply chains and `/chat` links over pure L1 context queries, recovering
 * missing rows from luoxu when `recover` is enabled.
 */
import { findBotResponseByMessageId } from '../db/index.js';
import {
    findChildMessages,
    getContextMessage,
    listContextMessagesByIds,
    listReplyParentsByIds,
    loadContextExclusions,
    SUB_IMAGE_TEXT_PATTERN,
    type ContextMessage,
} from '../db/queries/context-queries.js';
import { isRecentSummonCommand } from '../shared/chat-command-parser.js';
import { isVideoMediaHint } from '../shared/media-hint.js';
import { backfillMessages, isMessageBackfillEnabled } from './message-backfill-service.js';

/**
 * Read a message, and if its row is missing, try to recover it from Telegram
 * first. A hole here truncates the whole chain above it, which is how a reply to
 * a message we failed to store ends up with no context at all.
 */
export const getContextMessageOrRecover = async (
    chatId: number,
    messageId: number
): Promise<ContextMessage | null> => {
    const stored = await getContextMessage(chatId, messageId);
    if (stored || !isMessageBackfillEnabled()) return stored;

    const recovered = await backfillMessages(chatId, [messageId]);
    if (recovered.length === 0) return null;
    return getContextMessage(chatId, messageId);
};

/** How a reply chain is read */
export interface RootLookupOptions {
    /**
     * false: a missing row is a dead end, never backfilled from luoxu (the
     * panel reads trees without writing). Default true.
     */
    recover?: boolean;
    /**
     * Rows already read, by message id, shared across several lookups of one
     * batch (the panel's conversation list climbs many chains of one chat, a
     * reply's context resolution reuses the context's own rows). A cached null
     * means "no row" for the rest of the batch.
     */
    cache?: Map<number, ContextMessage | null>;
}

/** getContextMessage through the batch cache, when there is one */
const readChainLink = async (
    chatId: number,
    messageId: number,
    cache: Map<number, ContextMessage | null> | undefined
): Promise<ContextMessage | null> => {
    if (cache === undefined) return getContextMessage(chatId, messageId);
    const known = cache.get(messageId);
    if (known !== undefined) return known;
    const read = await getContextMessage(chatId, messageId);
    cache.set(messageId, read);
    return read;
};

/**
 * Find the root message of a reply chain
 */
export const findRootMessage = async (
    chatId: number,
    messageId: number,
    options: RootLookupOptions = {}
): Promise<ContextMessage | null> => {
    const recover = options.recover ?? true;
    let currentMessage: ContextMessage | null = null;

    const findRoot = async (msgId: number): Promise<ContextMessage | null> => {
        let msg = await readChainLink(chatId, msgId, options.cache);
        // Only the ids the chain points at are recovered: a reply target is
        // known to exist, so a missing row is a hole worth repairing. The
        // message the caller asked for was already read or recovered by it.
        if (msg === null && msgId !== messageId && recover) {
            msg = await getContextMessageOrRecover(chatId, msgId);
            if (msg !== null && options.cache !== undefined) options.cache.set(msgId, msg);
        }

        if (msg?.replyToId) {
            currentMessage = msg;
            return findRoot(msg.replyToId);
        }

        return msg ?? currentMessage;
    };

    return findRoot(messageId);
};

/**
 * The conversation root behind a message a member replied to: what `/panel`
 * deep-links to. A bot reply (any version, continuation ids included) is
 * normalised to the user message it answered; otherwise the message itself is
 * the anchor. A message that is not stored, a bot notice (a row without a
 * BotResponse is not a conversation message) and a root that is a command
 * message have no conversation.
 */
export const findConversationRootId = async (chatId: number, messageId: number): Promise<number | null> => {
    const botReply = await findBotResponseByMessageId(chatId, messageId);
    const anchors: number[] = [];
    if (botReply !== null) {
        anchors.push(botReply.userMessageId, botReply.messageId);
    } else {
        const replied = await getContextMessage(chatId, messageId);
        if (replied === null || replied.fromBotSelf) return null;
        anchors.push(messageId);
    }

    for (const anchor of anchors) {
        if (!Number.isSafeInteger(anchor) || anchor < 1) continue;
        const root = await findRootMessage(chatId, anchor, { recover: false });
        if (root === null) continue;
        // A command message (a lone /panel, /help row) is not a conversation
        const isCommand = root.chatCommand !== null || (root.text ?? '').startsWith('/');
        return isCommand ? null : root.messageId;
    }
    return null;
};

/** Ids one root-walk query may carry; keeps the IN list well under SQLite's cap */
const ROOT_WALK_BATCH = 200;

export interface FindRootMessageIdsOptions {
    /**
     * false: a row the Message table does not hold is a dead end, never
     * backfilled (the panel reads without writing). Default true.
     */
    recover?: boolean;
}

/**
 * Root message id of each of `messageIds`, in batched reads: one query per
 * level of the deepest chain instead of one walk per message. `/chat r` and
 * `/chat N` link up to 100 messages, and resolving each chain separately would
 * cost a round trip per hop.
 *
 * A reply chain may pass through ids the Message table does not hold: a bot
 * reply's continuation chunk lives only in BotResponse, and a hole may be
 * backfillable. Such ids are read one by one through getContextMessage (which
 * knows both tables), so the walk lands on the real root instead of stopping
 * one hop early. A missing row that still cannot be resolved ends its chain
 * there — the same degradation as `findRootMessage`.
 *
 * `known` holds rows the caller already has (the context's own messages), which
 * are not read again. The result has one entry per requested id that exists;
 * ancestors walked on the way are memoized internally but not returned, and an
 * id with no row at all is left out.
 */
export const findRootMessageIds = async (
    chatId: number,
    messageIds: readonly number[],
    known: ReadonlyMap<number, ContextMessage | null> = new Map(),
    options: FindRootMessageIdsOptions = {}
): Promise<Map<number, number>> => {
    const recover = options.recover ?? true;
    const roots = new Map<number, number>();
    const targets = [...new Set(messageIds)];
    if (targets.length === 0) return roots;

    // id → its reply target for rows that exist; `missing` holds ids with no row
    const parentById = new Map<number, number | null>();
    const missing = new Set<number>();
    for (const [id, message] of known) {
        if (message === null) missing.add(id);
        else parentById.set(id, message.replyToId);
    }

    const readRows = async (ids: readonly number[]): Promise<void> => {
        const unread = ids.filter((id) => !parentById.has(id) && !missing.has(id));
        for (let start = 0; start < unread.length; start += ROOT_WALK_BATCH) {
            const chunk = unread.slice(start, start + ROOT_WALK_BATCH);
            const batchParents = await listReplyParentsByIds(chatId, chunk);
            for (const [id, replyToId] of batchParents) parentById.set(id, replyToId);
            // Not in the Message table: a bot reply's continuation chunk exists
            // only in BotResponse, and a hole may be backfillable. Read those
            // one by one; they are few (one per reply chain, at most).
            const unresolved = chunk.filter((id) => !parentById.has(id) && !missing.has(id));
            for (const id of unresolved) {
                const message = recover
                    ? await getContextMessageOrRecover(chatId, id)
                    : await getContextMessage(chatId, id);
                if (message === null) missing.add(id);
                else parentById.set(id, message.replyToId);
            }
        }
    };

    // Walk every chain up level by level
    let frontier = targets;
    const walked = new Set<number>();
    while (frontier.length > 0) {
        await readRows(frontier);
        const next: number[] = [];
        for (const id of frontier) {
            if (walked.has(id)) continue;
            walked.add(id);
            const parentId = parentById.get(id);
            if (parentId === null || parentId === undefined) continue;
            if (!walked.has(parentId)) next.push(parentId);
        }
        frontier = [...new Set(next)];
    }

    // Resolve down to the known roots, memoizing every node on the way
    for (const target of targets) {
        if (roots.has(target)) continue;
        const path: number[] = [];
        const onPath = new Set<number>();
        let current = target;
        let root: number | null = null;
        for (;;) {
            const cached = roots.get(current);
            if (cached !== undefined) {
                root = cached;
                break;
            }
            if (onPath.has(current)) {
                root = current; // cycle: stop at the repeat
                break;
            }
            onPath.add(current);
            path.push(current);
            if (missing.has(current)) {
                // The row is gone: the last message that still exists is the root
                root = path.length >= 2 ? (path[path.length - 2] ?? current) : current;
                break;
            }
            const parentId = parentById.get(current);
            if (parentId === null || parentId === undefined) {
                root = current;
                break;
            }
            current = parentId;
        }
        roots.set(root, root);
        for (const id of path) roots.set(id, root);
    }
    const result = new Map<number, number>();
    for (const target of targets) {
        // A link to a row that no longer exists names no conversation: leaving it
        // out keeps the phantom root (and its empty manifest line) away.
        if (missing.has(target)) continue;
        const root = roots.get(target);
        if (root !== undefined) result.set(target, root);
    }
    return result;
};

/**
 * The rows of one tree level. The ids the Message table holds are read whole
 * in one query (the `file` BLOB included, as a per-row read did, so a row
 * whose cache entry is gone keeps its legacy fallback). The rest are few: a
 * bot reply that lives only in BotResponse (or is still streaming) is read one
 * by one through getContextMessage, and a lost `/chat` target is recovered in
 * one backfill for the whole level when the caller allows it.
 */
const readLevelMessages = async (
    chatId: number,
    childIds: readonly number[],
    recover: boolean
): Promise<Map<number, ContextMessage>> => {
    const byId = new Map<number, ContextMessage>();
    if (childIds.length === 0) return byId;
    try {
        const stored = await listContextMessagesByIds(chatId, childIds, { blobs: 'all' });
        for (const message of stored) byId.set(message.messageId, message);
    } catch (error) {
        // The per-id reads below still try each child, as the walk did before
        console.error('[context-queries] Error collecting a reply level:', error);
    }

    const unresolved: number[] = [];
    for (const childId of childIds) {
        if (byId.has(childId)) continue;
        try {
            const message = await getContextMessage(chatId, childId);
            if (message) byId.set(childId, message);
            else unresolved.push(childId);
        } catch (error) {
            console.error('[context-queries] Error collecting reply:', error);
        }
    }

    if (!recover || unresolved.length === 0 || !isMessageBackfillEnabled()) return byId;
    try {
        const recovered = await backfillMessages(chatId, unresolved);
        if (recovered.length > 0) {
            const reread = await listContextMessagesByIds(chatId, recovered, { blobs: 'all' });
            for (const message of reread) byId.set(message.messageId, message);
        }
    } catch (error) {
        console.error('[context-queries] Error recovering replies:', error);
    }
    return byId;
};

/**
 * Collect everything hanging off a message: its replies, their replies, and the
 * bystanders `/chat` pulled in along the way.
 *
 * Walked level by level so one whole level costs three queries (reverse reply
 * lookup + links + the rows) instead of a few per node. `visited` guards
 * against cycles: reply relations always point backwards in time, but /chat
 * can attach an ancestor to its own descendant, which would otherwise loop
 * forever.
 */
const collectDescendants = async (
    chatId: number,
    rootId: number,
    collected: ContextMessage[],
    visited: Set<number>,
    recover: boolean
): Promise<void> => {
    let level = [rootId];
    // Already-collected `/chat` rows: their links decide which children keep
    // their video media
    const commandByMessageId = new Map<number, string | null>(
        collected.map((message) => [message.messageId, message.chatCommand])
    );
    const recentLinkedIds = new Set<number>();

    while (level.length) {
        const children = await findChildMessages(chatId, level, commandByMessageId);
        children.recentLinkedIds.forEach((childId) => recentLinkedIds.add(childId));
        const childIds = children.ids.filter((childId) => !visited.has(childId));
        childIds.forEach((childId) => visited.add(childId));
        // A child id comes either from a reply row (which exists by definition)
        // or from a /chat link, whose target may have been lost — recover that
        // one too (unless the caller only reads).
        const rows = await readLevelMessages(chatId, childIds, recover);
        const nextLevel: number[] = [];

        for (const childId of childIds) {
            const msg = rows.get(childId);
            if (msg === undefined) continue;
            collected.push(msg);
            commandByMessageId.set(childId, msg.chatCommand);
            nextLevel.push(childId);
        }

        level = nextLevel;
    }

    // Landed after the walk: one message can be reached by several edges, and
    // whether its media is left out depends on the message, not on which edge
    // found it first
    for (const message of collected) {
        if (recentLinkedIds.has(message.messageId) && isVideoMediaHint(message.mediaHint)) {
            message.mediaOmitted = true;
        }
    }
};

export interface RepliesHistoryOptions {
    /** Leave out the message the history was asked for */
    excludeSelf?: boolean;
    /** false: read-only walk, missing rows are never backfilled (panel). Default true */
    recover?: boolean;
    /**
     * Keep the messages excluded from the context, flagged with
     * `excludedFromContext` (the panel's tree view). Default false: they are
     * left out.
     */
    includeExcluded?: boolean;
    /** The chat's exclusions, when the caller has already read them */
    exclusions?: ReadonlySet<number>;
}

/**
 * Get the complete reply history for a message
 * Returns all messages in the reply chain, sorted by messageId
 */
export const getRepliesHistory = async (
    chatId: number,
    messageId: number,
    options: RepliesHistoryOptions = {}
): Promise<ContextMessage[]> => {
    const { excludeSelf, includeExcluded = false } = options;
    const recover = options.recover ?? true;
    const messageList: ContextMessage[] = [];

    // Find the root message
    const rootMessage = await findRootMessage(chatId, messageId, { recover });
    if (!rootMessage) return [];

    messageList.push(rootMessage);

    // Collect all replies
    await collectDescendants(
        chatId,
        rootMessage.messageId,
        messageList,
        new Set([rootMessage.messageId]),
        recover
    );

    // The message a `/chat r` walked back from is the newest of that burst, so
    // its video stays out of this one reply too. Deliberately not persistent:
    // a later message answering the same video is an ordinary question, not a
    // `/chat r`, and must still see it.
    const trigger = messageList.find((message) => message.messageId === messageId);
    if (trigger && trigger.replyToId !== null && isRecentSummonCommand(trigger.chatCommand)) {
        const anchor = messageList.find((message) => message.messageId === trigger.replyToId);
        if (anchor && isVideoMediaHint(anchor.mediaHint)) {
            anchor.mediaOmitted = true;
        }
    }

    // Deduplicate and filter
    const seen = new Set<number>();
    const filtered = messageList.filter((msg) => {
        if (seen.has(msg.messageId)) return false;
        if (excludeSelf && msg.messageId === messageId) return false;
        // Filter out "sub image" messages: they are the rest of a media group,
        // folded into their parent's media (see listSubImageMessages)
        if (msg.text && SUB_IMAGE_TEXT_PATTERN.test(msg.text)) return false;

        seen.add(msg.messageId);
        return true;
    });

    // Messages excluded from the context go after deduplication and before
    // sorting. The walk above is unaffected: their replies and whatever their
    // links brought in are still collected.
    const exclusions = options.exclusions ?? (await loadContextExclusions(chatId));
    const kept = filtered.filter((msg) => {
        if (!exclusions.has(msg.messageId)) return true;
        if (!includeExcluded) return false;
        msg.excludedFromContext = true;
        return true;
    });

    // Sort by messageId
    kept.sort((a, b) => a.messageId - b.messageId);

    return kept;
};
