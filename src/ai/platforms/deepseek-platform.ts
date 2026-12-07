/**
 * DeepSeek platform implementation powered by Vercel AI SDK (`@ai-sdk/deepseek`
 * Chat Completions) with unified live-streaming `runToolBudgetLoop`.
 */
import { createDeepSeek, type DeepSeekProvider } from '@ai-sdk/deepseek';
import { streamText, type ModelMessage, type ToolSet, type UserContent } from 'ai';
import { match } from 'ts-pattern';
import { BasePlatform } from './base-platform.js';
import { mergeConsecutiveMessages } from '../message-transformer.js';
import { capabilitiesOf, resolveRuntimeTraits } from '../model-traits.js';
import {
    modelImagesIntro,
    modelImagesOf,
    runToolBudgetLoop,
    toolResultText,
    type ExecutedToolCall,
    type RoundTextSeparator,
    type ToolCall,
    type TurnTools,
} from '../tools/index.js';
import {
    createDeepSeekRelayFetch,
    iterateOpenedAiSdkStream,
    openAiSdkStream,
    toAiSdkMessages,
    toAiSdkTools,
    toAiSdkUserParts,
    toolInputToJson,
    type OpenedAiSdkStream,
} from './ai-sdk/index.js';
import { normalizeChatCompletionsUsage } from '../usage/normalize-chat-completions.js';
import type { RoundUsage, UsageSink } from '../usage/usage-types.js';
import { isJsonObject } from '../../shared/json-object.js';
import {
    effortWireOf,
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

type DeepSeekReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

interface DeepSeekThinkingProviderOptions {
    readonly thinking?: { readonly type: 'enabled' | 'disabled' };
    readonly reasoningEffort?: DeepSeekReasoningEffort;
}

/** A 400 that blames the thinking params; every other status keeps its classification */
const EFFORT_REJECTION = /thinking|reasoning|effort/i;

const deepseekReasoningEffortOf = (value: string): DeepSeekReasoningEffort | null =>
    match(value.toLowerCase())
        .returnType<DeepSeekReasoningEffort | null>()
        .with('low', () => 'low')
        .with('medium', () => 'medium')
        .with('high', () => 'high')
        .with('xhigh', () => 'xhigh')
        .with('max', () => 'max')
        .otherwise(() => null);

interface DeepSeekRound {
    readonly toolCalls: readonly ToolCall[];
    readonly responseMessages: readonly ModelMessage[];
    readonly usage: RoundUsage | null;
    readonly finishReason: string | null;
}

const buildDeepSeekToolFollowup = (
    responseMessages: readonly ModelMessage[],
    executedCalls: readonly ExecutedToolCall[],
    supportsImageInput: boolean,
    interjections: readonly UnifiedMessage[] = []
): ModelMessage[] => {
    const toolMessage: ModelMessage = {
        role: 'tool',
        content: executedCalls.map(({ call, result }) => ({
            type: 'tool-result' as const,
            toolCallId: call.id,
            toolName: call.name,
            output: {
                type: 'text' as const,
                value: toolResultText(result),
            },
        })),
    };

    const messages: ModelMessage[] = [...responseMessages, toolMessage];
    const trailingUserParts: Exclude<UserContent, string> = [];
    if (supportsImageInput) {
        const images = modelImagesOf(executedCalls);
        if (images.length > 0) {
            trailingUserParts.push(
                { type: 'text', text: modelImagesIntro(images) },
                ...images.map((image) => ({
                    type: 'image' as const,
                    image: image.data,
                    mediaType: image.mimeType,
                }))
            );
        }
    }
    if (interjections.length > 0) {
        // Merge tool-produced images and interjected turns into a single user message
        // so deepseek-reasoner (requiresMessageMerge) never sees adjacent user turns.
        trailingUserParts.push(...toAiSdkUserParts(interjections));
    }
    if (trailingUserParts.length > 0) {
        messages.push({
            role: 'user',
            content: trailingUserParts,
        });
    }
    return messages;
};

async function* streamDeepSeekRound(
    opened: OpenedAiSdkStream,
    roundIndex: number,
    separator?: RoundTextSeparator
): AsyncGenerator<StreamChunk, DeepSeekRound, undefined> {
    const toolCalls: ToolCall[] = [];
    let rawUsage: unknown;
    let rawFinishReason: string | null = null;

    for await (const part of iterateOpenedAiSdkStream(opened)) {
        if (part.type === 'reasoning-delta' && part.text) {
            yield { type: 'thinking', content: part.text };
            continue;
        }
        if (part.type === 'text-delta' && part.text) {
            const chunk: StreamChunk = { type: 'text', content: part.text };
            yield separator ? separator.apply(chunk) : chunk;
            continue;
        }
        if (part.type === 'tool-call') {
            toolCalls.push({
                id: part.toolCallId || `call_${roundIndex}_${toolCalls.length}`,
                name: part.toolName,
                argumentsJson: toolInputToJson(part.input),
            });
            continue;
        }
        if (part.type === 'raw' && isJsonObject(part.rawValue)) {
            if (part.rawValue.usage !== undefined && part.rawValue.usage !== null) {
                rawUsage = part.rawValue.usage;
            }
            const choices = Array.isArray(part.rawValue.choices) ? part.rawValue.choices : [];
            const firstChoice = isJsonObject(choices[0]) ? choices[0] : null;
            if (typeof firstChoice?.finish_reason === 'string') {
                rawFinishReason = firstChoice.finish_reason;
            }
        }
    }

    const response = await Promise.resolve(opened.result.response).catch(() => null);
    return {
        toolCalls,
        responseMessages: response?.messages ?? [],
        usage: normalizeChatCompletionsUsage(rawUsage),
        finishReason: rawFinishReason,
    };
}

export class DeepSeekPlatform extends BasePlatform {
    readonly type: PlatformType = 'deepseek';
    private readonly provider: DeepSeekProvider;

    constructor() {
        super();
        const baseURL = process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1';
        const apiKey = process.env.DEEPSEEK_API_KEY;
        const relayFetch = createDeepSeekRelayFetch();

        // Fall back to OpenAI credentials when DEEPSEEK_API_KEY is unset
        if (apiKey) {
            this.provider = createDeepSeek({ baseURL, apiKey, fetch: relayFetch });
            console.log(`[deepseek] Using DeepSeek API at ${baseURL}`);
        } else {
            const fallbackKey = process.env.OPENAI_API_KEY;
            if (!fallbackKey) {
                throw new Error('The DEEPSEEK_API_KEY environment variable is missing or empty');
            }
            this.provider = createDeepSeek({
                baseURL: process.env.OPENAI_API_URL,
                apiKey: fallbackKey,
                fetch: relayFetch,
            });
            console.log('[deepseek] Falling back to OpenAI API');
        }
    }

    getModelCapabilities(model: string): ModelCapabilities {
        return capabilitiesOf(resolveRuntimeTraits(model));
    }

    async sendMessage(
        messages: UnifiedMessage[],
        config: PlatformConfig
    ): Promise<AsyncIterable<StreamChunk>> {
        const { model, systemPrompt, timeout = 85000, maxRetries = 3, signal, tools, usageSink } = config;
        const capabilities = capabilitiesOf(config.traits ?? resolveRuntimeTraits(model));

        this.logMessageContents(messages);
        console.log(`[deepseek] Using model: ${model}, requiresMessageMerge: ${capabilities.requiresMessageMerge}`);

        // Apply message merge if needed (for deepseek-reasoner)
        let processedMessages = messages;
        if (capabilities.requiresMessageMerge) {
            processedMessages = mergeConsecutiveMessages(messages);
        }

        const sdkMessages = toAiSdkMessages(processedMessages);
        const thinkingWire = effortWireOf(config);

        if (tools && tools.definitions.length > 0) {
            return this.sendMessageWithTools(
                sdkMessages,
                systemPrompt,
                model,
                capabilities.supportsImageInput,
                tools,
                timeout,
                maxRetries,
                signal,
                usageSink,
                thinkingWire,
                config.interjection,
                config.toolLoopDeadlineMs,
                config.toolLoopWallMs
            );
        }

        const opened = await this.openChatWithEffortFallback(
            () =>
                this.sendWithRetry(
                    (attemptSignal) =>
                        this.openRoundStream({
                            model,
                            messages: sdkMessages,
                            systemPrompt,
                            tools: undefined,
                            final: false,
                            thinkingWire,
                            attemptSignal,
                        }),
                    { timeout, maxRetries, signal }
                ),
            thinkingWire,
            model,
            usageSink
        );

        return this.streamPlainReply(opened, usageSink);
    }

    private thinkingOptionsOf(wire: EffortWire | null): DeepSeekThinkingProviderOptions | undefined {
        if (wire === null || wire.mode === 'default' || wire.degraded) return undefined;
        if (wire.mode === 'off') return { thinking: { type: 'disabled' } };
        if (wire.value === null) return { thinking: { type: 'enabled' } };
        const effort = deepseekReasoningEffortOf(wire.value);
        return {
            thinking: { type: 'enabled' },
            ...(effort === null ? {} : { reasoningEffort: effort }),
        };
    }

    private openRoundStream(params: {
        readonly model: string;
        readonly messages: readonly ModelMessage[];
        readonly systemPrompt: string | undefined;
        readonly tools: ToolSet | undefined;
        readonly final: boolean;
        readonly thinkingWire: EffortWire | null;
        readonly attemptSignal: AbortSignal;
    }): Promise<OpenedAiSdkStream> {
        const deepseekOptions = this.thinkingOptionsOf(params.thinkingWire);
        const result = streamText({
            model: this.provider.chat(params.model),
            ...(params.systemPrompt ? { system: params.systemPrompt } : {}),
            messages: [...params.messages],
            ...(params.tools !== undefined
                ? {
                      tools: params.tools,
                      ...(params.final ? { toolChoice: 'none' as const } : {}),
                  }
                : {}),
            ...(deepseekOptions !== undefined ? { providerOptions: { deepseek: { ...deepseekOptions } } } : {}),
            maxRetries: 0,
            abortSignal: params.attemptSignal,
            includeRawChunks: true,
            onError: () => undefined,
        });
        return openAiSdkStream(result);
    }

    private async openChatWithEffortFallback<T>(
        open: () => Promise<T>,
        wire: EffortWire | null,
        model: string,
        usageSink: UsageSink | undefined
    ): Promise<T> {
        try {
            return await open();
        } catch (error) {
            if (
                wire === null ||
                wire.degraded ||
                wire.mode === 'default' ||
                !isParamRejection(error, EFFORT_REJECTION)
            ) {
                throw error;
            }
            wire.degraded = true;
            logEffortFallback('deepseek', model, wire.value ?? wire.mode, 'the provider default', error);
            usageSink?.noteCapabilityEvent({
                kind: 'effort_rejected',
                effort: wire.value ?? wire.mode,
                fallback: null,
            });
            return await open();
        }
    }

    private async *streamPlainReply(
        opened: OpenedAiSdkStream,
        usageSink: UsageSink | undefined
    ): AsyncGenerator<StreamChunk, void, undefined> {
        const round = yield* streamDeepSeekRound(opened, 0);
        usageSink?.addRound(round.usage);
        if (round.finishReason === 'length') {
            usageSink?.noteCapabilityEvent({ kind: 'output_truncated', reason: 'length' });
        }
        yield { type: 'done' };
    }

    /**
     * Live-streaming client tool loop (`runToolBudgetLoop`): `@ai-sdk/deepseek`
     * replays `reasoning_content` + `tool_calls` from `response.messages` on
     * each follow-up round; the final round sets `toolChoice: 'none'`.
     */
    private async *sendMessageWithTools(
        initialMessages: readonly ModelMessage[],
        systemPrompt: string | undefined,
        model: string,
        supportsImageInput: boolean,
        tools: TurnTools,
        timeout: number,
        maxRetries: number,
        signal: AbortSignal | undefined,
        usageSink: UsageSink | undefined,
        thinkingWire: EffortWire | null,
        interjection: InterjectionHook | undefined,
        toolLoopDeadlineMs?: number,
        toolLoopWallMs?: number
    ): AsyncGenerator<StreamChunk, void, undefined> {
        const sdkTools = toAiSdkTools(tools.definitions);
        let currentMessages: ModelMessage[] = [...initialMessages];

        const openRound = (final: boolean): Promise<OpenedAiSdkStream> =>
            this.openChatWithEffortFallback(
                () =>
                    this.sendWithRetry(
                        (attemptSignal) =>
                            this.openRoundStream({
                                model,
                                messages: currentMessages,
                                systemPrompt,
                                tools: sdkTools,
                                final,
                                thinkingWire,
                                attemptSignal,
                            }),
                        { timeout, maxRetries, signal }
                    ),
                thinkingWire,
                model,
                usageSink
            );

        yield* runToolBudgetLoop<DeepSeekRound>({
            tools,
            signal,
            interjection,
            ...(toolLoopDeadlineMs === undefined ? {} : { deadlineMs: toolLoopDeadlineMs }),
            ...(toolLoopWallMs === undefined ? {} : { wallMs: toolLoopWallMs }),
            logPrefix: '[deepseek]',
            streamRound: async function* (roundIndex, mode, separator) {
                const opened = await openRound(mode === 'final');
                const round = yield* streamDeepSeekRound(opened, roundIndex, separator);
                usageSink?.addRound(round.usage);
                if (round.finishReason === 'length') {
                    usageSink?.noteCapabilityEvent({ kind: 'output_truncated', reason: 'length' });
                }
                return round;
            },
            appendRound: (round, executedCalls, _nextMode, interjections) => {
                currentMessages = [
                    ...currentMessages,
                    ...buildDeepSeekToolFollowup(
                        round.responseMessages,
                        executedCalls,
                        supportsImageInput,
                        interjections
                    ),
                ];
            },
        });
    }
}
