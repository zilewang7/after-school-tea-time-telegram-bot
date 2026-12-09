/**
 * OpenAI Images API runner (`/picgpt` and `generate_image`).
 *
 * Kept on the official `openai` SDK because `images.edit` requires multipart
 * uploads via `toFile` with multiple reference images and sniffed MIME types.
 */
import type OpenAI from 'openai';
import { toFile } from 'openai';
import { sniffImageMime, type SniffedImageMime } from '../../image-generation/image-mime.js';
import { normalizeImagesUsage } from '../../usage/normalize-images.js';
import type { UsageSink } from '../../usage/usage-types.js';
import { isJsonObject } from '../../../shared/json-object.js';
import { attemptRequestOptions } from '../attempt-request-options.js';
import type { ImageBackground, ImageOutputOptions, ImageQuality, SendOptions, StreamChunk, UnifiedMessage } from '../../types.js';

/** A reference image of an image-model request: base64 bytes and their MIME type */
interface ReferenceImage {
    readonly data: string;
    readonly mimeType: string;
}

/** The media type and upload name images.edit gets for one reference image */
interface ReferenceUpload {
    readonly extension: string;
    readonly type: SniffedImageMime;
}

/** Defaults kept for /picgpt when caller does not specify timeout or maxRetries */
export const DEFAULT_OPENAI_IMAGE_TIMEOUT_MS = 120_000;
export const DEFAULT_OPENAI_IMAGE_MAX_RETRIES = 10;
export const OPENAI_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
export const OPENAI_MAX_RESULT_IMAGE_BYTES = 20 * 1024 * 1024;

const REFERENCE_MIME_TYPES: readonly SniffedImageMime[] = ['image/png', 'image/jpeg', 'image/webp'];

const REFERENCE_UPLOADS: Readonly<Record<SniffedImageMime, ReferenceUpload>> = {
    'image/png': { extension: 'png', type: 'image/png' },
    'image/jpeg': { extension: 'jpg', type: 'image/jpeg' },
    'image/webp': { extension: 'webp', type: 'image/webp' },
};

const referenceImageOf = (imageData: string, mimeType: string | undefined): ReferenceImage => ({
    data: imageData,
    mimeType: mimeType ?? sniffImageMime(Buffer.from(imageData, 'base64')) ?? 'image/png',
});

const referenceUploadOf = (reference: ReferenceImage): ReferenceUpload => {
    const declared = REFERENCE_MIME_TYPES.find((mime) => mime === reference.mimeType);
    const mimeType = declared ?? sniffImageMime(Buffer.from(reference.data, 'base64')) ?? 'image/png';
    return REFERENCE_UPLOADS[mimeType];
};

const readBoundedResponseBuffer = async (resp: Response, maxBytes: number): Promise<Buffer> => {
    const declared = Number(resp.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`Image download exceeds ${maxBytes} bytes limit`);
    }
    if (resp.body === null) {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > maxBytes) {
            throw new Error(`Image download exceeds ${maxBytes} bytes limit`);
        }
        return buf;
    }
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new Error(`Image download exceeds ${maxBytes} bytes limit`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
};

interface ExtractedImage {
    readonly data: Buffer;
    readonly mimeType: SniffedImageMime;
}

const extractImageBuffer = async (
    response: { data?: Array<{ url?: string | null; b64_json?: string | null }> },
    signal: AbortSignal,
    downloadTimeoutMs: number
): Promise<ExtractedImage> => {
    const item = response.data?.[0];
    if (!item) throw new Error('No image generated');

    if (item.url) {
        console.log('[openai] Downloading image from URL');
        const downloadController = new AbortController();
        const downloadTimer = setTimeout(() => {
            downloadController.abort(new Error('Image download timed out'));
        }, downloadTimeoutMs);
        const downloadDeadline = downloadController.signal;
        const downloadSignal = AbortSignal.any([signal, downloadDeadline]);
        let resp: Response;
        let buf: Buffer;
        try {
            resp = await fetch(item.url, { signal: downloadSignal });
            if (!resp.ok) {
                throw Object.assign(new Error(`Failed to download image: HTTP ${resp.status}`), {
                    status: resp.status,
                });
            }
            buf = await readBoundedResponseBuffer(resp, OPENAI_MAX_RESULT_IMAGE_BYTES);
        } catch (error) {
            if (downloadDeadline.aborted && !signal.aborted) {
                throw Object.assign(new Error('Image download timed out'), { name: 'TimeoutError' });
            }
            throw error;
        } finally {
            clearTimeout(downloadTimer);
        }
        if (buf.length === 0) throw new Error('Downloaded image is empty');
        const mimeType = sniffImageMime(buf);
        if (mimeType === null) throw new Error('Downloaded image is not a valid PNG/JPEG/WebP');
        console.log('[openai] Image buffer:', {
            size: buf.length,
            mimeType,
            magicHex: buf.subarray(0, 8).toString('hex'),
        });
        return { data: buf, mimeType };
    }

    if (item.b64_json) {
        const buf = Buffer.from(item.b64_json, 'base64');
        if (buf.length === 0) throw new Error('Decoded image is empty');
        if (buf.length > OPENAI_MAX_RESULT_IMAGE_BYTES) {
            throw new Error(`Decoded image exceeds ${OPENAI_MAX_RESULT_IMAGE_BYTES} bytes limit`);
        }
        const mimeType = sniffImageMime(buf);
        if (mimeType === null) throw new Error('Decoded image is not a valid PNG/JPEG/WebP');
        console.log('[openai] Image buffer (b64):', {
            size: buf.length,
            mimeType,
            magicHex: buf.subarray(0, 8).toString('hex'),
        });
        return { data: buf, mimeType };
    }

    throw new Error('No image URL or data in response');
};

