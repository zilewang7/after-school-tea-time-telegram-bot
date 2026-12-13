/**
 * Whether one picture gets a model-facing derivative and with which sidecar
 * parameters. Pure: header reads only, nothing is decoded or sent anywhere.
 *
 * The bound is a pixel budget (maxSide²), not only the long side: a 1080×8000
 * scrolling screenshot bounded by its long side alone would end up 276 pixels
 * wide and unreadable. The sidecar takes a long-side bound of at most 2048, so
 * the budget is turned into that number from the real dimensions; when the cap
 * would crush the short side, the original is kept instead.
 */
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import { SIDECAR_MAX_SIDE, SIDECAR_MIN_SIDE, type ModelImageConfig } from '../../config/model-media.js';
import { readImageSizeOfBytes, type ImageSize } from '../../shared/image-size.js';
import { alphaVerdictOf } from './image-alpha.js';

/** A short side the sidecar's 2048 cap may shrink to without hurting text */
export const LEGIBLE_SHORT_SIDE = 768;
/** Anthropic refuses an image whose side exceeds this */
const PLATFORM_MAX_SIDE = 8000;
/** An extreme-aspect original above this is capped anyway: it would not be accepted raw */
export const KEEP_ORIGINAL_MAX_BYTES = 5 * 1024 * 1024;

/** Why a picture keeps its original bytes before the sidecar is asked */
export type PlanKeepReason = 'small' | 'unsupported' | 'animated' | 'alpha' | 'extreme-aspect';

export type ModelImagePlan =
    | { readonly action: 'keep'; readonly reason: PlanKeepReason; readonly size: ImageSize | null }
    | {
          readonly action: 'resize';
          /** Long-side bound sent to the sidecar */
          readonly maxSide: number;
          readonly quality: number;
          readonly size: ImageSize | null;
          /** The header says alpha channel; the pixels must say whether it is used */
          readonly scanAlpha: boolean;
      };

type PlanConfig = Pick<ModelImageConfig, 'maxSide' | 'quality' | 'minBytes'>;

const clampSide = (side: number): number => Math.min(SIDECAR_MAX_SIDE, Math.max(SIDECAR_MIN_SIDE, side));

/**
 * The long side that keeps the picture within the pixel budget, or null when
 * the sidecar cannot reach it without crushing the short side.
 */
export const maxSideForBudget = (
    size: ImageSize,
    budgetSide: number,
    byteLength: number
): number | null => {
    const longSide = Math.max(size.width, size.height);
    const shortSide = Math.min(size.width, size.height);
    const pixels = size.width * size.height;
    const budget = budgetSide * budgetSide;
    const scale = pixels > budget ? Math.sqrt(budget / pixels) : 1;
    // Floor keeps the result within the budget; the epsilon absorbs sqrt rounding (5000×0.3072)
    const targetLong = Math.floor(longSide * scale + 1e-6);
    if (targetLong <= SIDECAR_MAX_SIDE) return clampSide(targetLong);

    const cappedShort = Math.floor((shortSide * SIDECAR_MAX_SIDE) / longSide);
    const budgetShort = Math.floor(shortSide * scale);
    if (cappedShort >= Math.min(LEGIBLE_SHORT_SIDE, budgetShort)) return SIDECAR_MAX_SIDE;
    // Keeping the original is only possible when a platform still takes it
    if (byteLength <= KEEP_ORIGINAL_MAX_BYTES && longSide <= PLATFORM_MAX_SIDE) return null;
    return SIDECAR_MAX_SIDE;
};

export const planModelImage = (data: Buffer, config: PlanConfig): ModelImagePlan => {
    const mimeType = sniffMediaMime(data);
    if (mimeType === null) return { action: 'keep', reason: 'unsupported', size: null };
    const size = readImageSizeOfBytes(data);
    if (mimeType === 'image/gif') return { action: 'keep', reason: 'animated', size };

    const withinBudget = size === null || size.width * size.height <= config.maxSide * config.maxSide;
    const longSide = size === null ? 0 : Math.max(size.width, size.height);
    if (data.length <= config.minBytes && withinBudget && longSide <= PLATFORM_MAX_SIDE) {
        return { action: 'keep', reason: 'small', size };
    }

    const alpha = alphaVerdictOf(data, mimeType);
    if (alpha === 'present') return { action: 'keep', reason: 'alpha', size };

    // An unreadable header still gets the plain long-side bound
    const maxSide = size === null ? config.maxSide : maxSideForBudget(size, config.maxSide, data.length);
    if (maxSide === null) return { action: 'keep', reason: 'extreme-aspect', size };
    return { action: 'resize', maxSide, quality: config.quality, size, scanAlpha: alpha === 'maybe' };
};
