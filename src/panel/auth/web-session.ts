/**
 * Browser sessions for the panel's web login (design §6.2 & v2 §3.10).
 *
 * The cookie carries 32 random bytes; the table keeps only their sha256, so a
 * database leak cannot be replayed as a session. Public management routes use
 * an opaque `sessionId` (never `tokenHash` or cookie plaintext). Rows expire
 * after WEB_SESSION_TTL_MS; a sliding `lastSeenAt` is written at most once a
 * minute per session.
 *
 * Raw SQL persistence lives in `src/db/queries/web-sessions.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
    backfillWebSessionId,
    deleteOtherWebSessionRows,
    deleteWebSessionRow,
    deleteWebSessionRowBySessionId,
    findWebSessionRow,
    findWebSessionRowBySessionId,
    insertWebSessionRow,
    listActiveWebSessionRows,
    sweepExpiredWebSessionRows,
    touchWebSessionRow,
} from '../../db/queries/web-sessions.js';
import type { WebSessionView } from '../../shared/contracts/core/auth-sessions.js';

/** Cookie name of the web session */
export const WEB_SESSION_COOKIE = 'kob_web';

/** How long a browser stays logged in (30 days, as approved in the design) */
export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** lastSeenAt is refreshed at most this often per session */
const TOUCH_INTERVAL_MS = 60 * 1000;

const UNKNOWN_DEVICE_LABEL = '未知浏览器';
const MAX_DEVICE_LABEL_CHARS = 120;

const stripControlChars = (input: string): string => {
    let result = '';
    for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index);
        if (code >= 0x20 && code !== 0x7f) {
            result += input[index] ?? '';
        }
    }
    return result;
};

export interface WebSessionMetadata {
    readonly userAgentSummary?: string | null;
    readonly ipHint?: string | null;
}

export interface CreatedWebSession {
    /** Only handed to the client; never stored in plaintext */
    readonly token: string;
    /** Opaque public identifier used by /api/auth/sessions */
    readonly sessionId: string;
    readonly expiresAt: Date;
}

export interface ResolvedWebSession {
    readonly userId: number;
    readonly sessionId: string;
    readonly expiresAt: Date;
}

export interface WebSessionRevokeOutcome {
    readonly revoked: boolean;
    readonly revokedCurrent: boolean;
}

export interface WebSessionStore {
    create(userId: number, ttlMs?: number, metadata?: WebSessionMetadata): Promise<CreatedWebSession>;
    resolve(token: string): Promise<ResolvedWebSession | null>;
    /** Refresh lastSeenAt (throttled); failures are logged, not thrown */
    touch(token: string): Promise<void>;
    /** Delete one session by cookie token (logout) */
    remove(token: string): Promise<void>;
    /** List all active sessions of one user, marking the current browser cookie */
    listForUser(userId: number, currentToken?: string | null): Promise<readonly WebSessionView[]>;
    /** Revoke one session owned by userId using its opaque sessionId */
    revokeBySessionId(
        userId: number,
        sessionId: string,
        currentToken?: string | null
    ): Promise<WebSessionRevokeOutcome>;
    /** Revoke every active session of userId except currentToken (all if currentToken is null) */
    revokeOthers(userId: number, currentToken?: string | null): Promise<number>;
    /** Delete expired rows; returns how many were removed */
    sweep(): Promise<number>;
}

export interface WebSessionStoreOptions {
    /** Clock in ms, replaceable by tests */
    now?: () => number;
}

export const hashWebSessionToken = (token: string): string =>
    createHash('sha256').update(token).digest('hex');

/** Deterministic opaque fallback id for legacy rows created before v50 (never exposes tokenHash) */
export const deriveLegacySessionId = (tokenHash: string): string =>
    createHash('sha256').update(`k-on-bot-sid:${tokenHash}`).digest('hex').slice(0, 16);

const parseBrowserSummary = (ua: string): string | null => {
    const edge = /Edg(?:A|iOS)?\/(\d+)/.exec(ua);
    if (edge !== null) return `Edge ${edge[1]}`;
    const opera = /OPR\/(\d+)/.exec(ua);
    if (opera !== null) return `Opera ${opera[1]}`;
    const chrome = /(?:Chrome|CriOS)\/(\d+)/.exec(ua);
    if (chrome !== null) return `Chrome ${chrome[1]}`;
    const firefox = /(?:Firefox|FxiOS)\/(\d+)/.exec(ua);
    if (firefox !== null) return `Firefox ${firefox[1]}`;
    if (ua.includes('Safari/') && !ua.includes('Chrome') && !ua.includes('Chromium')) {
        const version = /Version\/(\d+)/.exec(ua);
        return version !== null ? `Safari ${version[1]}` : 'Safari';
    }
    const curl = /curl\/(\d+(?:\.\d+)?)/.exec(ua);
    if (curl !== null) return `curl ${curl[1]}`;
    return null;
};

const parseOsSummary = (ua: string): string | null => {
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
    if (/Android/i.test(ua)) return 'Android';
    if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS';
    if (/Windows/i.test(ua)) return 'Windows';
    if (/Linux/i.test(ua)) return 'Linux';
    return null;
};

