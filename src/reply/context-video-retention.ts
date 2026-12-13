/**
 * When `keepVideosInContext` is off, video and video_note attachments stay in
 * context only for the first bot reply turn that sees them. Later turns omit
 * their bytes and rely on the description written in the earlier reply.
 *
 * Reachability is computed per prior completed bot reply over the subgraph of
 * messages and `/chat` links that already existed when that reply ran, so a
 * video pulled in later via `/chat` or `/add` still counts as first-turn even
 * if its message id is older than an earlier bot reply.
 */
import type { MessageLinkEdge } from '../db/queries/chat-command-queries.js';
import type { ContextMessage } from '../db/queries/context-queries.js';
import { isVideoMediaHint } from '../shared/media-hint.js';

export interface PriorReplyVideoInput {
    readonly messages: readonly ContextMessage[];
    readonly links: readonly MessageLinkEdge[];
    /** Mid-reply interjection message ids absorbed by each bot reply */
    readonly absorbedInterjections: ReadonlyMap<number, readonly number[]>;
    /** Bot reply message ids currently streaming in another session */
    readonly inFlightBotReplyIds?: ReadonlySet<number>;
}

const isCandidateVideoMessage = (message: ContextMessage): boolean =>
    !message.fromBotSelf && !message.mediaOmitted && isVideoMediaHint(message.mediaHint);

const hasSubstantiveReplyText = (message: ContextMessage): boolean =>
    typeof message.text === 'string' && message.text.trim().length > 0;

const addUndirectedEdge = (
    adjacency: Map<number, number[]>,
    left: number,
    right: number
): void => {
    const leftList = adjacency.get(left);
    if (leftList === undefined) {
        adjacency.set(left, [right]);
    } else {
        leftList.push(right);
    }
    const rightList = adjacency.get(right);
    if (rightList === undefined) {
        adjacency.set(right, [left]);
    } else {
        rightList.push(left);
    }
};

/**
 * Return the message ids of video/video_note messages in `messages` that were
 * already part of the context of at least one earlier completed bot reply.
 */
export const findPriorReplyVideoIds = (input: PriorReplyVideoInput): Set<number> => {
    const { messages, links, absorbedInterjections, inFlightBotReplyIds } = input;
    const candidateVideos = messages.filter(isCandidateVideoMessage);
    if (candidateVideos.length === 0) return new Set();

    const completedBotReplies = messages.filter(
        (message) =>
            message.fromBotSelf &&
            hasSubstantiveReplyText(message) &&
            !(inFlightBotReplyIds?.has(message.messageId) ?? false)
    );
    if (completedBotReplies.length === 0) return new Set();

    const candidateVideoIds = new Set(candidateVideos.map((message) => message.messageId));
    const priorVideoIds = new Set<number>();

    for (const botReply of completedBotReplies) {
        const absorbed = absorbedInterjections.get(botReply.messageId) ?? [];
        const eligibleIds = new Set<number>();
        for (const message of messages) {
            if (message.messageId < botReply.messageId) {
                eligibleIds.add(message.messageId);
            }
        }
        for (const absorbedId of absorbed) {
            eligibleIds.add(absorbedId);
        }

        const seeds: number[] = [];
        if (botReply.replyToId !== null && eligibleIds.has(botReply.replyToId)) {
            seeds.push(botReply.replyToId);
        }
        for (const absorbedId of absorbed) {
            if (eligibleIds.has(absorbedId)) {
                seeds.push(absorbedId);
            }
        }
        if (seeds.length === 0) continue;

        const adjacency = new Map<number, number[]>();
        for (const message of messages) {
            if (!eligibleIds.has(message.messageId)) continue;
            if (message.replyToId !== null && eligibleIds.has(message.replyToId)) {
                addUndirectedEdge(adjacency, message.messageId, message.replyToId);
            }
        }
        for (const edge of links) {
            // A link edge existed when `botReply` ran only if its source message existed then.
            if (eligibleIds.has(edge.sourceMessageId) && eligibleIds.has(edge.linkedMessageId)) {
                addUndirectedEdge(adjacency, edge.sourceMessageId, edge.linkedMessageId);
            }
        }

        const visited = new Set<number>(seeds);
        const queue = [...seeds];
        while (queue.length > 0) {
            const current = queue.shift();
            if (current === undefined) break;
            if (candidateVideoIds.has(current)) {
                priorVideoIds.add(current);
            }
            const neighbors = adjacency.get(current);
            if (neighbors === undefined) continue;
            for (const neighbor of neighbors) {
                if (!visited.has(neighbor)) {
                    visited.add(neighbor);
                    queue.push(neighbor);
                }
            }
        }

        if (priorVideoIds.size === candidateVideoIds.size) break;
    }

    return priorVideoIds;
};

/** Whether any message in `messages` could be affected by turning off video retention */
export const hasRetainableVideoCandidates = (messages: readonly ContextMessage[]): boolean =>
    messages.some(isCandidateVideoMessage) && messages.some((message) => message.fromBotSelf);

/** Return shallow copies with `mediaOmitted = true` for videos omitted after their first turn */
export const omitPriorTurnVideos = (
    messages: readonly ContextMessage[],
    priorVideoIds: ReadonlySet<number>
): ContextMessage[] => {
    if (priorVideoIds.size === 0) return [...messages];
    return messages.map((message) =>
        priorVideoIds.has(message.messageId) && !message.mediaOmitted
            ? { ...message, mediaOmitted: true }
            : message
    );
};
