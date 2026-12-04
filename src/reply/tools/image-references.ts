/**
 * generate_image references: `#N` (plus an optional 1-based image index) →
 * the bytes of that image, numbered exactly as the context showed it.
 *
 * A message's pictures are the ones its turn carried: its own attachments
 * first, then the media of its link previews. buildContext records that list
 * (`ContextIndexEntry.images`); the database loader is only the fallback for
 * pictures the turn did not carry — a bot reply whose bytes the daily cleanup
 * dropped but whose versions still keep them.
 *
 * Anything that cannot be used comes back as one error naming each problem,
 * followed by the context numbers that do carry images, so the model can fix
 * its call without guessing.
 */
import type { ImageModelChoice, ImageReference } from '../../ai/image-generation/generate-image.js';
import { sniffImageMime, type SniffedImageMime } from '../../ai/image-generation/image-mime.js';
import { inlineImageBytes } from '../context-images.js';
import type { ContextIndex, ContextIndexEntry } from '../context-index.js';
import type { MessageImage } from '../commands/reference-images.js';
import type { ImageReferenceArg } from './image-tool-args.js';
import type { AnimationFrameLoader } from './animation-frame.js';

/** Reference images one request may carry */
export const MAX_REFERENCE_IMAGES = 6;
/** Inline request data limit per image */
export const MAX_REFERENCE_IMAGE_BYTES = 7 * 1024 * 1024;
/** Combined reference image byte budget for Gemini */
export const MAX_TOTAL_REFERENCE_BYTES = 16 * 1024 * 1024;
/** Conservative combined reference byte budget for GPT multipart uploads */
export const GPT_MAX_TOTAL_REFERENCE_BYTES = 12 * 1024 * 1024;
/** GPT references larger than 1.5 MiB are downscaled via tgs-converter when available */
export const GPT_REFERENCE_AUTO_RESIZE_THRESHOLD_BYTES = Math.round(1.5 * 1024 * 1024);

export const maxTotalReferenceBytesOf = (model: ImageModelChoice): number =>
    model === 'gpt' ? GPT_MAX_TOTAL_REFERENCE_BYTES : MAX_TOTAL_REFERENCE_BYTES;

export interface ReferenceImage {
    readonly data: Buffer;
    readonly mimeType: SniffedImageMime;
}

export type ImageReferenceResizer = (
    data: Buffer,
    signal?: AbortSignal
) => Promise<{ readonly data: Buffer; readonly mimeType: SniffedImageMime } | null>;

export type ValidatedReferenceImage =
    | { readonly ok: true; readonly image: ReferenceImage }
    | { readonly ok: false; readonly problem: string };

/**
 * Unified single-reference validator shared by context `references` and
 * `web_references` (`image_id`, `search_id`, `sticker`): enforces valid
 * PNG/JPEG/WebP magic bytes and the 7MB per-image ceiling.
 */
export const validateReferenceImageBytes = (
    data: Buffer,
    label: string,
    options?: { readonly unsupportedMessage?: string }
): ValidatedReferenceImage => {
    const mimeType = sniffImageMime(data);
    if (mimeType === null) {
        return {
            ok: false,
            problem: options?.unsupportedMessage ?? `${label}格式不支持（只支持 PNG、JPEG、WebP）`,
        };
    }
    if (data.length > MAX_REFERENCE_IMAGE_BYTES) {
        return { ok: false, problem: `${label}超过 7MB` };
    }
    return { ok: true, image: { data, mimeType } };
};

export type TotalReferenceBudgetCheck =
    | { readonly ok: true; readonly totalBytes: number }
    | { readonly ok: false; readonly totalBytes: number; readonly limitBytes: number; readonly error: string };

export const checkTotalReferenceBytes = (
    references: readonly ImageReference[],
    model: ImageModelChoice
): TotalReferenceBudgetCheck => {
    const totalBytes = references.reduce((sum, ref) => sum + ref.data.length, 0);
    const limitBytes = maxTotalReferenceBytesOf(model);
    if (totalBytes <= limitBytes) {
        return { ok: true, totalBytes };
    }
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(limitBytes / (1024 * 1024));
    return {
        ok: false,
        totalBytes,
        limitBytes,
        error: `参考图总大小 ${totalMb}MB 超过了上限（${limitMb}MB）。请减少参考图数量后再试。`,
    };
};

