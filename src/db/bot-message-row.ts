/**
 * The bot's own row in the messages table: what later contexts read as the
 * bot's turn.
 *
 * Written whole, unlike saveMessage's merge. The versions of one reply differ
 * in every part — one has an image and the next has none, one carries Gemini
 * parts and the next comes from another model — and merging paired the new
 * version's text with the old version's image in every later context.
 */
import { getBotName, getBotUserIdNumber } from '../config/bot-identity.js';
import { Message } from './messageDTO.js';
import type { DbTransaction } from './transaction.js';

export interface BotMessageRow {
    readonly chatId: number;
    /** A reply is stored under its first message id alone */
    readonly messageId: number;
    /**
     * The user message the reply answers. A notice sent outside a reply (the
     * bot has no message to point at) passes null.
     */
    readonly replyToId: number | null;
    readonly date: Date;
    readonly text: string | null;
    /** Provider parts replayed with the turn (a JSON column, typed as string by the DTO) */
    readonly modelParts: Message['modelParts'];
    readonly file: Buffer | null;
    readonly fileMime: string | null;
    /**
     * media_cache key of the first picture (multi-image and inline versions
     * keep their bytes there instead of a row BLOB); undefined/null keeps the
     * legacy row-bytes behaviour.
     */
    readonly fileUniqueId?: string | null;
    /** `sticker` marks a sticker's webp; the context labels it accordingly */
    readonly mediaHint?: string | null;
}

/**
 * Replaces the row's content; whatever the new content lacks is cleared, not
 * kept. A finalize passes its transaction, so the row commits together with
 * the version and its picture rows.
 */
export const writeBotMessageRow = async (row: BotMessageRow, transaction?: DbTransaction): Promise<void> => {
    const botUserId = getBotUserIdNumber();
    const content = {
        fromBotSelf: true,
        // An unset BOT_USER_ID must not be written as NaN
        userId: Number.isFinite(botUserId) ? botUserId : null,
        userName: getBotName('Bot'),
        date: row.date,
        replyToId: row.replyToId,
        text: row.text,
        modelParts: row.modelParts,
        file: row.file,
        fileMime: row.fileMime,
        mediaHint: row.mediaHint ?? null,
        // A cached-media reference wins over `file` when a context reads the row
        fileUniqueId: row.fileUniqueId ?? null,
        // The bot's own turns are never a Telegram message type: written whole,
        // these two clear whatever an abnormal earlier write left there.
        messageKind: null,
        messageDetail: null,
    };

    const existing = await Message.findOne({ where: { chatId: row.chatId, messageId: row.messageId }, transaction });
    if (existing) {
        existing.set(content);
        await existing.save({ transaction });
        return;
    }

    await Message.create({ chatId: row.chatId, messageId: row.messageId, ...content }, { transaction });
};
