/**
 * The Gemini client tool loop.
 *
 * Unlike the platforms on runToolLoop, Gemini rounds stream live: text and
 * thinking show while they arrive, and the round's parts are kept verbatim
 * for the next request. A round that calls functions has them run in order,
 * then the next request repeats round 1's contents plus every tool round so
 * far (model turn + function responses). A round after the deadline, and the
 * retry of a function call Gemini failed to produce, go out with function
 * calling switched off (mode NONE). There is no round cap: the wall clock is
 * what bounds a reply.
 *
 * Measured 2026-10-16, mode NONE drops the declarations from the prompt but
 * does not stop 3.8-flash or argon from calling a function they saw earlier
 * in the turn. So when the deadline makes the next round the final one, every
 * function response of the round just run says that no more calls are
 * available (LAST_TOOL_ROUND_NOTICE). Calls a final round still makes are
 * never run; the reply would end on them (or on a preface such as "let me
 * check"), so they are answered as not run (function calling is off) and the
 * model gets ONE more round with function calling still off. That round is
 * the answer whatever it asks for.
 *
 * Search grounding is merged across rounds and yielded once, right before
 * the single done chunk.
 *
 * Every round, round 1 included, is opened by runRecoverableRound
 * (gemini-round-runner.ts), which retries a failed attempt in place. The loop
 * state is one immutable value (gemini-loop-state.ts); each branch below only
 * works out the next state, whose request the loop top sends. Round 1's
 * fallbacks live in the runner, and what round 1 finally sent is the base
 * every later round builds on.
 *
 * Checkpoints (design 2026-1112-1123 §6.2). With a checkpointSink, the loop
 * hands over a checkpoint (gemini-checkpoint.ts) whenever the next round
 * could be sent as it is: (1) a round is dealt with and the next request is
 * worked out, before it opens; (2) a round's stream completed and its calls
 * are about to run; (3) after each call, before what it produced is yielded
 * (gemini-round-calls.ts). The consumer ends the loop by walking away at a
 * yield, and a failed round throws out of it, so each checkpoint is handed
 * over before the yields that follow it. A checkpoint's journal is what the
 * loop yielded up to then (gemini-loop-journal.ts): the half-finished output
 * of a round that later fails is never in it.
 *
 * Resume: started from a checkpoint, the loop first replays its journal
 * (chunks marked `replay`), shows a status line until the next round's
 * stream opens, and goes on with the checkpoint's counts, clock, tally and
 * separator. Only the automatic recovery budget starts afresh.
 */
import { match, P } from 'ts-pattern';
import { FinishReason, type GenerateContentResponse } from '@google/genai';
import type { AgentToolCallRecord, AgentToolUsage, InterjectionHook, StreamChunk } from '../../types.js';
import {
    createRoundTextSeparator,
    type RoundTextSeparatorState,
} from '../../tools/round-text-separator.js';
import type { ToolLoopCheckpointSink } from '../../tools/tool-loop-checkpoint.js';
import { freeToolsOf, TOOL_LOOP_DEADLINE_MS, TOOL_LOOP_WALL_MS } from '../../tools/tool-loop.js';
import { createToolUsageTally, handoffRoundRefusalOf, type ToolUsageTally } from '../../tools/tool-round.js';
import { filterTurnTools } from '../../tools/turn-tools.js';
import { LEAVE_HANDOFF_TOOL_NAME } from '../../tools/tool-names.js';
import type { TurnTools } from '../../tools/tool-types.js';
import { toGeminiCheckpoint, type GeminiCheckpointBackend, type GeminiSnapshot } from './gemini-checkpoint.js';
import { mergeGroundingData } from './gemini-grounding.js';
import { inlineBytesOfContents } from './gemini-inline-bytes.js';
import { journaled, replayJournal } from './gemini-loop-journal.js';
import {
    afterFailedCall,
    afterFinalCalls,
    afterFreeModeExit,
    afterInterjectionMediaRejected,
    afterInterjectionPartsRejected,
    afterRoundStreamed,
    hasInterjectionMediaInResponses,
    initialLoopState,
    latestRoundHasInterjectionParts,
    requestOn,
    type GeminiLoopLimits,
    type GeminiLoopState,
} from './gemini-loop-state.js';
import { resumingStatus } from './gemini-recovery-messages.js';
import { FRESH_REPLY_RECOVERY } from './gemini-recovery-policy.js';
import { runRoundCalls, type HandOverCheckpoint } from './gemini-round-calls.js';
import { withoutFunctionCallParts } from './gemini-round-contents.js';
import type { OpenGeminiRound } from './gemini-round-open.js';
import { runRecoverableRound, type RecoveredRound, type RoundRecovery } from './gemini-round-runner.js';
import type { CollectedGeminiRound } from './gemini-round-stream.js';
import {
    createThoughtSummaryFilter,
    thoughtSummaryLogLine,
    type ThoughtSummaryFilterState,
} from './gemini-thought-summary.js';
import {
    hasFunctionDeclarations,
    httpStatusOf,
    toGeminiToolList,
    type GeminiRoundRequest,
} from './gemini-tool-request.js';
import {
    formatGeminiTurnSummary,
    formatGeminiUsageLine,
    type GeminiRequestUsage,
} from './gemini-usage-log.js';
import { geminiServedTier, normalizeGeminiUsage } from '../../usage/normalize-gemini.js';
import type { UsageSink } from '../../usage/usage-types.js';

