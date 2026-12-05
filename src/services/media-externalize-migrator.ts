/**
 * Throttled, idempotent, abortable migrator that moves legacy inline SQLite
 * media payloads into `MediaBlobStore`:
 *   1. `media_cache.data` BLOB -> `<db>.blobs/<shard>/<hash>.bin` (`blobPath`, `data = NULL`)
 *   2. `bot_responses.versions` (`imageBase64`, `fileBase64`, `widget.imageBase64`)
 *      -> `media_cache` references (`media[]`, `fileMediaKey`, `widget.imageMediaKey`)
 *   3. `telegram_messages.file` BLOB -> `media_cache` + `fileUniqueId` (`file = NULL`)
 *
 * Strict per-row safety invariant:
 *   Write to disk atomically -> verify on-disk byte length matches original ->
 *   execute single-row SQLite UPDATE.
 */
import { sniffMediaMime } from '../ai/image-generation/image-mime.js';
import {
    DEFAULT_MEDIA_MIGRATION_BATCH_SIZE,
    DEFAULT_MEDIA_MIGRATION_DELAY_MS,
    isMediaExternalizeMigrationEnabled,
    MEDIA_INLINE_MAX_BYTES,
} from '../config/media-store-config.js';
import type { ResponseVersion } from '../db/botResponseDTO.js';
import {
    listLegacyBotResponsesWithBase64Batch,
    listLegacyInlineMediaCacheBatch,
    listLegacyMessagesWithFileBatch,
    markMediaCacheRowExternalized,
    markMessageFileExternalized,
    saveExternalizedBotResponse,
    upsertExternalizedMediaCacheRow,
    type BotResponseCursor,
    type ChatMessageCursor,
} from '../db/queries/media-externalize-queries.js';
import {
    generatedMediaKeyOf,
    replyFileMediaKeyOf,
    replyMediaKeyOf,
    replyWidgetMediaKeyOf,
    type StoredReplyMedia,
} from '../shared/reply-media.js';
import { statBlobSize, writeBlobBytes } from './media-blob-store.js';
import { getCachedMedia, getCachedMediaMetadata } from './media-cache-service.js';

export interface MediaExternalizeMigrationOptions {
    readonly batchSize?: number;
    readonly batchDelayMs?: number;
    readonly signal?: AbortSignal;
    /** Optional cap on batches per phase (tests / bounded runs). */
    readonly maxBatchesPerPhase?: number;
}

export interface MediaExternalizeMigrationStats {
    readonly mediaCacheMigrated: number;
    readonly botResponsesMigrated: number;
    readonly telegramMessagesMigrated: number;
    readonly aborted: boolean;
}

const STARTUP_DELAY_MS = 10_000;

const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref();
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
};

const ensureExternalMediaKey = async (
    fileUniqueId: string,
    bytes: Buffer,
    mime: string,
    kind: string
): Promise<boolean> => {
    if (bytes.length === 0 || bytes.length > MEDIA_INLINE_MAX_BYTES) return false;
    const existing = await getCachedMediaMetadata(fileUniqueId);
    if (existing !== null && existing.blobAvailable && existing.sizeBytes === bytes.length) {
        return true;
    }
    const written = await writeBlobBytes(fileUniqueId, bytes);
    const verifiedSize = await statBlobSize(written.relPath);
    if (verifiedSize !== bytes.length) return false;
    await upsertExternalizedMediaCacheRow({
        fileUniqueId,
        blobPath: written.relPath,
        sizeBytes: bytes.length,
        mime,
        kind,
    });
    return true;
};

const migrateInlineMediaCache = async (
    batchSize: number,
    batchDelayMs: number,
    maxBatches: number,
    signal?: AbortSignal
): Promise<number> => {
    let migrated = 0;
    let cursor: string | undefined;
    for (let batch = 0; batch < maxBatches; batch += 1) {
        if (signal?.aborted) break;
        const rows = await listLegacyInlineMediaCacheBatch(batchSize, cursor);
        if (rows.length === 0) break;

        for (const row of rows) {
            if (signal?.aborted) break;
            cursor = row.fileUniqueId;
            if (row.data.length === 0) continue;
            const written = await writeBlobBytes(row.fileUniqueId, row.data);
            const verifiedSize = await statBlobSize(written.relPath);
            if (verifiedSize !== row.data.length) {
                console.warn(
                    `[media-migrate] disk size mismatch for ${row.fileUniqueId}: expected=${row.data.length} got=${String(verifiedSize)}`
                );
                continue;
            }
            const updated = await markMediaCacheRowExternalized(
                row.fileUniqueId,
                written.relPath,
                row.sizeBytes ?? row.data.length
            );
            if (updated) {
                migrated += 1;
            }
        }
        await sleepAbortable(batchDelayMs, signal);
    }
    return migrated;
};

