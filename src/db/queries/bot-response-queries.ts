import { Op, sql } from '@sequelize/core';
import { BotResponse, ButtonState, type ResponseMetadata } from '../botResponseDTO.js';
import { findFirstMessageIdByContinuation } from '../../state.js';

/**
 * Get a bot response by its first message ID
 */
export const getBotResponse = async (chatId: number, messageId: number): Promise<BotResponse | null> => {
    return BotResponse.findOne({ where: { chatId, messageId } });
};

/**
 * Responses still marked as streaming. Only a live process streams one, so
 * whatever is returned while starting up was cut off mid-generation.
 */
export const findProcessingResponses = async (): Promise<BotResponse[]> => {
    return BotResponse.findAll({ where: { buttonState: ButtonState.PROCESSING } });
};

/**
 * Find a bot response by any of its message IDs (searches through all versions)
 */
export const findBotResponseByMessageId = async (chatId: number, messageId: number): Promise<BotResponse | null> => {
    // First try direct lookup
    const direct = await getBotResponse(chatId, messageId);
    if (direct) return direct;

    // Try in-memory continuation registry (for active streaming sessions
    // where continuation message_id hasn't been persisted to versions yet)
    const firstId = findFirstMessageIdByContinuation(chatId, messageId);
    if (firstId !== undefined) {
        const fromRegistry = await getBotResponse(chatId, firstId);
        if (fromRegistry) return fromRegistry;
    }

    // Otherwise scan the chat, but only the responses whose stored versions
    // mention the id at all: SQLite filters the text, so the rest are never
    // loaded or parsed. The digits can also sit inside a longer id, a timestamp
    // or the reply text, so the parsed versions have the final say. The cast
    // keeps Sequelize from JSON-encoding the pattern for the JSON column.
    const candidates = await BotResponse.findAll({
        where: {
            chatId,
            [Op.and]: [sql.where(sql.cast(sql.attribute('versions'), 'TEXT'), Op.like, `%${messageId}%`)],
        },
    });

    return (
        candidates.find((response) =>
            response.getVersions().some((version) => version.messageIds.includes(messageId))
        ) ?? null
    );
};

/**
 * Create a new bot response record.
 *
 * The row is keyed by (chatId, messageId): Telegram message ids are unique only
 * inside a chat, so a single-column key let two chats' replies overwrite each
 * other. The same reply can be opened twice (Telegram update re-delivery, or
 * re-entry of the detached setTimeout handler); idempotency is enforced upstream
 * by tryMarkUserMessageHandling, and this find-then-create is the last-resort
 * guard so a duplicate cannot crash the reply flow on the key constraint.
 */
export const createBotResponse = async (
    chatId: number,
    messageId: number,
    userMessageId: number,
    metadata: ResponseMetadata
): Promise<BotResponse> => {
    const existing = await BotResponse.findOne({ where: { chatId, messageId } });
    if (existing) {
        existing.userMessageId = userMessageId;
        existing.currentVersionIndex = 0;
        existing.versions = '[]';
        existing.buttonState = ButtonState.PROCESSING;
        existing.metadata = JSON.stringify(metadata);
        existing.updatedAt = new Date();
        await existing.save();
        return existing;
    }

    try {
        return await BotResponse.create({
            chatId,
            messageId,
            userMessageId,
            currentVersionIndex: 0,
            versions: '[]',
            buttonState: ButtonState.PROCESSING,
            metadata: JSON.stringify(metadata),
        });
    } catch (error) {
        // A concurrent first turn of the same reply won the insert; reuse it
        const raced = await BotResponse.findOne({ where: { chatId, messageId } });
        if (raced) return raced;
        throw error;
    }
};

/**
 * Update bot response button state
 */
export const updateBotResponseButtonState = async (
    chatId: number,
    messageId: number,
    buttonState: ButtonState
): Promise<boolean> => {
    const response = await getBotResponse(chatId, messageId);
    if (!response) return false;

    response.buttonState = buttonState;
    await response.save();
    return true;
};
