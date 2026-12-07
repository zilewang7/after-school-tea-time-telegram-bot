/**
 * The single read/write service for per-chat long-term notepad entries.
 *
 * Every mutation runs inside `runSerialized(notepadAuditScope(chatId))` +
 * `withBusyRetry` + `runInTransaction`, validates quotas atomically, and
 * records an audit snapshot in `settings_audit` (scope `notepad:<chatId>`).
 */
import { getToolConfig, type ToolConfig } from '../config/tool-config.js';
import { withBusyRetry } from '../db/busy-retry.js';
import { NotepadEntry } from '../db/notepadEntryDTO.js';
import {
    computeGlobalNotepadBytesExcluding,
    deleteAllNotepadRowsForChat,
    deleteNotepadRowById,
    findNotepadRowByKey,
    findSettingsAuditByIdAndScope,
    listActiveNotepadRows,
    listActiveNotepadRowsByKeys,
    touchNotepadRowsIfStale,
} from '../db/queries/notepad-queries.js';
import { writeSettingsAudit } from '../db/queries/settings-audit.js';
import { runInTransaction } from '../db/transaction.js';
import { countCodePoints } from '../shared/code-points.js';
import {
    NOTEPAD_MAX_PINNED,
    NOTEPAD_MODEL_ACTOR_ID,
    NOTEPAD_MODEL_MAX_PINNED,
    NOTEPAD_SOFT_WARN_RATIO,
    canonicalNoteTagsJson,
    normalizeNoteContent,
    normalizeNoteExpiresInDays,
    normalizeNoteKey,
    normalizeNoteTags,
    normalizeNoteTitle,
    notepadAuditScope,
    type NotepadEntrySource,
    type NotepadQuotaView,
    type NotepadSummaryView,
} from '../shared/contracts/notepad.js';
import {
    collectUniqueTags,
    computeNotepadQuotaView,
    hasTagIgnoreCase,
    parseNotepadAuditSnapshot,
    rankNotepadSearch,
    toNotepadAuditSnapshot,
    toNotepadEntryData,
    type NotepadEntryData,
    type NotepadQuotaLimits,
    type NotepadSearchMatch,
} from './notepad-helpers.js';
import { runSerialized } from './settings-write-queue.js';

export {
    parseNotepadAuditSnapshot,
    toNotepadAuditSnapshot,
    toNotepadEntryView,
    type NotepadEntryData,
    type NotepadQuotaLimits,
    type NotepadSearchMatch,
} from './notepad-helpers.js';

const TOUCH_THROTTLE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LRU_EVICTION_SUGGESTION_COUNT = 5;

export type NotepadErrorCode = 'invalid' | 'not_found' | 'conflict' | 'quota';

export interface NotepadLruSuggestion {
    readonly key: string;
    readonly title: string;
    readonly lastAccessedAt: Date;
}

export type NotepadResult<T> =
    | ({ readonly ok: true } & T)
    | {
          readonly ok: false;
          readonly code: NotepadErrorCode;
          readonly message: string;
          readonly lruSuggestions?: readonly NotepadLruSuggestion[];
      };

export const notepadQuotaFromConfig = (config: ToolConfig = getToolConfig()): NotepadQuotaLimits => ({
    maxEntries: config.notepadMaxEntries,
    maxChatChars: config.notepadMaxChatChars,
    maxGlobalBytes: config.notepadMaxGlobalBytes,
    maxPinned: NOTEPAD_MAX_PINNED,
    modelMaxPinned: NOTEPAD_MODEL_MAX_PINNED,
});

const isRowActiveAt = (row: NotepadEntry, now: Date): boolean =>
    row.expiresAt === null || row.expiresAt.getTime() > now.getTime();

