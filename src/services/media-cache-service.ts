/**
 * Media cache service.
 * Content-addressed by Telegram file_unique_id (or prefixed reply/generated keys)
 * so duplicate media is downloaded/rendered only once.
 *
 * Three storage backends, with fixed read priority:
 * 1. `blobPath`: local disk blob in MediaBlobStore (new <=20MB writes when enabled)
 * 2. `data`: legacy inline SQLite BLOB (unmigrated rows or MEDIA_EXTERNAL_WRITE=false)
 * 3. `fileUri`: GCS gs:// object (>20MB large media; never reused for local paths)
 */
import { Readable } from 'node:stream';
import {
    GCS_MEDIA_RETENTION_MS,
    gcsMediaExpiresAtMs,
    isGcsMediaExpired,
    isMediaExternalWriteEnabled,
    MEDIA_INLINE_MAX_BYTES,
} from '../config/media-store-config.js';
import { MediaCache } from '../db/mediaCacheDTO.js';
import {
    deleteExpiredGcsMediaCacheRows,
    isGcsUriReferenced,
    listStaleGcsMediaCacheRows,
    renewGcsMediaRetention,
} from '../db/queries/retention-cleanup-queries.js';
import { deleteGcsObject, openGcsReadStream } from './gcs-service.js';
import {
    deleteBlob,
    openBlobReadStream,
    readBlobBytes,
    statBlobSize,
    writeBlobBytes,
    type BlobByteRange,
} from './media-blob-store.js';

export interface CachedMedia {
    mime: string;
    data: Buffer | null;
    blobPath: string | null;
    fileUri: string | null;
    sizeBytes: number | null;
    durationSeconds: number | null;
    kind: string;
    createdAt: Date;
    /** Retention of a GCS object (see isGcsMediaExpired); NULL on legacy rows */
    gcsRetainUntil: Date | null;
}

export interface CachedMediaMetadata {
    fileUniqueId: string;
    mime: string;
    blobPath: string | null;
    /** True when `blobPath` is set and the backing file currently exists on disk */
    blobAvailable: boolean;
    fileUri: string | null;
    sizeBytes: number | null;
    durationSeconds: number | null;
    kind: string;
    createdAt: Date;
    gcsRetainUntil: Date | null;
}

export interface CachedMediaStream {
    readonly stream: Readable;
    readonly sizeBytes: number | null;
    readonly source: 'blob' | 'inline' | 'gcs';
}

const METADATA_ATTRIBUTES = [
    'fileUniqueId',
    'mime',
    'blobPath',
    'fileUri',
    'sizeBytes',
    'durationSeconds',
    'kind',
    'createdAt',
    'gcsRetainUntil',
] as const;

const refreshLastUsedAt = (fileUniqueId: string): void => {
    MediaCache.update({ lastUsedAt: new Date() }, { where: { fileUniqueId } }).catch((error) => {
        console.error('[media-cache] Failed to refresh lastUsedAt:', error);
    });
};

/**
 * Mark an entry used without reading it. A context that only describes a
 * medium (the model cannot take audio or video) still relies on the entry, so
 * the retention LRU must keep it as if its bytes had been read.
 */
export const touchCachedMedia = (fileUniqueId: string): void => {
    refreshLastUsedAt(fileUniqueId);
};

const readInlineBlobColumn = async (fileUniqueId: string): Promise<Buffer | null> => {
    const row = await MediaCache.findByPk(fileUniqueId, { attributes: ['data'] });
    return row?.data ?? null;
};

const logMissingBlob = (fileUniqueId: string, blobPath: string, fallback: string): void => {
    console.warn(
        '[media-cache] missing blob file on disk:',
        JSON.stringify({ fileUniqueId, blobPath, fallback })
    );
};

/**
 * Look up metadata for a cached media entry without loading the inline `data` BLOB.
 * Checks disk availability when `blobPath` is present.
 */
export const getCachedMediaMetadata = async (
    fileUniqueId: string
): Promise<CachedMediaMetadata | null> => {
    const row = await MediaCache.findByPk(fileUniqueId, {
        attributes: [...METADATA_ATTRIBUTES],
    });
    if (!row) return null;

    const blobPath = row.blobPath ?? null;
    let blobAvailable = false;
    let sizeBytes = row.sizeBytes ?? null;

    if (blobPath !== null && blobPath !== '') {
        const diskSize = await statBlobSize(blobPath);
        if (diskSize !== null) {
            blobAvailable = true;
            sizeBytes = sizeBytes ?? diskSize;
        } else {
            logMissingBlob(fileUniqueId, blobPath, 'metadata-miss');
        }
    }

    return {
        fileUniqueId: row.fileUniqueId,
        mime: row.mime,
        blobPath: blobPath !== '' ? blobPath : null,
        blobAvailable,
        fileUri: row.fileUri ?? null,
        sizeBytes,
        durationSeconds: row.durationSeconds ?? null,
        kind: row.kind,
        createdAt: row.createdAt,
        gcsRetainUntil: row.gcsRetainUntil ?? null,
    };
};

