/**
 * One Anthropic Messages round on Vercel AI SDK (`@ai-sdk/anthropic`):
 * live-stream text and thinking chunks, preserve exact raw tool-call JSON
 * (sanitizing malformed JSON to `{}` without logging private input), capture
 * raw `message_start` / `message_delta` usage, and build follow-up tool result
 * messages with still-image attachments and error flags.
 */
import type { ModelMessage, ToolModelMessage } from 'ai';
import { isJsonObject } from '../../../shared/json-object.js';
import { isStillImage } from '../../tools/tool-model-images.js';
import {
    toolResultText,
    type ExecutedToolCall,
    type RoundTextSeparator,
    type ToolCall,
} from '../../tools/index.js';
import type { StreamChunk } from '../../types.js';
import { normalizeAnthropicUsage } from '../../usage/normalize-anthropic.js';
import type { RoundUsage } from '../../usage/usage-types.js';
import { iterateOpenedAiSdkStream, toolInputToJson, type OpenedAiSdkStream } from '../ai-sdk/index.js';

export interface AnthropicRound {
    /** Assistant messages from AI SDK (preserving thinking signatures & redacted_thinking) */
    readonly responseMessages: readonly ModelMessage[];
    readonly toolCalls: readonly ToolCall[];
    readonly stopReason: string | null;
    /** The round's tokens; null when the stream reported none */
    readonly usage: RoundUsage | null;
}

const isRecordJsonObject = (inputJson: string): boolean => {
    try {
        return isJsonObject(JSON.parse(inputJson));
    } catch {
        return false;
    }
};

/**
 * Sanitize assistant response messages before replaying to Anthropic:
 * if a tool_use block carried malformed JSON, AI SDK may keep a raw string
 * input; replace non-object inputs with `{}` so Anthropic accepts the replay
 * and log only the tool name and length (never the private content).
 */
const sanitizeAssistantMessages = (
    messages: readonly ModelMessage[],
    rawToolJsonById: ReadonlyMap<string, string>,
    loggedInvalidIds: ReadonlySet<string>
): ModelMessage[] =>
    messages.map((message) => {
        if (message.role !== 'assistant' || !Array.isArray(message.content)) {
            return message;
        }
        return {
            ...message,
            content: message.content.map((part) => {
                if (part.type !== 'tool-call') return part;
                const rawJson = rawToolJsonById.get(part.toolCallId);
                if (rawJson !== undefined && rawJson.length > 0 && !isRecordJsonObject(rawJson)) {
                    if (!loggedInvalidIds.has(part.toolCallId)) {
                        console.warn(`[anthropic] Invalid tool input JSON for ${part.toolName} (${rawJson.length} chars)`);
                    }
                    return { ...part, input: {} };
                }
                if (!isJsonObject(part.input)) {
                    return { ...part, input: {} };
                }
                return part;
            }),
        };
    });

/**
 * Live-stream one Anthropic Messages round through `separator`.
 */
