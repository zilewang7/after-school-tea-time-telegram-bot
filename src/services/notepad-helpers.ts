/**
 * Pure helpers for notepad entries: record conversion, snapshot JSON
 * serialization/parsing for audit restore, quota math, and weighted multi-term
 * search scoring (no I/O).
 */
import type { NotepadEntry } from '../db/notepadEntryDTO.js';
import { countCodePoints } from '../shared/code-points.js';
import {
    NOTEPAD_MAX_PINNED,
    normalizeNoteContent,
    normalizeNoteKey,
    normalizeNoteTags,
    normalizeNoteTitle,
    parseStoredNoteTags,
    type NotepadAuditSnapshot,
    type NotepadEntrySource,
    type NotepadEntryView,
    type NotepadQuotaView,
} from '../shared/contracts/notepad.js';
import { isJsonObject } from '../shared/json-object.js';

export interface NotepadQuotaLimits {
    readonly maxEntries: number;
    readonly maxChatChars: number;
    readonly maxGlobalBytes: number;
    readonly maxPinned: number;
    readonly modelMaxPinned: number;
}

export interface NotepadEntryData {
    readonly id: number;
    readonly chatId: number;
    readonly key: string;
    readonly title: string;
    readonly content: string;
    readonly tags: readonly string[];
    readonly pinned: boolean;
    readonly source: NotepadEntrySource;
    readonly sourceMessageId: number | null;
    readonly sourceUserId: number | null;
    readonly version: number;
    readonly expiresAt: Date | null;
    readonly createdAt: Date;
    readonly updatedAt: Date;
    readonly lastAccessedAt: Date;
}

export interface NotepadSearchMatch {
    readonly entry: NotepadEntryData;
    readonly score: number;
    readonly snippet: string;
}

export const toNotepadEntryData = (row: NotepadEntry): NotepadEntryData => ({
    id: row.id,
    chatId: row.chatId,
    key: row.key,
    title: row.title,
    content: row.content,
    tags: parseStoredNoteTags(row.tags),
    pinned: row.pinned === true,
    source: row.source === 'user' ? 'user' : 'model',
    sourceMessageId: row.sourceMessageId ?? null,
    sourceUserId: row.sourceUserId ?? null,
    version: row.version,
    expiresAt: row.expiresAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastAccessedAt: row.lastAccessedAt,
});

export const toNotepadEntryView = (entry: NotepadEntryData): NotepadEntryView => ({
    id: entry.id,
    key: entry.key,
    title: entry.title,
    content: entry.content,
    tags: [...entry.tags],
    pinned: entry.pinned,
    source: entry.source,
    sourceMessageId: entry.sourceMessageId,
    sourceUserId: entry.sourceUserId,
    version: entry.version,
    expiresAt: entry.expiresAt === null ? null : entry.expiresAt.toISOString(),
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
    lastAccessedAt: entry.lastAccessedAt.toISOString(),
});

export const toNotepadAuditSnapshot = (entry: NotepadEntryData): NotepadAuditSnapshot => ({
    key: entry.key,
    title: entry.title,
    content: entry.content,
    tags: [...entry.tags],
    pinned: entry.pinned,
    source: entry.source,
    expiresAt: entry.expiresAt === null ? null : entry.expiresAt.toISOString(),
});

/** Parse an audit `oldValue` JSON back into a validated snapshot; null if not restorable */
export const parseNotepadAuditSnapshot = (json: string | null): NotepadAuditSnapshot | null => {
    if (json === null || json === '') return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return null;
    }
    if (!isJsonObject(parsed)) return null;
    const key = normalizeNoteKey(parsed.key);
    const title = normalizeNoteTitle(parsed.title);
    const content = normalizeNoteContent(parsed.content);
    const tags = normalizeNoteTags(parsed.tags);
    if (!key.ok || !title.ok || !content.ok || !tags.ok) return null;
    const pinned = parsed.pinned === true;
    const source: NotepadEntrySource = parsed.source === 'user' ? 'user' : 'model';
    const rawExpiresAt = parsed.expiresAt;
    let expiresAt: string | null = null;
    if (typeof rawExpiresAt === 'string' && rawExpiresAt.trim() !== '') {
        const ms = Date.parse(rawExpiresAt);
        if (!Number.isNaN(ms)) expiresAt = new Date(ms).toISOString();
    }
    return {
        key: key.value,
        title: title.value,
        content: content.value,
        tags: tags.value,
        pinned,
        source,
        expiresAt,
    };
};

