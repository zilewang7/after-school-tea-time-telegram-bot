/**
 * Grok (xAI) platform implementation powered by Vercel AI SDK (`@ai-sdk/xai`
 * Responses API) with unified live-streaming `runToolBudgetLoop`.
 */
import { createXai, type XaiProvider } from '@ai-sdk/xai';
import { streamText, type ModelMessage } from 'ai';
import { BasePlatform } from './base-platform.js';
import { capabilitiesOf, resolveRuntimeTraits } from '../model-traits.js';
import {
    NO_TURN_TOOLS,
    runToolBudgetLoop,
    type ToolCall,
    type ToolDefinition,
    type TurnTools,
} from '../tools/index.js';
import {
    createGrokRelayFetch,
    openAiSdkStream,
    toAiSdkMessages,
    type OpenedAiSdkStream,
} from './ai-sdk/index.js';
import { createGrokAgentStats } from './grok/grok-agent-stats.js';
import { extractGrokGrounding } from './grok/grok-grounding.js';
import {
    buildGrokCandidates,
    buildGrokContinuationMessages,
    buildGrokTools,
    describeGrokCandidateTools,
    grokReasoningEffortFor,
    isGrokMultiAgentModel,
    isUnsupportedFeatureError,
    type GrokCandidate,
} from './grok/grok-request.js';
import { fieldOf } from './grok/grok-response-fields.js';
import { streamGrokRound, type GrokRound } from './grok/grok-round.js';
import { normalizeResponsesUsage } from '../usage/normalize-responses.js';
import {
    effortWireOf,
    isParamRejection,
    logEffortFallback,
    nextLowerEffortWithin,
    type EffortWire,
} from './thinking-effort-wire.js';
import type {
    PlatformType,
    UnifiedMessage,
    PlatformConfig,
    StreamChunk,
    ModelCapabilities,
} from '../types.js';
import type { UsageSink } from '../usage/usage-types.js';

interface FirstRound {
    readonly opened: OpenedAiSdkStream;
    readonly candidate: GrokCandidate;
}

/** Default efforts when catalog/seed omits an efforts ladder */
const GROK_FALLBACK_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh'];

/** A 400 that blames the requested effort; every other status keeps its classification */
const EFFORT_REJECTION = /reasoning|effort/i;

const grokReasoningForWire = (
    model: string,
    wire: EffortWire,
    supportedEfforts: readonly string[]
): string | undefined => {
    if (wire.mode === 'off') return undefined;
    const ladder = supportedEfforts.length > 0 ? supportedEfforts : GROK_FALLBACK_EFFORTS;
    if (wire.mode === 'default') {
        const legacy = grokReasoningEffortFor(model);
        if (legacy === undefined || !wire.degraded) return legacy;
        return nextLowerEffortWithin(legacy, ladder) ?? undefined;
    }
    if (wire.value === null) return undefined;
    const effort = wire.degraded ? nextLowerEffortWithin(wire.value, ladder) : wire.value;
    return effort ?? undefined;
};

const downgradedCandidates = (
    candidates: readonly GrokCandidate[],
    thinking: EffortWire,
    supportedEfforts: readonly string[]
): GrokCandidate[] =>
    candidates.map((entry) => ({
        ...entry,
        reasoningEffort:
            entry.reasoningEffort === undefined
                ? undefined
                : grokReasoningForWire(entry.model, thinking, supportedEfforts),
    }));

const errorMessageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/** The calls that may run: those naming a tool the accepted candidate offered */
const offeredCallsOf = (
    functionCalls: readonly ToolCall[],
    clientToolNames: ReadonlySet<string>,
    roundNumber: number
): ToolCall[] => {
    const notOfferedNames = functionCalls.map(({ name }) => name).filter((name) => !clientToolNames.has(name));
    if (notOfferedNames.length > 0) {
        console.warn(
            `[grok] Round ${roundNumber}: answering function calls not offered this turn with an error: ` +
                notOfferedNames.join(', ')
        );
    }
    return functionCalls.filter(({ name }) => clientToolNames.has(name));
};

export class GrokPlatform extends BasePlatform {
    readonly type: PlatformType = 'grok';
    private readonly provider: XaiProvider;

    constructor() {
        super();
        const apiKey = process.env.GROK_API_KEY || process.env.OPENAI_API_KEY;
        if (!apiKey) {
            throw new Error('The GROK_API_KEY environment variable is missing or empty');
        }
        this.provider = createXai({
            baseURL: process.env.GROK_API_URL,
            apiKey,
            fetch: createGrokRelayFetch(),
        });
    }

    getModelCapabilities(model: string): ModelCapabilities {
        return capabilitiesOf(resolveRuntimeTraits(model));
    }