/**
 * Downscale large (>1.5MB) reference images for GPT multipart uploads before
 * total-budget check and upload. Always falls back gracefully to the original
 * buffer if the sidecar is unconfigured, slow, unreachable, or returns a
 * non-smaller / invalid image.
 */
export const optimizeReferencesForModel = async (
    references: readonly ImageReference[],
    model: ImageModelChoice,
    resizeImage: ImageReferenceResizer,
    signal: AbortSignal
): Promise<readonly ImageReference[]> => {
    if (model !== 'gpt' || references.length === 0) return references;
    const optimized: ImageReference[] = [];
    for (const [index, reference] of references.entries()) {
        if (reference.data.length <= GPT_REFERENCE_AUTO_RESIZE_THRESHOLD_BYTES) {
            optimized.push(reference);
            continue;
        }
        const originalKB = Math.round(reference.data.length / 1024);
        try {
            const resized = await resizeImage(reference.data, signal);
            const resizedMime =
                resized !== null && resized.data.length > 0 ? sniffImageMime(resized.data) : null;
            if (resized !== null && resizedMime !== null && resized.data.length < reference.data.length) {
                const resizedKB = Math.round(resized.data.length / 1024);
                console.log(
                    `[generate_image] downscaled gpt ref[${index}]: ${originalKB}KB -> ${resizedKB}KB (${resizedMime})`
                );
                optimized.push({ data: resized.data, mimeType: resizedMime });
                continue;
            }
            console.log(
                `[generate_image] gpt ref[${index}] (${originalKB}KB) kept original (auto-resize skipped or unavailable)`
            );
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            console.warn(
                `[generate_image] gpt ref[${index}] (${originalKB}KB) auto-resize error, falling back to original: ${detail}`
            );
        }
        optimized.push(reference);
    }
    return optimized;
};

/** Images of one message as the context shows them (album members included) */
export type MessageImageLoader = (chatId: number, messageId: number) => Promise<readonly MessageImage[]>;

export interface ReferenceSource {
    readonly chatId: number;
    readonly contextIndex: ContextIndex;
    readonly loadMessageImages: MessageImageLoader;
    /** First frame of an animated message, when it carries no picture of its own */
    readonly loadAnimationFrame?: AnimationFrameLoader;
}

export type ResolvedReferences =
    | { readonly ok: true; readonly images: readonly ReferenceImage[] }
    | { readonly ok: false; readonly error: string };

/**
 * One picture of a message: inline bytes, or a cloud-stored original (>20MB)
 * that no request can carry.
 */
export type LoadedContextImage =
    | { readonly kind: 'bytes'; readonly data: Buffer }
    | { readonly kind: 'cloud' };

/**
 * The pictures of one message, in context order. Reads the turn's own list and
 * falls back to the database only when the turn carried none.
 */
export const loadContextImages = async (
    chatId: number,
    entry: ContextIndexEntry,
    loadMessageImages: MessageImageLoader,
    loadAnimationFrame?: AnimationFrameLoader
): Promise<readonly LoadedContextImage[]> => {
    if (entry.images.length > 0) {
        return entry.images.map((image): LoadedContextImage => {
            const data = inlineImageBytes(image);
            return data === null ? { kind: 'cloud' } : { kind: 'bytes', data };
        });
    }

    const stored = await loadMessageImages(chatId, entry.messageId);
    if (stored.length > 0) {
        return stored.map((image) => ({ kind: 'bytes', data: Buffer.from(image.data, 'base64') }));
    }

    // An animation carries a video part, not a picture: its first frame is the
    // still that stands in for it.
    if (loadAnimationFrame === undefined) return [];
    const frame = await loadAnimationFrame(chatId, entry.messageId);
    return frame === null ? [] : [frame];
};

