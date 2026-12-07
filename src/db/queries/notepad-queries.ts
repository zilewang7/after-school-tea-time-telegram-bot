/**
 * Query helpers for `notepad_entries`, isolated inside `src/db/`.
 *
 * Every read/write scoped to a chat requires an explicit `chatId` so cross-chat
 * leaks are impossible at the query boundary.
 */
import { Op, QueryTypes, type WhereOptions } from '@sequelize/core';
import { sequelize } from '../config.js';
import { NotepadEntry } from '../notepadEntryDTO.js';
import { SettingsAudit } from '../settingsAuditDTO.js';
import type { DbTransaction } from '../transaction.js';

/** Active (non-expired) predicate at `now` */
const activeWhere = (chatId: number, now: Date): WhereOptions<NotepadEntry> => ({
    chatId,
    [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: now } }],
});

/** All active entries of one chat, pinned first then newest updated */
export const listActiveNotepadRows = async (
    chatId: number,
    now: Date = new Date(),
    transaction?: DbTransaction
): Promise<NotepadEntry[]> =>
    NotepadEntry.findAll({
        where: activeWhere(chatId, now),
        order: [
            ['pinned', 'DESC'],
            ['updatedAt', 'DESC'],
            ['key', 'ASC'],
        ],
        ...(transaction === undefined ? {} : { transaction }),
    });

/** Find one entry by (chatId, key), including expired rows (for overwrite/delete checks) */
export const findNotepadRowByKey = async (
    chatId: number,
    key: string,
    transaction?: DbTransaction
): Promise<NotepadEntry | null> =>
    NotepadEntry.findOne({
        where: { chatId, key },
        ...(transaction === undefined ? {} : { transaction }),
    });

/** Find active entries by a list of keys in one chat */
export const listActiveNotepadRowsByKeys = async (
    chatId: number,
    keys: readonly string[],
    now: Date = new Date()
): Promise<NotepadEntry[]> => {
    if (keys.length === 0) return [];
    return NotepadEntry.findAll({
        where: {
            chatId,
            key: { [Op.in]: [...keys] },
            [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: now } }],
        },
    });
};

/** Global UTF-8 content byte total across all chats, excluding one row id when updating */
export const computeGlobalNotepadBytesExcluding = async (
    excludeId: number | null,
    transaction?: DbTransaction
): Promise<number> => {
    const sql =
        excludeId === null
            ? 'SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS totalBytes FROM notepad_entries'
            : 'SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS totalBytes FROM notepad_entries WHERE id != :excludeId';
    const rows = await sequelize.query<{ totalBytes: number | null }>(sql, {
        type: QueryTypes.SELECT,
        ...(excludeId === null ? {} : { replacements: { excludeId } }),
        ...(transaction === undefined ? {} : { transaction }),
    });
    return Number(rows[0]?.totalBytes ?? 0);
};

/** Throttled LRU touch: only updates rows whose lastAccessedAt is older than `staleBefore` */
export const touchNotepadRowsIfStale = async (
    ids: readonly number[],
    now: Date,
    staleBefore: Date
): Promise<void> => {
    if (ids.length === 0) return;
    await NotepadEntry.update(
        { lastAccessedAt: now },
        {
            where: {
                id: { [Op.in]: [...ids] },
                lastAccessedAt: { [Op.lt]: staleBefore },
            },
        }
    );
};

/** Destroy all entries of one chat inside a transaction; returns deleted count */
export const deleteAllNotepadRowsForChat = async (
    chatId: number,
    transaction: DbTransaction
): Promise<number> => NotepadEntry.destroy({ where: { chatId }, transaction });

/** Destroy one entry by id inside a transaction */
export const deleteNotepadRowById = async (
    id: number,
    transaction: DbTransaction
): Promise<number> => NotepadEntry.destroy({ where: { id }, transaction });

/**
 * List expired, non-pinned entry ids for hourly retention cleanup.
 * Pinned entries never expire automatically.
 */
export const listExpiredNotepadEntryIds = async (now: Date): Promise<number[]> => {
    const rows = await NotepadEntry.findAll({
        where: {
            pinned: false,
            expiresAt: { [Op.ne]: null, [Op.lte]: now },
        },
        attributes: ['id'],
    });
    return rows.map((row) => row.id);
};

/** Delete a chunk of still-expired, non-pinned entries by id */
export const deleteExpiredNotepadEntriesByIds = async (
    ids: readonly number[],
    now: Date
): Promise<number> => {
    if (ids.length === 0) return 0;
    return NotepadEntry.destroy({
        where: {
            id: { [Op.in]: [...ids] },
            pinned: false,
            expiresAt: { [Op.ne]: null, [Op.lte]: now },
        },
    });
};

/** Find a single settings_audit row by id and scope, for notepad snapshot restore */
export const findSettingsAuditByIdAndScope = async (
    id: number,
    scope: string,
    transaction?: DbTransaction
): Promise<SettingsAudit | null> =>
    SettingsAudit.findOne({
        where: { id, scope },
        ...(transaction === undefined ? {} : { transaction }),
    });
