/**
 * The bridge from a reply's stream state to the response its final delivery
 * reads. The normal end of the stream and a stop that surfaces as an error
 * (handleResponseError) both build the response here, so a field the state
 * gains (a per-picture spoiler or sticker flag) reaches both deliveries.
 */
import type { AIResponse, ResponseState } from '../../ai/types.js';

export interface ResolvedReplyBuffers {
    readonly textBuffer: string;
    readonly fullText: string;
    readonly thinkingBuffer: string;
    readonly fullThinking: string;
}

const joinParagraphs = (first: string, second: string): string => {
    if (!first) return second;
    if (!second) return first;
    return first.endsWith('\n\n') ? `${first}${second}` : `${first}\n\n${second}`;
};

export interface ResolveReplyBuffersOptions {
    /** Also fold any still-active status-line commentary into the CoT tail (for final/aborted snapshots) */
    readonly includeActiveCommentary?: boolean;
}

/**
 * Resolve display and full buffers with archived progress commentary always
 * placed at the bottom of CoT (even as later reasoning chunks arrive), while
 * keeping the main body clean for the final answer.
 */
export const resolveReplyBuffers = (
    state: ResponseState,
    options?: ResolveReplyBuffersOptions
): ResolvedReplyBuffers => {
    const archived = state.toolCommentary ?? [];
    const segments =
        options?.includeActiveCommentary === true &&
        state.activeCommentary !== undefined &&
        state.activeCommentary.text.trim() !== ''
            ? [...archived, state.activeCommentary.text]
            : archived;
    if (segments.length === 0) {
        return {
            textBuffer: state.textBuffer,
            fullText: state.fullText,
            thinkingBuffer: state.thinkingBuffer,
            fullThinking: state.fullThinking,
        };
    }

    const commentary = segments
        .map((segment) => segment.trim())
        .filter((segment) => segment !== '')
        .join('\n\n');
    if (commentary === '') {
        return {
            textBuffer: state.textBuffer,
            fullText: state.fullText,
            thinkingBuffer: state.thinkingBuffer,
            fullThinking: state.fullThinking,
        };
    }

    const bodyText = state.textBuffer.replace(/^\n+/, '');
    const bodyFull = state.fullText.replace(/^\n+/, '');
    // When thinkingLink already emitted, thinkingBuffer was intentionally cleared
    // while fullThinking remains non-empty: keep thinkingBuffer empty so CoT does
    // not reappear in the body message.
    const thinkingMovedToLink = state.thinkingBuffer === '' && state.fullThinking !== '';
    return {
        textBuffer: bodyText,
        fullText: bodyFull,
        thinkingBuffer: thinkingMovedToLink ? '' : joinParagraphs(state.thinkingBuffer, commentary),
        fullThinking: joinParagraphs(state.fullThinking, commentary),
    };
};

/** The stream state before any chunk arrived */
export const emptyResponseState = (): ResponseState => ({
    textBuffer: '',
    thinkingBuffer: '',
    fullText: '',
    fullThinking: '',
    thinkingTruncatedChars: 0,
    images: [],
    stickers: [],
    files: [],
    widgets: [],
    groundingData: [],
    agentStats: undefined,
    modelParts: undefined,
    rawResponse: undefined,
    isDone: false,
});

/** The response the stream state stands for, attachments and their flags included */
export const responseFromState = (state: ResponseState): AIResponse => {
    const resolved = resolveReplyBuffers(state, { includeActiveCommentary: true });
    return {
        text: resolved.textBuffer,
        thinkingText: resolved.thinkingBuffer,
        images: state.images,
        imageCaption: state.imageCaption,
        imageCaptions: state.imageCaptions ?? [],
        imageSpoilers: state.imageSpoilers ?? [],
        imageAsStickers: state.imageAsStickers ?? [],
        stickers: state.stickers,
        files: state.files,
        widgets: state.widgets,
        groundingData: state.groundingData,
        agentStats: state.agentStats,
        modelParts: state.modelParts,
        rawResponse: state.rawResponse,
        streamEnded: state.isDone,
    };
};
