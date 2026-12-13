/**
 * Anthropic's per-image limits, enforced on an AI SDK request before it is
 * sent (audit P2-18).
 *
 * The model-facing derivatives keep most pictures well inside them, but not
 * all: an `alpha` or `extreme-aspect` original, a derivation that missed its
 * deadline or failed, the switch turned off, or a 2048px derivative in a
 * request that carries more than 20 images. Anthropic refuses the whole
 * request then. Only the images that break a limit are replaced: by a smaller
 * JPEG, or by a text line when no smaller copy can be made. A replacement is
 * remembered for the whole reply, so every round sends the same bytes and the
 * prompt cache keeps hitting.
 *
 * The limits are the conservative ends of what the providers document: no
 * side above 8000px; base64 at most 5MB (the Claude API takes 10MB, Bedrock
 * 5MB, and a relay may sit in front of either); with more than 20 images, no
 * side above 2000px (the documented many-image limit is announced in the
 * error; staying at or below 2000px is safe).
 */
import type { ModelMessage } from 'ai';
import { readImageSizeOfBytes } from '../../../shared/image-size.js';
import { errorTextOf, httpStatusOfError } from '../thinking-effort-wire.js';

export const IMAGE_MAX_SIDE = 8000;
export const IMAGE_MAX_BASE64_LENGTH = 5 * 1024 * 1024;
/** More images than this in one request lower the per-image side */
export const MANY_IMAGE_THRESHOLD = 20;
export const MANY_IMAGE_MAX_SIDE = 2000;
/** Lowest side an image-size 400 may push the cap to */
const MIN_REJECTED_SIDE = 256;

/** The line that stands where an image that could not be shrunk was */
export const OVERSIZED_IMAGE_PLACEHOLDER = '[image omitted: too large for this model]';

/** Enough base64 for the header reader (256KB of bytes), a multiple of 4 */
const HEADER_BASE64_CHARS = 4 * Math.ceil((256 * 1024) / 3);

/**
 * A 400 that blames an image's size: "image dimensions exceed max allowed
 * size …", "… for many-image requests: 2000 pixels", "image exceeds 5 MB
 * maximum", `image_dimensions_too_large`.
 */
const IMAGE_SIZE_REJECTION =
    /many-image|image_dimensions_too_large|image dimensions? exceed|dimensions? exceeds? (?:the )?max(?:imum)? allowed|image exceeds \d+(?:\.\d+)? ?MB|image (?:is )?too large/i;

/** The pixel limit an image-size 400 names, e.g. "… requests: 2000 pixels" */
const REJECTED_SIDE = /(\d{3,5})\s*(?:px|pixels)\b/i;

export interface ImageLimits {
    readonly maxSide: number;
    readonly maxBase64Length: number;
}

/** A JPEG of `data` whose long side is at most `maxSide`, or null when none can be made */
export type ImageShrinker = (data: Buffer, maxSide: number, signal?: AbortSignal) => Promise<Buffer | null>;

type ImageReplacement =
    | { readonly kind: 'fits' }
    | { readonly kind: 'shrunk'; readonly data: string }
    | { readonly kind: 'omitted' };

/** One reply's image cap; lives as long as the reply so the rounds agree byte for byte */
export interface ImageCapState {
    /** The side an image-size 400 lowered the cap to; null until one arrives */
    rejectedMaxSide: number | null;
    /** Per limits key, what each original base64 became */
    readonly replacements: Map<string, Map<string, ImageReplacement>>;
}

export const createImageCapState = (): ImageCapState => ({ rejectedMaxSide: null, replacements: new Map() });

export interface CapRequestImagesOptions {
    readonly shrink: ImageShrinker;
    readonly signal?: AbortSignal;
    /** e.g. `[anthropic]` */
    readonly logPrefix: string;
}

