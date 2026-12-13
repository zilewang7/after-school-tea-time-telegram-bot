/**
 * Google Cloud Storage service for large media.
 *
 * Large files (> MEDIA_INLINE_MAX_BYTES) are uploaded here and referenced by a
 * gs:// URI in Gemini requests, instead of being inlined as base64 (which would
 * bloat the SQLite cache and the request body). Objects are short-lived:
 * autoClear deletes them (and the cache row) 7 days after the last message that
 * referenced the media (media_cache.gcsRetainUntil, renewed on every reuse; see
 * isGcsMediaExpired). There is no bucket lifecycle rule any more.
 *
 * Auth is ADC via GOOGLE_APPLICATION_CREDENTIALS (the mounted service account
 * JSON); the same project's service account can read its own private bucket.
 */
import type { Readable } from 'node:stream';
import { Storage } from '@google-cloud/storage';
import { isTestInstance } from '../config/instance.js';

const bucketName = process.env.GCS_BUCKET;

// Lazily constructed so the SDK only initializes ADC when GCS is actually used.
let storageInstance: Storage | null = null;
const getStorage = (): Storage => {
    if (!storageInstance) {
        storageInstance = new Storage();
    }
    return storageInstance;
};

/** Whether GCS-backed large-media storage is configured. */
export const isGcsEnabled = (): boolean => Boolean(bucketName);

const requireBucket = (): string => {
    if (!bucketName) {
        throw new Error('GCS_BUCKET is not set but GCS upload was requested');
    }
    return bucketName;
};

/** bucket + object name of a gs:// URI; null when malformed */
interface GsLocation {
    bucket: string;
    objectName: string;
}

const parseGsUri = (gsUri: string): GsLocation | null => {
    const parsed = /^gs:\/\/([^/]+)\/(.+)$/.exec(gsUri);
    const bucket = parsed?.[1];
    const objectName = parsed?.[2];
    return bucket === undefined || objectName === undefined ? null : { bucket, objectName };
};

/** Byte range of one object; both ends inclusive, as HTTP Range defines them. */
export interface GcsByteRange {
    start: number;
    end: number;
}

export const GCS_PROD_OBJECT_PREFIX = 'media/';
export const GCS_TEST_OBJECT_PREFIX = 'test-media/';

/** Stable object name from the content-addressed fileUniqueId, isolated by instance role. */
export const buildGcsObjectName = (fileUniqueId: string): string => {
    const safeId = fileUniqueId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const prefix = isTestInstance() ? GCS_TEST_OBJECT_PREFIX : GCS_PROD_OBJECT_PREFIX;
    return `${prefix}${safeId}`;
};

/** Upload a local file (streamed, not read fully into memory). Returns gs:// URI. */
export const uploadFileToGcs = async (
    localPath: string,
    fileUniqueId: string,
    mime: string
): Promise<string> => {
    const bucket = requireBucket();
    const objectName = buildGcsObjectName(fileUniqueId);
    await getStorage().bucket(bucket).upload(localPath, {
        destination: objectName,
        metadata: { contentType: mime },
    });
    return `gs://${bucket}/${objectName}`;
};

/** Upload in-memory bytes (cloud download path, when there is no local file). */
export const uploadBytesToGcs = async (
    bytes: Buffer,
    fileUniqueId: string,
    mime: string
): Promise<string> => {
    const bucket = requireBucket();
    const objectName = buildGcsObjectName(fileUniqueId);
    await getStorage().bucket(bucket).file(objectName).save(bytes, {
        metadata: { contentType: mime },
        resumable: false,
    });
    return `gs://${bucket}/${objectName}`;
};

/** Whether the current instance is allowed to delete the given gs:// URI. */
export const canDeleteGcsUri = (gsUri: string): boolean => {
    const location = parseGsUri(gsUri);
    if (location === null) return false;
    if (isTestInstance() && !location.objectName.startsWith(GCS_TEST_OBJECT_PREFIX)) {
        return false;
    }
    return true;
};