/**
 * Read raw bytes for a cached entry following priority: `blobPath` (disk) -> `data` (legacy BLOB).
 * Returns `null` when absent, GCS-only, or when disk file is missing and `data` is null.
 */
export const readCachedMediaBytes = async (fileUniqueId: string): Promise<Buffer | null> => {
    const row = await MediaCache.findByPk(fileUniqueId, {
        attributes: ['fileUniqueId', 'blobPath'],
    });
    if (!row) return null;

    const blobPath = row.blobPath ?? null;
    if (blobPath !== null && blobPath !== '') {
        const diskBytes = await readBlobBytes(blobPath);
        if (diskBytes !== null) {
            refreshLastUsedAt(fileUniqueId);
            return diskBytes;
        }
        const legacyBytes = await readInlineBlobColumn(fileUniqueId);
        if (legacyBytes !== null) {
            logMissingBlob(fileUniqueId, blobPath, 'inline-data');
            refreshLastUsedAt(fileUniqueId);
            return legacyBytes;
        }
        logMissingBlob(fileUniqueId, blobPath, 'none');
        return null;
    }

    const legacyBytes = await readInlineBlobColumn(fileUniqueId);
    if (legacyBytes !== null) {
        refreshLastUsedAt(fileUniqueId);
        return legacyBytes;
    }
    return null;
};

/**
 * Open a streaming reader for a cached entry (supporting inclusive byte ranges
 * for HTTP 206 responses), following priority: `blobPath` -> `data` -> `fileUri`.
 */
export const openCachedMediaStream = async (
    fileUniqueId: string,
    range?: BlobByteRange
): Promise<CachedMediaStream | null> => {
    const row = await MediaCache.findByPk(fileUniqueId, {
        attributes: ['fileUniqueId', 'blobPath', 'fileUri', 'sizeBytes'],
    });
    if (!row) return null;

    const blobPath = row.blobPath ?? null;
    if (blobPath !== null && blobPath !== '') {
        const stream = await openBlobReadStream(blobPath, range);
        if (stream !== null) {
            const sizeBytes = row.sizeBytes ?? (await statBlobSize(blobPath));
            refreshLastUsedAt(fileUniqueId);
            return { stream, sizeBytes, source: 'blob' };
        }
        logMissingBlob(fileUniqueId, blobPath, row.fileUri !== null ? 'fallback-check' : 'stream-miss');
    }

    const legacyBytes = await readInlineBlobColumn(fileUniqueId);
    if (legacyBytes !== null) {
        const slice =
            range === undefined
                ? legacyBytes
                : legacyBytes.subarray(range.start, range.end + 1);
        refreshLastUsedAt(fileUniqueId);
        return {
            stream: Readable.from([slice]),
            sizeBytes: row.sizeBytes ?? legacyBytes.length,
            source: 'inline',
        };
    }

    if (row.fileUri !== null) {
        const stream = await openGcsReadStream(row.fileUri, range);
        if (stream !== null) {
            refreshLastUsedAt(fileUniqueId);
            return { stream, sizeBytes: row.sizeBytes ?? null, source: 'gcs' };
        }
    }

    return null;
};

/**
 * Look up a cached media entry and refresh its lastUsedAt on hit.
 * Read priority: `blobPath` (disk) -> `data` (legacy BLOB) -> `fileUri` (GCS).
 * Returns `null` on miss or when `blobPath` is missing on disk and no fallback exists.
 */
