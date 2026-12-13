/**
 * What fetch_image shows the model for one read picture (audit P1-9, design
 * 2026-1213-0215). A wallpaper search can return six 3–8MB originals; handed
 * over raw they are resent on every round and can 400 the reply. The model
 * gets the bounded derivative instead, made once here so every round replays
 * the same bytes, and the reply's media state keeps the original for
 * send_image / generate_image / crop_image.
 *
 * When the derivative cannot be made and the original is large, a smaller
 * stand-in (the search thumbnail, the archive's thumbnail) is shown rather
 * than the original. The text names the original size: crop_image's pixel
 * unit counts original pixels (after EXIF rotation), not the shown ones.
 */
import type { SniffedMediaMime } from '../../ai/image-generation/image-mime.js';
import { isDerivationMiss, type ModelImageDeriver } from '../../services/model-image/model-image-deriver.js';
import { deriveModelImages } from '../../services/model-image/model-image-service.js';
import { readImageSizeOfBytes, type ImageSize } from '../../shared/image-size.js';
import { isShrunk, sizeText } from './tool-result-model-images.js';

/** An original above this is not handed to the model raw when a stand-in exists */
export const MAX_RAW_MODEL_IMAGE_BYTES = 2 * 1024 * 1024;

/** The line a result adds once whenever a shown picture is smaller than its original */
export const MODEL_VIEW_HINT =
    '你看到的是缩小版：send_image、generate_image 用的是原图；crop_image 用 unit="px" 时按原图像素给坐标（或用 norm1000）。';

export interface ModelViewStill {
    readonly data: Buffer;
    readonly mimeType: SniffedMediaMime;
}

export interface FetchModelView {
    readonly data: Buffer;
    readonly mimeType: SniffedMediaMime;
    /**
     * What the model is shown instead of the original; null = the original
     * itself. The original's size is not repeated here: the result's size
     * field carries it (`originalSize`).
     */
    readonly note: string | null;
    /** The shown picture is smaller than the original */
    readonly scaled: boolean;
    /** The original's size, when known (after EXIF rotation when the sidecar measured it) */
    readonly originalSize: ImageSize | null;
}

export interface ModelViewInput {
    readonly still: ModelViewStill;
    readonly signal: AbortSignal;
    readonly label: string;
    /** A smaller stand-in for when the derivative cannot be made */
    readonly loadFallback?: () => Promise<ModelViewStill | null>;
    /** Absent = the process-wide deriver */
    readonly deriver?: ModelImageDeriver;
}

const loadFallbackSafely = async (input: ModelViewInput): Promise<ModelViewStill | null> => {
    if (input.loadFallback === undefined || input.signal.aborted) return null;
    try {
        return await input.loadFallback();
    } catch {
        return null;
    }
};

export const modelViewOfStill = async (input: ModelViewInput): Promise<FetchModelView> => {
    const { still } = input;
    const [outcome] = await deriveModelImages([still.data], {
        label: input.label,
        signal: input.signal,
        ...(input.deriver === undefined ? {} : { deriver: input.deriver }),
    });
    const original: FetchModelView = {
        data: still.data,
        mimeType: still.mimeType,
        note: null,
        scaled: false,
        originalSize: outcome?.originalSize ?? readImageSizeOfBytes(still.data),
    };
    if (outcome === undefined) return original;

    if (outcome.kind === 'derived') {
        const scaled = isShrunk(outcome.originalSize, outcome.outputSize);
        return {
            data: outcome.data,
            mimeType: outcome.mimeType,
            note:
                scaled && outcome.outputSize !== null
                    ? `给你看的是缩小到 ${sizeText(outcome.outputSize)} 的版本`
                    : null,
            scaled,
            originalSize: outcome.originalSize,
        };
    }

    if (!isDerivationMiss(outcome.reason) || still.data.length <= MAX_RAW_MODEL_IMAGE_BYTES) return original;
    const fallback = await loadFallbackSafely(input);
    if (fallback === null || fallback.data.length >= still.data.length) return original;
    const fallbackSize = readImageSizeOfBytes(fallback.data);
    return {
        data: fallback.data,
        mimeType: fallback.mimeType,
        note: `缩放服务暂时不可用，给你看的是缩略图${fallbackSize === null ? '' : ` ${sizeText(fallbackSize)}`}`,
        scaled: true,
        originalSize: original.originalSize,
    };
};
