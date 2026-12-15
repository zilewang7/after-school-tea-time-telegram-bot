/**
 * Shared Vercel AI SDK v7 streaming bridge for all non-Gemini platforms
 * (OpenAI, Anthropic, Grok, DeepSeek).
 *
 * Key responsibilities:
 * - Convert our `UnifiedMessage[]` and `ToolDefinition[]` into AI SDK
 *   `ModelMessage[]` and `ToolSet` (with `jsonSchema`, no `execute`, so each
 *   `streamText` call runs strictly one model round).
 * - Pre-open `streamText().fullStream` up to `start-step`, throwing any
 *   initial `{ type: 'error', error }` before a single chunk leaks out, so
 *   `BasePlatform.sendWithRetry` and HTTP 400 fallback chains work reliably.
 */
import {
    jsonSchema,
    tool,
    type ModelMessage,
    type TextStreamPart,
    type ToolSet,
    type UserContent,
} from 'ai';
import { match } from 'ts-pattern';
import { modelImageOf } from '../../model-image-part.js';
import { toOpenAIAudioMimeType, toVisionImageMimeType } from '../../supported-mime.js';
import { OPENAI_INPUT_AUDIO_PREFIX } from './relay-fetch.js';
import { stripSchemaMeta, type ToolDefinition } from '../../tools/index.js';
import type { UnifiedContentPart, UnifiedMessage } from '../../types.js';

export type AiSdkStreamPart = TextStreamPart<ToolSet>;

/** Structural view of `streamText()` result so callers avoid invariant generic parameters */
export interface AiSdkStreamResult {
    readonly fullStream: AsyncIterable<AiSdkStreamPart>;
    readonly response: PromiseLike<{ readonly messages: readonly ModelMessage[] }>;
    readonly usage: PromiseLike<unknown>;
    readonly finishReason: PromiseLike<unknown>;
}

/** A pre-opened AI SDK stream whose HTTP handshake has already succeeded */
export interface OpenedAiSdkStream {
    readonly result: AiSdkStreamResult;
    readonly iterator: AsyncIterator<AiSdkStreamPart>;
    readonly buffered: readonly AiSdkStreamPart[];
}

/**
 * Convert a list of turn tool definitions into an AI SDK ToolSet with no
 * `execute` handler, so `streamText` emits tool calls and stops after 1 step.
 */
export const toAiSdkTools = (definitions: readonly ToolDefinition[]): ToolSet => {
    const tools: ToolSet = {};
    for (const definition of definitions) {
        tools[definition.name] = tool({
            description: definition.description,
            inputSchema: jsonSchema(stripSchemaMeta(definition.inputSchema)),
        });
    }
    return tools;
};

/** OpenAI Responses `input_audio` limits (GPT-6.3): 50 MiB inline, 20 min per request */
export const OPENAI_AUDIO_MAX_BYTES = 50 * 1024 * 1024;
export const OPENAI_AUDIO_MAX_DURATION_SECONDS = 20 * 60;

const toOpenAIAudioPart = (part: UnifiedContentPart): { type: 'text'; text: string } => {
    const audioMime = toOpenAIAudioMimeType(part.mimeType);
    if (!audioMime) {
        return {
            type: 'text',
            text: `[audio omitted: unsupported type ${part.mimeType ?? 'unknown'}]`,
        };
    }
    if (!part.mediaData) {
        return {
            type: 'text',
            text: `[audio omitted: unavailable ${audioMime}]`,
        };
    }
    const sizeBytes = part.sizeBytes ?? Math.floor((part.mediaData.length * 3) / 4);
    if (sizeBytes > OPENAI_AUDIO_MAX_BYTES) {
        return {
            type: 'text',
            text: '[audio omitted: exceeds 50 MiB inline limit]',
        };
    }
    if (part.durationSeconds !== undefined && part.durationSeconds > OPENAI_AUDIO_MAX_DURATION_SECONDS) {
        return {
            type: 'text',
            text: '[audio omitted: exceeds 20 min duration limit]',
        };
    }
    return {
        type: 'text',
        text: `${OPENAI_INPUT_AUDIO_PREFIX}data:${audioMime};base64,${part.mediaData}`,
    };
};

const toUserContentParts = (
    parts: readonly UnifiedContentPart[],
    enableOpenAIAudio = false
): Exclude<UserContent, string> =>
    parts.map((part) =>
        match(part)
            .with({ type: 'text' }, (p) => ({
                type: 'text' as const,
                text: p.text ?? '',
            }))
            .with({ type: 'image' }, (p) => {
                // The model-facing derivative when one was made, else the original
                const image = modelImageOf(p);
                const mediaType = toVisionImageMimeType(image.mimeType);
                return mediaType
                    ? {
                          type: 'image' as const,
                          image: image.data,
                          mediaType,
                      }
                    : {
                          type: 'text' as const,
                          text: `[image omitted: unsupported type ${p.mimeType ?? 'unknown'}]`,
                      };
            })
            .with({ type: 'media' }, (p) => {
                if (enableOpenAIAudio && p.mimeType?.startsWith('audio/')) {
                    return toOpenAIAudioPart(p);
                }
                return {
                    type: 'text' as const,
                    text: `[media: ${p.mimeType ?? 'file'}]`,
                };
            })
            .exhaustive()
    );

