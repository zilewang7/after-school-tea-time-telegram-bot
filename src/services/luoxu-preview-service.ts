/**
 * Link-preview service backed by luoxu's MTProto client.
 *
 * Bot API never exposes webpage previews, so for messages containing a link we
 * ask luoxu (same host, shared docker network) to read the message live via
 * MTProto and hand back the full preview: text fields, Instant-View article
 * text, and the preview's own media (photo / embedded video / IV page media).
 *
 * Two data sources, in order:
 * 1. the message path (`/preview?g=&id=`), which needs an MTProto channel id
 *    (supergroups and channels only) and depends on the message still existing;
 * 2. the URL path (`/preview-url?url=`, added later), which is message-free and
 *    therefore also works in private chats and after the first message of a
 *    re-posted link was deleted.
 *
 * Previews are cached by URL in LinkPreviewCache together with the outcome:
 * 'ready' (usable and final), 'none' (Telegram says there is no preview) and
 * 'error' (temporary failure). 'none'/'error' carry lastAttemptAt and are
 * retried after their cooldown, so a deleted first message can no longer poison
 * the URL forever.
 *
 * Preview media bytes go into the regular MediaCache (inline <=20MB, GCS above),
 * so storage and cleanup reuse the existing pipeline; both paths share the same
 * media keys.
 *
 * Unconfigured (LUOXU_PREVIEW_URL empty) → everything here is a no-op.
 */
import { createHash } from 'node:crypto';
import { match } from 'ts-pattern';
import { isGcsMediaExpired, MEDIA_INLINE_MAX_BYTES } from '../config/media-store-config.js';
import { getLuoxuPreviewUrl } from '../config/runtime.js';
import { LinkPreviewCache } from '../db/linkPreviewCacheDTO.js';
import {
    extendGcsRetention,
    getCachedMedia,
    getReusableCachedMedia,
    putCachedMedia,
} from './media-cache-service.js';
import { uploadBytesToGcs, isGcsEnabled } from './gcs-service.js';
import { buildOcrFallbackPart } from './luoxu-ocr-service.js';
import { toLuoxuChannelId } from './luoxu-channel-id.js';
import type { UnifiedContentPart } from '../ai/types.js';

export { toLuoxuChannelId };

const luoxuBaseUrl = getLuoxuPreviewUrl();

/** Whether luoxu-backed link previews are configured. */
export const isLuoxuPreviewEnabled = (): boolean => Boolean(luoxuBaseUrl);

/** How long a stored outcome keeps a URL from being fetched again. */
const NONE_RETRY_MS = 10 * 60 * 1000;
const ERROR_RETRY_MS = 60 * 1000;

/**
 * How long a partial preview (some media could not be stored) waits before a
 * new message carrying the same URL may try to complete it. A complete
 * preview is final; a partial one is not, because the message it was anchored
 * on may have been deleted while its media were downloading.
 */
const PARTIAL_RETRY_MS = 10 * 60 * 1000;

/** Media downloads in flight at once, so a large video no longer blocks the pictures. */
const PREVIEW_MEDIA_CONCURRENCY = 4;

// Telegram usually settles a pending web page within a few seconds; a stuck
// one must not delay the reply that waits for this acquisition.
const MESSAGE_PENDING_TIMEOUT_MS = 30 * 1000;
const URL_PENDING_TIMEOUT_MS = 15 * 1000;
const URL_PREVIEW_REQUEST_TIMEOUT_MS = 20 * 1000;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 120 * 1000;
// How long a context build waits for an Instant-View upgrade recheck. The
// recheck may download page media for minutes; past this the cached card is
// used and the recheck fills the cache for the next build.
const IV_RECHECK_BUDGET_MS = 5 * 1000;

const parsePositiveIntEnv = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

// Poll interval while Telegram is still generating the preview (WebPagePending).
const POLL_INTERVAL_MS = parsePositiveIntEnv(process.env.LUOXU_PREVIEW_POLL_INTERVAL_MS, 1000);

// Extra bounded wait after first ready frame when a known Instant-View host
// arrives without cached_page yet (Telegram often populates OG photo first and
// attaches Instant View 2-5s later).
const IV_SETTLE_TIMEOUT_MS = parsePositiveIntEnv(process.env.LUOXU_PREVIEW_IV_SETTLE_MS, 4000);

// Minimum age before a ready row missing Instant View gets its single upgrade
// recheck, avoiding an immediate double-hit right after initial acquisition.
const IV_RECHECK_COOLDOWN_MS = parsePositiveIntEnv(
    process.env.LUOXU_PREVIEW_IV_RECHECK_COOLDOWN_MS,
    10 * 1000
);

const INSTANT_VIEW_EXPECTED_HOSTS: readonly string[] = [
    'fxtwitter.com',
    'fixupx.com',
    'vxtwitter.com',
    'fixvx.com',
    'girlcockx.com',
    'cunnyx.com',
    'twittpr.com',
    'telegra.ph',
];

const INSTANT_VIEW_SITE_HINTS: readonly string[] = [
    'fxtwitter',
    'fixupx',
    'vxtwitter',
];

// Memory-safety cap (preview media is buffered in RAM on both sides; webpage
// documents can theoretically reach 2GB). Mirrors the bigfile MAX_MEDIA_BYTES.
const PREVIEW_MEDIA_MAX_BYTES = 200 * 1024 * 1024;

