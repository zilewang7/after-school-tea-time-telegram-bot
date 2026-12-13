/**
 * Anthropic (Claude) platform implementation powered by Vercel AI SDK
 * (`@ai-sdk/anthropic` Messages API) with unified live-streaming `runToolBudgetLoop`.
 *
 * Web search: the default relay only *emulates* Anthropic's server-side
 * web_search — it echoes the user message as the query and dumps raw results
 * without synthesis. So this platform runs our client-side tool loop instead.
 */
import { createAnthropic, type AnthropicProvider } from '@ai-sdk/anthropic';
import { streamText, type ModelMessage, type ToolSet } from 'ai';
import { BasePlatform } from './base-platform.js';
import { capabilitiesOf, resolveRuntimeTraits } from '../model-traits.js';
import { runToolBudgetLoop, type RoundTextSeparator, type TurnTools } from '../tools/index.js';
import {
    capRequestImages,
    createAnthropicRelayFetch,
    createImageCapState,
    lowerImageSideAfter,
    openAiSdkStream,
    toAiSdkMessages,
    toAiSdkTools,
    type CappedRequest,
    type ImageCapState,
    type ImageShrinker,
    type OpenedAiSdkStream,
} from './ai-sdk/index.js';
import { shrinkImageForPlatform } from '../../services/model-image/model-image-service.js';
import {
    buildAnthropicToolResultMessage,
    streamAnthropicRound,
    type AnthropicRound,
} from './anthropic/anthropic-tool-round.js';
import { lowerMaxTokensAfter, maxTokensWireOf, type MaxTokensWire } from './anthropic/anthropic-max-tokens.js';
import type { UsageSink } from '../usage/usage-types.js';
import {
    anthropicEffortOf,
    effortWireOf,
    errorTextOf,
    isParamRejection,
    logEffortFallback,
    type EffortWire,
} from './thinking-effort-wire.js';
import type {
    InterjectionHook,
    PlatformType,
    UnifiedMessage,
    PlatformConfig,
    StreamChunk,
    ModelCapabilities,
} from '../types.js';

/** Matches the API version our relay expects (tested in platform-thinking-wire.mts) */
const ANTHROPIC_API_VERSION = '2026-10-21';

/** A 400 that blames the requested effort; every other status keeps its classification */
const EFFORT_REJECTION = /effort|output[_\s]?config/i;

/**
 * `@ai-sdk/anthropic` appends `/messages` to `baseURL` (unlike `@anthropic-ai/sdk`
 * which appended `/v1/messages`), so ensure a trailing `/v1` segment is present.
 */
const normalizeAnthropicBaseUrl = (raw: string | undefined): string => {
    const base = (raw || 'https://api.anthropic.com').replace(/\/+$/, '');
    return base.endsWith('/v1') ? base : `${base}/v1`;
};

const dropEffortAfter = (
    thinking: EffortWire | null,
    model: string,
    error: unknown,
    usageSink?: UsageSink
): boolean => {
    if (
        thinking === null ||
        thinking.degraded ||
        thinking.mode !== 'explicit' ||
        !isParamRejection(error, EFFORT_REJECTION)
    ) {
        return false;
    }
    thinking.degraded = true;
    logEffortFallback('anthropic', model, thinking.value ?? 'explicit', 'adaptive thinking', error);
    usageSink?.noteCapabilityEvent({
        kind: 'effort_rejected',
        effort: thinking.value ?? 'explicit',
        fallback: null,
    });
    return true;
};

interface RequestOptions {
    model: string;
    systemPrompt?: string;
    timeout: number;
    maxRetries: number;
    signal?: AbortSignal;
    usageSink?: UsageSink;
    /** The reply's thinking effort; null keeps the legacy adaptive-only request */
    thinking: EffortWire | null;
    /** The reply's max_tokens; every round of the reply shares it and its downgrade */
    output: MaxTokensWire;
    /** The reply's image limits and the replacements made under them (audit P2-18) */
    imageCap: ImageCapState;
    /** Optional mid-turn interjection hook */
    interjection?: InterjectionHook;
    /** Optional tool-loop deadline override in ms */
    toolLoopDeadlineMs?: number;
    /** Optional tool-loop wall-clock ceiling override in ms */
    toolLoopWallMs?: number;
}

export interface AnthropicPlatformOptions {
    /** Shrinks an image over the request limits; the sidecar by default */
    readonly shrinkImage?: ImageShrinker;
}

export class AnthropicPlatform extends BasePlatform {
    readonly type: PlatformType = 'anthropic';
    private readonly provider: AnthropicProvider;
    private readonly brokenToolJsonById = new Map<string, string>();
    private readonly shrinkImage: ImageShrinker;