type OpenAIStandardSize = 'auto' | '1024x1024' | '1536x1024' | '1024x1536';

const OPENAI_STANDARD_SIZES: ReadonlySet<string> = new Set<OpenAIStandardSize>([
    'auto',
    '1024x1024',
    '1536x1024',
    '1024x1536',
]);

/**
 * 16-divisible WIDTHxHEIGHT targets for GPT Image models (aspect ratio within
 * 1:3..3:1, capped at 3840x2160). When a relay/snapshot rejects custom sizes,
 * standardFallbackSizeOf degrades to the nearest standard orientation.
 */
const OPENAI_SIZE_TABLE: Readonly<Record<'1K' | '2K' | '4K', Readonly<Record<string, string>>>> = {
    '1K': {
        '1:1': '1024x1024',
        '3:2': '1536x1024',
        '2:3': '1024x1536',
        '4:3': '1280x960',
        '3:4': '960x1280',
        '5:4': '1280x1024',
        '4:5': '1024x1280',
        '16:9': '1536x864',
        '9:16': '864x1536',
        '21:9': '1680x720',
    },
    '2K': {
        '1:1': '2048x2048',
        '3:2': '2304x1536',
        '2:3': '1536x2304',
        '4:3': '2048x1536',
        '3:4': '1536x2048',
        '5:4': '2000x1600',
        '4:5': '1600x2000',
        '16:9': '2560x1440',
        '9:16': '1440x2560',
        '21:9': '2688x1152',
    },
    '4K': {
        '1:1': '2560x2560',
        '3:2': '3072x2048',
        '2:3': '2048x3072',
        '4:3': '3072x2304',
        '3:4': '2304x3072',
        '5:4': '2880x2304',
        '4:5': '2304x2880',
        '16:9': '3840x2160',
        '9:16': '2160x3840',
        '21:9': '3584x1536',
    },
};

export interface ResolvedOpenAIImageParams {
    readonly size: string;
    readonly fallbackSize: OpenAIStandardSize | undefined;
    readonly background: ImageBackground | undefined;
    readonly outputFormat: 'png' | undefined;
    readonly quality: ImageQuality | undefined;
}

const standardFallbackSizeOf = (aspectRatio: string | undefined): OpenAIStandardSize => {
    if (aspectRatio === undefined || aspectRatio === '1:1') return '1024x1024';
    const parts = aspectRatio.split(':').map(Number);
    const width = parts[0] ?? 1;
    const height = parts[1] ?? 1;
    if (width > height) return '1536x1024';
    if (height > width) return '1024x1536';
    return '1024x1024';
};

export const resolveOpenAIImageParams = (
    imageOutput: ImageOutputOptions | undefined
): ResolvedOpenAIImageParams => {
    const tier = imageOutput?.imageSize ?? '1K';
    const ratio = imageOutput?.aspectRatio;
    let size = 'auto';
    if (ratio !== undefined) {
        size = OPENAI_SIZE_TABLE[tier][ratio] ?? standardFallbackSizeOf(ratio);
    } else if (imageOutput?.imageSize === '2K' || imageOutput?.imageSize === '4K') {
        size = OPENAI_SIZE_TABLE[imageOutput.imageSize]['1:1'] ?? '2048x2048';
    }
    const fallbackSize = OPENAI_STANDARD_SIZES.has(size) ? undefined : standardFallbackSizeOf(ratio);
    const background = imageOutput?.background;
    const outputFormat = background === 'transparent' ? 'png' : undefined;
    const quality = imageOutput?.quality;
    return { size, fallbackSize, background, outputFormat, quality };
};

const isSizeRejectionError = (error: unknown): boolean => {
    if (!isJsonObject(error)) return false;
    const status = typeof error.status === 'number' ? error.status : 0;
    if (status !== 400 && status !== 422) return false;
    const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';
    return message.includes('size') || message.includes('resolution') || message.includes('dimension');
};

