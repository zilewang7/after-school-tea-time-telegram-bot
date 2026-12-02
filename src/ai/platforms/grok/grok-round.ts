/**
 * One Grok round on Vercel AI SDK (`@ai-sdk/xai`), streamed live: text and
 * thinking go out as they arrive, while raw events supply the closing response
 * (for `previous_response_id`, `GrokAgentStats`, `extractGrokGrounding` and
 * `normalizeResponsesUsage`) and relay-tolerant function-call reconciliation.
 */
import type { Response } from 'openai/resources/responses/responses';
import { isJsonObject } from '../../../shared/json-object.js';
import type { RoundTextSeparator, ToolCall } from '../../tools/index.js';
import type { StreamChunk } from '../../types.js';
import { iterateOpenedAiSdkStream, type OpenedAiSdkStream } from '../ai-sdk/index.js';
import {
    collectStreamedFunctionCall,
    reconcileFunctionCalls,
    toToolCall,
    type StreamedFunctionCalls,
} from '../responses/responses-function-calls.js';
import { isResponseObject } from './grok-response-fields.js';

export interface GrokRound {
    /** The response the round closed with; null when the stream ended without one */
    readonly response: Response | null;
    /** xAI cut the round short (`response.incomplete`) */
    readonly incomplete: boolean;
    /** Every client function_call item, in output order */
    readonly toolCalls: readonly ToolCall[];
    /** False when the stream ended incomplete or without a closing response id */
    readonly canContinue: boolean;
}

interface ClosingResponse {
    readonly response: Response;
    readonly incomplete: boolean;
}

const closingResponseOfRaw = (raw: Record<string, unknown>): ClosingResponse | null => {
    if (raw.type === 'response.completed' && isResponseObject(raw.response)) {
        return { response: raw.response, incomplete: raw.response.status === 'incomplete' };
    }
    if (raw.type === 'response.incomplete' && isResponseObject(raw.response)) {
        return { response: raw.response, incomplete: true };
    }
    if (raw.type === 'response.done' && isResponseObject(raw.response)) {
        return { response: raw.response, incomplete: raw.response.status === 'incomplete' };
    }
    return null;
};

const rawErrorMessageOf = (raw: Record<string, unknown>, fallback: string): string => {
    if (typeof raw.message === 'string' && raw.message) return raw.message;
    const response = isJsonObject(raw.response) ? raw.response : null;
    const error = response !== null && isJsonObject(response.error) ? response.error : null;
    if (error !== null && typeof error.message === 'string' && error.message) return error.message;
    return fallback;
};

export async function* streamGrokRound(
    opened: OpenedAiSdkStream,
    roundIndex: number,
    separator: RoundTextSeparator
): AsyncGenerator<StreamChunk, GrokRound, undefined> {
    const streamedCalls: StreamedFunctionCalls = new Map();
    let closing: ClosingResponse | null = null;

    for await (const part of iterateOpenedAiSdkStream(opened)) {
        if (part.type === 'text-delta' && part.text) {
            yield separator.apply({ type: 'text', content: part.text });
            continue;
        }

        if (part.type === 'reasoning-delta' && part.text) {
            yield { type: 'thinking', content: part.text };
            continue;
        }

        if (part.type === 'raw' && isJsonObject(part.rawValue)) {
            const raw = part.rawValue;
            if (raw.type === 'response.output_item.done') {
                collectStreamedFunctionCall(streamedCalls, {
                    item: raw.item,
                    output_index: raw.output_index,
                });
                continue;
            }
            if (raw.type === 'response.failed') {
                throw new Error(rawErrorMessageOf(raw, 'Grok response failed'));
            }
            if (raw.type === 'error') {
                throw new Error(rawErrorMessageOf(raw, 'Grok stream error'));
            }
            closing = closingResponseOfRaw(raw) ?? closing;
        }
    }

    const response = closing?.response ?? null;
    const incomplete = closing?.incomplete ?? false;
    const toolCalls = reconcileFunctionCalls(streamedCalls, response?.output, '[grok]').map((call) =>
        toToolCall(call, roundIndex)
    );

    return {
        response,
        incomplete,
        toolCalls,
        canContinue: response !== null && !incomplete,
    };
}
