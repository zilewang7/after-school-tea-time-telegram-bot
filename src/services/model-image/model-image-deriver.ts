/**
 * The one place a picture becomes the bytes a model sees (design 2026-1213-0215).
 *
 * The original never changes: callers keep it for send_image, crop_image and
 * generate_image and only hand the model what `derive` returns. The same
 * picture always yields the same derivative within the process (an LRU keyed
 * by its hash and the parameters), so a context replayed across rounds and
 * replies stays byte-identical and the provider's prefix cache keeps hitting.
 *
 * The sidecar is shared with stickers, video and crops: at most
 * `config.concurrency` calls run at once, a cache hit never queues, and after a
 * failure calls are skipped for a while instead of every picture waiting for
 * its own timeout.
 */
import { createHash } from 'node:crypto';
import type { ModelImageConfig } from '../../config/model-media.js';
import { readImageSizeOfBytes, type ImageSize } from '../../shared/image-size.js';
import type { ImageResizeOutcome } from '../tgs-client.js';
import { createByteLru } from './byte-lru.js';
import { planModelImage, type ModelImagePlan, type PlanKeepReason } from './model-image-plan.js';
import { createPermitPool } from './permit-pool.js';
import { pngHasTransparentPixels } from './png-alpha-scan.js';

/** Why the model gets the original bytes */
export type KeepReason =
    | PlanKeepReason
    | 'disabled'
    /** The sidecar's JPEG was not smaller */
    | 'not-smaller'
    /** The sidecar refused these bytes (4xx) */
    | 'rejected'
    /** Sidecar missing, timed out, 5xx or network error */
    | 'failed'
    /** A recent failure: the sidecar is not asked for a while */
    | 'cooldown'
    /** The reply stopped */
    | 'aborted'
    /** The batch stopped waiting before this picture's turn came */
    | 'deadline';

export type ModelImageOutcome =
    | {
          readonly kind: 'derived';
          readonly data: Buffer;
          readonly mimeType: 'image/jpeg';
          /** The original's size after EXIF rotation, as crop_image measures it */
          readonly originalSize: ImageSize | null;
          readonly outputSize: ImageSize | null;
          /** Served from the cache, no sidecar call */
          readonly cached: boolean;
      }
    | { readonly kind: 'original'; readonly reason: KeepReason; readonly originalSize: ImageSize | null };

/** The derivative was wanted but could not be made: a caller may prefer a smaller stand-in */
export const isDerivationMiss = (reason: KeepReason): boolean =>
    reason === 'failed' || reason === 'cooldown' || reason === 'deadline' || reason === 'rejected';

export type ImageResizer = (
    data: Buffer,
    options: {
        readonly maxSide: number;
        readonly quality: number;
        readonly timeoutMs: number;
        readonly signal?: AbortSignal;
    }
) => Promise<ImageResizeOutcome>;

export interface DeriveOptions {
    /** The reply's stop signal: cancels queued and running work */
    readonly signal?: AbortSignal;
    /**
     * The batch's deadline: stops waiting. A sidecar call already running
     * still finishes and is cached for the next reply.
     */
    readonly waitSignal?: AbortSignal;
}

export interface ModelImageDeriver {
    readonly config: ModelImageConfig;
    readonly derive: (data: Buffer, options?: DeriveOptions) => Promise<ModelImageOutcome>;
}

export interface ModelImageDeriverOptions {
    readonly config: ModelImageConfig;
    readonly resize: ImageResizer;
    /** Clock of the failure cooldown */
    readonly now?: () => number;
}

/** What the cache keeps: a derivative, or a verdict that is as stable as one */
type CachedResult =
    | {
          readonly kind: 'derived';
          readonly data: Buffer;
          readonly originalSize: ImageSize | null;
          readonly outputSize: ImageSize | null;
      }
    | {
          readonly kind: 'original';
          readonly reason: 'not-smaller' | 'alpha' | 'rejected';
          readonly originalSize: ImageSize | null;
      };

/** Map/key overhead charged per entry, so verdicts are not free */
const ENTRY_OVERHEAD_BYTES = 256;
const CACHE_KEY_VERSION = 'v1';

const keep = (reason: KeepReason, originalSize: ImageSize | null): ModelImageOutcome => ({
    kind: 'original',
    reason,
    originalSize,
});

const outcomeOfCached = (cached: CachedResult, fromCache: boolean): ModelImageOutcome =>
    cached.kind === 'derived'
        ? {
              kind: 'derived',
              data: cached.data,
              mimeType: 'image/jpeg',
              originalSize: cached.originalSize,
              outputSize: cached.outputSize,
              cached: fromCache,
          }
        : keep(cached.reason, cached.originalSize);

const sizeOf = (width: number | null, height: number | null): ImageSize | null =>
    width !== null && height !== null ? { width, height } : null;

