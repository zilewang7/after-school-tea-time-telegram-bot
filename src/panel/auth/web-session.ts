/**
 * Browser sessions for the panel's web login (design §6.2).
 *
 * The cookie carries 32 random bytes; the table keeps only their sha256, so a
 * database leak cannot be replayed as a session. Rows expire after
 * WEB_SESSION_TTL_MS; a sliding `lastSeenAt` is written at most once a minute
 * per session (a write on every request would hammer the shared SQLite file).
 *
 * Raw SQL persistence lives in `src/db/queries/web-sessions.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
    deleteWebSessionRow,
    findWebSessionRow,
    insertWebSessionRow,
    sweepExpiredWebSessionRows,
    touchWebSessionRow,
} from '../../db/queries/web-sessions.js';

/** Cookie name of the web session */
export const WEB_SESSION_COOKIE = 'kob_web';

/** How long a browser stays logged in (30 days, as approved in the design) */
export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** lastSeenAt is refreshed at most this often per session */
const TOUCH_INTERVAL_MS = 60 * 1000;

export interface CreatedWebSession {
    /** Only handed to the client; never stored in plaintext */
    readonly token: string;
    readonly expiresAt: Date;
}

export interface ResolvedWebSession {
    readonly userId: number;
    readonly expiresAt: Date;
}

export interface WebSessionStore {
    create(userId: number, ttlMs?: number): Promise<CreatedWebSession>;
    resolve(token: string): Promise<ResolvedWebSession | null>;
    /** Refresh lastSeenAt (throttled); failures are logged, not thrown */
    touch(token: string): Promise<void>;
    /** Delete one session (logout) */
    remove(token: string): Promise<void>;
    /** Delete expired rows; returns how many were removed */
    sweep(): Promise<number>;
}

export interface WebSessionStoreOptions {
    /** Clock in ms, replaceable by tests */
    now?: () => number;
}

export const hashWebSessionToken = (token: string): string =>
    createHash('sha256').update(token).digest('hex');

export const createSqlWebSessionStore = (options: WebSessionStoreOptions = {}): WebSessionStore => {
    const now = options.now ?? Date.now;
    /** tokenHash → last touch (ms): avoids a write attempt on every request */
    const touchedAt = new Map<string, number>();

    return {
        create: async (userId, ttlMs = WEB_SESSION_TTL_MS) => {
            const token = randomBytes(32).toString('base64url');
            const nowMs = now();
            const expiresAt = new Date(nowMs + ttlMs);
            await insertWebSessionRow({
                tokenHash: hashWebSessionToken(token),
                userId,
                nowIso: new Date(nowMs).toISOString(),
                expiresAtIso: expiresAt.toISOString(),
            });
            return { token, expiresAt };
        },
        resolve: async (token) => {
            const tokenHash = hashWebSessionToken(token);
            const row = await findWebSessionRow(tokenHash);
            if (row === null) return null;
            const expiresAt = new Date(row.expiresAt);
            if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now()) {
                await deleteWebSessionRow(tokenHash);
                return null;
            }
            return { userId: row.userId, expiresAt };
        },
        touch: async (token) => {
            const nowMs = now();
            const tokenHash = hashWebSessionToken(token);
            const last = touchedAt.get(tokenHash);
            if (last !== undefined && nowMs - last < TOUCH_INTERVAL_MS) return;
            touchedAt.set(tokenHash, nowMs);
            try {
                await touchWebSessionRow(
                    tokenHash,
                    new Date(nowMs).toISOString(),
                    new Date(nowMs - TOUCH_INTERVAL_MS).toISOString()
                );
            } catch (error) {
                console.warn('[web-login] session touch failed:', error);
            }
        },
        remove: async (token) => {
            const tokenHash = hashWebSessionToken(token);
            touchedAt.delete(tokenHash);
            await deleteWebSessionRow(tokenHash);
        },
        sweep: async () => sweepExpiredWebSessionRows(new Date(now()).toISOString()),
    };
};