export interface CappedRequest {
    readonly messages: ModelMessage[];
    /** Images the request carries, every kind counted (the many-image threshold) */
    readonly imageCount: number;
    /** Images replaced by a smaller copy or a placeholder */
    readonly replacedCount: number;
    readonly limits: ImageLimits;
}

const isBase64String = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && !/^(?:https?:|data:)/i.test(value);

const hasImageMediaType = (value: object): boolean =>
    'mediaType' in value && typeof value.mediaType === 'string' && value.mediaType.startsWith('image/');

/** Every image block of a request, in order: the one helper both the counter and the collector walk */
const forEachImage = (
    messages: readonly ModelMessage[],
    visit: (base64: string | null) => void
): void => {
    for (const message of messages) {
        if (message.role === 'user' && typeof message.content !== 'string') {
            for (const part of message.content) {
                if (part.type === 'image') visit(isBase64String(part.image) ? part.image : null);
                else if (hasImageMediaType(part)) visit(null);
            }
        } else if (message.role === 'tool') {
            for (const part of message.content) {
                if (part.type !== 'tool-result' || part.output.type !== 'content') continue;
                for (const item of part.output.value) {
                    if (item.type === 'image-data') visit(isBase64String(item.data) ? item.data : null);
                    else if (item.type.startsWith('image') || hasImageMediaType(item)) visit(null);
                }
            }
        }
    }
};

export const countRequestImages = (messages: readonly ModelMessage[]): number => {
    let count = 0;
    forEachImage(messages, () => {
        count += 1;
    });
    return count;
};

export const imageLimitsFor = (state: ImageCapState, imageCount: number): ImageLimits => ({
    maxSide: Math.min(
        imageCount > MANY_IMAGE_THRESHOLD ? MANY_IMAGE_MAX_SIDE : IMAGE_MAX_SIDE,
        state.rejectedMaxSide ?? IMAGE_MAX_SIDE
    ),
    maxBase64Length: IMAGE_MAX_BASE64_LENGTH,
});

const limitsKeyOf = (limits: ImageLimits): string => `${limits.maxSide}:${limits.maxBase64Length}`;

/** Within the limits; an image whose header cannot be read is judged by its length alone */
const fitsLimits = (base64: string, limits: ImageLimits): boolean => {
    if (base64.length > limits.maxBase64Length) return false;
    const size = readImageSizeOfBytes(Buffer.from(base64.slice(0, HEADER_BASE64_CHARS), 'base64'));
    return size === null || Math.max(size.width, size.height) <= limits.maxSide;
};

const replacementOf = async (
    base64: string,
    limits: ImageLimits,
    options: CapRequestImagesOptions
): Promise<ImageReplacement> => {
    if (fitsLimits(base64, limits)) return { kind: 'fits' };
    const shrunk = await options.shrink(Buffer.from(base64, 'base64'), limits.maxSide, options.signal);
    if (shrunk === null) return { kind: 'omitted' };
    const data = shrunk.toString('base64');
    return fitsLimits(data, limits) ? { kind: 'shrunk', data } : { kind: 'omitted' };
};

/** The replacements of this request's images under `limits`, made once per reply */
const resolveReplacements = async (
    messages: readonly ModelMessage[],
    limits: ImageLimits,
    state: ImageCapState,
    options: CapRequestImagesOptions
): Promise<{ readonly known: ReadonlyMap<string, ImageReplacement>; readonly fresh: number }> => {
    const key = limitsKeyOf(limits);
    const known = state.replacements.get(key) ?? new Map<string, ImageReplacement>();
    state.replacements.set(key, known);
    const pending = new Set<string>();
    forEachImage(messages, (base64) => {
        if (base64 !== null && !known.has(base64)) pending.add(base64);
    });
    let fresh = 0;
    // One at a time: the sidecar is shared with stickers, video and the derivatives
    for (const base64 of pending) {
        const replacement = await replacementOf(base64, limits, options);
        known.set(base64, replacement);
        if (replacement.kind !== 'fits') fresh += 1;
    }
    return { known, fresh };
};

