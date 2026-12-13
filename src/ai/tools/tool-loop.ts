/**
 * Unified live-streaming client tool loop for all non-Gemini platforms
 * (OpenAI, Anthropic, Grok, DeepSeek). Each platform supplies how one round
 * streams live and how it advances the conversation; this loop owns the
 * budget clock, no-cost rounds, tool execution, display separator, and the
 * closing done chunk.
 *
 * Rounds run until one answers without calling tools (or cannot continue).
 * There is no round cap. The budget is the model's *tool* time — the wall time
 * its tool calls took — not the reply's wall clock: a slow provider must not
 * eat the budget the model needs to look around. A large absolute wall cap
 * still bounds the whole reply.
 *
 * Once the tool budget is used up (or the absolute wall is reached), up to
 * FREE_TOOL_ROUNDS_MAX no-cost rounds are allowed: only the tools that cost
 * the reply nothing run (TIME_FREE_TOOL_NAMES ∩ the turn's tools: the product
 * tools, the workspace tools, `harness_issue`, `load_skill`, `react_to_message`,
 * `notepad`, `schedule_task`) — then the final, tool-less round answers. A
 * charged tool called there is refused as "time ran out", not "unknown".
 */
import type { AgentStats, InterjectionHook, StreamChunk, UnifiedMessage } from '../types.js';
import { isTimeFreeToolName } from './tool-names.js';
import { createRoundTextSeparator, type RoundTextSeparator } from './round-text-separator.js';
import {
    createToolUsageTally,
    freeRoundRefusalOf,
    runToolRound,
    toolTimeSpentMs,
    withToolBudget,
    type ExecutedToolCall,
    type ToolUsageTally,
} from './tool-round.js';
import { filterTurnTools } from './turn-tools.js';
import type { ToolCall, TurnTools } from './tool-types.js';

/** Tool-time budget of one reply: only time spent inside charged tool calls counts. */
export const TOOL_LOOP_DEADLINE_MS = 600_000;

/** Absolute wall cap of one reply: stops pathological loops even with zero tool time. */
export const TOOL_LOOP_WALL_MS = 20 * 60_000;

/** How many no-cost rounds are allowed once the budget is used up. */
export const FREE_TOOL_ROUNDS_MAX = 5;

export type ToolLoopMode = 'normal' | 'free' | 'final';

/** Result of one live-streamed model round */
export interface StreamedToolRound {
    /** Client tool calls the round asked for; empty = the round is the answer */
    readonly toolCalls: readonly ToolCall[];
    /** False when the round cannot be continued (e.g. Grok incomplete or missing response id) */
    readonly canContinue?: boolean;
}

export interface ToolBudgetLoopOptions<Round extends StreamedToolRound> {
    readonly tools: TurnTools;
    /** When the reply started (round 1 open); defaults to Date.now() */
    readonly startedAt?: number;
    /** Defaults to TOOL_LOOP_DEADLINE_MS */
    readonly deadlineMs?: number;
    /** Defaults to TOOL_LOOP_WALL_MS */
    readonly wallMs?: number;
    readonly signal?: AbortSignal;
    /** Optional mid-turn interjection hook drained after each tool round */
    readonly interjection?: InterjectionHook;
    /** Log prefix, e.g. `[openai]` */
    readonly logPrefix: string;
    /**
     * Stream one round live through `separator`, returning its metadata and tool calls.
     * `mode === 'final'` means the model must not call tools.
     */
    readonly streamRound: (
        roundIndex: number,
        mode: ToolLoopMode,
        separator: RoundTextSeparator
    ) => AsyncGenerator<StreamChunk, Round, undefined>;
    /**
     * Optional filter selecting which calls of a round may actually execute
     * (e.g. Grok only executes tools declared in the accepted round-1 candidate).
     */
    readonly filterCalls?: (round: Round, roundNumber: number, mode: 'normal' | 'free') => readonly ToolCall[];
    /** Advance the conversation state with the completed round, its tool results, and any interjected messages */
    readonly appendRound: (
        round: Round,
        executedCalls: readonly ExecutedToolCall[],
        nextMode: ToolLoopMode,
        interjections: readonly UnifiedMessage[]
    ) => void | Promise<void>;
    /** Chunks that follow the answering round (e.g. OpenAI output images) */
    readonly answerChunks?: (round: Round) => AsyncIterable<StreamChunk>;
    /** rawResponse of the closing done chunk */
    readonly rawResponseOf?: (round: Round, roundCount: number) => unknown;
    /** Optional custom AgentStats builder (e.g. Grok merges server-side + client-side stats) */
    readonly buildAgentStats?: (tally: ToolUsageTally) => AgentStats | undefined;
}

export interface CollectedToolRound {
    /** The round's text and thinking chunks, in stream order */
    readonly chunks: readonly StreamChunk[];
    /** Client tool calls the round asked for; none = the round is the answer */
    readonly toolCalls: readonly ToolCall[];
}

