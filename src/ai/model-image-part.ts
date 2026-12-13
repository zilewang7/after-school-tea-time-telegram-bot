/**
 * The bytes of an image part as the model receives them: the model-facing
 * derivative when the reply layer made one, else the original. Only the wire
 * transformers call this; everything that delivers, crops or references a
 * picture reads `imageData` itself.
 */
import type { UnifiedContentPart } from './types.js';

export interface ModelFacingImage {
    /** Base64 */
    readonly data: string;
    readonly mimeType: string | undefined;
}

export const modelImageOf = (part: UnifiedContentPart): ModelFacingImage =>
    part.modelImageData === undefined || part.modelImageData === ''
        ? { data: part.imageData ?? '', mimeType: part.mimeType }
        : { data: part.modelImageData, mimeType: part.modelMimeType ?? part.mimeType };