const URL_PATTERN = /https?:\/\/[^\s<>"'()[\]]+/;

// t.me / telegram.me links get their own snapshot path; the URL fallback would
// only duplicate Telegram's own "message link" card.
const TELEGRAM_MESSAGE_LINK_PATTERN = /^https?:\/\/(?:t\.me|telegram\.me)\//i;

/** HTTP statuses that mean "this luoxu predates the URL-preview endpoint". */
const MISSING_ENDPOINT_STATUSES: ReadonlySet<number> = new Set([404, 405, 501]);

/** Which data source produced a cached preview, for logs and the panel. */
type LinkPreviewSource = 'message' | 'url';

/** Extract the first http(s) URL from a message text, if any. */
export const extractFirstUrl = (text: string | null | undefined): string | null => {
    if (!text) return null;
    const matched = URL_PATTERN.exec(text);
    return matched ? matched[0] : null;
};

const isTelegramMessageLink = (url: string): boolean => TELEGRAM_MESSAGE_LINK_PATTERN.test(url);

/** Log-safe form of a URL: the host only, share URLs may carry tokens. */
const urlHostOf = (url: string): string => {
    try {
        return new URL(url).host;
    } catch {
        return 'invalid-url';
    }
};

const urlHostnameOf = (url: string): string | null => {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch {
        return null;
    }
};

const isInstantViewMediaLocator = (which: string): boolean =>
    which.startsWith('page_photo_') || which.startsWith('page_doc_');

const isInstantViewExpected = (url: string | null, siteName: string | null): boolean => {
    if (url !== null) {
        const hostname = urlHostnameOf(url);
        if (
            hostname !== null &&
            INSTANT_VIEW_EXPECTED_HOSTS.some(
                (expected) => hostname === expected || hostname.endsWith(`.${expected}`)
            )
        ) {
            return true;
        }
    }
    if (siteName !== null && siteName.trim() !== '') {
        const normalizedSite = siteName.toLowerCase();
        if (INSTANT_VIEW_SITE_HINTS.some((hint) => normalizedSite.includes(hint))) {
            return true;
        }
    }
    return false;
};

const hasResponseInstantView = (preview: LuoxuPreviewResponse): boolean =>
    Boolean(preview.full_text?.trim()) ||
    (preview.media ?? []).some((item) => isInstantViewMediaLocator(item.which));

const hasCachedInstantView = (cached: CachedLinkPreview): boolean =>
    Boolean(cached.fullText?.trim()) ||
    cached.mediaItems.some((item) => isInstantViewMediaLocator(item.which));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const errorMessageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

const urlHash = (url: string): string => createHash('sha256').update(url).digest('hex').slice(0, 24);

/** Stable MediaCache key for one preview media item of one URL. */
const buildPreviewMediaKey = (url: string, which: string): string =>
    `luoxu-preview:${urlHash(url)}:${which}`;

interface LuoxuMediaInfo {
    which: string;
    kind: string;
    mime: string;
    size: number;
}

interface LuoxuPreviewResponse {
    status: string; // 'ready' | 'pending' | 'none'
    url?: string | null;
    display_url?: string | null;
    site_name?: string | null;
    title?: string | null;
    description?: string | null;
    type?: string | null;
    author?: string | null;
    embed_url?: string | null;
    full_text?: string | null;
    media?: LuoxuMediaInfo[];
}

/** One stored preview media descriptor (serialized into LinkPreviewCache.mediaItems). */
interface PreviewMediaDescriptor {
    which: string;
    kind: string;
    mime: string;
    mediaKey: string;
    sizeBytes: number;
}

export interface CachedLinkPreview {
    url: string;
    status: string;
    siteName: string | null;
    title: string | null;
    description: string | null;
    previewType: string | null;
    author: string | null;
    embedUrl: string | null;
    fullText: string | null;
    mediaItems: PreviewMediaDescriptor[];
    /** Text recognized in the preview / Instant-View images, filled by luoxu-ocr */
    ocrText: string | null;
    /** Media items the card advertised; 0 on rows written before the column existed */
    mediaExpected: number;
    /** Advertised media items that could not be stored; 0 = complete preview */
    mediaFailed: number;
    /** End of the last acquisition attempt; NULL on rows written before it existed */
    lastAttemptAt: Date | null;
    /** When this ready row had its single Instant-View upgrade recheck, if any */
    ivRecheckedAt: Date | null;
    /** 'message' | 'url' — which source produced this row, diagnostic only */
    source: string | null;
}

/** One cached preview's context parts plus the identity of its content */
export interface LinkPreviewContent {
    readonly parts: UnifiedContentPart[];
    /**
     * Identity of the preview's content: the fields injected plus the media
     * bytes (a gs:// URI for cloud media). The URL and the embed URL are left
     * out on purpose, so the same content reached through two spellings of a
     * link (share/tracking parameters) shares one identity.
     */
    readonly identity: string;
}

/** Why a message's link has no usable preview. */
export type LinkPreviewUnavailableReason = 'none' | 'error' | 'unknown' | 'disabled';

/**
 * A message's link-preview outcome. `none` and `error` are worth telling the
 * model about (Telegram definitely has no preview vs. the fetch failed);
 * `unknown` (no URL, no cache row) and `disabled` are not.
 */
export type LinkPreviewOutcome =
    | { readonly kind: 'ready'; readonly content: LinkPreviewContent }
    | { readonly kind: 'unavailable'; readonly reason: LinkPreviewUnavailableReason };

export interface LinkPreviewQueryOptions {
    /** Add the text recognized in the preview images (models that cannot see them) */
    includeOcrFallback?: boolean;
    /** false: the text parts only, no media bytes are read (the panel's tree view) */
    withMedia?: boolean;
    /**
     * Add the "媒体: x/y（其余抓取失败）" line when the stored preview is
     * missing media. Model-context only: the panel and the share pages show
     * the preview the readers already know.
     */
    includeMediaStatus?: boolean;
    /**
     * Allow one live /preview-url upgrade check when a ready row for a known
     * Instant-View domain is still missing cached_page content. Model-context
     * only: panel and share views stay pure cache reads.
     */
    refreshIncompleteIv?: boolean;
    /** How long the build waits for that check (default IV_RECHECK_BUDGET_MS; tests shorten it) */
    ivRecheckBudgetMs?: number;
}

const parseMediaItems = (serialized: string | null): PreviewMediaDescriptor[] => {
    if (!serialized) return [];
    try {
        const parsed: unknown = JSON.parse(serialized);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const rowToPreview = (row: LinkPreviewCache): CachedLinkPreview => {
    const mediaItems = parseMediaItems(row.mediaItems);
    return {
        url: row.url,
        status: row.status,
        siteName: row.siteName,
        title: row.title,
        description: row.description,
        previewType: row.previewType,
        author: row.author,
        embedUrl: row.embedUrl,
        fullText: row.fullText,
        mediaItems,
        ocrText: row.ocrText,
        // A row written before the completeness columns is treated as complete:
        // what it may have missed cannot be known any more.
        mediaExpected: row.mediaExpected ?? mediaItems.length,
        mediaFailed: row.mediaFailed ?? 0,
        lastAttemptAt: row.lastAttemptAt,
        ivRecheckedAt: row.ivRecheckedAt,
        source: row.source,
    };
};

/** Cache lookup by URL; refreshes lastUsedAt on hit (fire-and-forget). */
export const getLinkPreviewFromCache = async (url: string): Promise<CachedLinkPreview | null> => {
    const row = await LinkPreviewCache.findByPk(url);
    if (!row) return null;
    row.lastUsedAt = new Date();
    row.save().catch((error) => {
        console.error('[luoxu-preview] Failed to refresh lastUsedAt:', error);
    });
    return rowToPreview(row);
};

/** How long a stored outcome blocks a new attempt for the same URL. */
const retryDelayOf = (status: string): number | null =>
    match(status)
        .with('none', () => NONE_RETRY_MS)
        .with('error', () => ERROR_RETRY_MS)
        .otherwise(() => null);

/**
 * A cached outcome is not retried before its cooldown ends. A NULL
 * lastAttemptAt marks a row from before this column existed: the attempt is
 * long past, so it may be retried right away.
 */
const isRetryCoolingDown = (cached: CachedLinkPreview): boolean => {
    const retryDelayMs = retryDelayOf(cached.status);
    if (retryDelayMs === null || cached.lastAttemptAt === null) return false;
    return Date.now() - cached.lastAttemptAt.getTime() < retryDelayMs;
};

/**
 * A ready row that lost media may be completed again once its cooldown passed.
 * A complete one never is: it is final.
 */
const isPartialRetryDue = (cached: CachedLinkPreview): boolean =>
    cached.mediaFailed > 0 &&
    (cached.lastAttemptAt === null ||
        Date.now() - cached.lastAttemptAt.getTime() >= PARTIAL_RETRY_MS);

/**
 * A ready row on a known Instant-View host that arrived before Telegram
 * attached cached_page gets one upgrade recheck after a short cooldown.
 * Once ivRecheckedAt is stamped, it is final even if the link truly has no IV.
 */
const isIvUpgradeDue = (cached: CachedLinkPreview): boolean =>
    cached.status === 'ready' &&
    cached.ivRecheckedAt === null &&
    isInstantViewExpected(cached.url, cached.siteName) &&
    !hasCachedInstantView(cached) &&
    (cached.lastAttemptAt === null ||
        Date.now() - cached.lastAttemptAt.getTime() >= IV_RECHECK_COOLDOWN_MS);

const isLuoxuPreviewResponse = (value: unknown): value is LuoxuPreviewResponse => {
    if (typeof value !== 'object' || value === null) return false;
    if (!('status' in value)) return false;
    return typeof value.status === 'string';
};

/**
 * The URL-preview endpoint is probed by using it: an old luoxu answers 404/405
 * for it. Remembered for the process lifetime; a restart probes again.
 */
let urlPreviewEndpointMissing = false;

/** Raised when luoxu has no /preview-url endpoint (it predates it). */
class UrlPreviewEndpointMissingError extends Error {
    constructor(status: number) {
        super(`luoxu /preview-url HTTP ${status}`);
        this.name = 'UrlPreviewEndpointMissingError';
    }
}

const fetchMessagePreviewJson = async (
    channelId: number,
    messageId: number
): Promise<LuoxuPreviewResponse> => {
    const endpoint = `${luoxuBaseUrl}/preview?g=${channelId}&id=${messageId}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(URL_PREVIEW_REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
        throw new Error(`luoxu /preview HTTP ${res.status}`);
    }
    const payload: unknown = await res.json();
    if (!isLuoxuPreviewResponse(payload)) {
        throw new Error('luoxu /preview returned an unexpected payload');
    }
    return payload;
};

const fetchUrlPreviewJson = async (url: string): Promise<LuoxuPreviewResponse> => {
    const endpoint = `${luoxuBaseUrl}/preview-url?url=${encodeURIComponent(url)}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(URL_PREVIEW_REQUEST_TIMEOUT_MS) });
    if (MISSING_ENDPOINT_STATUSES.has(res.status)) {
        if (!urlPreviewEndpointMissing) {
            urlPreviewEndpointMissing = true;
            console.warn(
                `[luoxu-preview] luoxu has no /preview-url endpoint (HTTP ${res.status}); ` +
                'URL fallback disabled until restart'
            );
        }
        throw new UrlPreviewEndpointMissingError(res.status);
    }
    if (!res.ok) {
        throw new Error(`luoxu /preview-url HTTP ${res.status}`);
    }
    const payload: unknown = await res.json();
    if (!isLuoxuPreviewResponse(payload)) {
        throw new Error('luoxu /preview-url returned an unexpected payload');
    }
    return payload;
};

const fetchPreviewMediaBytes = async (
    channelId: number,
    messageId: number,
    which: string
): Promise<Buffer | null> => {
    const endpoint = `${luoxuBaseUrl}/preview-media?g=${channelId}&id=${messageId}&which=${encodeURIComponent(which)}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) {
        throw new Error(`luoxu /preview-media HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
};

const fetchUrlPreviewMediaBytes = async (url: string, which: string): Promise<Buffer | null> => {
    const endpoint = `${luoxuBaseUrl}/preview-url-media?url=${encodeURIComponent(url)}&which=${encodeURIComponent(which)}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) {
        throw new Error(`luoxu /preview-url-media HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
};

/**
 * Store one preview media item into MediaCache (inline or GCS), returning its
 * descriptor, or null when the item can't be stored (download failed / too
 * large without GCS). Re-uses an existing cache row when present (a GCS one
 * is renewed for the new message; an expired one is fetched again).
 */
const storePreviewMedia = async (
    url: string,
    info: LuoxuMediaInfo,
    fetchBytes: (which: string) => Promise<Buffer | null>
): Promise<PreviewMediaDescriptor | null> => {
    if (info.size > PREVIEW_MEDIA_MAX_BYTES) {
        console.log(`[luoxu-preview] skip media ${info.which} (${info.size} bytes > cap)`);
        return null;
    }

    const mediaKey = buildPreviewMediaKey(url, info.which);

    const existing = await getReusableCachedMedia(mediaKey);
    if (existing) {
        return {
            which: info.which,
            kind: existing.kind,
            mime: existing.mime,
            mediaKey,
            sizeBytes: existing.sizeBytes ?? info.size,
        };
    }

    const bytes = await fetchBytes(info.which);
    if (!bytes || !bytes.length) return null;

    if (bytes.length > MEDIA_INLINE_MAX_BYTES) {
        if (!isGcsEnabled()) return null;
        const fileUri = await uploadBytesToGcs(bytes, mediaKey, info.mime);
        await putCachedMedia({
            fileUniqueId: mediaKey,
            fileUri,
            sizeBytes: bytes.length,
            mime: info.mime,
            kind: info.kind,
        });
    } else {
        await putCachedMedia({
            fileUniqueId: mediaKey,
            data: bytes,
            sizeBytes: bytes.length,
            mime: info.mime,
            kind: info.kind,
        });
    }

    return {
        which: info.which,
        kind: info.kind,
        mime: info.mime,
        mediaKey,
        sizeBytes: bytes.length,
    };
};

/** Run `task` over `items` with at most `limit` in flight; results keep the input order. */
const mapWithConcurrency = async <T, R>(
    items: readonly T[],
    limit: number,
    task: (item: T) => Promise<R>
): Promise<R[]> => {
    const completed: Array<{ index: number; result: R }> = [];
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (nextIndex < items.length) {
            const index = nextIndex;
            nextIndex += 1;
            const item = items[index];
            if (item === undefined) continue;
            completed.push({ index, result: await task(item) });
        }
    };
    const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
    await Promise.all(workers);
    return completed
        .sort((left, right) => left.index - right.index)
        .map((entry) => entry.result);
};