const rewriteImages = (
    messages: readonly ModelMessage[],
    known: ReadonlyMap<string, ImageReplacement>
): { readonly messages: ModelMessage[]; readonly replacedCount: number } => {
    let replacedCount = 0;
    const replacementFor = (base64: unknown): ImageReplacement | null => {
        if (!isBase64String(base64)) return null;
        const replacement = known.get(base64);
        if (replacement === undefined || replacement.kind === 'fits') return null;
        replacedCount += 1;
        return replacement;
    };

    const rewritten = messages.map((message): ModelMessage => {
        if (message.role === 'user' && typeof message.content !== 'string') {
            return {
                ...message,
                content: message.content.map((part) => {
                    if (part.type !== 'image') return part;
                    const replacement = replacementFor(part.image);
                    if (replacement === null) return part;
                    return replacement.kind === 'shrunk'
                        ? { ...part, image: replacement.data, mediaType: 'image/jpeg' }
                        : { type: 'text' as const, text: OVERSIZED_IMAGE_PLACEHOLDER };
                }),
            };
        }
        if (message.role === 'tool') {
            return {
                ...message,
                content: message.content.map((part) => {
                    if (part.type !== 'tool-result' || part.output.type !== 'content') return part;
                    return {
                        ...part,
                        output: {
                            ...part.output,
                            value: part.output.value.map((item) => {
                                if (item.type !== 'image-data') return item;
                                const replacement = replacementFor(item.data);
                                if (replacement === null) return item;
                                return replacement.kind === 'shrunk'
                                    ? { ...item, data: replacement.data, mediaType: 'image/jpeg' }
                                    : { type: 'text' as const, text: OVERSIZED_IMAGE_PLACEHOLDER };
                            }),
                        },
                    };
                }),
            };
        }
        return message;
    });
    return { messages: rewritten, replacedCount };
};

/**
 * The request with every image held to the limits that apply to it. Images
 * within them are left as they are; a request without images is returned
 * unchanged.
 */
export const capRequestImages = async (
    messages: readonly ModelMessage[],
    state: ImageCapState,
    options: CapRequestImagesOptions
): Promise<CappedRequest> => {
    const imageCount = countRequestImages(messages);
    const limits = imageLimitsFor(state, imageCount);
    if (imageCount === 0) return { messages: [...messages], imageCount, replacedCount: 0, limits };

    const { known, fresh } = await resolveReplacements(messages, limits, state, options);
    const { messages: capped, replacedCount } = rewriteImages(messages, known);
    if (fresh > 0) {
        console.log(
            `${options.logPrefix} ${fresh} image(s) over the request limits replaced ` +
                `(long side ≤ ${limits.maxSide}px, base64 ≤ ${Math.round(limits.maxBase64Length / 1024 / 1024)}MB, ${imageCount} images)`
        );
    }
    return { messages: capped, imageCount, replacedCount, limits };
};

/** A 400 that blames the size of an image in the request */
export const isImageSizeRejection = (error: unknown): boolean =>
    httpStatusOfError(error) === 400 && IMAGE_SIZE_REJECTION.test(errorTextOf(error));

/**
 * After an image-size 400, lower the reply's side cap once: to the pixel limit
 * the error names, never above the many-image side. True when the cap was
 * lowered; false when the error is something else or the reply already did.
 */
export const lowerImageSideAfter = (state: ImageCapState, error: unknown): boolean => {
    if (state.rejectedMaxSide !== null || !isImageSizeRejection(error)) return false;
    const named = Number(REJECTED_SIDE.exec(errorTextOf(error))?.[1]);
    const side = Number.isInteger(named) && named > 0 ? Math.min(named, MANY_IMAGE_MAX_SIDE) : MANY_IMAGE_MAX_SIDE;
    state.rejectedMaxSide = Math.max(MIN_REJECTED_SIDE, side);
    return true;
};
