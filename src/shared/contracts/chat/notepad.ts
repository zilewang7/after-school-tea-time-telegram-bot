/**
 * Canonical notepad limits, field normalization, audit helpers, and Panel API
 * DTOs shared between backend and Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import { countCodePoints, normalizeLineEndings } from '../core/text.js';

/** Default per-chat entry count ceiling */
export const NOTEPAD_DEFAULT_MAX_ENTRIES = 50;
/** Key max length in code points */
export const NOTEPAD_KEY_MAX_CHARS = 64;
/** Title max length in code points */
export const NOTEPAD_TITLE_MAX_CHARS = 80;
/** Entry content max length in code points */
export const NOTEPAD_CONTENT_MAX_CHARS = 1000;
/** Entry content max UTF-8 byte length */
export const NOTEPAD_CONTENT_MAX_BYTES = 4096;
/** Maximum tags per entry */
export const NOTEPAD_MAX_TAGS = 5;
/** Single tag max length in code points */
export const NOTEPAD_TAG_MAX_CHARS = 24;
/** Default per-chat total content budget in code points */
export const NOTEPAD_DEFAULT_MAX_CHAT_CHARS = 30_000;
/** Default global total UTF-8 bytes across all chats */
export const NOTEPAD_DEFAULT_MAX_GLOBAL_BYTES = 50 * 1024 * 1024;
/** Maximum pinned entries per chat (model + human combined) */
export const NOTEPAD_MAX_PINNED = 5;
/** Maximum pinned entries created/pinned by the model in one chat */
export const NOTEPAD_MODEL_MAX_PINNED = 3;
/** Optional TTL bounds in days */
export const NOTEPAD_EXPIRES_MIN_DAYS = 1;
export const NOTEPAD_EXPIRES_MAX_DAYS = 365;
/** Soft warning threshold (80% of max entries) */
export const NOTEPAD_SOFT_WARN_RATIO = 0.8;
/** Maximum entries a model write tool call may write in one reply */
export const MAX_NOTEPAD_WRITES_PER_REPLY = 5;
/** Maximum keys in one batch read */
export const NOTEPAD_READ_BATCH_MAX = 5;
/** Maximum search query length in code points */
export const NOTEPAD_SEARCH_QUERY_MAX_CHARS = 100;

/** Audit scope prefix for per-chat notepad mutations */
export const NOTEPAD_AUDIT_SCOPE_PREFIX = 'notepad:';

export const notepadAuditScope = (chatId: number): string => `${NOTEPAD_AUDIT_SCOPE_PREFIX}${chatId}`;

/** Actor id stored in settings_audit when the model mutates the notepad */
export const NOTEPAD_MODEL_ACTOR_ID = 0;

export const NOTEPAD_AUDIT_KEYS = [
    'notepad_upsert',
    'notepad_delete',
    'notepad_clear',
    'notepad_restore',
] as const;

export type NotepadAuditKey = (typeof NOTEPAD_AUDIT_KEYS)[number];

export type NotepadEntrySource = 'model' | 'user';

export type NotepadFieldNormalization<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly message: string };

// oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHAR_TEST = /[\u0000-\u001f\u007f]/;
const WHITESPACE_TEST = /\s/;
const SLASH_OR_COLON_FORBIDDEN = /[/\\]/;

/** Normalize a note key: trimmed, single token without whitespace, slashes or control chars */
export const normalizeNoteKey = (raw: unknown): NotepadFieldNormalization<string> => {
    if (typeof raw !== 'string') return { ok: false, message: 'key 必须是字符串' };
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: false, message: 'key 不能为空' };
    if (CONTROL_CHAR_TEST.test(trimmed)) return { ok: false, message: 'key 不能包含控制字符' };
    if (WHITESPACE_TEST.test(trimmed)) return { ok: false, message: 'key 不能包含空白字符（建议用连字符，如 group-glossary）' };
    if (SLASH_OR_COLON_FORBIDDEN.test(trimmed)) return { ok: false, message: 'key 不能包含 / 或 \\' };
    const chars = countCodePoints(trimmed);
    if (chars > NOTEPAD_KEY_MAX_CHARS) {
        return { ok: false, message: `key 不能超过 ${NOTEPAD_KEY_MAX_CHARS} 字（当前 ${chars} 字）` };
    }
    return { ok: true, value: trimmed };
};

/** Normalize a note title: single line, trimmed, 1..80 code points */
export const normalizeNoteTitle = (raw: unknown): NotepadFieldNormalization<string> => {
    if (typeof raw !== 'string') return { ok: false, message: 'title 必须是字符串' };
    const collapsed = normalizeLineEndings(raw).replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (collapsed === '') return { ok: false, message: 'title 不能为空' };
    if (CONTROL_CHAR_TEST.test(collapsed)) return { ok: false, message: 'title 不能包含控制字符' };
    const chars = countCodePoints(collapsed);
    if (chars > NOTEPAD_TITLE_MAX_CHARS) {
        return { ok: false, message: `title 不能超过 ${NOTEPAD_TITLE_MAX_CHARS} 字（当前 ${chars} 字）` };
    }
    return { ok: true, value: collapsed };
};