/** Summarize a raw User-Agent header into a short privacy-safe label (never stores raw UA). */
export const summarizeUserAgent = (rawUserAgent: string | undefined | null): string => {
    if (rawUserAgent === undefined || rawUserAgent === null) return UNKNOWN_DEVICE_LABEL;
    const cleaned = stripControlChars(rawUserAgent).trim();
    if (cleaned === '') return UNKNOWN_DEVICE_LABEL;
    const browser = parseBrowserSummary(cleaned);
    const os = parseOsSummary(cleaned);
    const label =
        browser !== null && os !== null
            ? `${browser} · ${os}`
            : (browser ?? os ?? UNKNOWN_DEVICE_LABEL);
    return label.slice(0, MAX_DEVICE_LABEL_CHARS);
};

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Mask a client IP address into a coarse prefix hint (IPv4 a.b.*.*, IPv6 prefix::*). */
export const maskIpHint = (rawIp: string | undefined | null): string | null => {
    if (rawIp === undefined || rawIp === null) return null;
    let normalized = stripControlChars(rawIp).trim();
    if (normalized === '' || normalized.toLowerCase() === 'unknown') return null;
    if (normalized.startsWith('::ffff:')) {
        normalized = normalized.slice('::ffff:'.length);
    }
    const v4 = IPV4_PATTERN.exec(normalized);
    if (v4 !== null) {
        return `${v4[1]}.${v4[2]}.*.*`;
    }
    if (normalized.includes(':')) {
        const groups = normalized.split(':').filter((part) => part.length > 0);
        if (groups.length === 0) return null;
        return `${groups.slice(0, 2).join(':')}::*`;
    }
    return null;
};

export const createSqlWebSessionStore = (options: WebSessionStoreOptions = {}): WebSessionStore => {
    const now = options.now ?? Date.now;
    /** tokenHash → last touch (ms): avoids a write attempt on every request */
    const touchedAt = new Map<string, number>();

    const ensureSessionId = async (tokenHash: string, existing: string | null): Promise<string> => {
        if (existing !== null && existing !== '') return existing;
        const derived = deriveLegacySessionId(tokenHash);
        try {
            await backfillWebSessionId(tokenHash, derived);
        } catch (error) {
            console.warn('[web-login] legacy sessionId backfill failed:', error);
        }
        return derived;
    };

    return {
        create: async (userId, ttlMs = WEB_SESSION_TTL_MS, metadata = {}) => {
            const token = randomBytes(32).toString('base64url');
            const sessionId = randomBytes(16).toString('base64url');
            const nowMs = now();
            const expiresAt = new Date(nowMs + ttlMs);
            await insertWebSessionRow({
                tokenHash: hashWebSessionToken(token),
                sessionId,
                userId,
                userAgentSummary: metadata.userAgentSummary ?? null,
                ipHint: metadata.ipHint ?? null,
                nowIso: new Date(nowMs).toISOString(),
                expiresAtIso: expiresAt.toISOString(),
            });
            return { token, sessionId, expiresAt };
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
            const sessionId = await ensureSessionId(tokenHash, row.sessionId);
            return { userId: row.userId, sessionId, expiresAt };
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
        listForUser: async (userId, currentToken = null) => {
            const nowIso = new Date(now()).toISOString();
            const currentHash =
                currentToken !== null && currentToken !== '' ? hashWebSessionToken(currentToken) : null;
            const rows = await listActiveWebSessionRows(userId, nowIso);
            const views: WebSessionView[] = [];
            for (const row of rows) {
                const sessionId = await ensureSessionId(row.tokenHash, row.sessionId);
                views.push({
                    sessionId,
                    deviceLabel: row.userAgentSummary ?? UNKNOWN_DEVICE_LABEL,
                    ipHint: row.ipHint,
                    createdAt: row.createdAt,
                    lastSeenAt: row.lastSeenAt,
                    expiresAt: row.expiresAt,
                    isCurrent: currentHash !== null && row.tokenHash === currentHash,
                });
            }
            return views;
        },
        revokeBySessionId: async (userId, sessionId, currentToken = null) => {
            const nowIso = new Date(now()).toISOString();
            let target = await findWebSessionRowBySessionId(userId, sessionId);
            if (target === null) {
                // Lazy backfill any legacy rows belonging to this user before concluding not found
                const activeRows = await listActiveWebSessionRows(userId, nowIso);
                for (const row of activeRows) {
                    if (row.sessionId !== null) continue;
                    const derived = await ensureSessionId(row.tokenHash, null);
                    if (derived === sessionId) {
                        target = { ...row, sessionId: derived };
                        break;
                    }
                }
            }
            if (target === null) {
                return { revoked: false, revokedCurrent: false };
            }
            const currentHash =
                currentToken !== null && currentToken !== '' ? hashWebSessionToken(currentToken) : null;
            const revokedCurrent = currentHash !== null && target.tokenHash === currentHash;
            const deleted = await deleteWebSessionRowBySessionId(userId, sessionId);
            if (deleted) {
                touchedAt.delete(target.tokenHash);
            }
            return { revoked: deleted, revokedCurrent: deleted && revokedCurrent };
        },
        revokeOthers: async (userId, currentToken = null) => {
            const nowIso = new Date(now()).toISOString();
            const currentHash =
                currentToken !== null && currentToken !== '' ? hashWebSessionToken(currentToken) : null;
            const revokedCount = await deleteOtherWebSessionRows(userId, currentHash, nowIso);
            if (revokedCount > 0) {
                for (const key of touchedAt.keys()) {
                    if (key !== currentHash) touchedAt.delete(key);
                }
            }
            return revokedCount;
        },
        sweep: async () => sweepExpiredWebSessionRows(new Date(now()).toISOString()),
    };
};
