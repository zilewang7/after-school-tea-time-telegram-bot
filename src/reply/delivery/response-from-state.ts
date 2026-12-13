/**
 * The bridge from a reply's stream state to the response its final delivery
 * reads. The normal end of the stream and a stop that surfaces as an error
 * (handleResponseError) both build the response here, so a field the state
 * gains (a per-picture spoiler or sticker flag) reaches both deliveries.
 */
import type { AIResponse, ResponseState } from '../../ai/types.js';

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
export const responseFromState = (state: ResponseState): AIResponse => ({
    text: state.textBuffer,
    thinkingText: state.thinkingBuffer,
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
});