/** A function call Gemini could not produce: retried once as the final round */
/** The checkpoint field for a lane switch; absent while the reply never switched */
const switchedAtField = (switchedAt: number | null): { readonly switchedAtToolRound?: number } =>
    switchedAt === null ? {} : { switchedAtToolRound: switchedAt };

const FAILED_CALL_FINISH_REASONS: ReadonlySet<FinishReason> = new Set([
    FinishReason.MALFORMED_FUNCTION_CALL,
    FinishReason.UNEXPECTED_TOOL_CALL,
]);

/**
 * - fresh: round 1 as built from the messages (the runner may fall back from
 *   it once); `startedAt` is epoch ms before it was first sent
 * - resume: a checkpoint's snapshot; its wall time goes on from there
 */
export type GeminiLoopStart =
    | { readonly kind: 'fresh'; readonly firstRequest: GeminiRoundRequest; readonly startedAt: number }
    | { readonly kind: 'resume'; readonly snapshot: GeminiSnapshot };

export interface GeminiToolLoopOptions {
    readonly model: string;
    readonly tools: TurnTools;
    readonly start: GeminiLoopStart;
    /** Opens one attempt of a round */
    readonly openRound: OpenGeminiRound;
    /** Null: no automatic recovery, every round gets one attempt (maxRetries === 1) */
    readonly recovery: RoundRecovery | null;
    /** Defaults to TOOL_LOOP_DEADLINE_MS */
    readonly deadlineMs?: number;
    /** Defaults to TOOL_LOOP_WALL_MS */
    readonly wallMs?: number;
    /** The lane the platform picked, for the usage lines */
    readonly viaLabel: string | undefined | (() => string | undefined);
    /** Optional hook invoked when a round stream breaks (e.g. Hub -> Vertex fallback) */
    readonly onStreamBroken?: (error: unknown, showedAnswer: boolean) => boolean;
    /** Optional accessor for the currently active backend, persisted into checkpoints */
    readonly backendOf?: () => GeminiCheckpointBackend;
    /** Tool rounds produced before the reply switched lanes; null while it never did */
    readonly switchedAtOf?: () => number | null;
    readonly signal?: AbortSignal;
    /** Gets every round's usage as soon as the round has streamed */
    readonly usageSink?: UsageSink;
    /** Gets a new checkpoint each time the next round could be sent as it is */
    readonly checkpointSink?: ToolLoopCheckpointSink;
    /** Optional mid-turn interjection hook drained after each tool round */
    readonly interjection?: InterjectionHook;
    /** Skip foreign thought signatures when converting interjected parts on custom endpoints */
    readonly skipStoredSignatures?: boolean;
}