/** What one pass over a preview's media list stored. */
interface StoredPreviewMedia {
    readonly descriptors: PreviewMediaDescriptor[];
    /** Advertised items that produced no descriptor (download failed, too large) */
    readonly failedItems: LuoxuMediaInfo[];
}

/**
 * Store every media item of one preview. Downloads run concurrently: the 7MB
 * video of a tweet must not delay the pictures queued behind it. A failed item
 * is not dropped silently any more — it is returned so the caller can repair
 * the gap and the row can record that it is partial.
 */
const storePreviewMediaItems = async (
    url: string,
    items: readonly LuoxuMediaInfo[],
    fetchBytes: (which: string) => Promise<Buffer | null>
): Promise<StoredPreviewMedia> => {
    const stored = await mapWithConcurrency(items, PREVIEW_MEDIA_CONCURRENCY, async (info) => {
        try {
            return await storePreviewMedia(url, info, fetchBytes);
        } catch (error) {
            console.error(
                `[luoxu-preview] media ${info.which} store failed:`,
                errorMessageOf(error)
            );
            return null;
        }
    });

    const descriptors: PreviewMediaDescriptor[] = [];
    const failedItems: LuoxuMediaInfo[] = [];
    items.forEach((info, index) => {
        const descriptor = stored[index];
        if (descriptor === undefined || descriptor === null) {
            failedItems.push(info);
            console.warn(`[luoxu-preview] media ${info.which} failed host=${urlHostOf(url)}`);
            return;
        }
        descriptors.push(descriptor);
    });
    return { descriptors, failedItems };
};

