/**
 * Raw SQL persistence for the `search_links` table. The migration is its sole
 * schema definition (no Sequelize model), so `sequelize.sync()` never alters it.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { isJsonObject } from '../../shared/json-object.js';

export interface StoredSearchPageTarget {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly versionId: number;
}

export interface StoredSearchLinkRow {
    readonly token: string;
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly versionId: number;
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

const parseRow = (raw: unknown): StoredSearchLinkRow | null => {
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

const rowsOf = (raw: unknown[]): StoredSearchLinkRow[] =>
    raw.flatMap((row) => {
        const parsed = parseRow(row);
        return parsed === null ? [] : [parsed];
    });

export const findSearchLinkByToken = async (token: string): Promise<StoredSearchLinkRow | null> => {
    const rows: unknown[] = await sequelize.query('SELECT * FROM search_links WHERE token = :token', {
        replacements: { token },
        type: QueryTypes.SELECT,
    });
    return rowsOf(rows)[0] ?? null;
};

/** The page already generated for one version; null when the version never folded */
export const findSearchLink = async (target: StoredSearchPageTarget): Promise<StoredSearchLinkRow | null> => {
    const rows: unknown[] = await sequelize.query(
        `SELECT * FROM search_links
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
export const insertSearchLink = async (row: StoredSearchLinkRow): Promise<StoredSearchLinkRow> => {
    try {
        await sequelize.query(
            `INSERT INTO search_links
                 (token, chatId, firstMessageId, versionId, model, createdAt, html)
             VALUES
                 (:token, :chatId, :firstMessageId, :versionId, :model, :createdAt, :html)`,
            { replacements: { ...row } }
        );
        const stored = await findSearchLinkByToken(row.token);
        if (stored === null) throw new Error('search_links row vanished after insert');
        return stored;
    } catch (error) {
        const existing = await findSearchLink(row);
        if (existing !== null) return existing;
        throw error instanceof Error ? error : new Error('could not store the search page');
    }
};
