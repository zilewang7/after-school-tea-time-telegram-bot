/**
 * Settings of the model-facing image derivatives (design 2026-1213-0215).
 *
 * Every image a model sees may be a bounded JPEG derivative made by the
 * tgs-converter sidecar; the originals stay for send_image, crop_image and
 * generate_image. The new `MODEL_IMAGE_*` names win; the `GEMINI_HUB_IMAGE_*`
 * names of the Hub-only compression this replaces are read as fallbacks so an
 * existing `.env` keeps its meaning. Values are clamped to what the sidecar
 * accepts instead of being sent as-is and answered with a 400.
 */

import { parseEnvFlag } from './env-flag.js';

export interface ModelImageConfig {
    /** Off = every channel hands the model the original bytes */
    readonly enabled: boolean;
    /** Side of the pixel budget: an image is bounded to maxSide² pixels, not only its long side */
    readonly maxSide: number;
    /** JPEG quality of the derivative */
    readonly quality: number;
    /** Images at or below this size (and within the pixel budget) stay as they are */
    readonly minBytes: number;
    /** Byte budget of the in-process derivative cache; 0 = no cache */
    readonly cacheBytes: number;
    /** One sidecar call's timeout */
    readonly timeoutMs: number;
    /** One batch (a context, a tool result, an interjection) waits this long at most */
    readonly passDeadlineMs: number;
    /** Sidecar calls this module may have in flight at once */
    readonly concurrency: number;
    /** After a sidecar failure, calls are skipped for this long */
    readonly cooldownMs: number;
}

/** What tgs-converter's `/resize-image` accepts */
export const SIDECAR_MIN_SIDE = 256;
export const SIDECAR_MAX_SIDE = 2048;
export const SIDECAR_MIN_QUALITY = 50;
export const SIDECAR_MAX_QUALITY = 95;

export const MODEL_IMAGE_DEFAULTS: ModelImageConfig = {
    enabled: true,
    // Pixel budget 1280²: a square picture keeps what the old Hub compression allowed, wide ones a bit more, tall screenshots stay legible
    maxSide: 1280,
    quality: 80,
    minBytes: 250_000,
    cacheBytes: 64 * 1024 * 1024,
    timeoutMs: 8_000,
    passDeadlineMs: 6_000,
    // The sidecar has 3 expensive permits; one stays free for stickers, video and crops
    concurrency: 2,
    cooldownMs: 15_000,
};

const MAX_CACHE_MB = 512;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;

type Env = Readonly<Record<string, string | undefined>>;

/** The first name that holds a non-blank value */
const rawOf = (env: Env, names: readonly string[]): string | undefined => {
    for (const name of names) {
        const value = env[name]?.trim();
        if (value !== undefined && value !== '') return value;
    }
    return undefined;
};

const clamp = (value: number, minimum: number, maximum: number): number =>
    Math.min(maximum, Math.max(minimum, value));

/** An integer clamped into range; anything that is not an integer keeps the default */
const integerOf = (
    env: Env,
    names: readonly string[],
    fallback: number,
    minimum: number,
    maximum: number
): number => {
    const raw = rawOf(env, names);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) ? clamp(parsed, minimum, maximum) : fallback;
};

/** The new switch wins over the legacy Hub one; the first non-blank value decides */
const enabledOf = (env: Env): boolean =>
    parseEnvFlag(rawOf(env, ['MODEL_IMAGE_DERIVATIVES', 'GEMINI_HUB_COMPRESS_IMAGES']), MODEL_IMAGE_DEFAULTS.enabled);

export const readModelImageConfig = (env: Env = process.env): ModelImageConfig => ({
    ...MODEL_IMAGE_DEFAULTS,
    enabled: enabledOf(env),
    maxSide: integerOf(
        env,
        ['MODEL_IMAGE_MAX_SIDE', 'GEMINI_HUB_IMAGE_MAX_SIDE'],
        MODEL_IMAGE_DEFAULTS.maxSide,
        SIDECAR_MIN_SIDE,
        SIDECAR_MAX_SIDE
    ),
    quality: integerOf(
        env,
        ['MODEL_IMAGE_QUALITY', 'GEMINI_HUB_IMAGE_QUALITY'],
        MODEL_IMAGE_DEFAULTS.quality,
        SIDECAR_MIN_QUALITY,
        SIDECAR_MAX_QUALITY
    ),
    minBytes: integerOf(
        env,
        ['MODEL_IMAGE_MIN_BYTES', 'GEMINI_HUB_IMAGE_COMPRESS_MIN_BYTES'],
        MODEL_IMAGE_DEFAULTS.minBytes,
        0,
        Number.MAX_SAFE_INTEGER
    ),
    cacheBytes:
        integerOf(
            env,
            ['MODEL_IMAGE_CACHE_MB'],
            MODEL_IMAGE_DEFAULTS.cacheBytes / 1024 / 1024,
            0,
            MAX_CACHE_MB
        ) *
        1024 *
        1024,
    timeoutMs: integerOf(
        env,
        ['MODEL_IMAGE_TIMEOUT_MS'],
        MODEL_IMAGE_DEFAULTS.timeoutMs,
        MIN_TIMEOUT_MS,
        MAX_TIMEOUT_MS
    ),
});
