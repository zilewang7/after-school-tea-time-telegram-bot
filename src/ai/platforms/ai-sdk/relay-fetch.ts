/**
 * Custom `fetch` adapters for Vercel AI SDK providers talking to relays
 * (ephone, xAI, Anthropic, DeepSeek).
 *
 * Responsibilities:
 * - Outgoing JSON body normalization: strip AI SDK's implicit `tool_choice: 'auto'`
 *   (and `{ type: 'auto' }`) so relays and wire tests see omitted `tool_choice`
 *   when tools are active; unwrap OpenAI `ephone` developer/assistant replay
 *   sentinels into exact `{ role, content }` items; keep `strict: false` on OpenAI
 *   function tools.
 * - Responses SSE normalization (OpenAI & Grok): synthesize missing
 *   `response.output_item.added` frames before `output_text.delta` /
 *   `reasoning*_text.delta` so relays that omit `added` never trigger AI SDK's
 *   `text/reasoning part not found` error.
 * - Anthropic SSE normalization: drop unknown named SSE event types (such as
 *   `relay_heartbeat`) that fail `@ai-sdk/anthropic`'s strict event schema, and
 *   quarantine malformed `tool_use` `input_json_delta` sequences before AI SDK
 *   rejects them or quotes private input in error messages.
 */
import { isJsonObject } from '../../../shared/json-object.js';

/** Sentinel prefix for OpenAI ephone developer replay messages */
export const EPHONE_DEVELOPER_PREFIX = '\u0000__EPHONE_DEVELOPER__\u0000';

/** Sentinel prefix for OpenAI ephone assistant replay messages */
export const EPHONE_ASSISTANT_PREFIX = '\u0000__EPHONE_ASSISTANT__\u0000';

/** Sentinel prefix for OpenAI Responses `input_audio` data URL parts */
export const OPENAI_INPUT_AUDIO_PREFIX = '\u0000__OPENAI_INPUT_AUDIO__\u0000';

const ANTHROPIC_KNOWN_SSE_TYPES = new Set([
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'error',
    'message_delta',
    'message_stop',
    'ping',
]);

type FetchFunction = typeof globalThis.fetch;
type JsonBodyTransform = (body: Record<string, unknown>) => void;
type SseFrameHandler = (frame: string, emit: (outFrame: string) => void) => void;

const isRecordJsonObject = (text: string): boolean => {
    try {
        return isJsonObject(JSON.parse(text));
    } catch {
        return false;
    }
};

const parseSseFrameData = (frame: string): Record<string, unknown> | null => {
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
        }
    }
    if (dataLines.length === 0) return null;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') return null;
    try {
        const parsed: unknown = JSON.parse(payload);
        return isJsonObject(parsed) ? parsed : null;
    } catch {
        return null;
    }
};

const formatNamedSseFrame = (event: Record<string, unknown>): string => {
    const type = typeof event.type === 'string' ? event.type : '';
    const prefix = type ? `event: ${type}\n` : '';
    return `${prefix}data: ${JSON.stringify(event)}`;
};

const wrapSseResponse = (
    response: Response,
    createHandler: () => { onFrame: SseFrameHandler; onFlush?: (emit: (outFrame: string) => void) => void }
): Response => {
    // All 4 AI SDK platforms only open streaming requests; some relays and
    // offline stubs answer HTTP 200 SSE streams with `application/json`.
    if (!response.ok || response.body === null) {
        return response;
    }

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const handler = createHandler();
    let buffer = '';

    const transform = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            const emit = (frame: string) => {
                controller.enqueue(encoder.encode(`${frame}\n\n`));
            };
            buffer += decoder.decode(chunk, { stream: true }).replaceAll('\r\n', '\n');
            let boundary = buffer.indexOf('\n\n');
            while (boundary !== -1) {
                const frame = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                if (frame.trim().length > 0) {
                    handler.onFrame(frame, emit);
                }
                boundary = buffer.indexOf('\n\n');
            }
        },
        flush(controller) {
            const emit = (frame: string) => {
                controller.enqueue(encoder.encode(`${frame}\n\n`));
            };
            buffer += decoder.decode().replaceAll('\r\n', '\n');
            if (buffer.trim().length > 0) {
                handler.onFrame(buffer.trim(), emit);
            }
            handler.onFlush?.(emit);
        },
    });

    return new Response(response.body.pipeThrough(transform), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
};

/** Lone UTF-16 surrogates fail strict JSON parsers (e.g. DeepSeek serde_json) */
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const replaceLoneSurrogates = (_key: string, value: unknown): unknown =>
    typeof value === 'string' ? value.replace(LONE_SURROGATE_RE, '\uFFFD') : value;

const withTransformedJsonBody = (
    init: RequestInit | undefined,
    transform: JsonBodyTransform
): RequestInit | undefined => {
    if (!init || typeof init.body !== 'string') return init;
    try {
        const parsed: unknown = JSON.parse(init.body);
        if (!isJsonObject(parsed)) return init;
        transform(parsed);
        return { ...init, body: JSON.stringify(parsed, replaceLoneSurrogates) };
    } catch {
        return init;
    }
};