/**
 * - answer: the round ends the reply
 * - failed-call: Gemini could not produce a call; retried as the final round
 * - calls: run the calls, then the next round
 * - final-calls: a final round still called; answered as not run, asked once more
 */
type RoundOutcome = 'answer' | 'failed-call' | 'calls' | 'final-calls';

/**
 * The final round is the answer whatever it asks for, except once: when it
 * still called (whether or not some text came first) and the reply may
 * still ask again.
 */
const roundOutcome = (
    round: CollectedGeminiRound,
    request: GeminiRoundRequest,
    mayAskAgain: boolean
): RoundOutcome =>
    match({
        declared: hasFunctionDeclarations(request.tools),
        final: request.final,
        mayAskAgain,
        finishReason: round.finishReason,
        callCount: round.functionCalls.length,
    })
        .returnType<RoundOutcome>()
        .with({ declared: false }, () => 'answer')
        .with({ final: true, mayAskAgain: true, callCount: P.number.gt(0) }, () => 'final-calls')
        .with({ final: true }, () => 'answer')
        .with(
            { finishReason: P.when((reason) => reason !== undefined && FAILED_CALL_FINISH_REASONS.has(reason)) },
            () => 'failed-call'
        )
        .with({ callCount: 0 }, () => 'answer')
        .otherwise(() => 'calls');

/**
 * The next state of a round that runs no calls, or null when its calls run.
 * Past the budget, a round that did not call ends the no-cost rounds.
 */
const followWithoutCalls = (
    state: GeminiLoopState,
    outcome: Exclude<RoundOutcome, 'answer'>,
    round: CollectedGeminiRound
): GeminiLoopState | null =>
    match({ outcome, freeMode: state.freeMode })
        .returnType<GeminiLoopState | null>()
        .with({ outcome: 'calls' }, () => null)
        .with({ freeMode: true }, () => afterFreeModeExit(state))
        .with({ outcome: 'failed-call' }, () => afterFailedCall(state))
        .with({ outcome: 'final-calls' }, () => afterFinalCalls(state, round))
        .exhaustive();

const logFollowWithoutCalls = (
    outcome: Exclude<RoundOutcome, 'answer'>,
    freeMode: boolean,
    round: CollectedGeminiRound,
    roundNumber: number
): void => {
    if (freeMode) return;
    if (outcome === 'failed-call') {
        console.warn(`[gemini] round ${roundNumber} ended with ${round.finishReason}, forcing final answer`);
    } else if (outcome === 'final-calls') {
        console.warn(
            `[gemini] final round ${roundNumber} still made ${round.functionCalls.length} function call(s) ` +
                `${round.showedText ? 'after some text' : 'and no text'}; answered them as not run, asking once more`
        );
    }
};

const doneChunk = (lastChunk: GenerateContentResponse | null, tally: ToolUsageTally): StreamChunk => {
    const toolUsage = tally.snapshot();
    const toolCalls = tally.calls();
    const toolCallsTruncated = tally.truncatedCount();
    const hasAgentStats = toolUsage.length > 0 || toolCalls.length > 0 || toolCallsTruncated > 0;
    return {
        type: 'done',
        rawResponse: lastChunk === null ? null : withoutFunctionCallParts(lastChunk),
        ...(hasAgentStats
            ? {
                  agentStats: {
                      ...(toolUsage.length > 0 ? { toolUsage } : {}),
                      // A resume's done is cumulative: the kept rounds' calls, then its own
                      ...(toolCalls.length > 0 ? { toolCalls } : {}),
                      ...(toolCallsTruncated > 0 ? { toolCallsTruncated } : {}),
                  },
              }
            : {}),
    };
};

/** Where the rounds begin: the state, the clock, and what was counted and shown before */
interface LoopBeginning {
    readonly state: GeminiLoopState;
    readonly startedAt: number;
    readonly toolUsage: readonly AgentToolUsage[];
    /** A resume: the kept rounds' per-call log; empty on a fresh reply */
    readonly toolCalls: readonly AgentToolCallRecord[];
    readonly separator: RoundTextSeparatorState | undefined;
    readonly thoughtSummary: ThoughtSummaryFilterState | undefined;
    /** A resume: the rounds kept from the interrupted version */
    readonly resumedAfterRounds: number | undefined;
}