/** Resolve with the work, or with `deadline` once the caller stops waiting */
const waitWithin = (
    work: Promise<ModelImageOutcome>,
    waitSignal: AbortSignal | undefined,
    originalSize: ImageSize | null
): Promise<ModelImageOutcome> => {
    if (waitSignal === undefined) return work;
    if (waitSignal.aborted) return Promise.resolve(keep('deadline', originalSize));
    return new Promise((resolve) => {
        const onAbort = (): void => resolve(keep('deadline', originalSize));
        waitSignal.addEventListener('abort', onAbort, { once: true });
        void work.then((outcome) => {
            waitSignal.removeEventListener('abort', onAbort);
            resolve(outcome);
        });
    });
};

export const createModelImageDeriver = (options: ModelImageDeriverOptions): ModelImageDeriver => {
    const { config, resize } = options;
    const now = options.now ?? Date.now;
    const cache = createByteLru<CachedResult>(
        config.cacheBytes,
        (entry) => ENTRY_OVERHEAD_BYTES + (entry.kind === 'derived' ? entry.data.length : 0)
    );
    const permits = createPermitPool(config.concurrency);
    const running = new Map<string, Promise<ModelImageOutcome>>();
    let cooldownUntil = 0;

    const inCooldown = (): boolean => now() < cooldownUntil;

    const startCooldown = (reason: string): void => {
        if (!inCooldown()) {
            console.warn(
                `[model-image] resize ${reason}; models get original images for ${Math.round(config.cooldownMs / 1000)}s`
            );
        }
        cooldownUntil = now() + config.cooldownMs;
    };

    const remember = (key: string, result: CachedResult): ModelImageOutcome => {
        cache.set(key, result);
        return outcomeOfCached(result, false);
    };

    /** The sidecar half: runs under a permit, shared by every caller of the same key */
    const produce = async (
        key: string,
        data: Buffer,
        plan: Extract<ModelImagePlan, { readonly action: 'resize' }>,
        deriveOptions: DeriveOptions
    ): Promise<ModelImageOutcome> => {
        const { signal } = deriveOptions;
        if (inCooldown()) return keep('cooldown', plan.size);
        const queueSignal =
            deriveOptions.waitSignal === undefined
                ? signal
                : signal === undefined
                  ? deriveOptions.waitSignal
                  : AbortSignal.any([signal, deriveOptions.waitSignal]);
        const release = await permits.acquire(queueSignal);
        if (release === null) return keep(signal?.aborted === true ? 'aborted' : 'deadline', plan.size);
        try {
            // A failure while this one queued puts it off too
            if (inCooldown()) return keep('cooldown', plan.size);
            if (plan.scanAlpha && (await pngHasTransparentPixels(data))) {
                return remember(key, { kind: 'original', reason: 'alpha', originalSize: plan.size });
            }
            const resized = await resize(data, {
                maxSide: plan.maxSide,
                quality: plan.quality,
                timeoutMs: config.timeoutMs,
                ...(signal === undefined ? {} : { signal }),
            });
            if (!resized.ok) {
                if (resized.reason === 'rejected') {
                    return remember(key, { kind: 'original', reason: 'rejected', originalSize: plan.size });
                }
                if (resized.reason === 'aborted' || signal?.aborted === true) return keep('aborted', plan.size);
                startCooldown(resized.reason);
                return keep('failed', plan.size);
            }
            const originalSize = sizeOf(resized.sourceWidth, resized.sourceHeight) ?? plan.size;
            if (resized.data.length >= data.length) {
                return remember(key, { kind: 'original', reason: 'not-smaller', originalSize });
            }
            return remember(key, {
                kind: 'derived',
                data: resized.data,
                originalSize,
                outputSize: sizeOf(resized.outputWidth, resized.outputHeight) ?? readImageSizeOfBytes(resized.data),
            });
        } finally {
            release();
        }
    };

    const deriveUnguarded = async (data: Buffer, deriveOptions: DeriveOptions): Promise<ModelImageOutcome> => {
        if (!config.enabled) return keep('disabled', null);
        const plan = planModelImage(data, config);
        if (plan.action === 'keep') return keep(plan.reason, plan.size);
        if (deriveOptions.signal?.aborted === true) return keep('aborted', plan.size);

        const digest = createHash('sha256').update(data).digest('hex');
        const key = `${CACHE_KEY_VERSION}:${digest}:${plan.maxSide}:${plan.quality}`;
        const cached = cache.get(key);
        if (cached !== undefined) return outcomeOfCached(cached, true);

        let work = running.get(key);
        if (work === undefined) {
            work = produce(key, data, plan, deriveOptions).catch((error: unknown) => {
                console.warn(
                    `[model-image] derivative failed: ${error instanceof Error ? error.message : String(error)}`
                );
                return keep('failed', plan.size);
            });
            const started = work;
            running.set(key, started);
            void started.finally(() => {
                if (running.get(key) === started) running.delete(key);
            });
        }
        return waitWithin(work, deriveOptions.waitSignal, plan.size);
    };

    // Never throws: a picture that cannot be judged simply stays as it is
    const derive = async (data: Buffer, deriveOptions: DeriveOptions = {}): Promise<ModelImageOutcome> => {
        try {
            return await deriveUnguarded(data, deriveOptions);
        } catch (error) {
            console.warn(`[model-image] derive failed: ${error instanceof Error ? error.message : String(error)}`);
            return keep('failed', null);
        }
    };

    return { config, derive };
};
