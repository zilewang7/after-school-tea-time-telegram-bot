/**
 * Retry starter: prepares the chat messages for a regenerated reply version
 * (in-place edit for text replies or missing history, delete-and-reanchor for
 * media-only versions) and opens a new BotMessageSession.
 */
import type { Context } from 'grammy';
import { getBotResponse } from '../../db/index.js';
import { to } from '../../shared/result.js';
import { resolveChatModel } from '../chat-model.js';
import { forgetReplyPart } from '../reply-part-registry.js';
import { createSession, type BotMessageSession } from './session-store.js';
import { isMediaOnlyVersion } from './version-replay-helpers.js';

/**
 * Start a retry for an existing response. `options.model` is the model the
 * new version is generated with; without it, the chat's model right now (never
 * the one the original version used).
 */
export const startRetry = async (
    ctx: Context,
    firstMessageId: number,
    options?: { model?: string }
): Promise<BotMessageSession | null> => {
    if (!ctx.chat) return null;

    const chatId = ctx.chat.id;
    const model = options?.model ?? resolveChatModel(chatId);

    // Get existing response
    const response = await getBotResponse(chatId, firstMessageId);
    if (!response) {
        console.error('[bot-message-service] BotResponse not found for retry');
        return null;
    }

    const currentVersion = response.getCurrentVersion();
    if (!currentVersion) {
        // A restart cut the stream off before anything was stored: there is no
        // version to delete or switch, so regenerate into the message that is
        // already in the chat instead of failing silently
        console.warn('[bot-message-service] No stored version for retry, regenerating in place:', firstMessageId);
        return createSession(ctx, response.userMessageId, {
            model,
            isRetry: true,
            existingFirstMessageId: firstMessageId,
        });
    }

    // Check if current version is image-only (first message is a photo, can't be edited to text)
    const isCurrentMediaOnly = isMediaOnlyVersion(currentVersion);

    if (isCurrentMediaOnly) {
        // Delete all messages (they're all photos, can't edit to text)
        for (const msgId of currentVersion.messageIds) {
            if (msgId === undefined) continue;
            const [deleteError] = await to(ctx.api.deleteMessage(chatId, msgId));
            // The message is gone from the chat: its ledger row describes nothing
            // that can still be reacted to. A real failure keeps the row (a
            // leftover message may still get a reaction).
            if (deleteError === null || deleteError.message.includes('message to delete not found')) {
                await forgetReplyPart(chatId, msgId);
            }
        }
        // Send a fresh processing message, but keep DB anchor to original firstMessageId
        return createSession(ctx, response.userMessageId, {
            model,
            isRetry: true,
            dbAnchorMessageId: firstMessageId,
        });
    }

    // Delete extra messages (keep first — it's a text message we can edit)
    for (let i = 1; i < currentVersion.messageIds.length; i++) {
        const msgId = currentVersion.messageIds[i];
        if (msgId === undefined) continue;
        const [err] = await to(ctx.api.deleteMessage(chatId, msgId));
        if (err) {
            console.error('[bot-message-service] Failed to delete message:', err);
        } else {
            // Deleted: the ledger row would otherwise describe a message nobody can react to
            await forgetReplyPart(chatId, msgId);
        }
    }

    // Reuse the existing first text message
    return createSession(ctx, response.userMessageId, {
        model,
        isRetry: true,
        existingFirstMessageId: firstMessageId,
    });
};
