/**
 * Short-TTL LRU in-memory cache for GET /api/stats keyed by (chatId, range).
 *
 * Subscribes to L1 `onReplyMetricInserted` so every metric write invalidates
 * only the affected chat and global (`chatId = null`) entries without upward
 * layer imports.
 */
import { match } from 'ts-pattern';
import { onReplyMetricInserted } from '../../db/queries/reply-metrics.js';
import type { StatsResponse } from '../views/stats-view.js';
import { buildStats } from './build-stats.js';
import type { StatsRangeKey } from './stats-window.js';

const MAX_CACHE_ENTRIES = 64;

interface CacheEntry {
    readonly chatId: number | null;
    readonly value: StatsResponse;
    readonly expiresAtMs: number;
}

const cache = new Map<string, CacheEntry>();

let cacheHits = 0;
let cacheMisses = 0;

/** TTL in milliseconds per range window (30s..60s) */
export const statsCacheTtlMsForRange = (range: StatsRangeKey): number =>
    match(range)
        .with('24h', () => 30_000)
        .with('7d', '30d', () => 45_000)
        .with('90d', 'all', () => 60_000)
        .exhaustive();

const cacheKeyOf = (chatId: number | null, range: StatsRangeKey): string =>
    `${chatId === null ? 'all' : String(chatId)}|${range}`;

/** Invalidate cached stats for one chat plus the all-chats aggregate */
export const invalidateStatsCacheForChat = (chatId: number): void => {
    for (const [key, entry] of cache) {
        if (entry.chatId === chatId || entry.chatId === null) {
            cache.delete(key);
        }
    }
};

/** Clear the entire stats cache (for tests or maintenance) */
export const clearStatsCache = (): void => {
    cache.clear();
};

/** Reset and inspect hit/miss counters (for offline tests) */
export const getStatsCacheStats = (): {
    readonly size: number;
    readonly hits: number;
    readonly misses: number;
} => ({
    size: cache.size,
    hits: cacheHits,
    misses: cacheMisses,
});

export const resetStatsCacheCounters = (): void => {
    cacheHits = 0;
    cacheMisses = 0;
};

// Automatically invalidate affected chat + global entries on every metric insert
onReplyMetricInserted((chatId) => {
    invalidateStatsCacheForChat(chatId);
});

export interface CachedStatsRequest {
    readonly chatId: number | null;
    readonly range: StatsRangeKey;
    readonly now: Date;
    readonly loader?: () => Promise<StatsResponse>;
}

/** Return cached stats when fresh; otherwise compute, cache, and return */
export const buildCachedStats = async (request: CachedStatsRequest): Promise<StatsResponse> => {
    const key = cacheKeyOf(request.chatId, request.range);
    const nowMs = request.now.getTime();
    const existing = cache.get(key);
    if (existing !== undefined && existing.expiresAtMs > nowMs) {
        // Refresh LRU recency
        cache.delete(key);
        cache.set(key, existing);
        cacheHits += 1;
        return existing.value;
    }
    if (existing !== undefined) {
        cache.delete(key);
    }

    cacheMisses += 1;
    const value =
        request.loader !== undefined
            ? await request.loader()
            : await buildStats({ chatId: request.chatId, range: request.range, now: request.now });

    if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, {
        chatId: request.chatId,
        value,
        expiresAtMs: nowMs + statsCacheTtlMsForRange(request.range),
    });
    return value;
};