type CheckedImage =
    | { readonly ok: true; readonly image: ReferenceImage }
    | { readonly ok: false; readonly problem: string };

interface ImagePick {
    /** `#N` and the image's position: the same pick twice is sent once */
    readonly key: string;
    readonly checked: CheckedImage;
}

/** `#3 的图` for a single image, `#3 的第 2 张图` inside an album */
const imageLabel = (contextNumber: number, imageNumber: number, imageCount: number): string =>
    imageCount > 1 ? `#${contextNumber} 的第 ${imageNumber} 张图` : `#${contextNumber} 的图`;

const checkImage = (loaded: LoadedContextImage, label: string): CheckedImage => {
    if (loaded.kind === 'cloud') {
        return { ok: false, problem: `${label}存在云端（超过 20MB），没法当参考` };
    }
    return validateReferenceImageBytes(loaded.data, label);
};

/** The images one reference points at, each checked */
const pickImages = (reference: ImageReferenceArg, loaded: readonly LoadedContextImage[]): ImagePick[] => {
    const imageNumbers =
        reference.image === undefined ? loaded.map((_, index) => index + 1) : [reference.image];

    return imageNumbers.map((imageNumber) => {
        const image = loaded[imageNumber - 1];
        return {
            key: `${reference.message}:${imageNumber}`,
            checked: image
                ? checkImage(image, imageLabel(reference.message, imageNumber, loaded.length))
                : {
                    ok: false,
                    problem: `#${reference.message} 只有 ${loaded.length} 张图，没有第 ${imageNumber} 张`,
                },
        };
    });
};

/** The context numbers that carry images, with how many each */
const describeImagesInContext = (contextIndex: ContextIndex): string => {
    const withImages = [...contextIndex.values()]
        .filter((entry) => entry.imageCount > 0)
        .sort((first, second) => first.number - second.number)
        .map((entry) => `#${entry.number}（${entry.imageCount} 张）`);
    return withImages.length > 0
        ? `当前上下文里带图的消息：${withImages.join('、')}`
        : '当前上下文里没有带图的消息';
};

export const resolveImageReferences = async (
    references: readonly ImageReferenceArg[],
    source: ReferenceSource
): Promise<ResolvedReferences> => {
    // One load per message, however many references point into it
    const imagesByNumber = new Map<number, readonly LoadedContextImage[]>();
    const loadImages = async (entry: ContextIndexEntry): Promise<readonly LoadedContextImage[]> => {
        const cached = imagesByNumber.get(entry.number);
        if (cached) return cached;
        const loaded = await loadContextImages(
            source.chatId,
            entry,
            source.loadMessageImages,
            source.loadAnimationFrame
        );
        imagesByNumber.set(entry.number, loaded);
        return loaded;
    };

    const pickedKeys = new Set<string>();
    const images: ReferenceImage[] = [];
    const problems: string[] = [];

    for (const reference of references) {
        const entry = source.contextIndex.get(reference.message);
        if (!entry) {
            problems.push(`#${reference.message} 不在当前上下文里`);
            continue;
        }

        const loaded = await loadImages(entry);
        if (loaded.length === 0) {
            problems.push(`#${reference.message} 这条消息没有可用的图片`);
            continue;
        }

        for (const pick of pickImages(reference, loaded)) {
            if (pickedKeys.has(pick.key)) continue;
            pickedKeys.add(pick.key);
            if (pick.checked.ok) {
                images.push(pick.checked.image);
            } else {
                problems.push(pick.checked.problem);
            }
        }
    }

    if (images.length > MAX_REFERENCE_IMAGES) {
        problems.push(`参考图最多 ${MAX_REFERENCE_IMAGES} 张，这次选了 ${images.length} 张；可以用 image 只选其中几张`);
    }

    if (problems.length > 0) {
        return {
            ok: false,
            error: [...new Set(problems), describeImagesInContext(source.contextIndex)].join('\n'),
        };
    }
    return { ok: true, images };
};
