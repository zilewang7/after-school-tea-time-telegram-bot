/**
 * Reply-tree scoped policy overrides (design 2026-1128-0045).
 *
 * A row exists only while a tree is under a jailbreak policy: `/jb` writes it,
 * `/jb off` removes it, and an expired row is ignored on read and swept on
 * startup. Reads are one indexed lookup per reply — the reply path must not
 * depend on a cache that a restart would have to rebuild.
 */
import { Op, QueryTypes } from '@sequelize/core';
import { sequelize } from '../db/config.js';
import { JailbreakSessionRecord } from '../db/jailbreakSessionDTO.js';
import { ensurePromptTemplatesCacheLoaded, getPromptTemplate } from './prompt-templates-cache.js';

/**
 * How long a `/jb` tree stays active without being used. The window slides:
 * every reply in the tree pushes the expiry forward (once it drops below half
 * the window), so a tree that is actually in use never expires — only one left
 * alone for the whole window does. `JAILBREAK_TTL_HOURS` overrides it.
 */
const ttlHoursOf = (raw: string | undefined): number => {
    const parsed = Number.parseInt(raw ?? '', 10);
    // The window matches the message retention (7 days): the tree cannot outlive
    // the messages it is rooted in, and the hourly cleanup removes it with them
    if (!Number.isFinite(parsed) || parsed <= 0) return 168;
    return Math.min(parsed, 24 * 30);
};

export const JAILBREAK_SESSION_TTL_MS = ttlHoursOf(process.env.JAILBREAK_TTL_HOURS) * 60 * 60 * 1000;

export interface JailbreakSession {
    readonly chatId: number;
    readonly rootMessageId: number;
    readonly profileId: number;
    readonly model: string | null;
    readonly createdBy: number;
    readonly expiresAt: Date;
}

export interface RegisterJailbreakSessionInput {
    readonly chatId: number;
    readonly rootMessageId: number;
    readonly profileId: number;
    readonly model?: string | null;
    readonly createdBy: number;
    /** Defaults to `JAILBREAK_SESSION_TTL_MS` from now */
    readonly ttlMs?: number;
}

const toSession = (row: JailbreakSessionRecord): JailbreakSession => ({
    chatId: row.chatId,
    rootMessageId: row.rootMessageId,
    profileId: row.profileId,
    model: row.model ?? null,
    createdBy: row.createdBy,
    expiresAt: row.expiresAt,
});

/** The tree's active policy row, or null when it has none or it expired */
export const readJailbreakSession = async (
    chatId: number,
    rootMessageId: number,
    now: number = Date.now()
): Promise<JailbreakSession | null> => {
    const row = await JailbreakSessionRecord.findOne({ where: { chatId, rootMessageId } });
    if (!row) return null;
    if (row.expiresAt.getTime() <= now) return null;
    // Sliding window: a tree in use keeps itself alive. Refresh only once the
    // remaining window has dropped below half, so an active reply costs at most
    // one update per half window instead of one per turn.
    if (row.expiresAt.getTime() - now < JAILBREAK_SESSION_TTL_MS / 2) {
        const expiresAt = new Date(now + JAILBREAK_SESSION_TTL_MS);
        await JailbreakSessionRecord.update({ expiresAt }, { where: { chatId, rootMessageId } });
        row.expiresAt = expiresAt;
    }
    return toSession(row);
};

/** Create or refresh the tree's row (one tree, one policy) */
export const registerJailbreakSession = async (input: RegisterJailbreakSessionInput): Promise<JailbreakSession> => {
    const now = Date.now();
    const expiresAt = new Date(now + (input.ttlMs ?? JAILBREAK_SESSION_TTL_MS));
    const [row] = await JailbreakSessionRecord.upsert({
        chatId: input.chatId,
        rootMessageId: input.rootMessageId,
        profileId: input.profileId,
        model: input.model ?? null,
        createdBy: input.createdBy,
        createdAt: new Date(now),
        expiresAt,
    });
    return toSession(row);
};

export const clearJailbreakSession = async (chatId: number, rootMessageId: number): Promise<boolean> => {
    const removed = await JailbreakSessionRecord.destroy({ where: { chatId, rootMessageId } });
    return removed > 0;
};

/** Active trees of one chat, oldest first; expired rows are filtered out */
export const listJailbreakSessions = async (
    chatId: number,
    now: number = Date.now()
): Promise<readonly JailbreakSession[]> => {
    const rows = await JailbreakSessionRecord.findAll({ where: { chatId }, order: [['rootMessageId', 'ASC']] });
    return rows.filter((row) => row.expiresAt.getTime() > now).map(toSession);
};

/**
 * Drop rows nobody can use any more, returns how many went away:
 * - expired ones (the read path ignores them anyway);
 * - orphans, whose root message the 7-day cleanup deleted — those go with the
 *   conversation, which is why the window above matches the retention.
 *
 * Runs at startup and from the hourly cleanup, right after the message purge.
 */
export const sweepExpiredJailbreakSessions = async (now: number = Date.now()): Promise<number> => {
    const expired = await JailbreakSessionRecord.destroy({ where: { expiresAt: { [Op.lte]: new Date(now) } } });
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

/** The policy text of one session, from the prompt-templates cache */
export const jailbreakPolicyText = async (session: JailbreakSession): Promise<string | null> => {
    await ensurePromptTemplatesCacheLoaded();
    const template = getPromptTemplate(session.profileId);
    if (!template || !template.enabled) return null;
    return template.content;
};
