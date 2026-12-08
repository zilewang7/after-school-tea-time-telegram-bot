/**
 * Raw SQL persistence for the `panel_web_sessions` table. The migration is its
 * sole schema definition (no Sequelize model), so `sequelize.sync()` never alters it.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { isJsonObject } from '../../shared/json-object.js';

export interface StoredWebSessionRow {
    readonly tokenHash: string;
    readonly sessionId: string | null;
    readonly userId: number;
    readonly userAgentSummary: string | null;
    readonly ipHint: string | null;
    readonly createdAt: string;
    readonly lastSeenAt: string;
    readonly expiresAt: string;
}

const nullableStringOf = (value: unknown): string | null =>
    typeof value === 'string' && value !== '' ? value : null;

const parseSessionRow = (raw: unknown): StoredWebSessionRow | null => {
    if (!isJsonObject(raw)) return null;
    if (
        typeof raw.tokenHash !== 'string' ||
        typeof raw.userId !== 'number' ||
        !Number.isSafeInteger(raw.userId) ||
        typeof raw.createdAt !== 'string' ||
        typeof raw.lastSeenAt !== 'string' ||
        typeof raw.expiresAt !== 'string'
    ) {
        return null;
    }
    return {
        tokenHash: raw.tokenHash,
        sessionId: nullableStringOf(raw.sessionId),
        userId: raw.userId,
        userAgentSummary: nullableStringOf(raw.userAgentSummary),
        ipHint: nullableStringOf(raw.ipHint),
        createdAt: raw.createdAt,
        lastSeenAt: raw.lastSeenAt,
        expiresAt: raw.expiresAt,
    };
};

const SELECT_SESSION_COLUMNS =
    'tokenHash, sessionId, userId, userAgentSummary, ipHint, createdAt, lastSeenAt, expiresAt';

export const insertWebSessionRow = async (input: {
    readonly tokenHash: string;
    readonly sessionId: string;
    readonly userId: number;
    readonly userAgentSummary: string | null;
    readonly ipHint: string | null;
    readonly nowIso: string;
    readonly expiresAtIso: string;
}): Promise<void> => {
    await sequelize.query(
        `INSERT INTO panel_web_sessions
            (tokenHash, sessionId, userId, userAgentSummary, ipHint, createdAt, lastSeenAt, expiresAt)
         VALUES (:tokenHash, :sessionId, :userId, :userAgentSummary, :ipHint, :now, :now, :expiresAt)`,
        {
            replacements: {
                tokenHash: input.tokenHash,
                sessionId: input.sessionId,
                userId: input.userId,
                userAgentSummary: input.userAgentSummary,
                ipHint: input.ipHint,
                now: input.nowIso,
                expiresAt: input.expiresAtIso,
            },
        }
    );
};

export const findWebSessionRow = async (tokenHash: string): Promise<StoredWebSessionRow | null> => {
    const rows: unknown[] = await sequelize.query(
        `SELECT ${SELECT_SESSION_COLUMNS} FROM panel_web_sessions WHERE tokenHash = :tokenHash`,
        { replacements: { tokenHash }, type: QueryTypes.SELECT }
    );
    for (const row of rows) {
        const parsed = parseSessionRow(row);
        if (parsed !== null) return parsed;
    }
    return null;
};

export const listActiveWebSessionRows = async (
    userId: number,
    nowIso: string
): Promise<readonly StoredWebSessionRow[]> => {
    const rows: unknown[] = await sequelize.query(
        `SELECT ${SELECT_SESSION_COLUMNS}
           FROM panel_web_sessions
          WHERE userId = :userId AND expiresAt > :now
          ORDER BY lastSeenAt DESC, createdAt DESC`,
        { replacements: { userId, now: nowIso }, type: QueryTypes.SELECT }
    );
    const parsed: StoredWebSessionRow[] = [];
    for (const row of rows) {
        const item = parseSessionRow(row);
        if (item !== null) parsed.push(item);
    }
    return parsed;
};

export const backfillWebSessionId = async (tokenHash: string, sessionId: string): Promise<void> => {
    await sequelize.query(
        `UPDATE panel_web_sessions
            SET sessionId = :sessionId
          WHERE tokenHash = :tokenHash AND sessionId IS NULL`,
        { replacements: { tokenHash, sessionId } }
    );
};

export const findWebSessionRowBySessionId = async (
    userId: number,
    sessionId: string
): Promise<StoredWebSessionRow | null> => {
    const rows: unknown[] = await sequelize.query(
        `SELECT ${SELECT_SESSION_COLUMNS}
           FROM panel_web_sessions
          WHERE userId = :userId AND sessionId = :sessionId`,
        { replacements: { userId, sessionId }, type: QueryTypes.SELECT }
    );
    for (const row of rows) {
        const parsed = parseSessionRow(row);
        if (parsed !== null) return parsed;
    }
    return null;
};

export const touchWebSessionRow = async (
    tokenHash: string,
    nowIso: string,
    thresholdIso: string
): Promise<void> => {
    await sequelize.query(
        `UPDATE panel_web_sessions SET lastSeenAt = :now
         WHERE tokenHash = :tokenHash AND lastSeenAt < :threshold`,
        {
            replacements: {
                tokenHash,
                now: nowIso,
                threshold: thresholdIso,
            },
        }
    );
};

export const deleteWebSessionRow = async (tokenHash: string): Promise<void> => {
    await sequelize.query('DELETE FROM panel_web_sessions WHERE tokenHash = :tokenHash', {
        replacements: { tokenHash },
    });
};

export const deleteWebSessionRowBySessionId = async (
    userId: number,
    sessionId: string
): Promise<boolean> => {
    const existing = await findWebSessionRowBySessionId(userId, sessionId);
    if (existing === null) return false;
    await sequelize.query(
        'DELETE FROM panel_web_sessions WHERE userId = :userId AND sessionId = :sessionId',
        { replacements: { userId, sessionId } }
    );
    return true;
};

export const deleteOtherWebSessionRows = async (
    userId: number,
    exceptTokenHash: string | null,
    nowIso: string
): Promise<number> => {
    const whereClause =
        exceptTokenHash === null
            ? 'WHERE userId = :userId AND expiresAt > :now'
            : 'WHERE userId = :userId AND tokenHash != :exceptTokenHash AND expiresAt > :now';
    const replacements =
        exceptTokenHash === null
            ? { userId, now: nowIso }
            : { userId, exceptTokenHash, now: nowIso };
    const counted: unknown[] = await sequelize.query(
        `SELECT COUNT(*) AS matched FROM panel_web_sessions ${whereClause}`,
        { replacements, type: QueryTypes.SELECT }
    );
    const first = counted[0];
    const matched =
        isJsonObject(first) && typeof first.matched === 'number' && Number.isSafeInteger(first.matched)
            ? first.matched
            : 0;
    if (matched === 0) return 0;
    await sequelize.query(`DELETE FROM panel_web_sessions ${whereClause}`, { replacements });
    return matched;
};

export const sweepExpiredWebSessionRows = async (nowIso: string): Promise<number> => {
    const counted: unknown[] = await sequelize.query(
        'SELECT COUNT(*) AS expired FROM panel_web_sessions WHERE expiresAt <= :now',
        { replacements: { now: nowIso }, type: QueryTypes.SELECT }
    );
    const first = counted[0];
    const expired =
        isJsonObject(first) && typeof first.expired === 'number' && Number.isSafeInteger(first.expired)
            ? first.expired
            : 0;
    if (expired === 0) return 0;
    await sequelize.query('DELETE FROM panel_web_sessions WHERE expiresAt <= :now', {
        replacements: { now: nowIso },
    });
    return expired;
};