/** Canonical context order of preview media: cover, video, then the IV page items. */
const previewMediaOrder = (which: string): number => {
    if (which === 'photo') return 0;
    if (which === 'doc') return 1;
    const pagePhoto = /^page_photo_(\d+)$/.exec(which);
    if (pagePhoto !== null) return 100 + Number(pagePhoto[1]);
    const pageDoc = /^page_doc_(\d+)$/.exec(which);
    if (pageDoc !== null) return 200 + Number(pageDoc[1]);
    return 1000;
};

/**
 * One descriptor per `which`, in the order the message shows them. The message
 * and URL paths hand out the same locators, so a repaired preview merges
 * cleanly and the image indexes the model sees stay stable.
 */
const sortedPreviewMedia = (
    descriptors: readonly PreviewMediaDescriptor[]
): PreviewMediaDescriptor[] => {
    const byWhich = new Map<string, PreviewMediaDescriptor>();
    for (const descriptor of descriptors) {
        if (!byWhich.has(descriptor.which)) byWhich.set(descriptor.which, descriptor);
    }
    return [...byWhich.values()].sort((left, right) => {
        const delta = previewMediaOrder(left.which) - previewMediaOrder(right.which);
        return delta !== 0 ? delta : left.which.localeCompare(right.which);
    });
};

/**
 * Persist a usable preview. A complete ready row is final; a partial one is
 * still ready (its text and pictures are real) but records what is missing, so
 * a later message carrying the same URL may complete it.
 *
 * A repair attempt (the row was already ready) never drops pictures the row
 * already had: a repair that stores less must not make the preview worse. Only
 * media whose bytes are still cached are carried over.
 */
const persistReadyPreview = async (
    url: string,
    preview: LuoxuPreviewResponse,
    source: LinkPreviewSource,
    acquired: readonly PreviewMediaDescriptor[],
    advertisedExpected: number,
    markIvRechecked: boolean = false
): Promise<CachedLinkPreview | null> => {
    let mediaItems = sortedPreviewMedia(acquired);
    let expected = advertisedExpected;

    const existing = await LinkPreviewCache.findByPk(url);
    if (existing?.status === 'ready') {
        const previous = parseMediaItems(existing.mediaItems);
        const stillCached: PreviewMediaDescriptor[] = [];
        for (const descriptor of previous) {
            if (await getReusableCachedMedia(descriptor.mediaKey)) stillCached.push(descriptor);
        }
        mediaItems = sortedPreviewMedia([...stillCached, ...mediaItems]);
        expected = Math.max(expected, existing.mediaExpected ?? previous.length, mediaItems.length);
    }

    const failed = Math.max(0, expected - mediaItems.length);
    const now = new Date();
    const resolvedFullText = preview.full_text?.trim()
        ? preview.full_text
        : (existing?.fullText ?? null);
    const resolvedIvRecheckedAt = markIvRechecked ? now : (existing?.ivRecheckedAt ?? null);
    await LinkPreviewCache.upsert({
        url,
        status: 'ready',
        siteName: preview.site_name ?? existing?.siteName ?? null,
        title: preview.title ?? existing?.title ?? null,
        description: preview.description ?? existing?.description ?? null,
        previewType: preview.type ?? existing?.previewType ?? null,
        author: preview.author ?? existing?.author ?? null,
        embedUrl: preview.embed_url ?? existing?.embedUrl ?? null,
        fullText: resolvedFullText,
        mediaItems: mediaItems.length ? JSON.stringify(mediaItems) : null,
        mediaExpected: expected,
        mediaFailed: failed,
        source,
        lastAttemptAt: now,
        ivRecheckedAt: resolvedIvRecheckedAt,
        lastUsedAt: now,
    });

    console.log(
        `[luoxu-preview] cached ready preview host=${urlHostOf(url)} source=${source} ` +
        `media=${mediaItems.length}/${expected} iv=${preview.full_text ? 'yes' : 'no'}`
    );
    if (failed > 0) {
        console.warn(
            `[luoxu-preview] partial preview host=${urlHostOf(url)} source=${source} missing=${failed}`
        );
    }

    return getLinkPreviewFromCache(url);
};