export async function* streamAnthropicRound(
    opened: OpenedAiSdkStream,
    separator?: RoundTextSeparator,
    consumeBrokenToolJson?: (toolCallId: string) => string | undefined
): AsyncGenerator<StreamChunk, AnthropicRound, undefined> {
    const streamedToolCalls: ToolCall[] = [];
    const blockIdByIndex = new Map<number, string>();
    const pendingJsonByIndex = new Map<number, string>();
    const rawToolJsonById = new Map<string, string>();
    const loggedInvalidIds = new Set<string>();
    let stopReason: string | null = null;
    let startUsage: unknown;
    let deltaUsage: unknown;

    for await (const part of iterateOpenedAiSdkStream(opened)) {
        if (part.type === 'text-delta' && part.text) {
            const chunk: StreamChunk = { type: 'text', content: part.text };
            yield separator ? separator.apply(chunk) : chunk;
            continue;
        }

        if (part.type === 'reasoning-delta' && part.text) {
            yield { type: 'thinking', content: part.text };
            continue;
        }

        if (part.type === 'tool-call') {
            const quarantinedJson = consumeBrokenToolJson?.(part.toolCallId);
            if (quarantinedJson !== undefined) {
                rawToolJsonById.set(part.toolCallId, quarantinedJson);
                if (!loggedInvalidIds.has(part.toolCallId)) {
                    loggedInvalidIds.add(part.toolCallId);
                    console.warn(
                        `[anthropic] Invalid tool input JSON for ${part.toolName} (${quarantinedJson.length} chars)`
                    );
                }
            }
            const rawJson = rawToolJsonById.get(part.toolCallId);
            streamedToolCalls.push({
                id: part.toolCallId,
                name: part.toolName,
                argumentsJson: rawJson && rawJson.length > 0 ? rawJson : toolInputToJson(part.input),
            });
            continue;
        }

        if (part.type === 'raw' && isJsonObject(part.rawValue)) {
            const raw = part.rawValue;
            if (raw.type === 'message_start' && isJsonObject(raw.message)) {
                startUsage = raw.message.usage;
                continue;
            }
            if (raw.type === 'message_delta') {
                if (isJsonObject(raw.delta) && typeof raw.delta.stop_reason === 'string') {
                    stopReason = raw.delta.stop_reason;
                    if (stopReason === 'refusal') {
                        console.warn('[anthropic] Response stopped with refusal');
                    }
                }
                if (raw.usage !== undefined && raw.usage !== null) {
                    deltaUsage = raw.usage;
                }
                continue;
            }
            if (
                raw.type === 'content_block_start' &&
                typeof raw.index === 'number' &&
                isJsonObject(raw.content_block) &&
                raw.content_block.type === 'tool_use' &&
                typeof raw.content_block.id === 'string'
            ) {
                blockIdByIndex.set(raw.index, raw.content_block.id);
                pendingJsonByIndex.set(raw.index, '');
                continue;
            }
            if (
                raw.type === 'content_block_delta' &&
                typeof raw.index === 'number' &&
                isJsonObject(raw.delta) &&
                raw.delta.type === 'input_json_delta' &&
                typeof raw.delta.partial_json === 'string'
            ) {
                const prev = pendingJsonByIndex.get(raw.index);
                if (prev !== undefined) {
                    pendingJsonByIndex.set(raw.index, prev + raw.delta.partial_json);
                }
                continue;
            }
            if (raw.type === 'content_block_stop' && typeof raw.index === 'number') {
                const toolId = blockIdByIndex.get(raw.index);
                const accumulated = pendingJsonByIndex.get(raw.index);
                if (toolId !== undefined && accumulated !== undefined) {
                    rawToolJsonById.set(toolId, accumulated);
                    pendingJsonByIndex.delete(raw.index);
                }
            }
        }
    }

    const response = await Promise.resolve(opened.result.response).catch(() => null);
    const responseMessages = sanitizeAssistantMessages(
        response?.messages ?? [],
        rawToolJsonById,
        loggedInvalidIds
    );

    // Re-sync argumentsJson in case content_block_stop arrived before tool-call
    const toolCalls = streamedToolCalls.map((call) => {
        const rawJson = rawToolJsonById.get(call.id);
        return rawJson && rawJson.length > 0 ? { ...call, argumentsJson: rawJson } : call;
    });

    return {
        responseMessages,
        toolCalls,
        stopReason,
        usage: normalizeAnthropicUsage(startUsage, deltaUsage),
    };
}

/**
 * One AI SDK tool message carrying every `tool_result` block in call order,
 * preserving `is_error` flags and still-image attachments.
 */
export const buildAnthropicToolResultMessage = (
    executedCalls: readonly ExecutedToolCall[]
): ToolModelMessage => ({
    role: 'tool',
    content: executedCalls.map(({ call, result }) => {
        const text = toolResultText(result);
        const stills = (result.modelImages ?? []).filter(isStillImage);

        if (result.isError && stills.length === 0) {
            return {
                type: 'tool-result' as const,
                toolCallId: call.id,
                toolName: call.name,
                output: { type: 'error-text' as const, value: text },
            };
        }

        if (stills.length === 0) {
            return {
                type: 'tool-result' as const,
                toolCallId: call.id,
                toolName: call.name,
                output: { type: 'text' as const, value: text },
            };
        }

        return {
            type: 'tool-result' as const,
            toolCallId: call.id,
            toolName: call.name,
            output: {
                type: 'content' as const,
                value: [
                    { type: 'text' as const, text },
                    ...stills.map((image) => ({
                        type: 'image-data' as const,
                        data: image.data.toString('base64'),
                        mediaType: image.mimeType,
                    })),
                ],
            },
        };
    }),
});