    constructor(options: AnthropicPlatformOptions = {}) {
        super();
        this.shrinkImage = options.shrinkImage ?? shrinkImageForPlatform;
        const rawBase =
            process.env.ANTHROPIC_API_URL ||
            process.env.OPENAI_API_URL?.replace(/\/v1\/?$/, '') ||
            undefined;
        const baseURL = normalizeAnthropicBaseUrl(rawBase);
        const apiKey = process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || '';

        // Passing `authToken` (as a function so an empty test key still uses Bearer
        // instead of falling back to x-api-key) + explicit anthropic-version header
        // preserves exact relay compatibility.
        this.provider = createAnthropic({
            baseURL,
            authToken: () => apiKey,
            headers: {
                'anthropic-version': ANTHROPIC_API_VERSION,
            },
            fetch: createAnthropicRelayFetch((toolCallId, rawJson) => {
                if (this.brokenToolJsonById.size >= 128) {
                    this.brokenToolJsonById.clear();
                }
                this.brokenToolJsonById.set(toolCallId, rawJson);
            }),
        });
        console.log(`[anthropic] Using Anthropic API at ${baseURL}`);
    }

    getModelCapabilities(model: string): ModelCapabilities {
        return capabilitiesOf(resolveRuntimeTraits(model));
    }

    async sendMessage(
        messages: UnifiedMessage[],
        config: PlatformConfig
    ): Promise<AsyncIterable<StreamChunk>> {
        const { model, systemPrompt, timeout = 85000, maxRetries = 3, signal, tools, usageSink } = config;
        const traits = config.traits ?? resolveRuntimeTraits(model);

        this.logMessageContents(messages);
        console.log(`[anthropic] Using model: ${model}`);

        const sdkMessages = toAiSdkMessages(messages, {
            dropEmptyAssistant: true,
            ensureLeadingUser: true,
        });
        const options: RequestOptions = {
            model,
            systemPrompt,
            timeout,
            maxRetries,
            signal,
            usageSink,
            thinking: effortWireOf(config),
            output: maxTokensWireOf(model, traits),
            imageCap: createImageCapState(),
            interjection: config.interjection,
            toolLoopDeadlineMs: config.toolLoopDeadlineMs,
            toolLoopWallMs: config.toolLoopWallMs,
        };

        if (tools && tools.definitions.length > 0) {
            return this.sendMessageWithTools(sdkMessages, tools, options);
        }
        return this.sendWithoutTools(sdkMessages, options);
    }

    private openOneAttempt(
        messages: readonly ModelMessage[],
        tools: ToolSet | undefined,
        options: RequestOptions,
        roundOptions: { forceNoTools?: boolean },
        attemptSignal: AbortSignal
    ): Promise<OpenedAiSdkStream> {
        const effort =
            options.thinking === null || options.thinking.degraded
                ? null
                : options.thinking.mode === 'explicit' && options.thinking.value !== null
                  ? anthropicEffortOf(options.thinking.value)
                  : null;

        const anthropicOptions = {
            thinking: { type: 'adaptive' as const, display: 'summarized' as const },
            sendReasoning: true,
            ...(effort === null ? {} : { effort }),
        };

        const result = streamText({
            model: this.provider.messages(options.model),
            maxOutputTokens: options.output.maxTokens,
            ...(options.systemPrompt ? { system: options.systemPrompt } : {}),
            messages: [...messages],
            ...(tools !== undefined
                ? {
                      tools,
                      ...(roundOptions.forceNoTools ? { toolChoice: 'none' as const } : {}),
                  }
                : {}),
            providerOptions: { anthropic: anthropicOptions },
            maxRetries: 0,
            abortSignal: attemptSignal,
            includeRawChunks: true,
            onError: () => undefined,
        });
        return openAiSdkStream(result);
    }

