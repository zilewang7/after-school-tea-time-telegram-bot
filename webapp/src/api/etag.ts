/**
 * Weak ETag / If-Match helpers and lightweight in-memory conditional GET cache.
 * Matches backend format `W/"<epochMs>"` used by chat settings routes.
 */

const ETAG_MS_PATTERN = /^(?:W\/)?"(\d{1,16})"$/;

/** Format an ISO timestamp string into backend weak ETag format `W/"<ms>"`. */
export const formatWeakEtagFromIso = (isoTimestamp: string): string | null => {
    const ms = Date.parse(isoTimestamp);
    if (!Number.isSafeInteger(ms) || ms < 0) return null;
    return `W/"${ms}"`;
};

/** Extract epoch milliseconds from `W/"<ms>"` or `"<ms>"`, or null if unrecognized. */
export const parseEtagTimestampMs = (etag: string | null): number | null => {
    if (etag === null) return null;
    const matched = ETAG_MS_PATTERN.exec(etag.trim());
    const digits = matched?.[1];
    if (digits === undefined) return null;
    const ms = Number(digits);
    return Number.isSafeInteger(ms) ? ms : null;
};

export interface CachedEtagEntry {
    readonly etag: string;
    /** Stored as raw JSON text so every 304 read produces a fresh parsed value with zero casts. */
    readonly rawJson: string;
}

const DEFAULT_MAX_ETAG_ENTRIES = 64;

/** Bounded FIFO memory cache mapping GET cache keys to `{ etag, rawJson }`. */
export class EtagCache {
    private readonly entries = new Map<string, CachedEtagEntry>();
    private readonly maxEntries: number;

    constructor(maxEntries = DEFAULT_MAX_ETAG_ENTRIES) {
        this.maxEntries = maxEntries;
    }

    get(key: string): CachedEtagEntry | undefined {
        return this.entries.get(key);
    }

    set(key: string, etag: string, rawJson: string): void {
        if (this.entries.has(key)) {
            this.entries.delete(key);
        } else if (this.entries.size >= this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey !== undefined) this.entries.delete(oldestKey);
        }
        this.entries.set(key, { etag, rawJson });
    }

    delete(key: string): void {
        this.entries.delete(key);
    }

    clear(): void {
        this.entries.clear();
    }
}