const externalizeVersionBase64 = async (
    version: ResponseVersion
): Promise<{ readonly version: ResponseVersion; readonly changed: boolean }> => {
    let changed = false;
    let nextMedia: StoredReplyMedia[] | undefined = version.media ? [...version.media] : undefined;
    let nextImageBase64 = version.imageBase64;
    let nextFileBase64 = version.fileBase64;
    let nextFileMediaKey = version.fileMediaKey;
    let nextWidget = version.widget;

    if (typeof version.imageBase64 === 'string' && version.imageBase64 !== '') {
        const bytes = Buffer.from(version.imageBase64, 'base64');
        if (bytes.length > 0 && bytes.length <= MEDIA_INLINE_MAX_BYTES) {
            const mediaKey = replyMediaKeyOf(bytes);
            const mime = sniffMediaMime(bytes) ?? (version.sticker !== undefined ? 'image/webp' : 'image/png');
            const kind = version.sticker !== undefined ? 'sticker' : 'reply-image';
            const ok = await ensureExternalMediaKey(mediaKey, bytes, mime, kind);
            if (ok) {
                const mediaList = nextMedia ?? [];
                if (!mediaList.some((item) => item.mediaKey === mediaKey)) {
                    mediaList.unshift({
                        placement: 'attachment',
                        mediaKey,
                        mimeType: mime,
                        sizeBytes: bytes.length,
                    });
                }
                nextMedia = mediaList;
                nextImageBase64 = undefined;
                changed = true;
            }
        }
    }

    if (typeof version.fileBase64 === 'string' && version.fileBase64 !== '') {
        const bytes = Buffer.from(version.fileBase64, 'base64');
        if (bytes.length > 0 && bytes.length <= MEDIA_INLINE_MAX_BYTES) {
            const mediaKey = replyFileMediaKeyOf(bytes);
            const mime = version.file?.mimeType ?? 'application/octet-stream';
            const ok = await ensureExternalMediaKey(mediaKey, bytes, mime, 'reply-file');
            if (ok) {
                nextFileMediaKey = mediaKey;
                nextFileBase64 = undefined;
                changed = true;
            }
        }
    }

    if (
        version.widget !== undefined &&
        typeof version.widget.imageBase64 === 'string' &&
        version.widget.imageBase64 !== ''
    ) {
        const bytes = Buffer.from(version.widget.imageBase64, 'base64');
        if (bytes.length > 0 && bytes.length <= MEDIA_INLINE_MAX_BYTES) {
            const mediaKey = replyWidgetMediaKeyOf(bytes);
            const ok = await ensureExternalMediaKey(mediaKey, bytes, 'image/png', 'widget');
            if (ok) {
                const { imageBase64: _dropped, ...restWidget } = version.widget;
                nextWidget = { ...restWidget, imageMediaKey: mediaKey };
                changed = true;
            }
        }
    }

    if (!changed) return { version, changed: false };

    const { imageBase64: _img, fileBase64: _file, ...rest } = version;
    const updated: ResponseVersion = {
        ...rest,
        ...(nextImageBase64 === undefined ? {} : { imageBase64: nextImageBase64 }),
        ...(nextFileBase64 === undefined ? {} : { fileBase64: nextFileBase64 }),
        ...(nextFileMediaKey === undefined ? {} : { fileMediaKey: nextFileMediaKey }),
        ...(nextMedia === undefined ? {} : { media: nextMedia }),
        ...(nextWidget === undefined ? {} : { widget: nextWidget }),
    };
    return { version: updated, changed: true };
};

const migrateBotResponseVersions = async (
    batchSize: number,
    batchDelayMs: number,
    maxBatches: number,
    signal?: AbortSignal
): Promise<number> => {
    let migrated = 0;
    let cursor: BotResponseCursor | undefined;
    for (let batch = 0; batch < maxBatches; batch += 1) {
        if (signal?.aborted) break;
        const responses = await listLegacyBotResponsesWithBase64Batch(batchSize, cursor);
        if (responses.length === 0) break;

        for (const response of responses) {
            if (signal?.aborted) break;
            cursor = { chatId: response.chatId, messageId: response.messageId };
            const versions = response.getVersions();
            let rowChanged = false;
            const nextVersions: ResponseVersion[] = [];
            for (const version of versions) {
                const result = await externalizeVersionBase64(version);
                nextVersions.push(result.version);
                if (result.changed) rowChanged = true;
            }
            if (rowChanged) {
                response.setVersions(nextVersions);
                await saveExternalizedBotResponse(response);
                migrated += 1;
            }
        }
        await sleepAbortable(batchDelayMs, signal);
    }
    return migrated;
};