/** Delete an object given its gs:// URI. Never throws (best-effort cleanup). */
export const deleteGcsObject = async (gsUri: string): Promise<void> => {
    const location = parseGsUri(gsUri);
    if (location === null) return;
    if (isTestInstance() && !location.objectName.startsWith(GCS_TEST_OBJECT_PREFIX)) {
        console.warn('[gcs] Refusing to delete non-test object from test instance:', gsUri);
        return;
    }
    try {
        await getStorage().bucket(location.bucket).file(location.objectName).delete({ ignoreNotFound: true });
    } catch (error) {
        console.error('[gcs] Failed to delete object:', gsUri, error);
    }
};

/** Size of one stored object in bytes; null when it cannot be read (missing or no ADC). */
export const getGcsObjectSize = async (gsUri: string): Promise<number | null> => {
    const location = parseGsUri(gsUri);
    if (location === null) return null;
    try {
        const [metadata] = await getStorage().bucket(location.bucket).file(location.objectName).getMetadata();
        const size = Number(metadata.size);
        return Number.isFinite(size) ? size : null;
    } catch (error) {
        console.error('[gcs] Failed to read object metadata:', gsUri, error instanceof Error ? error.message : error);
        return null;
    }
};

/**
 * A byte stream of one object (optionally one range), for the panel and the
 * share pages: the browser CSP only allows same-origin media, so large files
 * are proxied instead of redirected to storage.googleapis.com.
 */
export const openGcsReadStream = async (
    gsUri: string,
    range?: GcsByteRange
): Promise<Readable | null> => {
    const location = parseGsUri(gsUri);
    if (location === null) return null;
    try {
        const file = getStorage().bucket(location.bucket).file(location.objectName);
        const stream = range === undefined ? file.createReadStream() : file.createReadStream({ start: range.start, end: range.end });
        return stream;
    } catch (error) {
        console.error('[gcs] Failed to open object stream:', gsUri, error instanceof Error ? error.message : error);
        return null;
    }
};

/**
 * Time-limited read URL for a GCS object (used by sidecars that fetch remote
 * media over HTTPS rather than gs://). Signed with the mounted
 * service account key; returns null on any failure so the caller can drop the
 * attachment instead of sending a dead URL.
 */
export const createSignedReadUrl = async (
    gsUri: string,
    ttlSeconds: number
): Promise<string | null> => {
    const location = parseGsUri(gsUri);
    if (location === null) {
        console.error('[gcs] Cannot sign a malformed URI:', gsUri);
        return null;
    }
    try {
        const [url] = await getStorage().bucket(location.bucket).file(location.objectName).getSignedUrl({
            version: 'v4',
            action: 'read',
            expires: Date.now() + ttlSeconds * 1000,
        });
        return url;
    } catch (error) {
        console.error('[gcs] Failed to sign URL:', gsUri, error instanceof Error ? error.message : error);
        return null;
    }
};

export interface GcsBucketProbeResult {
    readonly configured: boolean;
    readonly ok: boolean;
    readonly detail: string;
    readonly prefix: string;
}

const DEFAULT_GCS_PROBE_TIMEOUT_MS = 3_500;

/**
 * Lightweight read-only metadata probe (`bucket.exists()`) for ops diagnostics.
 * Never lists objects and never throws; always clears its timeout timer.
 */
export const probeGcsBucket = async (options?: {
    readonly bucketName?: string;
    readonly prefix?: string;
    readonly timeoutMs?: number;
}): Promise<GcsBucketProbeResult> => {
    const resolvedBucket = (options?.bucketName ?? bucketName ?? '').trim();
    const prefix = options?.prefix ?? (isTestInstance() ? GCS_TEST_OBJECT_PREFIX : GCS_PROD_OBJECT_PREFIX);
    if (resolvedBucket === '') {
        return { configured: false, ok: false, detail: 'GCS_BUCKET 未配置', prefix };
    }
    const timeoutMs = options?.timeoutMs ?? DEFAULT_GCS_PROBE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`timeout after ${timeoutMs}ms`));
        }, timeoutMs);
    });
    try {
        const [exists] = await Promise.race([getStorage().bucket(resolvedBucket).exists(), timedOut]);
        if (exists) {
            return { configured: true, ok: true, detail: `存储桶可用（前缀 ${prefix}）`, prefix };
        }
        return { configured: true, ok: false, detail: '目标存储桶不存在或无权访问', prefix };
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { configured: true, ok: false, detail: detail.slice(0, 160), prefix };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
};