/**
 * Persist a non-usable outcome. Re-reads first: a concurrent attempt may have
 * stored a usable preview meanwhile, and a good result is never overwritten.
 */
const persistUnavailablePreview = async (
    url: string,
    status: 'none' | 'error',
    source: LinkPreviewSource
): Promise<void> => {
    const existing = await LinkPreviewCache.findByPk(url);
    if (existing?.status === 'ready') {
        // A repair attempt found nothing better: keep the partial row as it is
        // and only move its retry clock, so the next message waits its turn
        // instead of starting another attempt right away.
        await existing.update({ lastAttemptAt: new Date() });
        return;
    }

    const now = new Date();
    const values = { status, source, lastAttemptAt: now, lastUsedAt: now };
    if (existing === null) {
        await LinkPreviewCache.create({ url, ...values });
    } else {
        await existing.update(values);
    }

    console.log(
        `[luoxu-preview] cached ${status} outcome host=${urlHostOf(url)} source=${source}`
    );
};

/** What one acquisition path found. */
type PreviewAttempt =
    | { readonly kind: 'ready'; readonly preview: LuoxuPreviewResponse }
    | { readonly kind: 'none' }
    | { readonly kind: 'transient'; readonly detail: string }
    /** Old luoxu: no URL-preview endpoint at all (keep today's behavior) */
    | { readonly kind: 'unavailable' }
    /** This path does not apply to this message/URL (private chat, t.me link) */
    | { readonly kind: 'skipped' };

interface PollPreviewOptions {
    readonly url?: string;
    readonly waitForInstantView?: boolean;
}

/**
 * Poll a preview endpoint until Telegram settles it (ready/none) or the pending
 * timeout passes. For known Instant-View hosts whose first ready frame has no
 * cached_page yet, wait a short bounded window for Telegram's second stage; if
 * a later poll fails or returns 'none' (message deleted), keep the ready card
 * already captured.
 */
const pollPreviewUntilSettled = async (
    fetchOnce: () => Promise<LuoxuPreviewResponse>,
    pendingTimeoutMs: number,
    label: string,
    options: PollPreviewOptions = {}
): Promise<PreviewAttempt> => {
    const deadline = Date.now() + pendingTimeoutMs;
    try {
        let preview = await fetchOnce();
        while (preview.status === 'pending') {
            if (Date.now() >= deadline) {
                return { kind: 'transient', detail: `${label} still pending after ${pendingTimeoutMs}ms` };
            }
            await sleep(POLL_INTERVAL_MS);
            preview = await fetchOnce();
        }
        if (preview.status !== 'ready') return { kind: 'none' };

        const shouldWaitForIv =
            options.waitForInstantView === true &&
            IV_SETTLE_TIMEOUT_MS > 0 &&
            !hasResponseInstantView(preview) &&
            isInstantViewExpected(options.url ?? preview.url ?? null, preview.site_name ?? null);
        if (!shouldWaitForIv) return { kind: 'ready', preview };

        let best = preview;
        const ivDeadline = Date.now() + IV_SETTLE_TIMEOUT_MS;
        while (Date.now() < ivDeadline) {
            await sleep(POLL_INTERVAL_MS);
            try {
                const next = await fetchOnce();
                if (next.status !== 'ready') break;
                if (hasResponseInstantView(next)) return { kind: 'ready', preview: next };
                if ((next.media?.length ?? 0) > (best.media?.length ?? 0)) best = next;
            } catch {
                break;
            }
        }
        return { kind: 'ready', preview: best };
    } catch (error) {
        if (error instanceof UrlPreviewEndpointMissingError) {
            return { kind: 'unavailable' };
        }
        return { kind: 'transient', detail: errorMessageOf(error) };
    }
};

/** Message path: read the preview off the message itself (needs a channel id). */
const attemptMessagePreview = async (
    chatId: number,
    messageId: number,
    url: string,
    waitForInstantView: boolean = true
): Promise<PreviewAttempt> => {
    const channelId = toLuoxuChannelId(chatId);
    if (channelId === null) return { kind: 'skipped' };
    return pollPreviewUntilSettled(
        () => fetchMessagePreviewJson(channelId, messageId),
        MESSAGE_PENDING_TIMEOUT_MS,
        'message preview',
        { url, waitForInstantView }
    );
};

/** URL path: message-free fallback, also the only data source in private chats. */
const attemptUrlPreview = async (
    url: string,
    waitForInstantView: boolean = false
): Promise<PreviewAttempt> => {
    if (isTelegramMessageLink(url)) return { kind: 'skipped' };
    if (urlPreviewEndpointMissing) return { kind: 'unavailable' };
    return pollPreviewUntilSettled(
        () => fetchUrlPreviewJson(url),
        URL_PENDING_TIMEOUT_MS,
        'url preview',
        { url, waitForInstantView }
    );
};

/**
 * Without a usable URL fallback the old behavior is kept: only a confirmed
 * message-path 'none' is cached; transport failures are not remembered.
 */
