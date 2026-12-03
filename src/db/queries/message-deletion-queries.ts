/**
 * Deletion-mark queries for `telegram_messages`, isolated inside `src/db/`.
 */
import { Op, QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { Message } from '../messageDTO.js';

/** Unix seconds of the newest `deletedAt` mark in `telegram_messages`, or null. */
export const findLatestDeletedMessageAt = async (): Promise<number | null> => {
    const rows = await sequelize.query<{ latest: string | null }>(
        'SELECT MAX(deletedAt) AS latest FROM telegram_messages',
        { type: QueryTypes.SELECT }
    );
    const latest = rows[0]?.latest ?? null;
    if (latest === null) return null;
    const parsed = Date.parse(latest);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
};

/** Mark messages deleted only when no prior deletion timestamp is recorded. */
export const markMessagesDeleted = async (
    chatId: number,
    messageIds: readonly number[],
    deletedAt: Date
): Promise<number> => {
    const [affected] = await Message.update(
        { deletedAt },
        {
            where: {
                chatId,
                messageId: { [Op.in]: [...messageIds] },
                deletedAt: { [Op.is]: null },
            },
        }
    );
    return affected;
};