export const computeNotepadQuotaView = (
    entries: readonly NotepadEntryData[],
    limits: Pick<NotepadQuotaLimits, 'maxEntries' | 'maxChatChars' | 'maxPinned'>
): NotepadQuotaView => {
    let totalChars = 0;
    let pinnedCount = 0;
    for (const entry of entries) {
        totalChars += countCodePoints(entry.content);
        if (entry.pinned) pinnedCount += 1;
    }
    return {
        count: entries.length,
        maxEntries: limits.maxEntries,
        totalChars,
        maxChatChars: limits.maxChatChars,
        pinnedCount,
        maxPinned: limits.maxPinned ?? NOTEPAD_MAX_PINNED,
    };
};

export const collectUniqueTags = (entries: readonly NotepadEntryData[]): string[] => {
    const tags = new Set<string>();
    for (const entry of entries) {
        for (const tag of entry.tags) tags.add(tag);
    }
    return [...tags].sort((left, right) => left.localeCompare(right));
};

export const hasTagIgnoreCase = (entry: NotepadEntryData, tag: string): boolean => {
    const wanted = tag.trim().toLowerCase();
    if (wanted === '') return true;
    return entry.tags.some((item) => item.toLowerCase() === wanted);
};

/** Build a short snippet centered around the first matching query term */
const buildMatchSnippet = (content: string, terms: readonly string[], maxChars = 120): string => {
    const collapsed = content.replace(/\s+/g, ' ').trim();
    const lower = collapsed.toLowerCase();
    let hitIndex = -1;
    for (const term of terms) {
        const index = lower.indexOf(term);
        if (index !== -1 && (hitIndex === -1 || index < hitIndex)) {
            hitIndex = index;
        }
    }
    const chars = Array.from(collapsed);
    if (chars.length <= maxChars) return collapsed;
    if (hitIndex <= 0) return `${chars.slice(0, maxChars - 1).join('')}…`;
    // Convert UTF-16 offset to approximate code-point index
    const cpHit = Array.from(collapsed.slice(0, hitIndex)).length;
    const radius = Math.floor(maxChars / 2);
    const start = Math.max(0, cpHit - radius);
    const end = Math.min(chars.length, start + maxChars);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < chars.length ? '…' : '';
    return `${prefix}${chars.slice(start, end).join('')}${suffix}`;
};

/**
 * Multi-term weighted search across key, tags, title and content.
 * Designed for <=50 entries per chat: fast, exact on CJK 1-2 char terms,
 * no SQLite FTS5 tokenizer pitfalls.
 */
export const rankNotepadSearch = (
    entries: readonly NotepadEntryData[],
    rawQuery: string,
    tagFilter?: string
): NotepadSearchMatch[] => {
    const terms = rawQuery
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter((term) => term.length > 0);
    const filtered =
        tagFilter !== undefined && tagFilter.trim() !== ''
            ? entries.filter((entry) => hasTagIgnoreCase(entry, tagFilter))
            : entries;

    if (terms.length === 0) {
        return filtered.map((entry) => ({
            entry,
            score: entry.pinned ? 1 : 0,
            snippet: buildMatchSnippet(entry.content, []),
        }));
    }

    const matches: NotepadSearchMatch[] = [];
    for (const entry of filtered) {
        const keyLower = entry.key.toLowerCase();
        const titleLower = entry.title.toLowerCase();
        const contentLower = entry.content.toLowerCase();
        const tagLowers = entry.tags.map((tag) => tag.toLowerCase());

        let score = 0;
        let matchedTerms = 0;
        for (const term of terms) {
            let termScore = 0;
            if (keyLower === term) termScore += 10;
            else if (keyLower.includes(term)) termScore += 6;
            if (tagLowers.some((tag) => tag === term)) termScore += 6;
            else if (tagLowers.some((tag) => tag.includes(term))) termScore += 4;
            if (titleLower.includes(term)) termScore += 4;
            if (contentLower.includes(term)) termScore += 2;
            if (termScore > 0) {
                matchedTerms += 1;
                score += termScore;
            }
        }
        if (matchedTerms === 0) continue;
        // Bonus when every query term matches
        if (matchedTerms === terms.length && terms.length > 1) score += 8;
        matches.push({
            entry,
            score,
            snippet: buildMatchSnippet(entry.content, terms),
        });
    }

    matches.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        if (left.entry.pinned !== right.entry.pinned) return left.entry.pinned ? -1 : 1;
        return right.entry.updatedAt.getTime() - left.entry.updatedAt.getTime();
    });
    return matches;
};