const lruSuggestionsOf = (entries: readonly NotepadEntryData[]): NotepadLruSuggestion[] =>
    entries
        .filter((entry) => !entry.pinned)
        .sort((left, right) => left.lastAccessedAt.getTime() - right.lastAccessedAt.getTime())
        .slice(0, LRU_EVICTION_SUGGESTION_COUNT)
        .map((entry) => ({
            key: entry.key,
            title: entry.title,
            lastAccessedAt: entry.lastAccessedAt,
        }));

export interface ListNotepadResult {
    readonly entries: readonly NotepadEntryData[];
    readonly quota: NotepadQuotaView;
    readonly allTags: readonly string[];
}

export const listNotepadEntries = async (
    chatId: number,
    options: {
        readonly tag?: string;
        readonly query?: string;
        readonly now?: Date;
        readonly limits?: NotepadQuotaLimits;
    } = {}
): Promise<ListNotepadResult> => {
    const now = options.now ?? new Date();
    const limits = options.limits ?? notepadQuotaFromConfig();
    const rows = await listActiveNotepadRows(chatId, now);
    const all = rows.map(toNotepadEntryData);
    const quota = computeNotepadQuotaView(all, limits);
    const allTags = collectUniqueTags(all);

    let filtered: readonly NotepadEntryData[] = all;
    if (options.query !== undefined && options.query.trim() !== '') {
        filtered = rankNotepadSearch(all, options.query, options.tag).map((match) => match.entry);
    } else if (options.tag !== undefined && options.tag.trim() !== '') {
        filtered = all.filter((entry) => hasTagIgnoreCase(entry, options.tag ?? ''));
    }

    return { entries: filtered, quota, allTags };
};

export const getNotepadSummary = async (
    chatId: number,
    flags: { readonly toolEnabled: boolean; readonly readOnly: boolean; readonly now?: Date }
): Promise<NotepadSummaryView> => {
    const limits = notepadQuotaFromConfig();
    const rows = await listActiveNotepadRows(chatId, flags.now ?? new Date());
    let pinnedCount = 0;
    for (const row of rows) {
        if (row.pinned === true) pinnedCount += 1;
    }
    return {
        count: rows.length,
        maxEntries: limits.maxEntries,
        pinnedCount,
        toolEnabled: flags.toolEnabled,
        readOnly: flags.readOnly,
    };
};

/** Throttled LRU touch (at most once per hour per entry) */
export const touchNotepadEntries = async (
    ids: readonly number[],
    now: Date = new Date()
): Promise<void> => {
    if (ids.length === 0) return;
    const staleBefore = new Date(now.getTime() - TOUCH_THROTTLE_MS);
    await withBusyRetry(
        () => touchNotepadRowsIfStale(ids, now, staleBefore),
        `notepad touch (${ids.length})`
    );
};

export const readNotepadEntries = async (
    chatId: number,
    keys: readonly string[],
    options: { readonly touch?: boolean; readonly now?: Date } = {}
): Promise<{ readonly found: readonly NotepadEntryData[]; readonly missing: readonly string[] }> => {
    const now = options.now ?? new Date();
    const rows = await listActiveNotepadRowsByKeys(chatId, keys, now);
    const byKey = new Map<string, NotepadEntryData>();
    for (const row of rows) {
        const entry = toNotepadEntryData(row);
        byKey.set(entry.key, entry);
    }
    const found: NotepadEntryData[] = [];
    const missing: string[] = [];
    for (const key of keys) {
        const entry = byKey.get(key);
        if (entry === undefined) missing.push(key);
        else found.push(entry);
    }
    if (options.touch !== false && found.length > 0) {
        try {
            await touchNotepadEntries(
                found.map((entry) => entry.id),
                now
            );
        } catch (error) {
            console.warn('[notepad] touch failed:', error);
        }
    }
    return { found, missing };
};