const finishWithoutUrlPreview = async (
    messageAttempt: PreviewAttempt,
    url: string
): Promise<CachedLinkPreview | null> => {
    if (messageAttempt.kind === 'none') {
        await persistUnavailablePreview(url, 'none', 'message');
    }
    return null;
};

/** What a repair of a preview's media through the URL endpoint produced. */
interface PreviewMediaRepair {
    readonly descriptors: PreviewMediaDescriptor[];
    /** The larger of the two advertised counts (see CachedLinkPreview.mediaExpected) */
    readonly expected: number;
}

/**
 * Fill the media the message path could not store, through the message-free URL
 * endpoint: Telegram rebuilds the card server-side, so a message deleted while
 * its media were downloading no longer costs the rest of the pictures. Only
 * locators missing from `stored` are downloaded; the two paths hand out the
 * same `which` names for the same card.
 */
const repairPreviewMediaThroughUrl = async (
    url: string,
    advertised: readonly LuoxuMediaInfo[],
    stored: readonly PreviewMediaDescriptor[]
): Promise<PreviewMediaRepair> => {
    if (isTelegramMessageLink(url)) return { descriptors: [], expected: advertised.length };

    const attempt = await attemptUrlPreview(url);
    if (attempt.kind !== 'ready') return { descriptors: [], expected: advertised.length };

    const urlItems = attempt.preview.media ?? [];
    const expected = Math.max(advertised.length, urlItems.length);
    const missing = urlItems.filter(
        (item) => !stored.some((descriptor) => descriptor.which === item.which)
    );
    if (missing.length === 0) return { descriptors: [], expected };

    const repaired = await storePreviewMediaItems(
        url,
        missing,
        (which) => fetchUrlPreviewMediaBytes(url, which)
    );
    if (repaired.descriptors.length > 0) {
        console.log(
            `[luoxu-preview] repaired preview media host=${urlHostOf(url)} ` +
            `filled=${repaired.descriptors.length}`
        );
    }
    return { descriptors: repaired.descriptors, expected };
};

/**
 * Persist what one acquisition stored. A message-path result that lost media
 * gets one repair through the URL path; the text fields stay the message
 * path's, because they were captured before the message could be deleted.
 */
const persistAcquiredPreview = async (
    url: string,
    preview: LuoxuPreviewResponse,
    source: LinkPreviewSource,
    stored: StoredPreviewMedia,
    advertised: readonly LuoxuMediaInfo[],
    markIvRechecked: boolean = false
): Promise<CachedLinkPreview | null> => {
    let descriptors = stored.descriptors;
    let expected = advertised.length;

    if (source === 'message' && stored.failedItems.length > 0) {
        const repair = await repairPreviewMediaThroughUrl(url, advertised, descriptors);
        expected = Math.max(expected, repair.expected);
        descriptors = [...descriptors, ...repair.descriptors];
    }

    const mediaItems = sortedPreviewMedia(descriptors);
    return persistReadyPreview(url, preview, source, mediaItems, expected, markIvRechecked);
};

const acquireThroughMessagePath = async (
    url: string,
    chatId: number,
    messageId: number,
    preview: LuoxuPreviewResponse,
    markIvRechecked: boolean = false
): Promise<CachedLinkPreview | null> => {
    const channelId = toLuoxuChannelId(chatId);
    const advertised = preview.media ?? [];
    const stored = channelId === null
        ? { descriptors: [], failedItems: [...advertised] }
        : await storePreviewMediaItems(
            url,
            advertised,
            (which) => fetchPreviewMediaBytes(channelId, messageId, which)
        );
    return persistAcquiredPreview(url, preview, 'message', stored, advertised, markIvRechecked);
};

const acquireThroughUrlPath = async (
    url: string,
    preview: LuoxuPreviewResponse,
    markIvRechecked: boolean = false
): Promise<CachedLinkPreview | null> => {
    const advertised = preview.media ?? [];
    const stored = await storePreviewMediaItems(
        url,
        advertised,
        (which) => fetchUrlPreviewMediaBytes(url, which)
    );
    return persistAcquiredPreview(url, preview, 'url', stored, advertised, markIvRechecked);
};

/** One acquisition: message path first, then the URL fallback, then persist. */
const doAcquireLinkPreview = async (
    chatId: number,
    messageId: number,
    url: string,
    markIvRechecked: boolean = false
): Promise<CachedLinkPreview | null> => {
    const waitForIv = !markIvRechecked;
    const messageAttempt = await attemptMessagePreview(chatId, messageId, url, waitForIv);
    if (messageAttempt.kind === 'ready') {
        return acquireThroughMessagePath(
            url,
            chatId,
            messageId,
            messageAttempt.preview,
            markIvRechecked
        );
    }

    const urlAttempt = await attemptUrlPreview(url, false);
    if (urlAttempt.kind === 'ready') {
        return acquireThroughUrlPath(url, urlAttempt.preview, markIvRechecked);
    }

    return match(urlAttempt)
        .with({ kind: 'none' }, async () => {
            // Telegram confirmed there is no preview: a final answer (for now).
            await persistUnavailablePreview(url, 'none', 'url');
            return null;
        })
        .with({ kind: 'transient' }, async (attempt) => {
            // A temporary failure must not look like "no preview"; retried later.
            console.log(
                `[luoxu-preview] url fallback failed host=${urlHostOf(url)} (${attempt.detail})`
            );
            await persistUnavailablePreview(url, 'error', 'url');
            return null;
        })
        .with({ kind: 'unavailable' }, () => finishWithoutUrlPreview(messageAttempt, url))
        .with({ kind: 'skipped' }, () => finishWithoutUrlPreview(messageAttempt, url))
        .exhaustive();
};

/** An acquisition another message started for the same URL. */
interface InflightAcquisition {
    readonly promise: Promise<CachedLinkPreview | null>;
    readonly messageId: number;
}

/** In-flight acquisitions by URL, so concurrent triggers share one fetch */
const inflightAcquisitions = new Map<string, InflightAcquisition>();

