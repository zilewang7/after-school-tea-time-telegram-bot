/**
 * OpenAI platform implementation powered by Vercel AI SDK (`@ai-sdk/openai`
 * Responses API) with unified live-streaming `runToolBudgetLoop`.
 *
 * Image generation (`/picgpt`, `generate_image`) lives in `openai/openai-image.ts`.
 */
import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai';
import { streamText, type ModelMessage, type ToolSet } from 'ai';
import OpenAI from 'openai';
import { BasePlatform } from './base-platform.js';
import type { ModelEffort } from '../../config/model-capabilities.js';
import { imageModelChatError, isChatShapedRequest } from '../image-model-guard.js';
import { capabilitiesOf, resolveRuntimeTraits } from '../model-traits.js';
import { codePolicyDefaultEffortOf } from '../thinking-effort.js';
import { runToolBudgetLoop, type TurnTools } from '../tools/index.js';
import {
    EPHONE_DEVELOPER_PREFIX,
    createOpenAIRelayFetch,
    openAiSdkStream,
    toAiSdkMessages,
    toAiSdkTools,
    type OpenedAiSdkStream,
} from './ai-sdk/index.js';
import { generateOpenAIImage } from './openai/openai-image.js';
import {
    buildAiSdkToolRoundMessages,
    createResponsesThinkingState,
    OPENAI_FINAL_ROUND_NOTE_TEXT,
    streamResponsesRound,
    type ResponsesRound,
} from './openai/responses-tool-round.js';
import { normalizeResponsesUsage } from '../usage/normalize-responses.js';
import type { UsageSink } from '../usage/usage-types.js';
import { isJsonObject } from '../../shared/json-object.js';
import {
    effortWireOf,
    isParamRejection,
    logEffortFallback,
    nextLowerEffort,
    nextLowerEffortWithin,
    openAIReasoningEffortOf,
    type EffortWire,
    type OpenAIReasoningEffort,
} from './thinking-effort-wire.js';
import type {
    PlatformType,
    UnifiedMessage,
    PlatformConfig,
    StreamChunk,
    ModelCapabilities,
} from '../types.js';

interface ReasoningSpec {
    readonly effort?: OpenAIReasoningEffort;
    readonly summary: 'detailed';
}

interface OpenAIRequestParams {
    readonly model: string;
    readonly messages: readonly ModelMessage[];
    readonly instructions: string | undefined;
    readonly tools: ToolSet | undefined;
    readonly reasoning: ReasoningSpec | undefined;
}

/** A 400 that blames reasoning/effort; every other status keeps its classification */
const REASONING_REJECTION = /reasoning|effort/i;

const FINAL_ROUND_NOTE: ModelMessage = {
    role: 'user',
    content: `${EPHONE_DEVELOPER_PREFIX}${OPENAI_FINAL_ROUND_NOTE_TEXT}`,
};

const withReasoning = (
    params: OpenAIRequestParams,
    reasoning: ReasoningSpec | undefined
): OpenAIRequestParams => ({
    ...params,
    reasoning,
});

const extractImageFromOutput = async (item: unknown): Promise<Buffer | null> => {
    if (!isJsonObject(item) || item.type !== 'image_generation_call') return null;

    const result = item.result;
    if (typeof result === 'string' && result.length > 0) {
        if (result.startsWith('http')) {
            console.log('[openai] Downloading image from response output URL');
            const resp = await fetch(result);
            if (resp.ok) {
                const buf = Buffer.from(await resp.arrayBuffer());
                console.log('[openai] Image from output:', { size: buf.length, magicHex: buf.subarray(0, 8).toString('hex') });
                return buf;
            }
        }
        const buf = Buffer.from(result, 'base64');
        console.log('[openai] Image from output:', { size: buf.length, magicHex: buf.subarray(0, 8).toString('hex') });
        return buf;
    }
    console.log('[openai] image_generation_call without usable result:', JSON.stringify(item).slice(0, 300));
    return null;
};

