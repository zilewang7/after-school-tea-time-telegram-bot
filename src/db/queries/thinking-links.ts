/**
 * Raw SQL persistence for the `thinking_links` table. The migration is its sole
 * schema definition (no Sequelize model), so `sequelize.sync()` never alters it.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { isJsonObject } from '../../shared/json-object.js';

export interface StoredThinkingLinkRow {
    token: string;
    chatId: number;
    firstMessageId: number;
    versionId: number;
    model: string | null;
    createdAt: string;
}

export interface ThinkingLinkTarget {
    chatId: number;
    firstMessageId: number;
    versionId: number;
}

const nullableStringOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const nullableIntegerOf = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
};

const isoStringOf = (value: unknown): string | null => {
    if (typeof value === 'string') return value;
    if (value instanceof Date) return value.toISOString();
    return null;
};

const parseRow = (raw: unknown): StoredThinkingLinkRow | null => {
    if (!isJsonObject(raw)) return null;
    const token = nullableStringOf(raw.token);
    const chatId = nullableIntegerOf(raw.chatId);
    const firstMessageId = nullableIntegerOf(raw.firstMessageId);
    const versionId = nullableIntegerOf(raw.versionId);
    const createdAt = isoStringOf(raw.createdAt);
    if (token === null || token === '' || chatId === null || firstMessageId === null) return null;
    if (versionId === null || createdAt === null) return null;
    return { token, chatId, firstMessageId, versionId, model: nullableStringOf(raw.model), createdAt };
};

const selectRows = async (sql: string, replacements: Record<string, unknown>): Promise<StoredThinkingLinkRow[]> => {
    const rows: unknown[] = await sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    return rows.flatMap((row) => {
        const parsed = parseRow(row);
        return parsed === null ? [] : [parsed];
    });
};

export const findThinkingLinkByToken = async (token: string): Promise<StoredThinkingLinkRow | null> => {
    const rows = await selectRows('SELECT * FROM thinking_links WHERE token = :token', { token });
    return rows[0] ?? null;
};

export const findThinkingLink = async (input: ThinkingLinkTarget): Promise<StoredThinkingLinkRow | null> => {
    const rows = await selectRows(
        `SELECT * FROM thinking_links
          WHERE chatId = :chatId AND firstMessageId = :firstMessageId AND versionId = :versionId
          LIMIT 1`,
        { chatId: input.chatId, firstMessageId: input.firstMessageId, versionId: input.versionId }
    );
    return rows[0] ?? null;
};

export const insertThinkingLinkRow = async (row: StoredThinkingLinkRow): Promise<StoredThinkingLinkRow> => {
    await sequelize.query(
        `INSERT INTO thinking_links (token, chatId, firstMessageId, versionId, model, createdAt)
         VALUES (:token, :chatId, :firstMessageId, :versionId, :model, :createdAt)`,
        {
            replacements: {
                token: row.token,
                chatId: row.chatId,
                firstMessageId: row.firstMessageId,
                versionId: row.versionId,
                model: row.model,
                createdAt: row.createdAt,
            },
        }
    );
    const stored = await findThinkingLinkByToken(row.token);
    if (stored === null) throw new Error('thinking_links row vanished after insert');
    return stored;
};
