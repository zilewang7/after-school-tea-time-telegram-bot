/**
 * Incoming message routing to an accepting InterjectionChannel (design §4.2).
 *
 * Priority order:
 * 1. Direct reply to a live bot message (`firstMessageId`, `messageIds`, or
 *    `continuationRegistry`) — bypasses unpersisted `messages` rows completely.
 * 2. Same reply tree (`resolveContextRoot` matches `channel.rootId` or
 *    `channel.conversationRootIds`). Group chats never cross trees.
 * 3. Private chat direct follow-up without `reply_to_message` — routes to the
 *    most recently opened accepting channel in that DM.
 */
import type { Context } from 'grammy';
import { isInterjectionEnabled } from '../../config/tuning.js';
import { findActiveSessionByBotMessageId } from '../../services/bot-message-service.js';
import { isGroupChat } from '../../util.js';
import { resolveContextRoot } from '../context-root.js';
import {
    getAcceptingChannelBySession,
    listAcceptingChannels,
    type InterjectionChannel,
} from './interjection-store.js';

const newestChannelOf = (channels: readonly InterjectionChannel[]): InterjectionChannel | null => {
    let newest: InterjectionChannel | null = null;
    for (const channel of channels) {
        if (newest === null || channel.createdAt > newest.createdAt) {
            newest = channel;
        }
    }
    return newest;
};

/**
 * Find the accepting InterjectionChannel that should absorb this trigger
 * message, or null when the message should start a normal standalone reply.
 */
export const findTargetInterjectionChannel = async (
    ctx: Context,
    anchorMessageId: number
): Promise<InterjectionChannel | null> => {
    if (!isInterjectionEnabled()) return null;
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return null;

    // Fast path: nothing accepting in this chat
    const acceptingInChat = listAcceptingChannels(chatId);
    if (acceptingInChat.length === 0) return null;

    const rawReplyToId = ctx.message?.reply_to_message?.message_id;

    // Rule 1: direct reply to any live bot message (placeholder / continuation)
    if (rawReplyToId !== undefined) {
        const activeSession = findActiveSessionByBotMessageId(chatId, rawReplyToId);
        if (activeSession !== null && activeSession.commandType === 'chat') {
            const directChannel = getAcceptingChannelBySession(chatId, activeSession.firstMessageId);
            if (directChannel !== null) return directChannel;
        }
    }

    // Rule 2: same reply tree (group chats and explicit replies in private chat)
    const rootId = await resolveContextRoot(chatId, anchorMessageId);
    const sameTreeChannels = acceptingInChat.filter(
        (channel) => channel.rootId === rootId || channel.conversationRootIds.includes(rootId)
    );
    if (sameTreeChannels.length === 1) {
        return sameTreeChannels[0] ?? null;
    }
    if (sameTreeChannels.length > 1) {
        if (rawReplyToId !== undefined) {
            const directTriggerMatch = sameTreeChannels.find(
                (channel) => channel.userMessageId === rawReplyToId
            );
            if (directTriggerMatch !== undefined) return directTriggerMatch;
        }
        return newestChannelOf(sameTreeChannels);
    }

    // Rule 3: private chat direct follow-up without reply_to_message
    if (!isGroupChat(ctx) && rawReplyToId === undefined) {
        return newestChannelOf(acceptingInChat);
    }

    return null;
};
