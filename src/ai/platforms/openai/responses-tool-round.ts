/**
 * One tool round on the Responses API (OpenAI platform): live-stream text and
 * thinking chunks, pick out function calls, and replay the round as messages
 * compatible with the `ephone` relay.
 */
import type { ModelMessage } from 'ai';
import type { EasyInputMessage } from 'openai/resources/responses/responses';
import { isJsonObject } from '../../../shared/json-object.js';
import {
    imageDataUrl,
    modelImagesIntro,
    modelImagesOf,
    toolResultText,
    type ExecutedToolCall,
    type RoundTextSeparator,
    type ToolCall,
} from '../../tools/index.js';
import type { StreamChunk } from '../../types.js';
import {
    EPHONE_ASSISTANT_PREFIX,
    EPHONE_DEVELOPER_PREFIX,
    iterateOpenedAiSdkStream,
    type OpenedAiSdkStream,
} from '../ai-sdk/index.js';
import {
    collectStreamedFunctionCall,
    reconcileFunctionCalls,
    toToolCall,
    type StreamedFunctionCalls,
} from '../responses/responses-function-calls.js';

/** Stands in for the assistant text when a round only called tools */
const CALLED_TOOLS_PLACEHOLDER = '[Called tools]';

/** Text closing the final, tool-less round */
export const OPENAI_FINAL_ROUND_NOTE_TEXT =
    'Tool call budget is exhausted. Answer the user now based on the tool results above; do not request any more tools.';

/**
 * Legacy EasyInputMessage builder kept for direct unit tests (`tools-platforms.mts`).
 */
const modelImageEasyMessages = (executedCalls: readonly ExecutedToolCall[]): EasyInputMessage[] => {
    const images = modelImagesOf(executedCalls);
    if (images.length === 0) return [];

    const content: Exclude<EasyInputMessage['content'], string> = [
        { type: 'input_text', text: modelImagesIntro(images) },
        ...images.map((image) => ({
            type: 'input_image' as const,
            image_url: imageDataUrl(image),
            detail: 'auto' as const,
        })),
    ];
    return [{ type: 'message', role: 'user', content }];
};

export const buildToolRoundMessages = (
    roundText: string,
    executedCalls: readonly ExecutedToolCall[]
): EasyInputMessage[] => {
    const callList = executedCalls
        .map(({ call }, index) => `${index + 1}. ${call.name}(${call.argumentsJson})`)
        .join('\n');
    const assistantText = roundText.trim() === '' ? CALLED_TOOLS_PLACEHOLDER : roundText;

    const assistantMessage: EasyInputMessage = {
        type: 'message',
        role: 'assistant',
        content: `${assistantText}\n\n${callList}`,
    };
    const resultMessages = executedCalls.map(
        ({ call, result }, index): EasyInputMessage => ({
            type: 'message',
            role: 'developer',
            content: `Tool #${index + 1} "${call.name}" result:\n${toolResultText(result)}`,
        })
    );

    return [assistantMessage, ...resultMessages, ...modelImageEasyMessages(executedCalls)];
};

/**
 * The round replayed as AI SDK `ModelMessage[]` for the next OpenAI Responses
 * request. ephone rejects `function_call` / `function_call_output` input items,
 * so the round travels as messages tagged for `createOpenAIRelayFetch` to unwrap
 * into exact `{ role: 'assistant' | 'developer', content }` wire items, plus a
 * plain `user` message carrying any tool-produced images.
 */