export interface OpenAIImageGenerateOptions {
    readonly client: OpenAI;
    readonly model: string;
    readonly messages: readonly UnifiedMessage[];
    readonly signal?: AbortSignal;
    /** Defaults to DEFAULT_OPENAI_IMAGE_TIMEOUT_MS (120s) for /picgpt compatibility */
    readonly timeout?: number;
    /** Defaults to DEFAULT_OPENAI_IMAGE_MAX_RETRIES (10) for /picgpt compatibility */
    readonly maxRetries?: number;
    /** Override for result URL download timeout (defaults to 30s) */
    readonly downloadTimeoutMs?: number;
    readonly imageOutput?: ImageOutputOptions;
    readonly usageSink?: UsageSink;
    readonly sendWithRetry: <T>(operation: (signal: AbortSignal) => Promise<T>, options: SendOptions) => Promise<T>;
}

export async function* generateOpenAIImage(
    options: OpenAIImageGenerateOptions
): AsyncGenerator<StreamChunk, void, undefined> {
    const {
        client,
        model,
        messages,
        signal,
        timeout = DEFAULT_OPENAI_IMAGE_TIMEOUT_MS,
        maxRetries = DEFAULT_OPENAI_IMAGE_MAX_RETRIES,
        downloadTimeoutMs = OPENAI_IMAGE_DOWNLOAD_TIMEOUT_MS,
        imageOutput,
        usageSink,
        sendWithRetry,
    } = options;

    console.log('[openai] Generating image with model:', model);

    let prompt = '';
    const referenceImages: ReferenceImage[] = [];

    for (const message of messages) {
        for (const part of message.content) {
            if (part.type === 'text') {
                prompt += part.text ?? '';
            } else if (part.type === 'image' && part.imageData) {
                referenceImages.push(referenceImageOf(part.imageData, part.mimeType));
            }
        }
    }

    if (!prompt) throw new Error('No prompt provided for image generation');

    console.log('[openai] Image generation:', { prompt, referenceImageCount: referenceImages.length });

    const uploads = await Promise.all(
        referenceImages.map(async (reference, index) => {
            const upload = referenceUploadOf(reference);
            const file = await toFile(
                Buffer.from(reference.data, 'base64'),
                `reference_${index}.${upload.extension}`,
                { type: upload.type }
            );
            return { file, type: upload.type };
        })
    );
    const imageFiles = uploads.map((upload) => upload.file);

    const imageParams = resolveOpenAIImageParams(imageOutput);
    const callImagesApi = async (size: string, attemptSignal: AbortSignal) => {
        const shared = {
            model,
            prompt,
            n: 1,
            size,
            ...(imageParams.background === undefined ? {} : { background: imageParams.background }),
            ...(imageParams.outputFormat === undefined ? {} : { output_format: imageParams.outputFormat }),
            ...(imageParams.quality === undefined ? {} : { quality: imageParams.quality }),
        };
        if (uploads.length > 0) {
            console.log(
                `[openai] Tool: images.edit size=${size} with ${uploads.length} reference image(s):`,
                uploads.map((upload, index) => `[${index}] ${upload.file.name} ${upload.type} ${Math.round(upload.file.size / 1024)}KB`)
            );
            return client.images.edit(
                { ...shared, image: imageFiles },
                attemptRequestOptions(attemptSignal)
            );
        }
        console.log(`[openai] Tool: images.generate size=${size}`);
        return client.images.generate(shared, attemptRequestOptions(attemptSignal));
    };

    const generateFn = async (attemptSignal: AbortSignal) => {
        let response: Awaited<ReturnType<typeof callImagesApi>>;
        try {
            response = await callImagesApi(imageParams.size, attemptSignal);
        } catch (error) {
            if (imageParams.fallbackSize === undefined || !isSizeRejectionError(error)) {
                throw error;
            }
            console.log(
                `[openai] Custom size ${imageParams.size} rejected; retrying with standard size ${imageParams.fallbackSize}`
            );
            response = await callImagesApi(imageParams.fallbackSize, attemptSignal);
        }
        // Keep URL download and byte/magic validation inside the single-attempt boundary
        const extracted = await extractImageBuffer(response, attemptSignal, downloadTimeoutMs);
        return { response, extracted };
    };

    const { response, extracted } = await sendWithRetry(generateFn, {
        timeout,
        maxRetries,
        signal,
    });
    const responseRecord: unknown = response;
    usageSink?.addRound(normalizeImagesUsage(isJsonObject(responseRecord) ? responseRecord.usage : undefined));

    yield { type: 'image', imageData: extracted.data, imageMimeType: extracted.mimeType };
    yield { type: 'done' };
}