export interface ToolLoopOptions<Round extends CollectedToolRound> {
    readonly tools: TurnTools;
    /** Defaults to TOOL_LOOP_DEADLINE_MS */
    readonly deadlineMs?: number;
    /** Defaults to TOOL_LOOP_WALL_MS */
    readonly wallMs?: number;
    readonly signal?: AbortSignal;
    /** Optional mid-turn interjection hook drained after each tool round */
    readonly interjection?: InterjectionHook;
    /** Log prefix, e.g. `[openai]` */
    readonly logPrefix: string;
    /** Send and collect one round; `final` = the model may no longer call tools */
    readonly sendRound: (roundIndex: number, final: boolean) => Promise<Round>;
    /** Extend the conversation with a tool round and its results */
    readonly appendRound: (round: Round, executedCalls: readonly ExecutedToolCall[]) => void;
    /** Chunks that follow the answering round's own (e.g. images of the completed response) */
    readonly answerChunks?: (round: Round) => AsyncIterable<StreamChunk>;
    /** rawResponse of the closing done chunk */
    readonly rawResponseOf?: (round: Round) => unknown;
}

/** Tool time and wall time of one reply; both are checked before a round */
export interface ToolTimeClock {
    readonly startedAt: number;
    /** Tool-time budget; only time inside charged tool calls is added */
    readonly deadlineMs: number;
    /** Absolute wall cap, independent of the tool budget */
    readonly wallMs: number;
    toolTimeMs: number;
}

export const createToolTimeClock = (
    deadlineMs: number,
    wallMs: number,
    startedAt: number = Date.now()
): ToolTimeClock => ({ startedAt, deadlineMs, wallMs, toolTimeMs: 0 });

/** The budget facts at one moment; the caller reads the time */
export interface ToolBudgetReading {
    readonly toolTimeMs: number;
    /** Reply wall time so far */
    readonly elapsedMs: number;
    readonly deadlineMs: number;
    readonly wallMs: number;
}

/** Why the next round has to be the no-cost/final one, or null; pure */
export const budgetExhaustedReasonAt = (reading: ToolBudgetReading): string | null => {
    if (reading.toolTimeMs >= reading.deadlineMs) {
        return `Tool budget (${Math.round(reading.deadlineMs / 1000)}s of tool time) used up`;
    }
    if (reading.elapsedMs >= reading.wallMs) {
        return `Reply wall clock (${Math.round(reading.wallMs / 1000)}s) reached`;
    }
    return null;
};

/** Why the next round has to be the no-cost/final one, or null */
export const budgetExhaustedReason = (clock: ToolTimeClock): string | null =>
    budgetExhaustedReasonAt({
        toolTimeMs: clock.toolTimeMs,
        elapsedMs: Date.now() - clock.startedAt,
        deadlineMs: clock.deadlineMs,
        wallMs: clock.wallMs,
    });

/**
 * The no-cost view of the turn's tools. A declared charged tool the model
 * still calls is refused as "time ran out", naming the no-cost tools left.
 */
export const freeToolsOf = (tools: TurnTools): TurnTools => {
    const freeToolNames = tools.definitions
        .map((definition) => definition.name)
        .filter((name) => isTimeFreeToolName(name));
    return filterTurnTools(
        tools,
        (name) => isTimeFreeToolName(name),
        (name) => freeRoundRefusalOf(name, freeToolNames)
    );
};