export const buildAiSdkToolRoundMessages = (
    roundText: string,
    executedCalls: readonly ExecutedToolCall[]
): ModelMessage[] => {
    const callList = executedCalls
        .map(({ call }, index) => `${index + 1}. ${call.name}(${call.argumentsJson})`)
        .join('\n');
    const assistantText = roundText.trim() === '' ? CALLED_TOOLS_PLACEHOLDER : roundText;

    const messages: ModelMessage[] = [
        {
            role: 'assistant',
            content: `${EPHONE_ASSISTANT_PREFIX}${assistantText}\n\n${callList}`,
        },
        ...executedCalls.map(
            ({ call, result }, index): ModelMessage => ({
                role: 'user',
                content: `${EPHONE_DEVELOPER_PREFIX}Tool #${index + 1} "${call.name}" result:\n${toolResultText(result)}`,
            })
        ),
    ];

    const images = modelImagesOf(executedCalls);
    if (images.length > 0) {
        messages.push({
            role: 'user',
            content: [
                { type: 'text', text: modelImagesIntro(images) },
                ...images.map((image) => ({
                    type: 'image' as const,
                    image: image.data,
                    mediaType: image.mimeType,
                })),
            ],
        });
    }

    return messages;
};

export interface ResponsesRound {
    /** The round's visible text, replayed in the continuation */
    readonly text: string;
    readonly toolCalls: readonly ToolCall[];
    readonly completedResponse: Record<string, unknown> | null;
}

const rawErrorMessageOf = (raw: Record<string, unknown>, fallback: string): string => {
    if (typeof raw.message === 'string' && raw.message) return raw.message;
    const response = isJsonObject(raw.response) ? raw.response : null;
    const error = response !== null && isJsonObject(response.error) ? response.error : null;
    if (error !== null && typeof error.message === 'string' && error.message) return error.message;
    return fallback;
};

/**
 * Stream one OpenAI Responses round live through `separator`.
 *
 * Text and reasoning summary deltas arrive via AI SDK's typed parts; raw chunks
 * supplement the gaps (`response.reasoning_text.delta` which `@ai-sdk/openai`
 * ignores, `response.output_item.done` for relay-tolerant call reconciliation,
 * and `response.completed` for raw usage, incomplete_details, and output images).
 */
/**
 * Tracks OpenAI Responses reasoning summary boundaries across rounds and
 * adjacent `**...**` summary headings so consecutive summaries are separated
 * by `\n\n` instead of gluing together as `**A****B**`.
 */
export interface ResponsesThinkingState {
    hasThinking: boolean;
    needsBreak: boolean;
    endsWithNewline: boolean;
    endsWithBoldClose: boolean;
}

export function createResponsesThinkingState(): ResponsesThinkingState {
    return {
        hasThinking: false,
        needsBreak: false,
        endsWithNewline: false,
        endsWithBoldClose: false,
    };
}

export function formatResponsesThinkingDelta(
    state: ResponsesThinkingState,
    delta: string
): string {
    if (delta === '') return delta;
    const shouldBreak =
        state.hasThinking &&
        ((state.needsBreak && !state.endsWithNewline && !delta.startsWith('\n')) ||
            (state.endsWithBoldClose && delta.startsWith('**')));
    const content = shouldBreak ? `\n\n${delta}` : delta;
    state.hasThinking = true;
    if (delta.trim() !== '') {
        state.needsBreak = false;
    }
    state.endsWithNewline = delta.endsWith('\n');
    state.endsWithBoldClose = delta.endsWith('**');
    return content;
}

const isCommentaryPhaseMetadata = (providerMetadata: unknown): boolean => {
    if (!isJsonObject(providerMetadata)) return false;
    const openai = providerMetadata.openai;
    return isJsonObject(openai) && openai.phase === 'commentary';
};

