/**
 * The model-facing copy of a conversation's pictures: each inline image part
 * gets `modelImageData` beside its untouched `imageData`. The wire transformers
 * send the former; every reader that delivers, crops or references a picture
 * keeps reading the latter.
 *
 * New part objects are made for the parts that change, so anything holding the
 * original part (the context index behind `#N:k`) is not touched.
 */
import type { UnifiedContentPart, UnifiedMessage } from '../../ai/types.js';
import { deriveModelImages, type DerivePassOptions } from './model-image-service.js';

interface ImageTarget {
    readonly messageIndex: number;
    readonly partIndex: number;
    readonly base64: string;
}

const isDerivableImagePart = (part: UnifiedContentPart): part is UnifiedContentPart & { imageData: string } =>
    part.type === 'image' &&
    typeof part.imageData === 'string' &&
    part.imageData !== '' &&
    part.modelImageData === undefined;

const imageTargetsOf = (messages: readonly UnifiedMessage[]): ImageTarget[] =>
    messages.flatMap((message, messageIndex) =>
        message.content.flatMap((part, partIndex) =>
            isDerivableImagePart(part) ? [{ messageIndex, partIndex, base64: part.imageData }] : []
        )
    );

/** Same messages, with a model-facing derivative on every picture that gets one */
export const deriveMessageImages = async (
    messages: readonly UnifiedMessage[],
    options: DerivePassOptions
): Promise<UnifiedMessage[]> => {
    const targets = imageTargetsOf(messages);
    if (targets.length === 0) return [...messages];

    const outcomes = await deriveModelImages(
        targets.map((target) => Buffer.from(target.base64, 'base64')),
        options
    );
    const derivedByPosition = new Map<string, string>();
    outcomes.forEach((outcome, index) => {
        const target = targets[index];
        if (target === undefined || outcome.kind !== 'derived') return;
        derivedByPosition.set(`${target.messageIndex}:${target.partIndex}`, outcome.data.toString('base64'));
    });
    if (derivedByPosition.size === 0) return [...messages];

    return messages.map((message, messageIndex) => {
        if (!message.content.some((_, partIndex) => derivedByPosition.has(`${messageIndex}:${partIndex}`))) {
            return message;
        }
        return {
            ...message,
            content: message.content.map((part, partIndex) => {
                const modelImageData = derivedByPosition.get(`${messageIndex}:${partIndex}`);
                return modelImageData === undefined
                    ? part
                    : { ...part, modelImageData, modelMimeType: 'image/jpeg' };
            }),
        };
    });
};
