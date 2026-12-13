/**
 * Media externalization storage configuration.
 *
 * All `MEDIA_*` environment variables are read exclusively here so upper layers
 * stay compliant with the `directEnvReads` dependency guardrail.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { envFlag } from './env-flag.js';

const PRODUCTION_DB_FILE = 'database.sqlite';

/** Default local disk byte budget for externalized media_cache blobs (2 GiB). */
export const DEFAULT_MEDIA_BLOB_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * The inline/GCS boundary: media up to this size is stored locally (and sent
 * inline), larger media goes to GCS and travels as a gs:// reference. Matches
 * the cloud getFile limit. The one copy of this value (audit P2-15).
 */
export const MEDIA_INLINE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * How long a GCS object stays after the last message that referenced its
 * media (audit P2-14). Every reuse moves the row's gcsRetainUntil to
 * max(current, now + this), so a file sent again on day 6 keeps its object.
 */
export const GCS_MEDIA_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The columns of a media_cache row that decide when its GCS object expires */
export interface GcsRetentionFacts {
    readonly createdAt: Date;
    /** NULL on rows written before the column (or by an older image) */
    readonly gcsRetainUntil: Date | null;
}

/**
 * The one effective-expiry rule of a GCS-backed media row:
 * max(createdAt + retention, gcsRetainUntil). A legacy NULL keeps the old
 * createdAt-based window; taking the max means a row an older image upserts
 * never expires earlier than it would have before (rollback-safe).
 * The SQL form for the cleanup sweep is in retention-cleanup-queries.ts.
 */
export const gcsMediaExpiresAtMs = (facts: GcsRetentionFacts): number => {
    const createdWindowEnd = new Date(facts.createdAt).getTime() + GCS_MEDIA_RETENTION_MS;
    const retainUntil = facts.gcsRetainUntil === null ? Number.NEGATIVE_INFINITY : new Date(facts.gcsRetainUntil).getTime();
    return Math.max(createdWindowEnd, retainUntil);
};

/** Past the effective expiry: the cleanup sweep has deleted (or soon will delete) the object */
export const isGcsMediaExpired = (facts: GcsRetentionFacts, nowMs: number = Date.now()): boolean =>
    gcsMediaExpiresAtMs(facts) < nowMs;

const resolveDbPathForBlobs = (): string => {
    const configured = process.env.DB_PATH?.trim();
    if (configured !== undefined && configured !== '') {
        return path.resolve(configured);
    }
    const insideContainer = existsSync('/.dockerenv');
    if (insideContainer && process.env.TEST_INSTANCE !== '1') {
        return path.resolve(PRODUCTION_DB_FILE);
    }
    throw new Error(
        'Neither MEDIA_BLOB_DIR nor DB_PATH is set. Outside the production container the media blob path must be explicit.'
    );
};

/**
 * Directory where externalized `media_cache` binary blobs live.
 * Uses `MEDIA_BLOB_DIR` when non-empty; otherwise derives `<dbDir>/<dbName>.blobs`
 * next to the resolved SQLite database path.
 */
export const resolveMediaBlobDir = (): string => {
    const configured = process.env.MEDIA_BLOB_DIR?.trim();
    if (configured !== undefined && configured !== '') {
        return path.resolve(configured);
    }
    const resolvedDbPath = resolveDbPathForBlobs();
    const parsed = path.parse(resolvedDbPath);
    return path.join(parsed.dir, `${parsed.name}.blobs`);
};

/** Default batch size and inter-batch pause for background legacy media externalization. */
export const DEFAULT_MEDIA_MIGRATION_BATCH_SIZE = 10;
export const DEFAULT_MEDIA_MIGRATION_DELAY_MS = 200;

/**
 * Whether new media writes should externalize binary payloads to MediaBlobStore
 * and strip inline base64/BLOB copies from bot_responses and telegram_messages.
 *
 * Defaults to `true` in Batch A2 (after Batch A1 dual-read readiness has been
 * deployed as the safe `k-on-bot:rollback` baseline). Set `MEDIA_EXTERNAL_WRITE=false`
 * to fall back to inline SQLite writes at any time.
 */
export const isMediaExternalWriteEnabled = (): boolean => envFlag('MEDIA_EXTERNAL_WRITE', true);

/**
 * Whether startup should run the throttled background migrator for legacy
 * inline SQLite blobs/base64 rows. Defaults to `true` when external writes
 * are enabled; set `MEDIA_EXTERNALIZE_MIGRATE=0` to pause background migration.
 */
export const isMediaExternalizeMigrationEnabled = (): boolean =>
    isMediaExternalWriteEnabled() && envFlag('MEDIA_EXTERNALIZE_MIGRATE', true);

/**
 * Total disk byte budget for externalized `media_cache` blobs before hourly
 * LRU eviction trims the oldest entries. Defaults to 2 GiB.
 */
export const mediaBlobMaxBytes = (): number => {
    const raw = process.env.MEDIA_BLOB_MAX_BYTES?.trim();
    if (raw !== undefined && raw !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
            return Math.floor(parsed);
        }
    }
    return DEFAULT_MEDIA_BLOB_MAX_BYTES;
};