const trackInflightAcquisition = (
    url: string,
    messageId: number,
    promise: Promise<CachedLinkPreview | null>
): Promise<CachedLinkPreview | null> => {
    const entry: InflightAcquisition = { promise, messageId };
    inflightAcquisitions.set(url, entry);
    const clear = (): void => {
        if (inflightAcquisitions.get(url) === entry) inflightAcquisitions.delete(url);
    };
    void promise.then(clear, clear);
    return promise;
};

const startAcquisition = (
    chatId: number,
    messageId: number,
    url: string,
    markIvRechecked: boolean = false
): Promise<CachedLinkPreview | null> =>
    trackInflightAcquisition(
        url,
        messageId,
        doAcquireLinkPreview(chatId, messageId, url, markIvRechecked)
    );

const stampIvRechecked = async (url: string): Promise<CachedLinkPreview | null> => {
    const existing = await LinkPreviewCache.findByPk(url);
    if (existing?.status !== 'ready') return null;
    await existing.update({ ivRecheckedAt: new Date() });
    return rowToPreview(existing);
};

/**
 * Single upgrade recheck for a ready row on a known Instant-View host that
 * still lacks cached_page content. Uses the message-free /preview-url path and
 * shares inflightAcquisitions so concurrent context builds only fetch once.
 */
const doRecheckIncompleteIv = async (url: string): Promise<CachedLinkPreview | null> => {
    const existing = await getLinkPreviewFromCache(url);
    if (existing === null || !isIvUpgradeDue(existing)) return existing;

    const attempt = await attemptUrlPreview(url, false);
    return match(attempt)
        .with({ kind: 'ready' }, async ({ preview }) => {
            const gainedIv = hasResponseInstantView(preview);
            const gainedMedia = (preview.media?.length ?? 0) > existing.mediaItems.length;
            if (gainedIv || gainedMedia) {
                console.log(
                    `[luoxu-preview] upgrading incomplete IV cache host=${urlHostOf(url)} ` +
                    `iv=${gainedIv ? 'yes' : 'no'} media=${preview.media?.length ?? 0}`
                );
                return acquireThroughUrlPath(url, preview, true);
            }
            return stampIvRechecked(url);
        })
        .with({ kind: 'none' }, () => stampIvRechecked(url))
        .with({ kind: 'unavailable' }, () => stampIvRechecked(url))
        .with({ kind: 'skipped' }, () => stampIvRechecked(url))
        .with({ kind: 'transient' }, async ({ detail }) => {
            console.warn(
                `[luoxu-preview] IV upgrade recheck transient failure host=${urlHostOf(url)} (${detail})`
            );
            const row = await LinkPreviewCache.findByPk(url);
            if (row?.status === 'ready') {
                await row.update({ lastAttemptAt: new Date() });
                return rowToPreview(row);
            }
            return existing;
        })
        .exhaustive();
};

const recheckIncompleteIvPreview = async (url: string): Promise<CachedLinkPreview | null> => {
    const inflight = inflightAcquisitions.get(url);
    if (inflight !== undefined) {
        return inflight.promise.catch(() => null);
    }
    return trackInflightAcquisition(url, 0, doRecheckIncompleteIv(url));
};

const OVER_BUDGET = Symbol('over-budget');

/**
 * The upgrade recheck, waited for at most `budgetMs`. Past the budget the
 * cached card is used; the recheck keeps running in the background (tracked
 * as an in-flight acquisition, which also handles a late rejection) and the
 * next build reads what it stored.
 */
