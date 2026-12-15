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

/**
 * Resolve display and full buffers with tool-round progress commentary placed
 * at the tail of CoT when CoT is present, or kept verbatim in the main body
 * when there is no CoT.
 */
export const resolveReplyBuffers = (state: ResponseState): ResolvedReplyBuffers => {
    const segments = state.toolCommentary;
    if (!segments || segments.length === 0) {
        return {
            textBuffer: state.textBuffer,
            fullText: state.fullText,
            thinkingBuffer: state.thinkingBuffer,
            fullThinking: state.fullThinking,
        };
    }

    const hasThinking = state.thinkingBuffer.trim() !== '' || state.fullThinking.trim() !== '';
    if (hasThinking) {
        const commentary = segments
            .map((segment) => segment.trim())
            .filter((segment) => segment !== '')
            .join('\n\n');
        const bodyText = state.textBuffer.replace(/^\n+/, '');
        const bodyFull = state.fullText.replace(/^\n+/, '');
        return {
            textBuffer: bodyText,
            fullText: bodyFull,
            thinkingBuffer:
                state.thinkingBuffer && commentary
                    ? joinParagraphs(state.thinkingBuffer, commentary)
                    : state.thinkingBuffer,
            fullThinking: commentary
                ? joinParagraphs(state.fullThinking, commentary)
                : state.fullThinking,
        };
    }

    const rawCommentary = segments.join('');
    return {
        textBuffer: rawCommentary + state.textBuffer,
        fullText: rawCommentary + state.fullText,
        thinkingBuffer: state.thinkingBuffer,
        fullThinking: state.fullThinking,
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
    const resolved = resolveReplyBuffers(state);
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
