/**
 * Raw SQL persistence for the `tool_log_pages` table. The migration is its sole
 * schema definition (no Sequelize model), so `sequelize.sync()` never alters it.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { isJsonObject } from '../../shared/json-object.js';
import type { ToolLogPageTarget } from '../../shared/tool-log-page.js';

export interface StoredToolLogPageRow extends ToolLogPageTarget {
    readonly token: string;
    readonly model: string | null;
    readonly createdAt: string;
    readonly html: string;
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

const parseRow = (raw: unknown): StoredToolLogPageRow | null => {
    if (!isJsonObject(raw)) return null;
    const token = nullableStringOf(raw.token);
    const chatId = nullableIntegerOf(raw.chatId);
    const firstMessageId = nullableIntegerOf(raw.firstMessageId);
    const versionId = nullableIntegerOf(raw.versionId);
    const createdAt = isoStringOf(raw.createdAt);
    const html = nullableStringOf(raw.html);
    if (token === null || token === '' || chatId === null || firstMessageId === null) return null;
    if (versionId === null || createdAt === null || html === null) return null;
    return { token, chatId, firstMessageId, versionId, model: nullableStringOf(raw.model), createdAt, html };
};

const rowsOf = (raw: unknown[]): StoredToolLogPageRow[] =>
    raw.flatMap((row) => {
        const parsed = parseRow(row);
        return parsed === null ? [] : [parsed];
    });

export const findToolLogPageByToken = async (token: string): Promise<StoredToolLogPageRow | null> => {
    const rows: unknown[] = await sequelize.query('SELECT * FROM tool_log_pages WHERE token = :token', {
        replacements: { token },
        type: QueryTypes.SELECT,
    });
    return rowsOf(rows)[0] ?? null;
};

/** The page already generated for one version; null when the version never folded */
export const findToolLogPage = async (target: ToolLogPageTarget): Promise<StoredToolLogPageRow | null> => {
    const rows: unknown[] = await sequelize.query(
        `SELECT * FROM tool_log_pages
          WHERE chatId = :chatId AND firstMessageId = :firstMessageId AND versionId = :versionId
          LIMIT 1`,
        {
            replacements: {
                chatId: target.chatId,
                firstMessageId: target.firstMessageId,
                versionId: target.versionId,
            },
            type: QueryTypes.SELECT,
        }
    );
    return rowsOf(rows)[0] ?? null;
};

/**
 * Store the generated page of one version. A unique-target violation means a
 * concurrent call stored the page first, and that page is returned instead.
 */
export const insertToolLogPage = async (row: StoredToolLogPageRow): Promise<StoredToolLogPageRow> => {
    try {
        await sequelize.query(
            `INSERT INTO tool_log_pages
                 (token, chatId, firstMessageId, versionId, model, createdAt, html)
             VALUES
                 (:token, :chatId, :firstMessageId, :versionId, :model, :createdAt, :html)`,
            { replacements: { ...row } }
        );
        const stored = await findToolLogPageByToken(row.token);
        if (stored === null) throw new Error('tool_log_pages row vanished after insert');
        return stored;
    } catch (error) {
        const existing = await findToolLogPage(row);
        if (existing !== null) return existing;
        throw error instanceof Error ? error : new Error('could not store the tool-log page');
    }
};