const defaultAgentStatsOf = (tally: ToolUsageTally): AgentStats | undefined => {
    const toolUsage = tally.snapshot();
    const toolCalls = tally.calls();
    const toolCallsTruncated = tally.truncatedCount();
    const hasAgentStats = toolUsage.length > 0 || toolCalls.length > 0 || toolCallsTruncated > 0;
    if (!hasAgentStats) return undefined;
    return {
        ...(toolUsage.length > 0 ? { toolUsage } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(toolCallsTruncated > 0 ? { toolCallsTruncated } : {}),
    };
};

const doneChunk = (
    rawResponse: unknown,
    tally: ToolUsageTally,
    buildAgentStats?: (tally: ToolUsageTally) => AgentStats | undefined
): StreamChunk => {
    const agentStats = buildAgentStats ? buildAgentStats(tally) : defaultAgentStatsOf(tally);
    return {
        type: 'done',
        ...(rawResponse === undefined ? {} : { rawResponse }),
        ...(agentStats === undefined ? {} : { agentStats }),
    };
};

/**
 * Unified live-streaming tool budget loop shared by OpenAI, Anthropic, Grok and DeepSeek.
 */
export async function* runToolBudgetLoop<Round extends StreamedToolRound>(
    options: ToolBudgetLoopOptions<Round>
): AsyncGenerator<StreamChunk, void, undefined> {
    const { tools, signal, logPrefix } = options;
    const deadlineMs = options.deadlineMs ?? TOOL_LOOP_DEADLINE_MS;
    const wallMs = options.wallMs ?? TOOL_LOOP_WALL_MS;
    const clock = createToolTimeClock(deadlineMs, wallMs, options.startedAt);
    const tally = createToolUsageTally();
    const separator = createRoundTextSeparator();
    const freeTools = freeToolsOf(tools);
    // TIME_FREE_TOOL_NAMES ∩ this turn's tools: what a no-cost round notice lists
    const freeToolNames = freeTools.definitions.map((definition) => definition.name);
    const hasFreeTools = freeToolNames.length > 0;

    let mode: ToolLoopMode = 'normal';
    let freeRounds = 0;
    let roundCount = 0;
    let executedCallCount = 0;
    let loopFailed = false;

    try {
        for (let roundIndex = 0; ; roundIndex++) {
            // A stopped reply sends nothing further
            if (signal?.aborted) {
                yield doneChunk(undefined, tally, options.buildAgentStats);
                return;
            }

            // Check budget before opening a normal round (covers a clock that already ran out)
            if (mode === 'normal') {
                const exhausted = budgetExhaustedReason(clock);
                if (exhausted !== null) {
                    console.log(
                        `${logPrefix} ${exhausted}, ` +
                            (hasFreeTools ? 'no-cost tools only from here' : 'forcing final answer')
                    );
                    mode = hasFreeTools ? 'free' : 'final';
                }
            }

            separator.startRound();
            const round = yield* options.streamRound(roundIndex, mode, separator);
            roundCount += 1;

            // The answer: no calls, final round, or a round that cannot be continued
            if (mode === 'final' || round.toolCalls.length === 0 || round.canContinue === false) {
                if (options.answerChunks) {
                    yield* options.answerChunks(round);
                }
                yield doneChunk(options.rawResponseOf?.(round, roundCount), tally, options.buildAgentStats);
                return;
            }

            const activeTools = mode === 'free' ? freeTools : tools;
            const callsToRun = options.filterCalls ? options.filterCalls(round, roundCount, mode) : round.toolCalls;
            const executedCalls = yield* runToolRound(activeTools, callsToRun, tally, signal);
            executedCallCount += executedCalls.length;

            // A stopped reply sends nothing further
            if (signal?.aborted) {
                yield doneChunk(undefined, tally, options.buildAgentStats);
                return;
            }

            let nextMode: ToolLoopMode;
            let noticeFinalRound: boolean;
            let noticeFreeRound: boolean;

            if (mode === 'free') {
                freeRounds += 1;
                const capReached = freeRounds >= FREE_TOOL_ROUNDS_MAX;
                nextMode = capReached ? 'final' : 'free';
                noticeFinalRound = capReached;
                noticeFreeRound = true;
            } else {
                clock.toolTimeMs += toolTimeSpentMs(executedCalls);
                // Judged after the calls ran: they may have used up the budget
                const exhaustedAfter = budgetExhaustedReason(clock);
                if (exhaustedAfter !== null) {
                    console.log(
                        `${logPrefix} ${exhaustedAfter}, ` +
                            (hasFreeTools ? 'no-cost tools only from here' : 'forcing final answer')
                    );
                    nextMode = hasFreeTools ? 'free' : 'final';
                } else {
                    nextMode = 'normal';
                }
                noticeFinalRound = nextMode === 'final';
                noticeFreeRound = nextMode === 'free';
            }

            const answeredCalls = withToolBudget(executedCalls, {
                toolCalls: executedCallCount,
                finalRound: noticeFinalRound,
                freeRound: noticeFreeRound,
                freeToolNames,
                elapsedMs: Date.now() - clock.startedAt,
                toolTimeMs: clock.toolTimeMs,
                deadlineMs,
            });

            const interjections =
                options.interjection === undefined
                    ? []
                    : await options.interjection.drainForNextRound(roundCount + 1);
            if (signal?.aborted) {
                yield doneChunk(undefined, tally, options.buildAgentStats);
                return;
            }

            await options.appendRound(round, answeredCalls, nextMode, interjections);
            if (interjections.length > 0) {
                options.interjection?.markInjected?.();
            }
            mode = nextMode;
        }
    } catch (error) {
        loopFailed = true;
        throw error;
    } finally {
        options.interjection?.onLoopEnd?.(loopFailed ? { failed: true } : undefined);
    }
}

/**
 * Compatibility adapter over `runToolBudgetLoop` for buffered-round callers/tests.
 */
export async function* runToolLoop<Round extends CollectedToolRound>(
    options: ToolLoopOptions<Round>
): AsyncGenerator<StreamChunk, void, undefined> {
    yield* runToolBudgetLoop<Round>({
        tools: options.tools,
        deadlineMs: options.deadlineMs,
        wallMs: options.wallMs,
        signal: options.signal,
        logPrefix: options.logPrefix,
        streamRound: async function* (roundIndex, mode, separator) {
            const round = await options.sendRound(roundIndex, mode === 'final');
            for (const chunk of round.chunks) {
                yield separator.apply(chunk);
            }
            return round;
        },
        appendRound: (round, executedCalls) => {
            options.appendRound(round, executedCalls);
        },
        answerChunks: options.answerChunks,
        rawResponseOf: options.rawResponseOf ? (round) => options.rawResponseOf?.(round) : undefined,
    });
}