    async sendMessage(
        messages: UnifiedMessage[],
        config: PlatformConfig
    ): Promise<AsyncIterable<StreamChunk>> {
        const { model, systemPrompt, timeout = 85000, maxRetries = 3, signal } = config;
        const traits = config.traits ?? resolveRuntimeTraits(model);
        const capabilities = capabilitiesOf(traits);
        const supportedEfforts: readonly string[] = traits.reasoning.value?.efforts ?? [];
        const clientTools = this.clientToolsOf(config, capabilities);
        const clientDefinitions: readonly ToolDefinition[] = clientTools?.definitions ?? [];

        this.logMessageContents(messages);
        console.log(`[grok] Using model: ${model}`, {
            tools: ['web_search', 'x_search', 'code_interpreter'],
            clientTools: clientDefinitions.length,
        });

        const thinkingEffort = effortWireOf(config);
        const initialMessages = toAiSdkMessages(messages);
        const candidates = buildGrokCandidates(
            {
                model,
                searchTools: 'rich',
                reasoningEffort:
                    thinkingEffort === null
                        ? grokReasoningEffortFor(model)
                        : grokReasoningForWire(model, thinkingEffort, supportedEfforts),
                maxTurns: 10,
                parallelToolCalls: true,
            },
            clientDefinitions.length > 0
        );
        const retryOptions = { timeout, maxRetries, signal };

        const startedAt = Date.now();
        const firstRound = await this.sendWithRetry(
            (attemptSignal) =>
                this.openFirstRound(
                    candidates,
                    initialMessages,
                    systemPrompt,
                    clientDefinitions,
                    attemptSignal,
                    thinkingEffort,
                    supportedEfforts,
                    config.usageSink
                ),
            retryOptions
        );

        const acceptedCandidate = firstRound.candidate;
        const acceptedClientDefs = acceptedCandidate.includeClientTools ? clientDefinitions : [];
        const clientToolNames = new Set(acceptedClientDefs.map((def) => def.name));
        const stats = createGrokAgentStats(isGrokMultiAgentModel(model));

        let nextOpened: OpenedAiSdkStream = firstRound.opened;

        return runToolBudgetLoop<GrokRound>({
            tools: clientTools ?? NO_TURN_TOOLS,
            startedAt,
            signal,
            interjection: config.interjection,
            ...(config.toolLoopDeadlineMs === undefined ? {} : { deadlineMs: config.toolLoopDeadlineMs }),
            ...(config.toolLoopWallMs === undefined ? {} : { wallMs: config.toolLoopWallMs }),
            logPrefix: '[grok]',
            streamRound: async function* (roundIndex, _mode, separator) {
                const round = yield* streamGrokRound(nextOpened, roundIndex, separator);
                const roundNumber = roundIndex + 1;

                config.usageSink?.addRound(normalizeResponsesUsage(fieldOf(round.response, 'usage')));
                if (round.response) {
                    stats.addResponse(round.response);
                    for (const groundingMetadata of extractGrokGrounding(round.response)) {
                        yield { type: 'grounding', groundingMetadata };
                    }
                }
                if (round.response === null || round.incomplete) {
                    const reason = round.response?.incomplete_details?.reason ?? null;
                    const ending =
                        round.response === null
                            ? 'without a closing response'
                            : `incomplete (${reason ?? 'unknown'})`;
                    const skipped =
                        round.toolCalls.length > 0
                            ? `, skipping its ${round.toolCalls.length} function call(s)`
                            : '';
                    console.warn(`[grok] Round ${roundNumber} ended ${ending}${skipped}`);
                    if (round.incomplete && reason === 'max_output_tokens') {
                        config.usageSink?.noteCapabilityEvent({ kind: 'output_truncated', reason });
                    }
                }
                return round;
            },
            filterCalls: (round, roundNumber, mode) => {
                if (mode === 'free') return round.toolCalls;
                const offered = offeredCallsOf(round.toolCalls, clientToolNames, roundNumber);
                console.log(`[grok] Round ${roundNumber}: running ${offered.length} client tool call(s)`);
                return offered;
            },
            appendRound: async (round, executedCalls, nextMode, interjections) => {
                const responseId = round.response?.id;
                if (!responseId) return;
                const continuationMessages = buildGrokContinuationMessages(
                    round.toolCalls,
                    executedCalls,
                    capabilities.supportsImageInput,
                    interjections
                );
                nextOpened = await this.sendWithRetry(
                    (attemptSignal) =>
                        this.openCandidateStream({
                            candidate: acceptedCandidate,
                            messages: continuationMessages,
                            systemPrompt: undefined,
                            clientDefinitions: acceptedClientDefs,
                            previousResponseId: responseId,
                            final: nextMode === 'final',
                            attemptSignal,
                        }),
                    retryOptions
                );
            },
            rawResponseOf: (round, roundCount) => (roundCount === 1 ? round.response : undefined),
            buildAgentStats: (tally) => stats.build(tally.snapshot(), tally.calls()),
        });
    }