export const searchNotepadEntries = async (
    chatId: number,
    query: string,
    options: { readonly tag?: string; readonly limit?: number; readonly now?: Date } = {}
): Promise<{ readonly matches: readonly NotepadSearchMatch[]; readonly totalActive: number }> => {
    const now = options.now ?? new Date();
    const rows = await listActiveNotepadRows(chatId, now);
    const all = rows.map(toNotepadEntryData);
    const ranked = rankNotepadSearch(all, query, options.tag);
    const limit = options.limit ?? 10;
    return {
        matches: ranked.slice(0, Math.max(1, limit)),
        totalActive: all.length,
    };
};

export interface UpsertNotepadInput {
    readonly chatId: number;
    readonly key: unknown;
    readonly title: unknown;
    readonly content: unknown;
    readonly tags?: unknown;
    readonly pinned?: unknown;
    readonly expiresInDays?: unknown;
    /** Direct expiration Date (used by audit snapshot restore); takes precedence over expiresInDays */
    readonly expiresAtOverride?: Date | null;
    readonly source: NotepadEntrySource;
    readonly sourceMessageId?: number | null;
    readonly sourceUserId?: number | null;
    readonly expectedVersion?: number | null;
    readonly auditKey?: 'notepad_upsert' | 'notepad_restore';
    readonly now?: Date;
    readonly limits?: NotepadQuotaLimits;
}

export interface UpsertNotepadOk {
    readonly entry: NotepadEntryData;
    readonly created: boolean;
    readonly quota: NotepadQuotaView;
    readonly softWarn: boolean;
}