const migrateLegacyMessageFiles = async (
    batchSize: number,
    batchDelayMs: number,
    maxBatches: number,
    signal?: AbortSignal
): Promise<number> => {
    let migrated = 0;
    let cursor: ChatMessageCursor | undefined;
    for (let batch = 0; batch < maxBatches; batch += 1) {
        if (signal?.aborted) break;
        const rows = await listLegacyMessagesWithFileBatch(batchSize, cursor);
        if (rows.length === 0) break;

        for (const row of rows) {
            if (signal?.aborted) break;
            cursor = { chatId: row.chatId, messageId: row.messageId };
            if (row.file.length === 0) continue;

            const mime = row.fileMime ?? sniffMediaMime(row.file) ?? 'application/octet-stream';
            let targetKey = row.fileUniqueId;
            if (targetKey !== null && targetKey !== '') {
                const existing = await getCachedMedia(targetKey);
                if (existing === null) targetKey = null;
            }
            if (targetKey === null || targetKey === '') {
                const mediaKey = generatedMediaKeyOf(row.file);
                const kind = mime.startsWith('video/') ? 'generated-video' : 'generated-image';
                const ok = await ensureExternalMediaKey(mediaKey, row.file, mime, kind);
                if (!ok) continue;
                targetKey = mediaKey;
            }

            const updated = await markMessageFileExternalized(
                row.chatId,
                row.messageId,
                targetKey,
                mime
            );
            if (updated) {
                migrated += 1;
            }
        }
        await sleepAbortable(batchDelayMs, signal);
    }
    return migrated;
};

/**
 * Run one complete throttled externalization pass across all three legacy
 * storage locations. Safe to interrupt via `signal` and resume later.
 */
export const runMediaExternalizeMigrationOnce = async (
    options: MediaExternalizeMigrationOptions = {}
): Promise<MediaExternalizeMigrationStats> => {
    const batchSize = options.batchSize ?? DEFAULT_MEDIA_MIGRATION_BATCH_SIZE;
    const batchDelayMs = options.batchDelayMs ?? DEFAULT_MEDIA_MIGRATION_DELAY_MS;
    const maxBatches = options.maxBatchesPerPhase ?? Number.MAX_SAFE_INTEGER;
    const { signal } = options;

    const mediaCacheMigrated = await migrateInlineMediaCache(batchSize, batchDelayMs, maxBatches, signal);
    const botResponsesMigrated = signal?.aborted
        ? 0
        : await migrateBotResponseVersions(batchSize, batchDelayMs, maxBatches, signal);
    const telegramMessagesMigrated = signal?.aborted
        ? 0
        : await migrateLegacyMessageFiles(batchSize, batchDelayMs, maxBatches, signal);

    return {
        mediaCacheMigrated,
        botResponsesMigrated,
        telegramMessagesMigrated,
        aborted: signal?.aborted === true,
    };
};

let backgroundController: AbortController | null = null;
let backgroundDelayTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Start a single low-priority background pass after startup settles.
 * No-op when `MEDIA_EXTERNALIZE_MIGRATE=0` or `MEDIA_EXTERNAL_WRITE=false`.
 */
export const startBackgroundMediaMigration = (): void => {
    if (!isMediaExternalizeMigrationEnabled()) return;
    if (backgroundController !== null || backgroundDelayTimer !== null) return;

    const controller = new AbortController();
    backgroundController = controller;
    backgroundDelayTimer = setTimeout(() => {
        backgroundDelayTimer = null;
        void runMediaExternalizeMigrationOnce({ signal: controller.signal })
            .then((stats) => {
                const total =
                    stats.mediaCacheMigrated +
                    stats.botResponsesMigrated +
                    stats.telegramMessagesMigrated;
                if (total > 0) {
                    console.log(
                        `[media-migrate] background pass finished: media_cache=${stats.mediaCacheMigrated} bot_responses=${stats.botResponsesMigrated} telegram_messages=${stats.telegramMessagesMigrated} aborted=${stats.aborted}`
                    );
                }
            })
            .catch((error) => {
                console.error('[media-migrate] background pass failed:', error);
            })
            .finally(() => {
                if (backgroundController === controller) {
                    backgroundController = null;
                }
            });
    }, STARTUP_DELAY_MS);
    backgroundDelayTimer.unref();
};

/** Abort any running or scheduled background media migration immediately. */
export const stopBackgroundMediaMigration = (): void => {
    if (backgroundDelayTimer !== null) {
        clearTimeout(backgroundDelayTimer);
        backgroundDelayTimer = null;
    }
    if (backgroundController !== null) {
        backgroundController.abort();
        backgroundController = null;
    }
};