export const getCachedMedia = async (fileUniqueId: string): Promise<CachedMedia | null> => {
    const row = await MediaCache.findByPk(fileUniqueId, {
        attributes: [...METADATA_ATTRIBUTES],
    });
    if (!row) return null;

    const blobPath = row.blobPath ?? null;
    if (blobPath !== null && blobPath !== '') {
        const diskBytes = await readBlobBytes(blobPath);
        if (diskBytes !== null) {
            refreshLastUsedAt(fileUniqueId);
            return {
                mime: row.mime,
                data: diskBytes,
                blobPath,
                fileUri: row.fileUri ?? null,
                sizeBytes: row.sizeBytes ?? diskBytes.length,
                durationSeconds: row.durationSeconds ?? null,
                kind: row.kind,
                createdAt: row.createdAt,
                gcsRetainUntil: row.gcsRetainUntil ?? null,
            };
        }
        const legacyBytes = await readInlineBlobColumn(fileUniqueId);
        if (legacyBytes !== null) {
            logMissingBlob(fileUniqueId, blobPath, 'inline-data');
            refreshLastUsedAt(fileUniqueId);
            return {
                mime: row.mime,
                data: legacyBytes,
                blobPath: null,
                fileUri: row.fileUri ?? null,
                sizeBytes: row.sizeBytes ?? legacyBytes.length,
                durationSeconds: row.durationSeconds ?? null,
                kind: row.kind,
                createdAt: row.createdAt,
                gcsRetainUntil: row.gcsRetainUntil ?? null,
            };
        }
        if (row.fileUri !== null) {
            logMissingBlob(fileUniqueId, blobPath, 'gcs-file-uri');
            refreshLastUsedAt(fileUniqueId);
            return {
                mime: row.mime,
                data: null,
                blobPath: null,
                fileUri: row.fileUri,
                sizeBytes: row.sizeBytes ?? null,
                durationSeconds: row.durationSeconds ?? null,
                kind: row.kind,
                createdAt: row.createdAt,
                gcsRetainUntil: row.gcsRetainUntil ?? null,
            };
        }
        logMissingBlob(fileUniqueId, blobPath, 'none');
        return null;
    }

    const legacyBytes = await readInlineBlobColumn(fileUniqueId);
    if (legacyBytes !== null) {
        refreshLastUsedAt(fileUniqueId);
        return {
            mime: row.mime,
            data: legacyBytes,
            blobPath: null,
            fileUri: row.fileUri ?? null,
            sizeBytes: row.sizeBytes ?? legacyBytes.length,
            durationSeconds: row.durationSeconds ?? null,
            kind: row.kind,
            createdAt: row.createdAt,
            gcsRetainUntil: row.gcsRetainUntil ?? null,
        };
    }

    if (row.fileUri !== null) {
        refreshLastUsedAt(fileUniqueId);
        return {
            mime: row.mime,
            data: null,
            blobPath: null,
            fileUri: row.fileUri,
            sizeBytes: row.sizeBytes ?? null,
            durationSeconds: row.durationSeconds ?? null,
            kind: row.kind,
            createdAt: row.createdAt,
            gcsRetainUntil: row.gcsRetainUntil ?? null,
        };
    }

    return null;
};

/** What to store: local bytes (`data`, <=20MB) or a GCS reference (`fileUri`, >20MB). */
export interface PutMediaInput {
    fileUniqueId: string;
    mime: string;
    kind: string;
    data?: Buffer | null;
    fileUri?: string | null;
    sizeBytes?: number | null;
    /** Video length in seconds when Telegram reported one (drives frame sampling) */
    durationSeconds?: number | null;
}

/**
 * Store (or replace) a media entry in the cache.
 * When `isMediaExternalWriteEnabled()` is true and bytes are <= 20MB (non-GCS),
 * atomically writes bytes to MediaBlobStore first and records `blobPath` with `data = null`.
 * Never reuses `fileUri` for local file paths.
 */
export const putCachedMedia = async (input: PutMediaInput): Promise<void> => {
    const now = new Date();
    const data = input.data ?? null;
    const fileUri = input.fileUri ?? null;
    const sizeBytes = input.sizeBytes ?? (data !== null ? data.length : null);

    if (
        data !== null &&
        fileUri === null &&
        data.length <= MEDIA_INLINE_MAX_BYTES &&
        isMediaExternalWriteEnabled()
    ) {
        const written = await writeBlobBytes(input.fileUniqueId, data);
        await MediaCache.upsert({
            fileUniqueId: input.fileUniqueId,
            data: null,
            blobPath: written.relPath,
            fileUri: null,
            sizeBytes: sizeBytes ?? written.sizeBytes,
            durationSeconds: input.durationSeconds ?? null,
            mime: input.mime,
            kind: input.kind,
            gcsRetainUntil: null,
            lastUsedAt: now,
        });
        return;
    }

    await MediaCache.upsert({
        fileUniqueId: input.fileUniqueId,
        data,
        blobPath: null,
        fileUri,
        sizeBytes,
        durationSeconds: input.durationSeconds ?? null,
        mime: input.mime,
        kind: input.kind,
        // A fresh upload starts a full retention window (audit P2-14)
        gcsRetainUntil: fileUri === null ? null : new Date(now.getTime() + GCS_MEDIA_RETENTION_MS),
        lastUsedAt: now,
    });
};

