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
import type { SendOptions, StreamChunk, UnifiedMessage } from '../../types.js';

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

const extractImageBuffer = async (
    response: { data?: Array<{ url?: string | null; b64_json?: string | null }> }
): Promise<Buffer> => {
    const item = response.data?.[0];
    if (!item) throw new Error('No image generated');

    if (item.url) {
        console.log('[openai] Downloading image from URL');
        const resp = await fetch(item.url);
        if (!resp.ok) throw new Error(`Failed to download image: ${resp.status}`);
        const buf = Buffer.from(await resp.arrayBuffer());
        console.log('[openai] Image buffer:', { size: buf.length, magicHex: buf.subarray(0, 8).toString('hex') });
        return buf;
    }

    if (item.b64_json) {
        const buf = Buffer.from(item.b64_json, 'base64');
        console.log('[openai] Image buffer (b64):', { size: buf.length, magicHex: buf.subarray(0, 8).toString('hex') });
        return buf;
    }

    throw new Error('No image URL or data in response');
};

export interface OpenAIImageGenerateOptions {
    readonly client: OpenAI;
    readonly model: string;
    readonly messages: readonly UnifiedMessage[];
    readonly signal?: AbortSignal;
    readonly usageSink?: UsageSink;
    readonly sendWithRetry: <T>(operation: (signal: AbortSignal) => Promise<T>, options: SendOptions) => Promise<T>;
}

export async function* generateOpenAIImage(
    options: OpenAIImageGenerateOptions
): AsyncGenerator<StreamChunk, void, undefined> {
    const { client, model, messages, signal, usageSink, sendWithRetry } = options;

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

    const generateFn = async (attemptSignal: AbortSignal) => {
        if (uploads.length > 0) {
            console.log(
                `[openai] Tool: images.edit with ${uploads.length} reference image(s):`,
                uploads.map((upload, index) => `[${index}] ${upload.file.name} ${upload.type} ${Math.round(upload.file.size / 1024)}KB`)
            );
            return client.images.edit(
                {
                    model,
                    image: imageFiles,
                    prompt,
                    n: 1,
                    size: 'auto',
                },
                attemptRequestOptions(attemptSignal)
            );
        }
        console.log('[openai] Tool: images.generate');
        return client.images.generate(
            {
                model,
                prompt,
                n: 1,
                size: 'auto',
            },
            attemptRequestOptions(attemptSignal)
        );
    };

    const response = await sendWithRetry(generateFn, {
        timeout: 120000,
        maxRetries: 10,
        signal,
    });
    const responseRecord: unknown = response;
    usageSink?.addRound(normalizeImagesUsage(isJsonObject(responseRecord) ? responseRecord.usage : undefined));

    const imgBuffer = await extractImageBuffer(response);
    yield { type: 'image', imageData: imgBuffer };
    yield { type: 'done' };
}
