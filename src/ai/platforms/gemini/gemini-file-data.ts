/**
 * gs:// media (fileData) inside request contents. Only a bucket-capable
 * client can read it: the dedicated large-media key or own Vertex. Media can
 * arrive mid-reply through an interjection, so every round is checked, top
 * level and inside functionResponse.parts (the interjection 400 fallback
 * moves media there).
 */
import type { Content, Part } from '@google/genai';

const FILE_DATA_PLACEHOLDER = '[大文件：当前线路读取不了这个文件，没法给你看]';

const partCarriesFileData = (part: Part): boolean =>
    part.fileData !== undefined ||
    (part.functionResponse?.parts ?? []).some((nested) => nested.fileData !== undefined);

export const contentsCarryFileData = (contents: readonly Content[]): boolean =>
    contents.some((content) => (content.parts ?? []).some(partCarriesFileData));

const withoutFileDataPart = (part: Part): Part => {
    if (part.fileData !== undefined) return { text: FILE_DATA_PLACEHOLDER };
    const response = part.functionResponse;
    if (response?.parts === undefined || !response.parts.some((nested) => nested.fileData !== undefined)) {
        return part;
    }
    return {
        ...part,
        functionResponse: {
            ...response,
            parts: response.parts.filter((nested) => nested.fileData === undefined),
        },
    };
};

/**
 * The contents with every gs:// reference replaced by a short note: the last
 * resort when no client of this deployment can read the bucket. Deterministic,
 * so the rounds keep sending identical bytes.
 */
export const withoutFileData = (contents: readonly Content[]): Content[] =>
    contents.map((content) =>
        (content.parts ?? []).some(partCarriesFileData)
            ? { ...content, parts: (content.parts ?? []).map(withoutFileDataPart) }
            : content
    );
