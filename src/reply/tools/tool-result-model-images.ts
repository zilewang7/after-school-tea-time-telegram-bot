/**
 * Tool results hand the model pictures (`modelImages`): drawings, crops,
 * search thumbnails, workspace renders, video frames, MCP images. Every one of
 * them is replayed on each later round, so each becomes its bounded
 * model-facing derivative once, right after the tool ran (design
 * 2026-1213-0215).
 *
 * Only `modelImages` change. `images` (what the chat receives) and the reply's
 * media state (what send_image / generate_image / crop_image read) keep the
 * originals. When a picture was shrunk, the result text says so with its
 * original size, because crop_image's pixel unit counts original pixels.
 */
import type { ToolHandler, ToolModelImage, ToolResult } from '../../ai/tools/tool-types.js';
import type { ModelImageDeriver } from '../../services/model-image/model-image-deriver.js';
import { deriveModelImages } from '../../services/model-image/model-image-service.js';
import type { ImageSize } from '../../shared/image-size.js';

const DERIVABLE_MIME_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);

const needsDerivation = (image: ToolModelImage): boolean =>
    image.modelReady !== true && DERIVABLE_MIME_TYPES.has(image.mimeType);

/** Smaller on either side: the model's pixel positions no longer match the original's */
export const isShrunk = (original: ImageSize | null, shown: ImageSize | null): boolean =>
    original !== null &&
    shown !== null &&
    (shown.width < original.width || shown.height < original.height);

export const sizeText = (size: ImageSize): string => `${size.width}×${size.height}`;

/** One line naming every shrunk picture, in result order */
const shrinkNoteOf = (
    shrunk: readonly { readonly position: number; readonly original: ImageSize; readonly shown: ImageSize }[]
): string =>
    '附图是缩小后给你看的：' +
    shrunk
        .map((entry) => `第 ${entry.position} 张原图 ${sizeText(entry.original)}，显示 ${sizeText(entry.shown)}`)
        .join('；') +
    '。send_image、generate_image 用的是原图；crop_image 用 unit="px" 时按原图像素给坐标（或用 norm1000）。';

export const deriveToolResultImages = async (
    result: ToolResult,
    options: { readonly signal?: AbortSignal; readonly label: string; readonly deriver?: ModelImageDeriver }
): Promise<ToolResult> => {
    const images = result.modelImages ?? [];
    const targets = images.flatMap((image, index) => (needsDerivation(image) ? [index] : []));
    if (targets.length === 0) return result;

    const outcomes = await deriveModelImages(
        targets.map((index) => images[index]?.data ?? Buffer.alloc(0)),
        {
            label: options.label,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.deriver === undefined ? {} : { deriver: options.deriver }),
        }
    );

    const replaced = new Map<number, ToolModelImage>();
    const shrunk: { position: number; original: ImageSize; shown: ImageSize }[] = [];
    outcomes.forEach((outcome, targetIndex) => {
        const index = targets[targetIndex];
        const image = index === undefined ? undefined : images[index];
        if (index === undefined || image === undefined || outcome.kind !== 'derived') return;
        replaced.set(index, { ...image, data: outcome.data, mimeType: outcome.mimeType, modelReady: true });
        if (outcome.originalSize !== null && outcome.outputSize !== null && isShrunk(outcome.originalSize, outcome.outputSize)) {
            shrunk.push({ position: index + 1, original: outcome.originalSize, shown: outcome.outputSize });
        }
    });
    if (replaced.size === 0) return result;

    return {
        ...result,
        content: shrunk.length === 0 ? result.content : `${result.content}\n${shrinkNoteOf(shrunk)}`,
        modelImages: images.map((image, index) => replaced.get(index) ?? image),
    };
};

/** The same tool, its model-only pictures turned into derivatives after each call */
export const withModelImageDerivatives = (handler: ToolHandler): ToolHandler => ({
    ...handler,
    execute: async (args, signal) =>
        deriveToolResultImages(await handler.execute(args, signal), {
            signal,
            label: `tool ${handler.definition.name}`,
        }),
});