    private clientToolsOf({ tools }: PlatformConfig, capabilities: ModelCapabilities): TurnTools | null {
        if (!tools || tools.definitions.length === 0 || capabilities.supportsClientTools !== true) {
            return null;
        }
        return tools;
    }

    private openCandidateStream(params: {
        readonly candidate: GrokCandidate;
        readonly messages: readonly ModelMessage[];
        readonly systemPrompt: string | undefined;
        readonly clientDefinitions: readonly ToolDefinition[];
        readonly previousResponseId: string | undefined;
        readonly final: boolean;
        readonly attemptSignal: AbortSignal;
    }): Promise<OpenedAiSdkStream> {
        const { candidate, messages, systemPrompt, clientDefinitions, previousResponseId, final, attemptSignal } = params;
        const tools = buildGrokTools(
            this.provider,
            candidate.searchTools,
            candidate.includeClientTools ? clientDefinitions : []
        );
        const xaiOptions = {
            parallelToolCalls: candidate.parallelToolCalls,
            ...(candidate.reasoningEffort !== undefined ? { reasoningEffort: candidate.reasoningEffort } : {}),
            ...(candidate.maxTurns !== undefined ? { maxTurns: candidate.maxTurns } : {}),
            ...(previousResponseId !== undefined ? { previousResponseId } : {}),
        };
        const result = streamText({
            model: this.provider.responses(candidate.model),
            ...(systemPrompt ? { system: systemPrompt } : {}),
            messages: [...messages],
            tools,
            ...(final ? { toolChoice: 'none' as const } : {}),
            providerOptions: { xai: xaiOptions },
            maxRetries: 0,
            abortSignal: attemptSignal,
            includeRawChunks: true,
            onError: () => undefined,
        });
        return openAiSdkStream(result);
    }

    private async openFirstRound(
        candidates: readonly GrokCandidate[],
        messages: readonly ModelMessage[],
        systemPrompt: string | undefined,
        clientDefinitions: readonly ToolDefinition[],
        attemptSignal: AbortSignal,
        thinking: EffortWire | null,
        supportedEfforts: readonly string[],
        usageSink: UsageSink | undefined
    ): Promise<FirstRound> {
        const wantsFunctionTools = clientDefinitions.length > 0;
        let lastError: unknown;
        let attempts: readonly GrokCandidate[] =
            thinking !== null && thinking.degraded
                ? downgradedCandidates(candidates, thinking, supportedEfforts)
                : candidates;

        for (let index = 0; index < attempts.length; index += 1) {
            const candidate = attempts[index];
            if (candidate === undefined) continue;
            try {
                const opened = await this.openCandidateStream({
                    candidate,
                    messages,
                    systemPrompt,
                    clientDefinitions,
                    previousResponseId: undefined,
                    final: false,
                    attemptSignal,
                });
                if (wantsFunctionTools && !candidate.includeClientTools) {
                    console.error('[grok] Every candidate with client tools was rejected, answering without them:', {
                        message: errorMessageOf(lastError),
                    });
                    usageSink?.noteCapabilityEvent({ kind: 'tools_rejected' });
                }
                return { opened, candidate };
            } catch (error) {
                lastError = error;
                if (
                    thinking !== null &&
                    !thinking.degraded &&
                    candidate.reasoningEffort !== undefined &&
                    isParamRejection(error, EFFORT_REJECTION)
                ) {
                    thinking.degraded = true;
                    const fallbackEffort = grokReasoningForWire(candidate.model, thinking, supportedEfforts);
                    logEffortFallback(
                        'grok',
                        candidate.model,
                        candidate.reasoningEffort,
                        fallbackEffort ?? 'the vendor default',
                        error
                    );
                    usageSink?.noteCapabilityEvent({
                        kind: 'effort_rejected',
                        effort: candidate.reasoningEffort,
                        fallback: fallbackEffort ?? null,
                    });
                    attempts = downgradedCandidates(candidates, thinking, supportedEfforts);
                    index -= 1;
                    continue;
                }
                if (!isUnsupportedFeatureError(error)) {
                    throw error;
                }

                console.warn('[grok] Falling back to a less feature-rich tool configuration:', {
                    message: errorMessageOf(error),
                    tools: describeGrokCandidateTools(candidate, clientDefinitions),
                    hasReasoning: Boolean(candidate.reasoningEffort),
                    maxTurns: candidate.maxTurns,
                });
            }
        }

        throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }
}