export const upsertNotepadEntry = (
    input: UpsertNotepadInput
): Promise<NotepadResult<UpsertNotepadOk>> =>
    runSerialized(notepadAuditScope(input.chatId), async () => {
        const keyResult = normalizeNoteKey(input.key);
        if (!keyResult.ok) return { ok: false, code: 'invalid', message: keyResult.message };
        const titleResult = normalizeNoteTitle(input.title);
        if (!titleResult.ok) return { ok: false, code: 'invalid', message: titleResult.message };
        const contentResult = normalizeNoteContent(input.content);
        if (!contentResult.ok) return { ok: false, code: 'invalid', message: contentResult.message };

        const tagsProvided = input.tags !== undefined;
        const tagsResult = tagsProvided ? normalizeNoteTags(input.tags) : null;
        if (tagsResult !== null && !tagsResult.ok) {
            return { ok: false, code: 'invalid', message: tagsResult.message };
        }

        let pinnedInput: boolean | undefined;
        if (input.pinned !== undefined) {
            if (typeof input.pinned !== 'boolean') {
                return { ok: false, code: 'invalid', message: 'pinned 必须是布尔值' };
            }
            pinnedInput = input.pinned;
        }

        const expiresProvided = input.expiresInDays !== undefined;
        const expiresResult = expiresProvided ? normalizeNoteExpiresInDays(input.expiresInDays) : null;
        if (expiresResult !== null && !expiresResult.ok) {
            return { ok: false, code: 'invalid', message: expiresResult.message };
        }

        const limits = input.limits ?? notepadQuotaFromConfig();
        const now = input.now ?? new Date();
        const key = keyResult.value;
        const title = titleResult.value;
        const content = contentResult.value;
        const contentChars = countCodePoints(content);
        const contentBytes = Buffer.byteLength(content, 'utf8');

        return withBusyRetry(
            () =>
                runInTransaction(async (transaction): Promise<NotepadResult<UpsertNotepadOk>> => {
                    const existingRow = await findNotepadRowByKey(input.chatId, key, transaction);
                    const existingActive =
                        existingRow !== null && isRowActiveAt(existingRow, now)
                            ? toNotepadEntryData(existingRow)
                            : null;

                    if (
                        input.expectedVersion !== undefined &&
                        input.expectedVersion !== null &&
                        (existingActive === null || existingActive.version !== input.expectedVersion)
                    ) {
                        return {
                            ok: false,
                            code: 'conflict',
                            message:
                                existingActive === null
                                    ? `条目 "${key}" 已不存在或已过期`
                                    : `条目 "${key}" 已被修改（期望版本 ${input.expectedVersion}，当前版本 ${existingActive.version}），请刷新后重试`,
                        };
                    }

                    const activeRows = await listActiveNotepadRows(input.chatId, now, transaction);
                    const otherEntries = activeRows
                        .filter((row) => existingRow === null || row.id !== existingRow.id)
                        .map(toNotepadEntryData);

                    const nextTags =
                        tagsResult !== null
                            ? tagsResult.value
                            : existingActive !== null
                              ? [...existingActive.tags]
                              : [];
                    const nextPinned: boolean =
                        pinnedInput !== undefined
                            ? pinnedInput
                            : existingActive !== null
                              ? existingActive.pinned
                              : false;

                    let nextExpiresAt: Date | null;
                    if (input.expiresAtOverride !== undefined) {
                        nextExpiresAt = input.expiresAtOverride;
                    } else if (expiresResult !== null) {
                        nextExpiresAt =
                            expiresResult.value === null
                                ? null
                                : new Date(now.getTime() + expiresResult.value * DAY_MS);
                    } else {
                        nextExpiresAt = existingActive !== null ? existingActive.expiresAt : null;
                    }

                    // Entry count quota
                    if (otherEntries.length + 1 > limits.maxEntries) {
                        return {
                            ok: false,
                            code: 'quota',
                            message: `小本本条目已达上限（${otherEntries.length}/${limits.maxEntries} 条），请先删除或合并旧条目后再新增。`,
                            lruSuggestions: lruSuggestionsOf(otherEntries),
                        };
                    }

                    // Pinned quota (overall + model-specific cap)
                    const otherPinned = otherEntries.filter((entry) => entry.pinned);
                    if (nextPinned && otherPinned.length + 1 > limits.maxPinned) {
                        return {
                            ok: false,
                            code: 'quota',
                            message: `置顶条目已达上限（${otherPinned.length}/${limits.maxPinned} 条），请先取消一条旧置顶。`,
                        };
                    }
                    if (nextPinned && input.source === 'model') {
                        const otherModelPinned = otherPinned.filter((entry) => entry.source === 'model');
                        if (otherModelPinned.length + 1 > limits.modelMaxPinned) {
                            return {
                                ok: false,
                                code: 'quota',
                                message: `模型置顶条目已达上限（${otherModelPinned.length}/${limits.modelMaxPinned} 条），如需更多置顶请在 Mini App 面板手动置顶，或先取消一条旧置顶。`,
                            };
                        }
                    }

                    // Per-chat total character budget
                    const otherChars = otherEntries.reduce(
                        (total, entry) => total + countCodePoints(entry.content),
                        0
                    );
                    if (otherChars + contentChars > limits.maxChatChars) {
                        return {
                            ok: false,
                            code: 'quota',
                            message: `本聊天小本本总字数已达上限（当前其他条目 ${otherChars} 字 + 本次 ${contentChars} 字 > ${limits.maxChatChars} 字），请精简或清理旧条目。`,
                            lruSuggestions: lruSuggestionsOf(otherEntries),
                        };
                    }

                    // Global byte budget
                    const globalBytes = await computeGlobalNotepadBytesExcluding(
                        existingRow === null ? null : existingRow.id,
                        transaction
                    );
                    if (globalBytes + contentBytes > limits.maxGlobalBytes) {
                        return {
                            ok: false,
                            code: 'quota',
                            message: '全局小本本存储空间已达上限，请稍后再试或清理旧条目。',
                        };
                    }

                    const nextSource: NotepadEntrySource = input.source;
                    const nextSourceMessageId =
                        input.sourceMessageId !== undefined
                            ? input.sourceMessageId
                            : existingActive?.sourceMessageId ?? null;
                    const nextSourceUserId =
                        input.sourceUserId !== undefined
                            ? input.sourceUserId
                            : existingActive?.sourceUserId ?? null;

                    let savedRow: NotepadEntry;
                    const created = existingActive === null;
                    if (existingRow !== null) {
                        const nextVersion = existingActive === null ? 1 : existingRow.version + 1;
                        await existingRow.update(
                            {
                                title,
                                content,
                                tags: canonicalNoteTagsJson(nextTags),
                                pinned: nextPinned,
                                source: nextSource,
                                sourceMessageId: nextSourceMessageId,
                                sourceUserId: nextSourceUserId,
                                version: nextVersion,
                                expiresAt: nextExpiresAt,
                                ...(existingActive === null ? { createdAt: now } : {}),
                                updatedAt: now,
                                lastAccessedAt: now,
                            },
                            { transaction }
                        );
                        savedRow = existingRow;
                    } else {
                        savedRow = await NotepadEntry.create(
                            {
                                chatId: input.chatId,
                                key,
                                title,
                                content,
                                tags: canonicalNoteTagsJson(nextTags),
                                pinned: nextPinned,
                                source: nextSource,
                                sourceMessageId: nextSourceMessageId,
                                sourceUserId: nextSourceUserId,
                                version: 1,
                                expiresAt: nextExpiresAt,
                                createdAt: now,
                                updatedAt: now,
                                lastAccessedAt: now,
                            },
                            { transaction }
                        );
                    }

                    const saved = toNotepadEntryData(savedRow);
                    const actorId =
                        input.source === 'model'
                            ? NOTEPAD_MODEL_ACTOR_ID
                            : (input.sourceUserId ?? NOTEPAD_MODEL_ACTOR_ID);

                    await writeSettingsAudit(
                        {
                            actorId,
                            scope: notepadAuditScope(input.chatId),
                            key: input.auditKey ?? 'notepad_upsert',
                            oldValue:
                                existingActive === null
                                    ? null
                                    : JSON.stringify(toNotepadAuditSnapshot(existingActive)),
                            newValue: JSON.stringify(toNotepadAuditSnapshot(saved)),
                        },
                        { transaction }
                    );

                    const nextAll = [...otherEntries, saved];
                    const quota = computeNotepadQuotaView(nextAll, limits);
                    const softWarn = quota.count / quota.maxEntries >= NOTEPAD_SOFT_WARN_RATIO;

                    return {
                        ok: true,
                        entry: saved,
                        created,
                        quota,
                        softWarn,
                    };
                }),
            `notepad upsert ${input.chatId}/${key}`
        );
    });