/** Remove AI SDK's implicit `tool_choice: 'auto'` / `{ type: 'auto' }` */
const stripAutoToolChoice = (body: Record<string, unknown>): void => {
    const choice = body.tool_choice;
    if (choice === 'auto') {
        delete body.tool_choice;
        return;
    }
    if (isJsonObject(choice) && choice.type === 'auto') {
        delete body.tool_choice;
    }
};

const extractSingleTextFromInputContent = (content: unknown): string | null => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content) || content.length !== 1) return null;
    const part = content[0];
    if (!isJsonObject(part)) return null;
    if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
        return part.text;
    }
    return null;
};

const unwrapOpenAIInputAudioContent = (content: unknown): unknown => {
    if (typeof content === 'string') {
        if (!content.startsWith(OPENAI_INPUT_AUDIO_PREFIX)) return content;
        return [
            {
                type: 'input_audio',
                audio_url: content.slice(OPENAI_INPUT_AUDIO_PREFIX.length),
            },
        ];
    }
    if (!Array.isArray(content)) return content;
    let changed = false;
    const mapped = content.map((part) => {
        if (
            isJsonObject(part) &&
            (part.type === 'input_text' || part.type === 'text') &&
            typeof part.text === 'string' &&
            part.text.startsWith(OPENAI_INPUT_AUDIO_PREFIX)
        ) {
            changed = true;
            return {
                type: 'input_audio',
                audio_url: part.text.slice(OPENAI_INPUT_AUDIO_PREFIX.length),
            };
        }
        return part;
    });
    return changed ? mapped : content;
};

export const rewriteOpenAIRequestBody = (body: Record<string, unknown>): void => {
    stripAutoToolChoice(body);

    if (Array.isArray(body.tools)) {
        for (const tool of body.tools) {
            if (isJsonObject(tool) && tool.type === 'function' && tool.strict === undefined) {
                tool.strict = false;
            }
        }
    }

    if (Array.isArray(body.input)) {
        body.input = body.input.map((item) => {
            if (!isJsonObject(item)) return item;
            const text = extractSingleTextFromInputContent(item.content);
            if (text !== null) {
                if (text.startsWith(EPHONE_DEVELOPER_PREFIX)) {
                    return {
                        role: 'developer',
                        content: text.slice(EPHONE_DEVELOPER_PREFIX.length),
                    };
                }
                if (text.startsWith(EPHONE_ASSISTANT_PREFIX)) {
                    return {
                        role: 'assistant',
                        content: text.slice(EPHONE_ASSISTANT_PREFIX.length),
                    };
                }
            }
            const rewrittenContent = unwrapOpenAIInputAudioContent(item.content);
            return rewrittenContent === item.content ? item : { ...item, content: rewrittenContent };
        });
    }
};

const createResponsesSseHandler = () => {
    const seenItemIds = new Set<string>();
    const seenReasoningParts = new Set<string>();
    return {
        onFrame: (frame: string, emit: (outFrame: string) => void) => {
            const data = parseSseFrameData(frame);
            if (data === null || typeof data.type !== 'string') {
                emit(frame);
                return;
            }

            if (
                (data.type === 'response.output_item.added' || data.type === 'response.output_item.done') &&
                isJsonObject(data.item) &&
                typeof data.item.id === 'string'
            ) {
                seenItemIds.add(data.item.id);
                emit(frame);
                return;
            }

            if (data.type === 'response.reasoning_summary_part.added') {
                const itemId = typeof data.item_id === 'string' ? data.item_id : 'rs_synthetic';
                const summaryIndex = typeof data.summary_index === 'number' ? data.summary_index : 0;
                seenReasoningParts.add(`${itemId}:${summaryIndex}`);
                emit(frame);
                return;
            }

            if (data.type === 'response.output_text.delta') {
                const hasItemId = typeof data.item_id === 'string' && data.item_id.length > 0;
                const itemId = hasItemId && typeof data.item_id === 'string' ? data.item_id : 'msg_synthetic';
                const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
                if (!seenItemIds.has(itemId)) {
                    seenItemIds.add(itemId);
                    emit(
                        formatNamedSseFrame({
                            type: 'response.output_item.added',
                            output_index: outputIndex,
                            item: {
                                id: itemId,
                                type: 'message',
                                role: 'assistant',
                                status: 'in_progress',
                                content: [],
                            },
                        })
                    );
                }
                if (!hasItemId || typeof data.output_index !== 'number' || typeof data.content_index !== 'number') {
                    emit(
                        formatNamedSseFrame({
                            ...data,
                            item_id: itemId,
                            output_index: outputIndex,
                            content_index: typeof data.content_index === 'number' ? data.content_index : 0,
                        })
                    );
                    return;
                }
                emit(frame);
                return;
            }

            if (data.type === 'response.reasoning_summary_text.delta' || data.type === 'response.reasoning_text.delta') {
                const hasItemId = typeof data.item_id === 'string' && data.item_id.length > 0;
                const itemId = hasItemId && typeof data.item_id === 'string' ? data.item_id : 'rs_synthetic';
                const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
                const summaryIndex = typeof data.summary_index === 'number' ? data.summary_index : 0;
                if (!seenItemIds.has(itemId)) {
                    seenItemIds.add(itemId);
                    emit(
                        formatNamedSseFrame({
                            type: 'response.output_item.added',
                            output_index: outputIndex,
                            item: {
                                id: itemId,
                                type: 'reasoning',
                                summary: [],
                            },
                        })
                    );
                }
                const partKey = `${itemId}:${summaryIndex}`;
                if (data.type === 'response.reasoning_summary_text.delta' && !seenReasoningParts.has(partKey)) {
                    seenReasoningParts.add(partKey);
                    emit(
                        formatNamedSseFrame({
                            type: 'response.reasoning_summary_part.added',
                            item_id: itemId,
                            output_index: outputIndex,
                            summary_index: summaryIndex,
                            part: { type: 'summary_text', text: '' },
                        })
                    );
                }
                if (!hasItemId || typeof data.output_index !== 'number') {
                    emit(
                        formatNamedSseFrame({
                            ...data,
                            item_id: itemId,
                            output_index: outputIndex,
                            ...(data.type === 'response.reasoning_summary_text.delta'
                                ? { summary_index: summaryIndex }
                                : {}),
                        })
                    );
                    return;
                }
                emit(frame);
                return;
            }

            emit(frame);
        },
    };
};