const recheckWithinBudget = async (
    url: string,
    preview: CachedLinkPreview,
    budgetMs: number
): Promise<CachedLinkPreview> => {
    let timer: NodeJS.Timeout | undefined;
    const overBudget = new Promise<typeof OVER_BUDGET>((resolve) => {
        timer = setTimeout(() => resolve(OVER_BUDGET), budgetMs);
        timer.unref();
    });
    try {
        const settled = await Promise.race([recheckIncompleteIvPreview(url), overBudget]);
        if (settled === OVER_BUDGET) {
            console.log(`[luoxu-preview] IV recheck over budget host=${urlHostOf(url)}, using cached row`);
            return preview;
        }
        return settled ?? preview;
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Acquire the link preview for a message containing `url` and store it in the
 * URL-addressed cache; returns the cached preview when it is usable.
 *
 * A cached 'none'/'error' outcome is retried only after its cooldown; a ready
 * row is final unless it lost media (it then gets one repair attempt after
 * PARTIAL_RETRY_MS). The first message-path attempt of a URL is shared by every
 * concurrent trigger; a second message that shared a failed attempt gets one
 * attempt of its own, because the message path can fail for reasons of the
 * first message alone (it was deleted while Telegram was still settling).
 */
export const acquireLinkPreview = async (
    chatId: number,
    messageId: number,
    url: string
): Promise<CachedLinkPreview | null> => {
    if (!isLuoxuPreviewEnabled()) return null;

    const cached = await getLinkPreviewFromCache(url);
    const ivUpgradeDue = cached !== null && isIvUpgradeDue(cached);
    if (cached?.status === 'ready' && !isPartialRetryDue(cached) && !ivUpgradeDue) {
        // A new message references this preview again: its GCS media stay 7 more days
        await extendGcsRetention(cached.mediaItems.map((item) => item.mediaKey)).catch((error: unknown) => {
            console.error('[luoxu-preview] failed to renew preview media:', error);
        });
        return cached;
    }
    if (cached !== null && isRetryCoolingDown(cached)) return null;

    const inflight = inflightAcquisitions.get(url);
    if (inflight !== undefined) {
        const shared = await inflight.promise.catch(() => null);
        if (shared !== null) return shared;

        const afterWait = await getLinkPreviewFromCache(url);
        if (afterWait?.status === 'ready') return afterWait;
        // The shared attempt settled on a final "no preview": nothing to add.
        if (afterWait?.status === 'none') return null;
        // The same message tries once; a different message gets one own attempt.
        if (inflight.messageId === messageId) return null;
    }

    return startAcquisition(chatId, messageId, url, ivUpgradeDue);
};

/** Render the preview's text fields into one context part. */
const buildPreviewText = (
    preview: CachedLinkPreview,
    options: LinkPreviewQueryOptions
): string => {
    const lines: string[] = ['[system] 链接预览：'];
    if (preview.siteName) lines.push(`站点: ${preview.siteName}`);
    if (preview.title) lines.push(`标题: ${preview.title}`);
    if (preview.author) lines.push(`作者: ${preview.author}`);
    if (preview.description) lines.push(`描述: ${preview.description}`);
    lines.push(`URL: ${preview.url}`);
    if (options.includeMediaStatus === true && preview.mediaFailed > 0) {
        lines.push(
            `媒体: ${preview.mediaExpected - preview.mediaFailed}/${preview.mediaExpected}（其余抓取失败）`
        );
    }
    if (preview.embedUrl) lines.push(`嵌入页: ${preview.embedUrl}`);
    if (preview.fullText) lines.push(`全文:\n${preview.fullText}`);
    return lines.join('\n');
};

const mediaIdentityOf = (cached: { fileUri: string | null; data: Buffer | null }): string => {
    if (cached.fileUri) return `uri:${cached.fileUri}`;
    if (cached.data) return `sha256:${createHash('sha256').update(cached.data).digest('hex')}`;
    return 'missing';
};

const previewIdentityOf = (
    preview: CachedLinkPreview,
    mediaIdentities: readonly string[]
): string =>
    createHash('sha256')
        .update(JSON.stringify({
            siteName: preview.siteName,
            title: preview.title,
            author: preview.author,
            description: preview.description,
            fullText: preview.fullText,
            ocrText: preview.ocrText,
            media: mediaIdentities,
            mediaExpected: preview.mediaExpected,
            mediaFailed: preview.mediaFailed,
        }))
        .digest('hex');

/** Build the context parts (text + media) of one cached preview. */
const buildPreviewContent = async (
    preview: CachedLinkPreview,
    options: LinkPreviewQueryOptions
): Promise<LinkPreviewContent> => {
    const parts: UnifiedContentPart[] = [
        { type: 'text', text: buildPreviewText(preview, options) },
    ];

    if (options.includeOcrFallback && preview.ocrText) {
        parts.push({ type: 'text', text: buildOcrFallbackPart(preview.ocrText) });
    }

    const mediaIdentities: string[] = [];
    if (options.withMedia !== false) {
        for (const item of preview.mediaItems) {
            const cached = await getCachedMedia(item.mediaKey);
            if (!cached) continue; // media expired (autoClear) → text-only degrade

            if (cached.fileUri) {
                // Past the retention autoClear deletes the object: no dead reference
                if (isGcsMediaExpired(cached)) continue;
                mediaIdentities.push(mediaIdentityOf(cached));
                parts.push({
                    type: 'media',
                    fileUri: cached.fileUri,
                    sizeBytes: cached.sizeBytes ?? undefined,
                    mimeType: cached.mime,
                    mediaKind: cached.kind,
                });
                continue;
            }

            if (!cached.data) continue;
            mediaIdentities.push(mediaIdentityOf(cached));
            const base64 = cached.data.toString('base64');
            if (cached.mime.startsWith('image/')) {
                parts.push({
                    type: 'image',
                    imageData: base64,
                    sizeBytes: cached.sizeBytes ?? cached.data.length,
                    mimeType: cached.mime,
                });
            } else {
                parts.push({
                    type: 'media',
                    mediaData: base64,
                    sizeBytes: cached.sizeBytes ?? cached.data.length,
                    mimeType: cached.mime,
                    mediaKind: cached.kind,
                });
            }
        }
    }

    return {
        parts,
        identity: previewIdentityOf(preview, mediaIdentities),
    };
};

/**
 * The link-preview outcome for the first URL found in a message text, read
 * from the cache only (acquisition happens in autoSave).
 *
 * `unavailable` reasons: 'none' (Telegram has no preview — worth telling the
 * model), 'error' (the fetch failed temporarily — worth telling it too),
 * 'unknown' (no URL, no cache row, or a t.me link with its own snapshot path)
 * and 'disabled' (luoxu previews are off). The last two are not worth a note.
 */
export const getLinkPreviewOutcome = async (
    text: string | null | undefined,
    options: LinkPreviewQueryOptions = {}
): Promise<LinkPreviewOutcome> => {
    if (!isLuoxuPreviewEnabled()) return { kind: 'unavailable', reason: 'disabled' };

    const url = extractFirstUrl(text);
    if (url === null) return { kind: 'unavailable', reason: 'unknown' };

    const preview = await getLinkPreviewFromCache(url);
    if (preview === null) return { kind: 'unavailable', reason: 'unknown' };
    if (preview.status === 'ready') {
        const resolved =
            options.refreshIncompleteIv === true && isIvUpgradeDue(preview)
                ? await recheckWithinBudget(url, preview, options.ivRecheckBudgetMs ?? IV_RECHECK_BUDGET_MS)
                : preview;
        return { kind: 'ready', content: await buildPreviewContent(resolved, options) };
    }
    // t.me links have their own snapshot block; a status line would only
    // duplicate what that block already says.
    if (isTelegramMessageLink(url)) return { kind: 'unavailable', reason: 'unknown' };
    if (preview.status === 'none') return { kind: 'unavailable', reason: 'none' };
    if (preview.status === 'error') return { kind: 'unavailable', reason: 'error' };
    return { kind: 'unavailable', reason: 'unknown' };
};

/**
 * Build the context parts (text + media) for the first URL found in a message
 * text, reading only from the cache — acquisition happens in autoSave. Returns
 * null when disabled, no URL, cache miss, or a non-ready status.
 *
 * `includeOcrFallback` adds the text recognized in the preview images, for
 * models that would otherwise receive nothing at all about them.
 */
export const getLinkPreviewWithIdentity = async (
    text: string | null | undefined,
    options: LinkPreviewQueryOptions = {}
): Promise<LinkPreviewContent | null> => {
    const outcome = await getLinkPreviewOutcome(text, options);
    return outcome.kind === 'ready' ? outcome.content : null;
};

/**
 * The parts only (see getLinkPreviewWithIdentity). The panel's tree view and
 * the share page show one preview per message and do not need the identity.
 */
export const getLinkPreviewParts = async (
    text: string | null | undefined,
    options: LinkPreviewQueryOptions = {}
): Promise<UnifiedContentPart[]> =>
    (await getLinkPreviewWithIdentity(text, options))?.parts ?? [];