const noteCompletedResponseUsage = (
    completedResponse: Record<string, unknown> | null,
    usageSink: UsageSink | undefined
): void => {
    usageSink?.addRound(normalizeResponsesUsage(completedResponse?.usage));
    const incompleteDetails = completedResponse !== null && isJsonObject(completedResponse.incomplete_details)
        ? completedResponse.incomplete_details
        : null;
    if (completedResponse?.status === 'incomplete' && incompleteDetails?.reason === 'max_output_tokens') {
        usageSink?.noteCapabilityEvent({ kind: 'output_truncated', reason: 'max_output_tokens' });
    }
};

export class OpenAIPlatform extends BasePlatform {
    readonly type: PlatformType = 'openai';
    private readonly provider: OpenAIProvider;
    private readonly baseURL: string | undefined;
    private readonly apiKey: string | undefined;
    private imageClient: OpenAI | null = null;

    constructor() {
        super();
        this.baseURL = process.env.OPENAI_API_URL;
        this.apiKey = process.env.OPENAI_API_KEY;
        if (!this.apiKey) {
            throw new Error('The OPENAI_API_KEY environment variable is missing or empty');
        }
        this.provider = createOpenAI({
            baseURL: this.baseURL,
            apiKey: this.apiKey,
            fetch: createOpenAIRelayFetch(),
        });
    }

    private getImageClient(): OpenAI {
        this.imageClient ??= new OpenAI({
            baseURL: this.baseURL,
            apiKey: this.apiKey,
        });
        return this.imageClient;
    }

    getModelCapabilities(model: string): ModelCapabilities {
        return capabilitiesOf(resolveRuntimeTraits(model));
    }

    async sendMessage(
        messages: UnifiedMessage[],
        config: PlatformConfig
    ): Promise<AsyncIterable<StreamChunk>> {
        const { model, systemPrompt, timeout = 85000, maxRetries = 3, signal, tools } = config;
        const traits = config.traits ?? resolveRuntimeTraits(model);
        const capabilities = capabilitiesOf(traits);
        const supportedEfforts: readonly string[] = traits.reasoning.value?.efforts ?? [];

        if (capabilities.supportsImageOutput) {
            if (isChatShapedRequest(config)) {
                throw imageModelChatError(model);
            }
            this.logMessageContents(messages);
            return generateOpenAIImage({
                client: this.getImageClient(),
                model,
                messages,
                signal,
                timeout: config.timeout,
                maxRetries: config.maxRetries,
                imageOutput: config.imageOutput,
                usageSink: config.usageSink,
                sendWithRetry: (operation, options) => this.sendWithRetry(operation, options),
            });
        }

        const supportsAudioInput = capabilities.supportsAudioInput === true;

        // Client tool loop (live streaming)
        if (tools && tools.definitions.length > 0) {
            return this.sendMessageWithTools(
                messages,
                config,
                tools,
                capabilities.supportsThinking === true,
                supportedEfforts,
                supportsAudioInput
            );
        }

        this.logMessageContents(messages);
        console.log(`[openai] Using model: ${model}, supportsThinking: ${capabilities.supportsThinking}`);

        const sdkMessages = toAiSdkMessages(messages, { enableOpenAIAudio: supportsAudioInput });
        const wire = effortWireOf(config);
        const reasoning = wire === null
            ? this.legacyReasoningOf(codePolicyDefaultEffortOf(model))
            : capabilities.supportsThinking === true
              ? this.reasoningFor(wire, supportedEfforts)
              : undefined;

        const request: OpenAIRequestParams = {
            model,
            messages: sdkMessages,
            instructions: capabilities.supportsSystemPrompt ? (systemPrompt || undefined) : undefined,
            tools: undefined,
            reasoning,
        };

        const opened = wire === null
            ? await this.sendWithRetry(
                (attemptSignal) => this.openResponseStream(request, attemptSignal),
                { timeout, maxRetries, signal }
            )
            : await this.openReasonedStream(
                request,
                signal,
                wire,
                timeout,
                maxRetries,
                supportedEfforts,
                config.usageSink
            );

        return this.streamPlainReply(opened, config.usageSink);
    }