const beginningOf = (start: GeminiLoopStart): LoopBeginning =>
    match(start)
        .returnType<LoopBeginning>()
        .with({ kind: 'fresh' }, (fresh) => ({
            state: initialLoopState(fresh.firstRequest),
            startedAt: fresh.startedAt,
            toolUsage: [],
            toolCalls: [],
            separator: undefined,
            thoughtSummary: undefined,
            resumedAfterRounds: undefined,
        }))
        .with({ kind: 'resume' }, ({ snapshot }) => ({
            state: snapshot.loop,
            // The wall time goes on from the checkpoint's: the gap before the resume does not count
            startedAt: Date.now() - snapshot.elapsedMs,
            toolUsage: snapshot.toolUsage,
            toolCalls: snapshot.toolCalls,
            separator: snapshot.separator,
            thoughtSummary: snapshot.thoughtSummary,
            resumedAfterRounds: snapshot.loop.roundNumber - 1,
        }))
        .exhaustive();

/** The rounds themselves; `journal` holds every chunk yielded so far but status lines */
async function* runRounds(
    options: GeminiToolLoopOptions,
    journal: readonly StreamChunk[]
): AsyncGenerator<StreamChunk, void, undefined> {
    const {
        model,
        tools,
        openRound,
        recovery,
        viaLabel,
        onStreamBroken,
        backendOf,
        switchedAtOf,
        signal,
        usageSink,
        checkpointSink,
        interjection,
        skipStoredSignatures,
    } = options;
    // A declared charged tool called past the budget is refused as "time ran out"
    const freeTools = freeToolsOf(tools);
    // The hand-off round offers the one tool the last reply may still call; the
    // turn does not offer it at all when the workspace (or the tool) is off.
    const handoffDefinition = tools.definitions.find(
        (definition) => definition.name === LEAVE_HANDOFF_TOOL_NAME
    );
    const handoffToolList =
        handoffDefinition === undefined ? null : toGeminiToolList([handoffDefinition]);
    const handoffOnlyTools = filterTurnTools(
        tools,
        (name) => name === LEAVE_HANDOFF_TOOL_NAME,
        handoffRoundRefusalOf
    );
    const freeToolNames = freeTools.definitions.map((definition) => definition.name);
    const limits: GeminiLoopLimits = {
        deadlineMs: options.deadlineMs ?? TOOL_LOOP_DEADLINE_MS,
        wallMs: options.wallMs ?? TOOL_LOOP_WALL_MS,
        hasFreeTools: freeToolNames.length > 0,
        freeToolNames,
        handoffToolList,
    };
    const beginning = beginningOf(options.start);
    const { startedAt } = beginning;
    // The summary's own clock: a resume's line covers this request only
    const summaryStartedAt = beginning.resumedAfterRounds === undefined ? startedAt : Date.now();
    const tally = createToolUsageTally(beginning.toolUsage, beginning.toolCalls);
    const separator = createRoundTextSeparator(beginning.separator);
    // One filter per reply: the summarizer-stream decision holds across rounds, and across a resume
    const thoughtSummary = createThoughtSummaryFilter(beginning.thoughtSummary);
    let state = beginning.state;
    const callsBefore = state.executedCallCount;
    const roundUsages: GeminiRequestUsage[] = [];
    // Automatic recovery is budgeted per reply, across rounds; a resume starts it afresh
    let recoveryState = FRESH_REPLY_RECOVERY;
    let lastChunk: GenerateContentResponse | null = null;
    // A resume's status line stays until the first round's stream opens
    let statusOnScreen = beginning.resumedAfterRounds !== undefined;
    const elapsedMs = (): number => Date.now() - startedAt;

    const handOver: HandOverCheckpoint = (stateAt, pendingProducts = []) => {
        if (!checkpointSink) return;
        checkpointSink(
            toGeminiCheckpoint({
                loop: stateAt(),
                elapsedMs: elapsedMs(),
                toolUsage: tally.snapshot(),
                // Already holds the call that just ran: runToolRound records before onCallExecuted
                toolCalls: tally.calls(),
                journal: [...journal, ...pendingProducts],
                separator: separator.state(),
                thoughtSummary: thoughtSummary.state(),
                ...(backendOf === undefined ? {} : { backend: backendOf() }),
                ...switchedAtField(switchedAtOf?.() ?? null),
            })
        );
    };

    // One downgrade per loop run: a 400 on the hand-off round ends as the
    // plain final round instead of failing the reply (design D10).
    let handoffFallbackUsed = false;
    // Once a gateway rejects sibling parts next to functionResponse with 400,
    // downgrade this and later rounds to functionResponse.response.interjection.
    let interjectionFallbackUsed = false;
    // A 400 on the downgraded round (media inside functionResponse) strips the
    // interjected media once; from then on later rounds carry it as text only.
    let interjectionMediaStripped = false;
    let loopFailed = false;

    try {
        for (;;) {
            separator.startRound();
            const journalBeforeRound = journal.length;
            if (state.handoffRound) {
                console.log(`[handoff] round offered model=${model} round=${state.roundNumber}`);
            }
            let recovered: RecoveredRound;
            try {
                recovered = yield* runRecoverableRound({
                    model,
                    roundNumber: state.roundNumber,
                    request: state.request,
                    allowFallback: state.roundNumber === 1,
                    openRound,
                    separator,
                    thoughtSummary,
                    viaLabel,
                    ...(onStreamBroken === undefined ? {} : { onStreamBroken }),
                    signal,
                    recovery,
                    recoveryState,
                    usageSink,
                    statusOnScreen,
                });
            } catch (error) {
                // Only when this round produced nothing: already shown text must
                // not be followed by a second answer.
                const rejectedBeforeOutput = httpStatusOf(error) === 400 && journal.length === journalBeforeRound;
                if (rejectedBeforeOutput && !interjectionFallbackUsed && latestRoundHasInterjectionParts(state)) {
                    interjectionFallbackUsed = true;
                    console.warn(
                        '[gemini] sibling interjection parts rejected (400); falling back to functionResponse.response.interjection'
                    );
                    const downgraded = afterInterjectionPartsRejected(state);
                    state = downgraded;
                    // A resume must not replay the parts the gateway just rejected
                    handOver(() => downgraded);
                    continue;
                }
                if (rejectedBeforeOutput && !interjectionMediaStripped && hasInterjectionMediaInResponses(state)) {
                    interjectionMediaStripped = true;
                    // Media inside a functionResponse means a downgrade already
                    // happened (maybe before a resume): later rounds stay inline
                    interjectionFallbackUsed = true;
                    console.warn(
                        '[gemini] interjected media inside functionResponse rejected (400); retrying once without it'
                    );
                    const stripped = afterInterjectionMediaRejected(state);
                    state = stripped;
                    handOver(() => stripped);
                    continue;
                }
                if (!handoffFallbackUsed && state.handoffRound && rejectedBeforeOutput) {
                    handoffFallbackUsed = true;
                    console.warn('[handoff] round rejected (400); falling back to the plain final round');
                    state = {
                        ...state,
                        roundNumber: state.roundNumber + 1,
                        handoffRound: false,
                        request: requestOn(state, state.toolRounds, true),
                    };
                    continue;
                }
                throw error;
            }
            statusOnScreen = false;
            const { round } = recovered;
            recoveryState = recovered.recoveryState;
            state = afterRoundStreamed(state, recovered.request, round.groundings);

            lastChunk = round.lastChunk;
            roundUsages.push(round.usage);
            // The lane that served this round: pricing applies its multiplier
            // to this round alone, and the reply's route is its last lane
            const servedLane = typeof viaLabel === 'function' ? viaLabel() : viaLabel;
            usageSink?.setRoute(servedLane ?? null);
            usageSink?.addRound(normalizeGeminiUsage(round.usage.usage), {
                servedTier: geminiServedTier(round.usage.usage),
                route: servedLane ?? null,
                // P2-15: the inline media this round's request carried (a round 1 fallback sends less)
                inlineBytes: inlineBytesOfContents(recovered.request.contents),
            });
            if (round.finishReason === FinishReason.MAX_TOKENS) {
                usageSink?.noteCapabilityEvent({ kind: 'output_truncated', reason: 'MAX_TOKENS' });
            }
            console.log(
                formatGeminiUsageLine(model, round.usage, {
                    roundNumber: state.roundNumber,
                    callCount: round.functionCalls.length,
                })
            );

            const outcome = roundOutcome(round, state.request, state.mayAskAgain);
            if (outcome === 'answer') {
                if (round.functionCalls.length > 0) {
                    console.warn(
                        `[gemini] round ${state.roundNumber} still asked for ${round.functionCalls.length} function call(s) after function calling was off; not run`
                    );
                }
                break;
            }

            const followed = followWithoutCalls(state, outcome, round);
            if (followed !== null) {
                const roundState = state;
                state = followed;
                // Before the stop check: a stop right after the stream completed still keeps the round
                handOver(() => followed);
                // A stopped reply sends nothing further
                if (signal?.aborted) break;
                logFollowWithoutCalls(outcome, roundState.freeMode, round, roundState.roundNumber);
                continue;
            }

            const { roundNumber, freeMode: freeRound } = state;
            const afterCalls = yield* runRoundCalls({
                state,
                round,
                tools: state.handoffRound ? handoffOnlyTools : freeRound ? freeTools : tools,
                tally,
                signal,
                limits,
                elapsedMs,
                handOver,
                interjection,
                skipStoredSignatures,
                preferInlineInterjectionFallback: interjectionFallbackUsed,
            });
            if (afterCalls === null) break;
            // After the strip, a later round's interjected media rides as text only
            const nextState = interjectionMediaStripped
                ? afterInterjectionMediaRejected(afterCalls.state)
                : afterCalls.state;
            state = nextState;
            if (signal?.aborted) {
                // The checkpoint after the last call stays the last one: it says
                // the stop landed in that call. A stopped no-cost round goes on to
                // the loop top, which ends it as stopped.
                if (freeRound) continue;
                break;
            }
            if (afterCalls.exhausted !== null) {
                console.log(
                    `[gemini] ${afterCalls.exhausted}, ` +
                        (limits.hasFreeTools ? 'no-cost tools only from here' : 'forcing final answer') +
                        ` (notice on the round ${roundNumber} responses)`
                );
            }
            handOver(() => nextState);
            if (afterCalls.hadInterjections) {
                interjection?.markInjected?.();
            }
        }
    } catch (error) {
        loopFailed = true;
        throw error;
    } finally {
        interjection?.onLoopEnd?.(loopFailed ? { failed: true } : undefined);
    }

    const thoughtSummaryLine = thoughtSummaryLogLine(model, thoughtSummary.stats());
    if (thoughtSummaryLine !== null) {
        console.log(thoughtSummaryLine);
    }
    console.log(
        formatGeminiTurnSummary(
            model,
            roundUsages,
            state.executedCallCount - callsBefore,
            summaryStartedAt,
            beginning.resumedAfterRounds
        )
    );
    const grounding = mergeGroundingData(state.groundings);
    if (grounding) {
        yield { type: 'grounding', groundingMetadata: grounding };
    }
    yield doneChunk(lastChunk, tally);
}

/**
 * The loop, every chunk it yields but status lines journaled. A resume
 * replays the checkpoint's journal first and goes on journaling after it.
 */
export async function* runGeminiToolLoop(
    options: GeminiToolLoopOptions
): AsyncGenerator<StreamChunk, void, undefined> {
    const { start } = options;
    if (start.kind === 'resume') {
        yield* replayJournal(start.snapshot.journal);
        yield resumingStatus(start.snapshot.loop.roundNumber);
    }
    // A copy: the checkpoint resumed from stays as it was
    const journal: StreamChunk[] = start.kind === 'resume' ? [...start.snapshot.journal] : [];
    yield* journaled(runRounds(options, journal), journal);
}