export interface DeleteNotepadInput {
    readonly chatId: number;
    readonly key: unknown;
    readonly source: NotepadEntrySource;
    readonly actorUserId?: number | null;
    readonly now?: Date;
    readonly limits?: NotepadQuotaLimits;
}

export interface DeleteNotepadOk {
    readonly deleted: NotepadEntryData;
    readonly quota: NotepadQuotaView;
}

export const deleteNotepadEntry = (
    input: DeleteNotepadInput
): Promise<NotepadResult<DeleteNotepadOk>> =>
    runSerialized(notepadAuditScope(input.chatId), async () => {
        const keyResult = normalizeNoteKey(input.key);
        if (!keyResult.ok) return { ok: false, code: 'invalid', message: keyResult.message };
        const key = keyResult.value;
        const now = input.now ?? new Date();
        const limits = input.limits ?? notepadQuotaFromConfig();

        return withBusyRetry(
            () =>
                runInTransaction(async (transaction): Promise<NotepadResult<DeleteNotepadOk>> => {
                    const existingRow = await findNotepadRowByKey(input.chatId, key, transaction);
                    if (existingRow === null || !isRowActiveAt(existingRow, now)) {
                        return { ok: false, code: 'not_found', message: `小本本里没有 key="${key}" 的条目。` };
                    }
                    const deleted = toNotepadEntryData(existingRow);
                    await deleteNotepadRowById(existingRow.id, transaction);
                    const actorId =
                        input.source === 'model'
                            ? NOTEPAD_MODEL_ACTOR_ID
                            : (input.actorUserId ?? NOTEPAD_MODEL_ACTOR_ID);
                    await writeSettingsAudit(
                        {
                            actorId,
                            scope: notepadAuditScope(input.chatId),
                            key: 'notepad_delete',
                            oldValue: JSON.stringify(toNotepadAuditSnapshot(deleted)),
                            newValue: null,
                        },
                        { transaction }
                    );
                    const remainingRows = await listActiveNotepadRows(input.chatId, now, transaction);
                    const quota = computeNotepadQuotaView(remainingRows.map(toNotepadEntryData), limits);
                    return { ok: true, deleted, quota };
                }),
            `notepad delete ${input.chatId}/${key}`
        );
    });