    private legacyReasoningOf(effort: ModelEffort | null): ReasoningSpec | undefined {
        const mapped = effort === null ? null : openAIReasoningEffortOf(effort);
        return mapped === null ? undefined : { effort: mapped, summary: 'detailed' };
    }

    private reasoningFor(
        wire: EffortWire,
        supportedEfforts: readonly string[]
    ): ReasoningSpec | undefined {
        if (wire.mode === 'off') return undefined;
        if (wire.mode === 'default' || wire.value === null) return { summary: 'detailed' };
        const effort = wire.degraded
            ? supportedEfforts.length > 0
                ? nextLowerEffortWithin(wire.value, supportedEfforts)
                : nextLowerEffort(wire.value)
            : wire.value;
        const mapped = effort === null ? null : openAIReasoningEffortOf(effort);
        return mapped === null ? { summary: 'detailed' } : { effort: mapped, summary: 'detailed' };
    }

    private async openReasonedStream(
        request: OpenAIRequestParams,
        signal: AbortSignal | undefined,
        wire: EffortWire,
        timeout: number,
        maxRetries: number,
        supportedEfforts: readonly string[],
        usageSink: UsageSink | undefined
    ): Promise<OpenedAiSdkStream> {
        try {
            return await this.sendWithRetry(
                (attemptSignal) => this.openResponseStream(request, attemptSignal, false),
                { timeout, maxRetries, signal }
            );
        } catch (error) {
            const effort = request.reasoning?.effort ?? null;
            if (wire.degraded || effort === null || !isParamRejection(error, REASONING_REJECTION)) {
                throw error;
            }
            wire.degraded = true;
            const fallbackReasoning = this.reasoningFor(wire, supportedEfforts);
            logEffortFallback(
                'openai',
                request.model,
                effort,
                fallbackReasoning?.effort ?? 'the vendor default',
                error
            );
            usageSink?.noteCapabilityEvent({
                kind: 'effort_rejected',
                effort,
                fallback: fallbackReasoning?.effort ?? null,
            });
            return await this.sendWithRetry(
                (attemptSignal) => this.openResponseStream(withReasoning(request, fallbackReasoning), attemptSignal, false),
                { timeout, maxRetries, signal }
            );
        }
    }

    /** Open one Responses stream via AI SDK, pre-reading to start-step so errors throw here */
    private async openResponseStream(
        request: OpenAIRequestParams,
        attemptSignal: AbortSignal,
        allowLegacyFallback = true
    ): Promise<OpenedAiSdkStream> {
        const start = (params: OpenAIRequestParams): Promise<OpenedAiSdkStream> => {
            const openaiOptions = {
                systemMessageMode: 'developer' as const,
                strictJsonSchema: false,
                ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
                ...(params.reasoning !== undefined
                    ? {
                          forceReasoning: true,
                          reasoningSummary: params.reasoning.summary,
                          ...(params.reasoning.effort !== undefined
                              ? { reasoningEffort: params.reasoning.effort }
                              : {}),
                      }
                    : {}),
            };
            const result = streamText({
                model: this.provider.responses(params.model),
                messages: [...params.messages],
                ...(params.tools !== undefined ? { tools: params.tools } : {}),
                providerOptions: { openai: openaiOptions },
                maxRetries: 0,
                abortSignal: attemptSignal,
                includeRawChunks: true,
                onError: () => undefined,
            });
            return openAiSdkStream(result);
        };

        try {
            return await start(request);
        } catch (error) {
            if (
                allowLegacyFallback &&
                request.reasoning?.effort === 'xhigh' &&
                isParamRejection(error, REASONING_REJECTION)
            ) {
                console.warn(
                    `[openai] Model ${request.model} rejected reasoning.effort=xhigh, fallback to high`
                );
                return await start(withReasoning(request, { effort: 'high', summary: 'detailed' }));
            }
            throw error;
        }
    }

