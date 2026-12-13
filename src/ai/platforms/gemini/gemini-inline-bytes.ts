/**
 * How much inline media one Gemini request carries (audit P2-15): the decoded
 * size of every inlineData part, top level and inside functionResponse.parts
 * (tool images and the interjection fallback ride there). gs:// references
 * (fileData) are not counted: the model fetches them, the request does not
 * carry them. Observed only, into reply_metrics.maxRequestInlineBytes, so the
 * size is estimated from the base64 length instead of decoding anything.
 */
import type { Content, Part } from '@google/genai';

/**
 * The decoded byte count of a base64 string: 3 bytes per 4 characters, minus
 * the padding. Whitespace is not expected (the SDK and our transformer emit
 * none), so the estimate is exact for well-formed input.
 */
export const decodedBase64Bytes = (data: string): number => {
    if (data === '') return 0;
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
};

const inlineDataBytes = (data: unknown): number => (typeof data === 'string' ? decodedBase64Bytes(data) : 0);

const partInlineBytes = (part: Part): number => {
    const own = inlineDataBytes(part.inlineData?.data);
    const nested = (part.functionResponse?.parts ?? []).reduce(
        (sum, nestedPart) => sum + inlineDataBytes(nestedPart.inlineData?.data),
        0
    );
    return own + nested;
};

/** The decoded bytes of all inline media in a request's contents */
export const inlineBytesOfContents = (contents: readonly Content[]): number =>
    contents.reduce(
        (sum, content) => sum + (content.parts ?? []).reduce((partSum, part) => partSum + partInlineBytes(part), 0),
        0
    );
