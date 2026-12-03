/**
 * Raw SQL persistence for the `panel_web_sessions` table. The migration is its
 * sole schema definition (no Sequelize model), so `sequelize.sync()` never alters it.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';

export interface StoredWebSessionRow {
    readonly userId: number;
    readonly expiresAt: string;
}

const isSessionRow = (row: unknown): row is StoredWebSessionRow =>
    typeof row === 'object'
    && row !== null
    && 'userId' in row
    && typeof row.userId === 'number'
    && 'expiresAt' in row
    && typeof row.expiresAt === 'string';

export const insertWebSessionRow = async (input: {
    readonly tokenHash: string;
    readonly userId: number;
    readonly nowIso: string;
    readonly expiresAtIso: string;
}): Promise<void> => {
    await sequelize.query(
        `INSERT INTO panel_web_sessions (tokenHash, userId, createdAt, lastSeenAt, expiresAt)
         VALUES (:tokenHash, :userId, :now, :now, :expiresAt)`,
        {
            replacements: {
                tokenHash: input.tokenHash,
                userId: input.userId,
                now: input.nowIso,
                expiresAt: input.expiresAtIso,
            },
        }
    );
};

export const findWebSessionRow = async (tokenHash: string): Promise<StoredWebSessionRow | null> => {
    const rows: unknown[] = await sequelize.query(
        'SELECT userId, expiresAt FROM panel_web_sessions WHERE tokenHash = :tokenHash',
        { replacements: { tokenHash }, type: QueryTypes.SELECT }
    );
    return rows.find(isSessionRow) ?? null;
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

export const sweepExpiredWebSessionRows = async (nowIso: string): Promise<number> => {
    const counted: unknown[] = await sequelize.query(
        'SELECT COUNT(*) AS expired FROM panel_web_sessions WHERE expiresAt <= :now',
        { replacements: { now: nowIso }, type: QueryTypes.SELECT }
    );
    const first = counted[0];
    const expired =
        typeof first === 'object' && first !== null && 'expired' in first && typeof first.expired === 'number'
            ? first.expired
            : 0;
    if (expired === 0) return 0;
    await sequelize.query('DELETE FROM panel_web_sessions WHERE expiresAt <= :now', {
        replacements: { now: nowIso },
    });
    return expired;
};