    private async *streamPlainReply(
        opened: OpenedAiSdkStream,
        usageSink: UsageSink | undefined
    ): AsyncGenerator<StreamChunk, void, undefined> {
        const round = yield* streamResponsesRound(opened, 0);
        noteCompletedResponseUsage(round.completedResponse, usageSink);
        yield* this.outputImageChunks(round.completedResponse);
        yield { type: 'done', rawResponse: round.completedResponse };
    }

    /**
     * Live-streaming client tool loop on the Responses API (`runToolBudgetLoop`).
     * Each round goes back to the model as messages (`buildAiSdkToolRoundMessages`)
     * for ephone relay compatibility; the final round declares no tools and appends
     * `FINAL_ROUND_NOTE`.
     */
    private async *sendMessageWithTools(
        messages: UnifiedMessage[],
        config: PlatformConfig,
        tools: TurnTools,
        supportsThinking: boolean,
        supportedEfforts: readonly string[],
        supportsAudioInput: boolean
    ): AsyncGenerator<StreamChunk, void, undefined> {
        const { model, systemPrompt, timeout = 85000, maxRetries = 3, signal, usageSink } = config;

        this.logMessageContents(messages);
        console.log(`[openai] Using model: ${model} with ${tools.definitions.length} tool(s)`);

        const sdkTools = toAiSdkTools(tools.definitions);
        const instructions = systemPrompt || undefined;
        const sdkMessageOptions = { enableOpenAIAudio: supportsAudioInput };
        let currentMessages: ModelMessage[] = toAiSdkMessages(messages, sdkMessageOptions);
        const wire = effortWireOf(config);

        const openRound = (request: OpenAIRequestParams): Promise<OpenedAiSdkStream> =>
            wire === null
                ? this.sendWithRetry(
                      (attemptSignal) => this.openResponseStream(request, attemptSignal),
                      { timeout, maxRetries, signal }
                  )
                : this.openReasonedStream(
                      request,
                      signal,
                      wire,
                      timeout,
                      maxRetries,
                      supportedEfforts,
                      usageSink
                  );
        const reasoningOf = (): ReasoningSpec | undefined =>
            wire === null || !supportsThinking ? undefined : this.reasoningFor(wire, supportedEfforts);
        const answerChunks = (round: ResponsesRound): AsyncGenerator<StreamChunk, void, undefined> =>
            this.outputImageChunks(round.completedResponse);

        const thinkingState = createResponsesThinkingState();

        yield* runToolBudgetLoop<ResponsesRound>({
            tools,
            signal,
            interjection: config.interjection,
            ...(config.toolLoopDeadlineMs === undefined ? {} : { deadlineMs: config.toolLoopDeadlineMs }),
            ...(config.toolLoopWallMs === undefined ? {} : { wallMs: config.toolLoopWallMs }),
            logPrefix: '[openai]',
            streamRound: async function* (roundIndex, mode, separator) {
                const final = mode === 'final';
                const request: OpenAIRequestParams = {
                    model,
                    messages: final ? [...currentMessages, FINAL_ROUND_NOTE] : currentMessages,
                    instructions,
                    tools: final ? undefined : sdkTools,
                    reasoning: reasoningOf(),
                };
                const opened = await openRound(request);
                const round = yield* streamResponsesRound(opened, roundIndex, separator, thinkingState);
                noteCompletedResponseUsage(round.completedResponse, usageSink);
                return round;
            },
            appendRound: (round, executedCalls, _nextMode, interjections) => {
                currentMessages = [
                    ...currentMessages,
                    ...buildAiSdkToolRoundMessages(round.text, executedCalls),
                    ...(interjections.length > 0 ? toAiSdkMessages(interjections, sdkMessageOptions) : []),
                ];
            },
            answerChunks,
            rawResponseOf: (round) => round.completedResponse,
        });
    }

    private async *outputImageChunks(
        response: Record<string, unknown> | null
    ): AsyncGenerator<StreamChunk, void, undefined> {
        const output = response !== null && Array.isArray(response.output) ? response.output : [];
        for (const item of output) {
            const imageData = await extractImageFromOutput(item);
            if (imageData) {
                yield { type: 'image', imageData };
            }
        }
    }
}
