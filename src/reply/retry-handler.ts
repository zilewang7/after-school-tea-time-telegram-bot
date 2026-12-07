/**
 * Retry handler for bot responses
 * Handles retry logic when user clicks retry button
 * Reuses the same processStream and sendFinalResponse as normal flow
 */
import type { Context } from 'grammy';
import { match } from 'ts-pattern';
import { GEMINI_IMAGE_MODEL, GROK_IMAGE_MODEL, OPENAI_IMAGE_MODEL } from '../config/models.js';
import { modelCatalogVersion } from '../config/model-catalog.js';
import { getMessage, getBotResponse } from '../db/index.js';
import type { CommandType } from '../db/index.js';
import { collectReferenceImages } from './commands/reference-images.js';
import { startRetry } from '../services/index.js';
import { sendMessage } from '../ai/index.js';
import { buildContextFromParts } from './context-builder.js';
import { userFacingError } from '../shared/errors.js';
import { to } from '../shared/result.js';
import {
    markRequestStarted,
    recordReferenceImages,
    setCatalogVersion,
} from '../services/reply-metrics-draft.js';
import {
    createChatContextForRetry,
    processStream,
    sendFinalResponse,
    handleResponseError,
} from './response-handler.js';
import type { UnifiedContentPart } from '../ai/types.js';
import { runPicgrokGeneration } from './commands/picgrok-handler.js';
import { executeReplyTurn } from './execute-reply-turn.js';

/**
 * Handle retry for a bot response
 */
export const handleRetryRequest = async (
    ctx: Context,
    firstMessageId: number
): Promise<void> => {
    if (!ctx.chat) return;

    const chatId = ctx.chat.id;

    console.log('[retry-handler] Starting retry for message:', firstMessageId);

    // Get bot response record
    const botResponse = await getBotResponse(chatId, firstMessageId);
    if (!botResponse) {
        console.error('[retry-handler] BotResponse not found');
        return;
    }

    // Check command type for routing
    const metadata = botResponse.getMetadata();
    const commandType: CommandType = metadata.commandType || 'chat';

    return match(commandType)
        .with('picbanana', () => handlePicbananaRetry(ctx, botResponse))
        .with('picgpt', () => handlePicgptRetry(ctx, botResponse))
        .with('picgrok', () => handlePicgrokRetry(ctx, botResponse))
        .with('chat', () => handleChatRetry(ctx, botResponse))
        .with('scheduled', async () => {
            console.warn('[retry-handler] Scheduled replies cannot be retried interactively');
        })
        .exhaustive();
};

/**
 * Handle retry for picbanana command
 */
const handlePicbananaRetry = async (
    ctx: Context,
    botResponse: Awaited<ReturnType<typeof getBotResponse>>
): Promise<void> => {
    if (!botResponse || !ctx.chat) return;

    const chatId = ctx.chat.id;

    // Start retry session
    const session = await startRetry(ctx, botResponse.messageId, {
        model: GEMINI_IMAGE_MODEL,
    });
    if (!session) {
        console.error('[retry-handler] Failed to create retry session for picbanana');
        return;
    }

    // Create chat context for retry
    const chatContext = createChatContextForRetry(ctx, session, 'picbanana');

    // Get original user message to extract prompt and images
    const [msgErr, userMessage] = await to(getMessage(chatId, botResponse.userMessageId));
    if (msgErr || !userMessage) {
        console.error('[retry-handler] Failed to get user message:', msgErr);
        await handleResponseError(chatContext, msgErr ?? userFacingError('找不到原消息，请重新发送'));
        return;
    }

    // Extract prompt from original message (strip /picbanana command prefix).
    // Stored text is pure content now; the EOF / "(I send ...)" strips only
    // cover legacy rows and can be dropped after 2026-07-24 (7-day retention).
    const originalText = userMessage.text
        ?.replace(/<<EOF\s*$/, '')
        ?.replace(/\s*\(I send [^)]+\)\s*$/, '')
        || '';
    const commandMatch = originalText.match(/^\/picbanana(@\S+)?\s*([\s\S]*)?$/);
    const prompt = commandMatch?.[2]?.trim() || originalText;

    // Collect reference images (same helper as the live command)
    const referenceImages = await collectReferenceImages(chatId, [
        userMessage.replyToId,
        botResponse.userMessageId,
    ]);

    // Build content parts
    const contentParts: UnifiedContentPart[] = [
        { type: 'text', text: prompt },
    ];

    referenceImages.forEach((imageData) => {
        contentParts.push({ type: 'image', imageData });
    });

    // Build context from parts
    const messages = buildContextFromParts(contentParts);
    recordReferenceImages(session.metrics, referenceImages.length);
    setCatalogVersion(session.metrics, modelCatalogVersion());

    // Send to Gemini image model; like the live command, ride out 429s until an image comes back
    markRequestStarted(session.metrics);
    const [streamErr, stream] = await to(
        sendMessage(messages, {
            model: GEMINI_IMAGE_MODEL,
            maxRetries: 50,
            signal: session.streamController.signal,
            usageSink: session.metrics.usage,
        })
    );
    if (streamErr) {
        console.error('[retry-handler] Failed to send picbanana message:', streamErr);
        await handleResponseError(chatContext, streamErr);
        return;
    }

    // Process stream (same as normal flow)
    const [processErr, response] = await to(processStream(stream, chatContext));
    if (processErr) {
        console.error('[retry-handler] Failed to process picbanana stream:', processErr);
        await handleResponseError(chatContext, processErr);
        return;
    }

    // Send final response (same as normal flow)
    const [sendErr] = await to(sendFinalResponse(chatContext, response));
    if (sendErr) {
        console.error('[retry-handler] Failed to send picbanana final response:', sendErr);
    }
};