    /** The round's messages with every image inside the request limits */
    private capImages(messages: readonly ModelMessage[], options: RequestOptions): Promise<CappedRequest> {
        return capRequestImages(messages, options.imageCap, {
            shrink: this.shrinkImage,
            logPrefix: '[anthropic]',
            ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
    }

    /**
     * After an image-size 400, lower the reply's image side once; true only
     * when that replaces an image the failed request still carried, so a
     * retry can differ from it.
     */
    private async lowerImageSideAfter(
        messages: readonly ModelMessage[],
        sentReplacedCount: number,
        options: RequestOptions,
        error: unknown
    ): Promise<boolean> {
        if (!lowerImageSideAfter(options.imageCap, error)) return false;
        const recapped = await this.capImages(messages, options);
        if (recapped.replacedCount <= sentReplacedCount) return false;
        console.warn(
            `[anthropic] ${options.model} rejected an image size; retrying with images capped at ` +
                `${recapped.limits.maxSide}px: ${errorTextOf(error).slice(0, 200)}`
        );
        return true;
    }

    /**
     * One Messages request with reply-wide one-shot downgrades for `max_tokens`,
     * `output_config.effort` and the image side, in any order. Images over the
     * request limits are replaced before every attempt.
     */
    private async openRoundStream(
        messages: readonly ModelMessage[],
        tools: ToolSet | undefined,
        options: RequestOptions,
        roundOptions: { forceNoTools?: boolean }
    ): Promise<OpenedAiSdkStream> {
        const capped = await this.capImages(messages, options);
        const open = () =>
            this.sendWithRetry(
                (attemptSignal) => this.openOneAttempt(capped.messages, tools, options, roundOptions, attemptSignal),
                { timeout: options.timeout, maxRetries: options.maxRetries, signal: options.signal }
            );
        try {
            return await open();
        } catch (error) {
            const lowered =
                lowerMaxTokensAfter(options.output, options.model, error, options.usageSink) ||
                dropEffortAfter(options.thinking, options.model, error, options.usageSink) ||
                (await this.lowerImageSideAfter(messages, capped.replacedCount, options, error));
            if (!lowered) throw error;
            return await this.openRoundStream(messages, tools, options, roundOptions);
        }
    }

    private async *streamRound(
        messages: readonly ModelMessage[],
        tools: ToolSet | undefined,
        options: RequestOptions,
        roundOptions: { forceNoTools?: boolean } = {},
        separator?: RoundTextSeparator
    ): AsyncGenerator<StreamChunk, AnthropicRound, undefined> {
        const opened = await this.openRoundStream(messages, tools, options, roundOptions);
        const round = yield* streamAnthropicRound(opened, separator, (toolCallId) => {
            const rawJson = this.brokenToolJsonById.get(toolCallId);
            if (rawJson !== undefined) {
                this.brokenToolJsonById.delete(toolCallId);
            }
            return rawJson;
        });
        options.usageSink?.addRound(round.usage);
        if (round.stopReason === 'max_tokens') {
            options.usageSink?.noteCapabilityEvent({
                kind: 'output_truncated',
                reason: 'max_tokens',
                limit: options.output.maxTokens,
            });
        }
        return round;
    }

    private async *sendWithoutTools(
        messages: readonly ModelMessage[],
        options: RequestOptions
    ): AsyncGenerator<StreamChunk, void, undefined> {
        yield* this.streamRound(messages, undefined, options);
        yield { type: 'done' };
    }

    /**
     * Live-streaming client tool loop (`runToolBudgetLoop`): each tool_use turn
     * is replayed verbatim from AI SDK `response.messages` (preserving thinking
     * signatures and `redacted_thinking`), answered by one tool message; the
     * final round sets `toolChoice: 'none'`.
     */
    private async *sendMessageWithTools(
        initialMessages: readonly ModelMessage[],
        tools: TurnTools,
        options: RequestOptions
    ): AsyncGenerator<StreamChunk, void, undefined> {
        const sdkTools = toAiSdkTools(tools.definitions);
        let currentMessages: ModelMessage[] = [...initialMessages];

        const runRound = (
            forceNoTools: boolean,
            separator: RoundTextSeparator
        ): AsyncGenerator<StreamChunk, AnthropicRound, undefined> =>
            this.streamRound(currentMessages, sdkTools, options, { forceNoTools }, separator);

        yield* runToolBudgetLoop<AnthropicRound>({
            tools,
            signal: options.signal,
            interjection: options.interjection,
            ...(options.toolLoopDeadlineMs === undefined ? {} : { deadlineMs: options.toolLoopDeadlineMs }),
            ...(options.toolLoopWallMs === undefined ? {} : { wallMs: options.toolLoopWallMs }),
            logPrefix: '[anthropic]',
            streamRound: async function* (_roundIndex, mode, separator) {
                const round = yield* runRound(mode === 'final', separator);
                // Only a turn that stopped for tool_use asks for tools: a
                // max_tokens cut can leave a half-written tool_use behind
                return round.stopReason === 'tool_use' ? round : { ...round, toolCalls: [] };
            },
            appendRound: (round, executedCalls, _nextMode, interjections) => {
                // Keep tool_result blocks strictly before any interjected user content:
                // @ai-sdk/anthropic merges adjacent tool + user messages in order.
                currentMessages = [
                    ...currentMessages,
                    ...round.responseMessages,
                    buildAnthropicToolResultMessage(executedCalls),
                    ...(interjections.length > 0 ? toAiSdkMessages(interjections) : []),
                ];
            },
        });
    }
}
