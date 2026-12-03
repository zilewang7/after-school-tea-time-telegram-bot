/**
 * Cleanup queries for `jailbreak_sessions`, isolated inside `src/db/`.
 */
import { Op, QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { JailbreakSessionRecord } from '../jailbreakSessionDTO.js';

/** Remove expired rows and orphans whose root message was purged. */
export const deleteExpiredAndOrphanedJailbreakSessions = async (now: Date): Promise<number> => {
    const expired = await JailbreakSessionRecord.destroy({ where: { expiresAt: { [Op.lte]: now } } });
    const orphaned = await sequelize.query(
        `DELETE FROM jailbreak_sessions
          WHERE NOT EXISTS (
              SELECT 1 FROM telegram_messages m
               WHERE m.chatId = jailbreak_sessions.chatId
                 AND m.messageId = jailbreak_sessions.rootMessageId
          )`,
        { type: QueryTypes.DELETE }
    );
    return expired + (typeof orphaned === 'number' ? orphaned : 0);
};