/**
 * Handle retry for picgpt command
 */
const handlePicgptRetry = async (
    ctx: Context,
    botResponse: Awaited<ReturnType<typeof getBotResponse>>
): Promise<void> => {
    if (!botResponse || !ctx.chat) return;

    const chatId = ctx.chat.id;

    // Start retry session
    const session = await startRetry(ctx, botResponse.messageId, {
        model: OPENAI_IMAGE_MODEL,
    });
    if (!session) {
        console.error('[retry-handler] Failed to create retry session for picgpt');
        return;
    }

    // Create chat context for retry
    const chatContext = createChatContextForRetry(ctx, session, 'picgpt');

    // Get original user message to extract prompt and images
    const [msgErr, userMessage] = await to(getMessage(chatId, botResponse.userMessageId));
    if (msgErr || !userMessage) {
        console.error('[retry-handler] Failed to get user message:', msgErr);
        await handleResponseError(chatContext, msgErr ?? userFacingError('找不到原消息，请重新发送'));
        return;
    }

    // Extract prompt from original message (strip /picgpt command prefix; legacy strips as above)
    const originalText = userMessage.text
        ?.replace(/<<EOF\s*$/, '')
        ?.replace(/\s*\(I send [^)]+\)\s*$/, '')
        || '';
    const commandMatch = originalText.match(/^\/picgpt(@\S+)?\s*([\s\S]*)?$/);
    const prompt = commandMatch?.[2]?.trim() || originalText;

    // Collect reference images (same helper as the live command)
    const referenceImages = await collectReferenceImages(chatId, [
        userMessage.replyToId,
        botResponse.userMessageId,
    ]);

    // Build content parts
    const contentParts: UnifiedContentPart[] = [
        { type: 'text', text: prompt },
    ];

    referenceImages.forEach((imageData) => {
        contentParts.push({ type: 'image', imageData });
    });

    // Build context from parts
    const messages = buildContextFromParts(contentParts);
    recordReferenceImages(session.metrics, referenceImages.length);
    setCatalogVersion(session.metrics, modelCatalogVersion());

    // Send to OpenAI image model; no usageSink: call-billed model (design D5),
    // its row is priced per image, token usage would only mislead the panel
    markRequestStarted(session.metrics);
    const [streamErr, stream] = await to(
        sendMessage(messages, {
            model: OPENAI_IMAGE_MODEL,
            signal: session.streamController.signal,
        })
    );
    if (streamErr) {
        console.error('[retry-handler] Failed to send picgpt message:', streamErr);
        await handleResponseError(chatContext, streamErr);
        return;
    }

    // Process stream (same as normal flow)
    const [processErr, response] = await to(processStream(stream, chatContext));
    if (processErr) {
        console.error('[retry-handler] Failed to process picgpt stream:', processErr);
        await handleResponseError(chatContext, processErr);
        return;
    }

    // Send final response (same as normal flow)
    const [sendErr] = await to(sendFinalResponse(chatContext, response));
    if (sendErr) {
        console.error('[retry-handler] Failed to send picgpt final response:', sendErr);
    }
};

/**
 * Handle retry for a /picgrok reply: regenerate the same prompt through xAI and
 * deliver it on the new version, exactly like the live command.
 */
const handlePicgrokRetry = async (
    ctx: Context,
    botResponse: Awaited<ReturnType<typeof getBotResponse>>
): Promise<void> => {
    if (!botResponse || !ctx.chat) return;

    const chatId = ctx.chat.id;

    // Start retry session
    const session = await startRetry(ctx, botResponse.messageId, {
        model: GROK_IMAGE_MODEL,
    });
    if (!session) {
        console.error('[retry-handler] Failed to create retry session for picgrok');
        return;
    }

    // Create chat context for retry
    const chatContext = createChatContextForRetry(ctx, session, 'picgrok');

    // Get original user message to extract the prompt
    const [msgErr, userMessage] = await to(getMessage(chatId, botResponse.userMessageId));
    if (msgErr || !userMessage) {
        console.error('[retry-handler] Failed to get user message:', msgErr);
        await handleResponseError(chatContext, msgErr ?? userFacingError('找不到原消息，请重新发送'));
        return;
    }

    // Extract prompt from the original command (legacy EOF / "(I send ...)" strips as elsewhere)
    const originalText = userMessage.text
        ?.replace(/<<EOF\s*$/, '')
        ?.replace(/\s*\(I send [^)]+\)\s*$/, '')
        || '';
    const commandMatch = originalText.match(/^\/picgrok(@\S+)?\s*([\s\S]*)?$/);
    const prompt = commandMatch?.[2]?.trim() || originalText;
    if (prompt === '') {
        await handleResponseError(chatContext, userFacingError('找不到原来的图片描述，请重新发送 /picgrok'));
        return;
    }

    setCatalogVersion(session.metrics, modelCatalogVersion());
    await runPicgrokGeneration(chatContext, prompt);
};

/**
 * Handle retry for normal chat
 */
const handleChatRetry = async (
    ctx: Context,
    botResponse: Awaited<ReturnType<typeof getBotResponse>>
): Promise<void> => {
    if (!botResponse || !ctx.chat) return;

    await executeReplyTurn({
        ctx,
        logTag: 'retry-handler',
        mode: {
            kind: 'retry',
            botResponse,
        },
    });
};