interface PendingToolBlock {
    readonly id: string;
    partialJson: string;
    readonly frames: string[];
}

const createAnthropicSseHandler = (
    onBrokenToolJson?: (toolCallId: string, rawJson: string) => void
) => {
    const pendingBlocks = new Map<number, PendingToolBlock>();

    const flushBlock = (index: number, emit: (outFrame: string) => void): void => {
        const block = pendingBlocks.get(index);
        if (!block) return;
        pendingBlocks.delete(index);

        if (block.partialJson.length === 0 || isRecordJsonObject(block.partialJson)) {
            for (const buffered of block.frames) {
                emit(buffered);
            }
            return;
        }

        // Malformed JSON: drop the broken delta frames so `@ai-sdk/anthropic`
        // keeps `{}` as the tool_use input and never leaks private text in errors.
        onBrokenToolJson?.(block.id, block.partialJson);
    };

    return {
        onFrame: (frame: string, emit: (outFrame: string) => void) => {
            const data = parseSseFrameData(frame);
            if (data === null || typeof data.type !== 'string' || !ANTHROPIC_KNOWN_SSE_TYPES.has(data.type)) {
                return;
            }

            if (
                data.type === 'content_block_start' &&
                typeof data.index === 'number' &&
                isJsonObject(data.content_block) &&
                data.content_block.type === 'tool_use' &&
                typeof data.content_block.id === 'string'
            ) {
                pendingBlocks.set(data.index, {
                    id: data.content_block.id,
                    partialJson: '',
                    frames: [],
                });
                emit(frame);
                return;
            }

            if (
                data.type === 'content_block_delta' &&
                typeof data.index === 'number' &&
                isJsonObject(data.delta) &&
                data.delta.type === 'input_json_delta' &&
                typeof data.delta.partial_json === 'string'
            ) {
                const block = pendingBlocks.get(data.index);
                if (block) {
                    block.partialJson += data.delta.partial_json;
                    block.frames.push(frame);
                    return;
                }
            }

            if (data.type === 'content_block_stop' && typeof data.index === 'number' && pendingBlocks.has(data.index)) {
                flushBlock(data.index, emit);
                emit(frame);
                return;
            }

            emit(frame);
        },
        onFlush: (emit: (outFrame: string) => void) => {
            for (const index of Array.from(pendingBlocks.keys())) {
                flushBlock(index, emit);
            }
        },
    };
};

/** OpenAI Responses fetch: ephone replay unwrapping + auto tool_choice strip + SSE added synthesis */
export const createOpenAIRelayFetch = (): FetchFunction => async (input, init) => {
    const response = await globalThis.fetch(input, withTransformedJsonBody(init, rewriteOpenAIRequestBody));
    return wrapSseResponse(response, createResponsesSseHandler);
};

/** Grok Responses fetch: auto tool_choice strip + SSE added synthesis */
export const createGrokRelayFetch = (): FetchFunction => async (input, init) => {
    const response = await globalThis.fetch(input, withTransformedJsonBody(init, stripAutoToolChoice));
    return wrapSseResponse(response, createResponsesSseHandler);
};

/** Anthropic Messages fetch: auto tool_choice strip + unknown SSE drop + broken tool JSON quarantine */
export const createAnthropicRelayFetch = (
    onBrokenToolJson?: (toolCallId: string, rawJson: string) => void
): FetchFunction => async (input, init) => {
    const response = await globalThis.fetch(input, withTransformedJsonBody(init, stripAutoToolChoice));
    return wrapSseResponse(response, () => createAnthropicSseHandler(onBrokenToolJson));
};

/** DeepSeek Chat Completions fetch: strip implicit `tool_choice: 'auto'` */
export const createDeepSeekRelayFetch = (): FetchFunction => async (input, init) =>
    globalThis.fetch(input, withTransformedJsonBody(init, stripAutoToolChoice));