export interface ClearNotepadInput {
    readonly chatId: number;
    readonly actorUserId: number;
    readonly now?: Date;
    readonly limits?: NotepadQuotaLimits;
}

export interface ClearNotepadOk {
    readonly clearedCount: number;
    readonly quota: NotepadQuotaView;
}

export const clearNotepadEntries = (
    input: ClearNotepadInput
): Promise<NotepadResult<ClearNotepadOk>> =>
    runSerialized(notepadAuditScope(input.chatId), async () => {
        const now = input.now ?? new Date();
        const limits = input.limits ?? notepadQuotaFromConfig();

        return withBusyRetry(
            () =>
                runInTransaction(async (transaction): Promise<NotepadResult<ClearNotepadOk>> => {
                    const activeRows = await listActiveNotepadRows(input.chatId, now, transaction);
                    const activeKeys = activeRows.map((row) => row.key);
                    await deleteAllNotepadRowsForChat(input.chatId, transaction);
                    if (activeKeys.length > 0) {
                        await writeSettingsAudit(
                            {
                                actorId: input.actorUserId,
                                scope: notepadAuditScope(input.chatId),
                                key: 'notepad_clear',
                                oldValue: JSON.stringify({ count: activeKeys.length, keys: activeKeys }),
                                newValue: null,
                            },
                            { transaction }
                        );
                    }
                    return {
                        ok: true,
                        clearedCount: activeKeys.length,
                        quota: computeNotepadQuotaView([], limits),
                    };
                }),
            `notepad clear ${input.chatId}`
        );
    });

export interface RestoreNotepadFromAuditInput {
    readonly chatId: number;
    readonly auditId: number;
    readonly actorUserId: number;
    readonly now?: Date;
    readonly limits?: NotepadQuotaLimits;
}

export const restoreNotepadEntryFromAudit = async (
    input: RestoreNotepadFromAuditInput
): Promise<NotepadResult<UpsertNotepadOk>> => {
    const scope = notepadAuditScope(input.chatId);
    const auditRow = await findSettingsAuditByIdAndScope(input.auditId, scope);
    if (auditRow === null) {
        return { ok: false, code: 'not_found', message: '找不到对应的审计记录' };
    }
    const snapshot = parseNotepadAuditSnapshot(auditRow.oldValue);
    if (snapshot === null) {
        return { ok: false, code: 'invalid', message: '该审计记录没有可恢复的旧快照' };
    }
    const now = input.now ?? new Date();
    const parsedExpires =
        snapshot.expiresAt === null ? null : new Date(Date.parse(snapshot.expiresAt));
    // If the old snapshot had already expired, restore it as permanent so it does not vanish immediately
    const effectiveExpiresAt =
        parsedExpires !== null && parsedExpires.getTime() > now.getTime() ? parsedExpires : null;

    return upsertNotepadEntry({
        chatId: input.chatId,
        key: snapshot.key,
        title: snapshot.title,
        content: snapshot.content,
        tags: snapshot.tags,
        pinned: snapshot.pinned,
        expiresAtOverride: effectiveExpiresAt,
        source: 'user',
        sourceUserId: input.actorUserId,
        auditKey: 'notepad_restore',
        now,
        ...(input.limits === undefined ? {} : { limits: input.limits }),
    });
};