export async function* streamResponsesRound(
    opened: OpenedAiSdkStream,
    roundIndex: number,
    separator?: RoundTextSeparator,
    thinkingState: ResponsesThinkingState = createResponsesThinkingState()
): AsyncGenerator<StreamChunk, ResponsesRound, undefined> {
    const streamedCalls: StreamedFunctionCalls = new Map();
    let text = '';
    let nonCommentaryText = '';
    let activeCommentaryId: string | null = null;
    let activeCommentaryText = '';
    let commentarySeq = 0;
    let completedResponse: Record<string, unknown> | null = null;

    for await (const part of iterateOpenedAiSdkStream(opened)) {
        if (part.type === 'text-start') {
            if (isCommentaryPhaseMetadata(part.providerMetadata)) {
                const nextId =
                    typeof part.id === 'string' && part.id !== ''
                        ? part.id
                        : `r${roundIndex}-c${commentarySeq++}`;
                if (activeCommentaryId !== nextId) {
                    activeCommentaryId = nextId;
                    activeCommentaryText = '';
                }
            } else if (activeCommentaryId !== null && part.id !== activeCommentaryId) {
                activeCommentaryId = null;
                activeCommentaryText = '';
            }
            continue;
        }

        if (part.type === 'text-end') {
            if (
                activeCommentaryId !== null &&
                (part.id === activeCommentaryId || isCommentaryPhaseMetadata(part.providerMetadata))
            ) {
                activeCommentaryId = null;
                activeCommentaryText = '';
            }
            continue;
        }

        if (part.type === 'text-delta' && part.text) {
            text += part.text;
            if (activeCommentaryId !== null) {
                activeCommentaryText += part.text;
                yield {
                    type: 'status',
                    commentary: {
                        id: activeCommentaryId,
                        text: activeCommentaryText,
                    },
                };
                continue;
            }
            nonCommentaryText += part.text;
            const chunk: StreamChunk = { type: 'text', content: part.text };
            yield separator ? separator.apply(chunk) : chunk;
            continue;
        }

        if (part.type === 'reasoning-start') {
            if (thinkingState.hasThinking) {
                thinkingState.needsBreak = true;
            }
            continue;
        }

        if (part.type === 'reasoning-delta' && part.text) {
            yield { type: 'thinking', content: formatResponsesThinkingDelta(thinkingState, part.text) };
            continue;
        }

        if (part.type === 'raw' && isJsonObject(part.rawValue)) {
            const raw = part.rawValue;
            if (raw.type === 'response.output_item.added' && isJsonObject(raw.item)) {
                if (raw.item.type === 'message' && raw.item.phase === 'commentary') {
                    const nextId =
                        typeof raw.item.id === 'string' && raw.item.id !== ''
                            ? raw.item.id
                            : `r${roundIndex}-c${commentarySeq++}`;
                    if (activeCommentaryId !== nextId) {
                        activeCommentaryId = nextId;
                        activeCommentaryText = '';
                    }
                }
                continue;
            }
            if (
                raw.type === 'response.reasoning_summary_part.added' &&
                thinkingState.hasThinking
            ) {
                thinkingState.needsBreak = true;
                continue;
            }
            if (raw.type === 'response.reasoning_text.delta' && typeof raw.delta === 'string' && raw.delta) {
                yield { type: 'thinking', content: formatResponsesThinkingDelta(thinkingState, raw.delta) };
                continue;
            }
            if (raw.type === 'response.output_item.done') {
                if (isJsonObject(raw.item) && raw.item.type === 'message' && activeCommentaryId !== null) {
                    if (typeof raw.item.id !== 'string' || raw.item.id === activeCommentaryId) {
                        activeCommentaryId = null;
                        activeCommentaryText = '';
                    }
                }
                collectStreamedFunctionCall(streamedCalls, {
                    item: raw.item,
                    output_index: raw.output_index,
                });
                continue;
            }
            if (
                (raw.type === 'response.completed' || raw.type === 'response.incomplete') &&
                isJsonObject(raw.response)
            ) {
                completedResponse = raw.response;
                continue;
            }
            if (raw.type === 'response.failed') {
                throw new Error(rawErrorMessageOf(raw, 'OpenAI response failed'));
            }
            if (raw.type === 'error') {
                throw new Error(rawErrorMessageOf(raw, 'OpenAI stream error'));
            }
        }
    }

    if (thinkingState.hasThinking) {
        thinkingState.needsBreak = true;
    }

    const closingOutput = completedResponse !== null ? completedResponse.output : undefined;
    const toolCalls = reconcileFunctionCalls(streamedCalls, closingOutput, '[openai]')
        .filter(({ item }) => item.name)
        .map((indexedCall) => toToolCall(indexedCall, roundIndex));

    if (toolCalls.length > 0 && nonCommentaryText.trim() !== '') {
        yield { type: 'status', foldRoundText: true };
    }

    return { text, toolCalls, completedResponse };
}