/** The retention a reuse at `nowMs` gives a GCS row: max(current, now + window) */
const renewedRetainUntil = (facts: Pick<CachedMedia, 'createdAt' | 'gcsRetainUntil'>, nowMs: number): Date =>
    new Date(Math.max(gcsMediaExpiresAtMs(facts), nowMs + GCS_MEDIA_RETENTION_MS));

/**
 * A cache hit for media a new message references again (audit P2-14). A
 * local entry is returned as getCachedMedia reads it. A GCS entry is renewed
 * to max(current, now + 7 days); one already past its expiry (or swept while
 * this ran) returns null, so the caller fetches and uploads the media again
 * instead of handing the model a reference the sweep is deleting.
 */
export const getReusableCachedMedia = async (
    fileUniqueId: string,
    nowMs: number = Date.now()
): Promise<CachedMedia | null> => {
    const cached = await getCachedMedia(fileUniqueId);
    if (cached === null || cached.fileUri === null) return cached;
    if (isGcsMediaExpired(cached, nowMs)) return null;
    const until = renewedRetainUntil(cached, nowMs);
    const renewed = await renewGcsMediaRetention(fileUniqueId, until, new Date(nowMs));
    return renewed ? { ...cached, gcsRetainUntil: until } : null;
};

/**
 * Renew the GCS rows among `fileUniqueIds` that are still live, for a
 * URL-level hit (a cached preview or message-link snapshot a new message
 * references again). Local and missing entries are skipped; an expired one is
 * left to the sweep. Returns how many rows were renewed.
 */
export const extendGcsRetention = async (
    fileUniqueIds: readonly string[],
    nowMs: number = Date.now()
): Promise<number> => {
    let renewedCount = 0;
    for (const fileUniqueId of new Set(fileUniqueIds)) {
        const row = await MediaCache.findByPk(fileUniqueId, {
            attributes: ['fileUniqueId', 'fileUri', 'createdAt', 'gcsRetainUntil'],
        });
        if (row === null || row.fileUri === null) continue;
        const facts = { createdAt: row.createdAt, gcsRetainUntil: row.gcsRetainUntil ?? null };
        if (isGcsMediaExpired(facts, nowMs)) continue;
        if (await renewGcsMediaRetention(fileUniqueId, renewedRetainUntil(facts, nowMs), new Date(nowMs))) {
            renewedCount += 1;
        }
    }
    return renewedCount;
};

/** Rows re-checked and deleted per write transaction by the GCS sweep */
const GCS_SWEEP_BATCH_SIZE = 10;

export interface GcsMediaSweepOptions {
    readonly now: Date;
    readonly signal?: AbortSignal;
    /** Deletes one object and never throws; gcs-service's deleteGcsObject by default (tests pass a recorder) */
    readonly deleteObject?: (fileUri: string) => Promise<void>;
}

/** Best-effort unlink of a removed row's local blob */
const unlinkRemovedBlob = async (blobPath: string | null): Promise<void> => {
    if (blobPath === null || blobPath === '') return;
    try {
        await deleteBlob(blobPath);
    } catch (error) {
        console.warn(`[media-cache] failed to unlink media blob ${blobPath}:`, error);
    }
};

/**
 * The hourly GCS retention sweep. Rows are deleted first, each batch re-checked
 * inside its delete, and only then are the objects of the rows actually
 * removed deleted: a reuse that renewed a row after it was listed keeps both.
 * An object whose URI a row references again (an upload that re-created it
 * after the delete) is kept too. A failed object delete is logged and leaves
 * an orphan object, preferred over a row pointing at a deleted one.
 * Returns how many rows were removed.
 */
export const sweepExpiredGcsMedia = async (options: GcsMediaSweepOptions): Promise<number> => {
    const deleteObject = options.deleteObject ?? deleteGcsObject;
    const candidates = await listStaleGcsMediaCacheRows(options.now);
    let removedCount = 0;
    for (let start = 0; start < candidates.length; start += GCS_SWEEP_BATCH_SIZE) {
        if (options.signal?.aborted) break;
        const batchIds = candidates.slice(start, start + GCS_SWEEP_BATCH_SIZE).map((row) => row.fileUniqueId);
        const removed = await deleteExpiredGcsMediaCacheRows(batchIds, options.now);
        // A removed batch always finishes its objects, even when aborting: stopping here would orphan them
        for (const row of removed) {
            if (row.fileUri !== null && !(await isGcsUriReferenced(row.fileUri))) {
                await deleteObject(row.fileUri);
            }
            await unlinkRemovedBlob(row.blobPath);
        }
        removedCount += removed.length;
        await new Promise((resolve) => setImmediate(resolve));
    }
    return removedCount;
};