/** Flatten user-role unified messages into AI SDK user content parts (for merging into one user message) */
export const toAiSdkUserParts = (
    messages: readonly UnifiedMessage[]
): Exclude<UserContent, string> =>
    messages
        .filter((msg) => msg.role === 'user')
        .flatMap((msg) => toUserContentParts(msg.content));

export interface ToAiSdkMessagesOptions {
    /** Anthropic rejects assistant turns with empty text */
    readonly dropEmptyAssistant?: boolean;
    /** Anthropic requires messages[0] to be a user turn */
    readonly ensureLeadingUser?: boolean;
    /** Encode inline audio parts with OpenAI Responses `input_audio` sentinel for relay-fetch */
    readonly enableOpenAIAudio?: boolean;
}

/**
 * Convert unified conversation messages into AI SDK `ModelMessage[]`.
 * System messages are skipped (each platform passes `systemPrompt` in the
 * shape its wire expects).
 */
export const toAiSdkMessages = (
    messages: readonly UnifiedMessage[],
    options: ToAiSdkMessagesOptions = {}
): ModelMessage[] => {
    const result: ModelMessage[] = [];

    for (const msg of messages) {
        match(msg)
            .with({ role: 'user' }, (m) => {
                result.push({
                    role: 'user',
                    content: toUserContentParts(m.content, options.enableOpenAIAudio === true),
                });
            })
            .with({ role: 'assistant' }, (m) => {
                const textContent = m.content
                    .map((part) =>
                        match(part)
                            .with({ type: 'text' }, (p) => p.text ?? '')
                            .with({ type: 'image' }, () => '[assistant image]')
                            .with({ type: 'media' }, () => '[assistant media]')
                            .exhaustive()
                    )
                    .join('\n');

                if (options.dropEmptyAssistant && textContent.trim().length === 0) {
                    return;
                }
                result.push({
                    role: 'assistant',
                    content: textContent,
                });
            })
            .with({ role: 'system' }, () => {
                // System prompt is supplied separately per platform
            })
            .exhaustive();
    }

    if (options.ensureLeadingUser && result.length > 0 && result[0]?.role !== 'user') {
        result.unshift({
            role: 'user',
            content: '[conversation continues]',
        });
    }

    return result;
};

/**
 * Silence unhandled rejections on derived `streamText` promises when a round
 * fails before opening or is aborted.
 */
const silenceDerivedPromises = (result: AiSdkStreamResult): void => {
    void Promise.resolve(result.response).catch(() => undefined);
    void Promise.resolve(result.usage).catch(() => undefined);
    void Promise.resolve(result.finishReason).catch(() => undefined);
};

/**
 * Pull from `result.fullStream` until `start-step` (meaning the HTTP response
 * headers succeeded) or an early `error` part arrives. Throwing the early
 * `error` here lets `BasePlatform.sendWithRetry` and 400 fallback loops catch
 * HTTP 400/429/5xx cleanly before a single chunk is yielded downstream.
 */
export const openAiSdkStream = async (result: AiSdkStreamResult): Promise<OpenedAiSdkStream> => {
    silenceDerivedPromises(result);
    const iterator = result.fullStream[Symbol.asyncIterator]();
    const buffered: AiSdkStreamPart[] = [];

    for (;;) {
        const next = await iterator.next();
        if (next.done) {
            return { result, iterator, buffered };
        }
        const part = next.value;
        if (part.type === 'error') {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
        }
        buffered.push(part);
        if (part.type === 'start-step' || part.type === 'finish' || part.type === 'abort') {
            return { result, iterator, buffered };
        }
    }
};

/**
 * Iterate over an `OpenedAiSdkStream`, replaying the buffered header events
 * first and throwing on any stream-level `error` part.
 */
export async function* iterateOpenedAiSdkStream(
    opened: OpenedAiSdkStream
): AsyncGenerator<AiSdkStreamPart, void, undefined> {
    for (const part of opened.buffered) {
        if (part.type === 'error') {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
        }
        yield part;
    }
    for (;;) {
        const next = await opened.iterator.next();
        if (next.done) return;
        const part = next.value;
        if (part.type === 'error') {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
        }
        yield part;
    }
}

/**
 * Read a tool call's input as a JSON string: AI SDK delivers parsed `input`
 * objects (or a raw string on invalid JSON), while our tool dispatcher takes
 * `argumentsJson`.
 */
export const toolInputToJson = (input: unknown): string => {
    if (typeof input === 'string') return input;
    if (input === undefined) return '{}';
    try {
        return JSON.stringify(input);
    } catch {
        return '{}';
    }
};
