/**
 * Short-lived signed export / download URLs (`/e/<payload>.<sig>`, Phase 3 Slice 3C).
 *
 * Uses a domain-separated HMAC key derived from `shareSecretOf` with context
 * `'k-on-bot-export-url'`, so `/w/` and `/m/` tokens can never replay as `/e/`
 * tokens. TTL is strictly 120 seconds, and payloads carry only logical
 * identifiers (never disk paths).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { shareSecretOf } from './signed-widget.js';

export const SIGNED_EXPORT_TTL_SECONDS = 120;

const EXPORT_SECRET_CONTEXT = 'k-on-bot-export-url';

export type SignedExportKind = 'conv-export' | 'workspace-file' | 'media-msg' | 'media-ver';

export interface SignedExportPayload {
    /** Resource kind */
    readonly k: SignedExportKind;
    /** chatId */
    readonly c: number;
    /** rootId (for conv-export & workspace-file) */
    readonly r?: number;
    /** export format (for conv-export) */
    readonly f?: 'md' | 'json';
    /** normalized relative workspace path (for workspace-file) */
    readonly p?: string;
    /** messageId / firstMessageId (for media-msg & media-ver) */
    readonly m?: number;
    /** 1-based versionId (for media-ver) */
    readonly v?: number;
    /** 0-based mediaIndex (for media-msg & media-ver) */
    readonly i?: number;
    /** Issuer userId (audit metadata only) */
    readonly u: number;
    /** Expiry, epoch seconds */
    readonly e: number;
}

export type SignedExportTarget =
    | {
          readonly kind: 'conv-export';
          readonly chatId: number;
          readonly rootId: number;
          readonly format: 'md' | 'json';
          readonly userId: number;
      }
    | {
          readonly kind: 'workspace-file';
          readonly chatId: number;
          readonly rootId: number;
          readonly path: string;
          readonly userId: number;
      }
    | {
          readonly kind: 'media-msg';
          readonly chatId: number;
          readonly messageId: number;
          readonly mediaIndex?: number;
          readonly userId: number;
      }
    | {
          readonly kind: 'media-ver';
          readonly chatId: number;
          readonly messageId: number;
          readonly versionId?: number;
          readonly mediaIndex?: number;
          readonly userId: number;
      };

export interface SignedExportSigner {
    sign(target: SignedExportTarget): { readonly path: string; readonly expiresAt: string };
    verify(token: string): SignedExportPayload | null;
}

export interface ExportSignerOptions {
    readonly botToken: string;
    readonly now?: () => number;
    readonly secret?: string;
    readonly ttlSeconds?: number;
}

const exportSecretOf = (botToken: string, configuredSecret: string | undefined): Buffer =>
    createHmac('sha256', shareSecretOf(botToken, configuredSecret))
        .update(EXPORT_SECRET_CONTEXT)
        .digest();

const isPositiveInt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

const isNonNegativeInt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isSignedExportPayload = (value: unknown): value is SignedExportPayload => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const rec = Object.fromEntries(Object.entries(value));
    if (
        typeof rec.c !== 'number' ||
        !Number.isSafeInteger(rec.c) ||
        rec.c === 0 ||
        !isPositiveInt(rec.u) ||
        !isPositiveInt(rec.e)
    ) {
        return false;
    }
    if (rec.k === 'conv-export') {
        return isPositiveInt(rec.r) && (rec.f === 'md' || rec.f === 'json');
    }
    if (rec.k === 'workspace-file') {
        return isPositiveInt(rec.r) && typeof rec.p === 'string' && rec.p.length > 0 && rec.p.length <= 256;
    }
    if (rec.k === 'media-msg') {
        return isPositiveInt(rec.m) && (rec.i === undefined || isNonNegativeInt(rec.i));
    }
    if (rec.k === 'media-ver') {
        return (
            isPositiveInt(rec.m) &&
            (rec.v === undefined || isPositiveInt(rec.v)) &&
            (rec.i === undefined || isNonNegativeInt(rec.i))
        );
    }
    return false;
};

export const createExportSigner = (options: ExportSignerOptions): SignedExportSigner => {
    const now = options.now ?? Date.now;
    const ttlSeconds = options.ttlSeconds ?? SIGNED_EXPORT_TTL_SECONDS;
    const secret = exportSecretOf(options.botToken, options.secret);

    const signBytes = (encodedPayload: string): Buffer =>
        createHmac('sha256', secret).update(encodedPayload).digest();

    return {
        sign: (target) => {
            const expiresAtSeconds = Math.floor(now() / 1000) + ttlSeconds;
            let payload: SignedExportPayload;
            if (target.kind === 'conv-export') {
                payload = {
                    k: 'conv-export',
                    c: target.chatId,
                    r: target.rootId,
                    f: target.format,
                    u: target.userId,
                    e: expiresAtSeconds,
                };
            } else if (target.kind === 'workspace-file') {
                payload = {
                    k: 'workspace-file',
                    c: target.chatId,
                    r: target.rootId,
                    p: target.path,
                    u: target.userId,
                    e: expiresAtSeconds,
                };
            } else if (target.kind === 'media-msg') {
                payload = {
                    k: 'media-msg',
                    c: target.chatId,
                    m: target.messageId,
                    ...(target.mediaIndex !== undefined && target.mediaIndex > 0 ? { i: target.mediaIndex } : {}),
                    u: target.userId,
                    e: expiresAtSeconds,
                };
            } else {
                payload = {
                    k: 'media-ver',
                    c: target.chatId,
                    m: target.messageId,
                    ...(target.versionId !== undefined ? { v: target.versionId } : {}),
                    ...(target.mediaIndex !== undefined && target.mediaIndex > 0 ? { i: target.mediaIndex } : {}),
                    u: target.userId,
                    e: expiresAtSeconds,
                };
            }

            const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
            const signature = signBytes(encodedPayload).toString('base64url');
            return {
                path: `/e/${encodedPayload}.${signature}`,
                expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
            };
        },
        verify: (token) => {
            const dot = token.indexOf('.');
            if (dot <= 0 || dot === token.length - 1) return null;
            const encodedPayload = token.slice(0, dot);
            const signature = token.slice(dot + 1);
            const expected = signBytes(encodedPayload);
            const actual = Buffer.from(signature, 'base64url');
            if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
            let parsed: unknown;
            try {
                parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
            } catch {
                return null;
            }
            if (!isSignedExportPayload(parsed)) return null;
            if (parsed.e <= Math.floor(now() / 1000)) return null;
            return parsed;
        },
    };
};

/** Strip path separators, quotes, and control characters so header injection is impossible. */
export const sanitizeDownloadFileName = (raw: string, fallback = 'download.bin'): string => {
    const base = raw.split(/[\\/]/).at(-1) ?? '';
    const cleaned = Array.from(base)
        .filter((ch) => {
            const code = ch.charCodeAt(0);
            return code >= 0x20 && code !== 0x7f && ch !== '"' && ch !== '\\' && ch !== '/' && ch !== ';';
        })
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
    if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback;
    return cleaned;
};

/** Build RFC 6266 + RFC 5987 attachment header with ASCII fallback and UTF-8 filename*. */
export const attachmentContentDisposition = (fileName: string): string => {
    const safe = sanitizeDownloadFileName(fileName);
    const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download.bin';
    const encodedUtf8 = encodeURIComponent(safe).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
    );
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
};
