import { extractText } from 'unpdf';
import { normalizeMimeType } from './supported-mime.js';
import type { UnifiedContentPart } from './types.js';

const MAX_INLINE_DOCUMENT_CHARS = 80_000;
const BINARY_SNIFF_BYTES = 8192;

const TEXT_APPLICATION_MIME_TYPES: ReadonlySet<string> = new Set([
    'application/json',
    'application/xml',
    'application/rtf',
    'application/javascript',
    'application/x-javascript',
    'application/x-typescript',
    'application/x-python',
    'application/yaml',
    'application/x-yaml',
    'application/toml',
]);

const bareMimeTypeOf = (mime: string | null | undefined): string => {
    if (!mime) return '';
    const base = mime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    return base ? normalizeMimeType(base) : '';
};

export const isTextDocumentMimeType = (mime: string | null | undefined): boolean => {
    const normalized = bareMimeTypeOf(mime);
    if (!normalized) return false;
    return normalized.startsWith('text/') || TEXT_APPLICATION_MIME_TYPES.has(normalized);
};

export const isPdfMimeType = (mime: string | null | undefined): boolean =>
    bareMimeTypeOf(mime) === 'application/pdf';

export const isInlineableDocumentMimeType = (mime: string | null | undefined): boolean =>
    isTextDocumentMimeType(mime) || isPdfMimeType(mime);

const truncateDocumentText = (text: string): string => {
    if (text.length <= MAX_INLINE_DOCUMENT_CHARS) return text;
    return `${text.slice(0, MAX_INLINE_DOCUMENT_CHARS)}\n[... truncated, showing first ${MAX_INLINE_DOCUMENT_CHARS} of ${text.length} chars]`;
};

const looksBinary = (bytes: Buffer): boolean => {
    const limit = Math.min(bytes.length, BINARY_SNIFF_BYTES);
    for (let i = 0; i < limit; i++) {
        if (bytes[i] === 0) return true;
    }
    return false;
};

export const decodeTextDocument = (bytes: Buffer, mimeType: string): string | null => {
    if (looksBinary(bytes)) return null;
    const raw = bytes.toString('utf8').replace(/^\uFEFF/, '');
    const body = truncateDocumentText(raw);
    return `<file_content mime="${mimeType}">\n${body}\n</file_content>`;
};

export const extractPdfDocument = async (bytes: Buffer): Promise<string | null> => {
    try {
        const result = await extractText(new Uint8Array(bytes), { mergePages: true });
        const raw = (result.text ?? '').trim();
        if (!raw) return null;
        const body = truncateDocumentText(raw);
        return `<file_content mime="application/pdf" pages="${result.totalPages}">\n${body}\n</file_content>`;
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[document-inline] PDF text extraction failed, keeping raw media part: ${detail.slice(0, 200)}`);
        return null;
    }
};

const inlineSingleDocumentPart = async (part: UnifiedContentPart): Promise<UnifiedContentPart> => {
    if (part.type !== 'media' || !part.mediaData || part.fileUri) return part;
    const mime = bareMimeTypeOf(part.mimeType);
    if (!mime) return part;

    if (isTextDocumentMimeType(mime)) {
        const text = decodeTextDocument(Buffer.from(part.mediaData, 'base64'), mime);
        return text === null ? part : { type: 'text', text };
    }

    if (isPdfMimeType(mime)) {
        const text = await extractPdfDocument(Buffer.from(part.mediaData, 'base64'));
        return text === null ? part : { type: 'text', text };
    }

    return part;
};

export const inlineDocumentParts = async (
    parts: readonly UnifiedContentPart[]
): Promise<UnifiedContentPart[]> => {
    const hasCandidate = parts.some(
        (part) =>
            part.type === 'media' &&
            Boolean(part.mediaData) &&
            !part.fileUri &&
            isInlineableDocumentMimeType(part.mimeType)
    );
    if (!hasCandidate) return [...parts];
    return Promise.all(parts.map(inlineSingleDocumentPart));
};