/** Normalize note content: LF newlines, trimmed, 1..1000 code points, <= 4096 UTF-8 bytes */
export const normalizeNoteContent = (raw: unknown): NotepadFieldNormalization<string> => {
    if (typeof raw !== 'string') return { ok: false, message: 'content 必须是字符串' };
    const normalized = normalizeLineEndings(raw).trim();
    if (normalized === '') return { ok: false, message: 'content 不能为空' };
    const chars = countCodePoints(normalized);
    if (chars > NOTEPAD_CONTENT_MAX_CHARS) {
        return {
            ok: false,
            message: `content 不能超过 ${NOTEPAD_CONTENT_MAX_CHARS} 字（当前 ${chars} 字），请精简后重试`,
        };
    }
    const bytes = new TextEncoder().encode(normalized).byteLength;
    if (bytes > NOTEPAD_CONTENT_MAX_BYTES) {
        return {
            ok: false,
            message: `content 字节长度超过 ${NOTEPAD_CONTENT_MAX_BYTES} B（当前 ${bytes} B），请精简后重试`,
        };
    }
    return { ok: true, value: normalized };
};

/** Normalize tag array: unique, trimmed, sorted, <= 5 tags, each 1..24 code points */
export const normalizeNoteTags = (raw: unknown): NotepadFieldNormalization<string[]> => {
    if (raw === undefined || raw === null) return { ok: true, value: [] };
    if (!Array.isArray(raw)) return { ok: false, message: 'tags 必须是字符串数组' };
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') return { ok: false, message: 'tags 的每一项都必须是字符串' };
        const cleaned = normalizeLineEndings(item).replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleaned === '') continue;
        if (CONTROL_CHAR_TEST.test(cleaned)) return { ok: false, message: 'tag 不能包含控制字符' };
        const chars = countCodePoints(cleaned);
        if (chars > NOTEPAD_TAG_MAX_CHARS) {
            return { ok: false, message: `单个 tag 不能超过 ${NOTEPAD_TAG_MAX_CHARS} 字（"${cleaned}"）` };
        }
        const dedupeKey = cleaned.toLowerCase();
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        tags.push(cleaned);
    }
    if (tags.length > NOTEPAD_MAX_TAGS) {
        return { ok: false, message: `tags 最多 ${NOTEPAD_MAX_TAGS} 个（当前 ${tags.length} 个）` };
    }
    tags.sort((left, right) => left.localeCompare(right));
    return { ok: true, value: tags };
};

export const canonicalNoteTagsJson = (tags: readonly string[]): string => JSON.stringify(tags);

/** Parse stored tags JSON leniently; falls back to [] on corruption */
export const parseStoredNoteTags = (json: string | null | undefined): string[] => {
    if (!json) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const normalized = normalizeNoteTags(parsed);
    return normalized.ok ? normalized.value : [];
};

/** Validate optional TTL in days: null/undefined = no expiry, else integer 1..365 */
export const normalizeNoteExpiresInDays = (raw: unknown): NotepadFieldNormalization<number | null> => {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
        return { ok: false, message: 'expires_in_days 必须是整数或 null' };
    }
    if (raw < NOTEPAD_EXPIRES_MIN_DAYS || raw > NOTEPAD_EXPIRES_MAX_DAYS) {
        return {
            ok: false,
            message: `expires_in_days 必须在 ${NOTEPAD_EXPIRES_MIN_DAYS} 到 ${NOTEPAD_EXPIRES_MAX_DAYS} 天之间`,
        };
    }
    return { ok: true, value: raw };
};

// ---- Panel API & Audit DTOs -----------------------------------------------

export interface NotepadEntryView {
    id: number;
    key: string;
    title: string;
    content: string;
    tags: string[];
    pinned: boolean;
    source: NotepadEntrySource;
    sourceMessageId: number | null;
    sourceUserId: number | null;
    version: number;
    expiresAt: string | null;
    createdAt: string;
    updatedAt: string;
    lastAccessedAt: string;
}

export interface NotepadQuotaView {
    count: number;
    maxEntries: number;
    totalChars: number;
    maxChatChars: number;
    pinnedCount: number;
    maxPinned: number;
}

export interface NotepadSummaryView {
    count: number;
    maxEntries: number;
    pinnedCount: number;
    toolEnabled: boolean;
    readOnly: boolean;
}

export interface NotepadListResponse {
    entries: NotepadEntryView[];
    quota: NotepadQuotaView;
    toolEnabled: boolean;
    readOnly: boolean;
    allTags: string[];
}

export interface NotepadEntryResponse {
    entry: NotepadEntryView;
    quota: NotepadQuotaView;
}

export interface NotepadUpsertBody {
    key: string;
    title: string;
    content: string;
    tags?: string[];
    pinned?: boolean;
    expiresInDays?: number | null;
    expectedVersion?: number;
}

export interface NotepadAuditSnapshot {
    key: string;
    title: string;
    content: string;
    tags: string[];
    pinned: boolean;
    source: NotepadEntrySource;
    expiresAt: string | null;
}

export interface NotepadAuditEntryView {
    id: number;
    actorId: number;
    actorName: string;
    key: string;
    oldValue: string | null;
    newValue: string | null;
    restorable: boolean;
    createdAt: string;
}

export interface NotepadAuditResponse {
    entries: NotepadAuditEntryView[];
    nextBeforeId: number | null;
}
