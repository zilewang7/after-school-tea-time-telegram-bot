/**
 * One round of client tool calls, shared by every platform's tool loop.
 */
import type { AgentToolCallRecord, AgentToolUsage, StreamChunk } from '../types.js';
import { isTimeFreeToolName, LEAVE_HANDOFF_TOOL_NAME } from './tool-names.js';
import { toolUsageDetailName } from '../../shared/contracts/chat/replies.js';
import { TOOL_LOG_MAX_LINKS, TOOL_LOG_MAX_RECORDS } from '../../shared/tool-log.js';
import { buildToolCallRecord } from './tool-call-record.js';
import type { ToolCall, ToolResult, TurnTools } from './tool-types.js';

export interface ExecutedToolCall {
    readonly call: ToolCall;
    readonly result: ToolResult;
    /** Wall time the handler itself took; charged to the budget unless the tool is free */
    readonly durationMs: number;
}

/** The no-cost tools in parentheses, in declaration order; nothing when the turn declares none */
const freeToolListOf = (freeToolNames: readonly string[]): string =>
    freeToolNames.length === 0 ? '' : `（${freeToolNames.join(' / ')}）`;

/**
 * What the model is told about the tool loop after a round: how many calls it
 * has made so far, so it can judge whether one more look is worth it. There is
 * no round cap to announce — the clock is the bound — but the round that used
 * the clock up says the next step has to be the answer. The last no-cost round
 * instead says the next round is the handoff round: answer, or leave a handoff.
 *
 * `freeToolNames`: the no-cost tools this turn declares (TIME_FREE_TOOL_NAMES
 * ∩ the turn's tools). A no-cost round lists only those, so it never names a
 * tool the turn does not offer.
 */
export const toolRoundNotice = (
    toolCalls: number,
    finalRound: boolean,
    freeRound = false,
    handoffRoundNext = false,
    freeToolNames: readonly string[] = []
): string => {
    if (handoffRoundNext) {
        return (
            `[工具轮次] 本次回复已调用工具 ${toolCalls} 次；本次回复的免费轮次已用完，` +
            '下一步要么直接文字收尾，要么先调用 leave_handoff 写下交接（这是最后能调用的工具）。'
        );
    }
    if (freeRound) {
        return (
            `[工具轮次] 本次回复已调用工具 ${toolCalls} 次；时间已用完，只能再调用不产生开销的工具` +
            `${freeToolListOf(freeToolNames)}，之后必须文字收尾。`
        );
    }
    return finalRound
        ? `[工具轮次] 本次回复已调用工具 ${toolCalls} 次；本次调用后不能再调用工具，下一步仅输出文字回复。`
        : `[工具轮次] 本次回复已调用工具 ${toolCalls} 次。`;
};

/**
 * What a declared tool answers when the no-cost round filters it out: the
 * tool exists, the clock is gone. A name the turn never declared still gets
 * "Unknown tool", so the model can tell the two apart.
 */
export const freeRoundRefusalOf = (name: string, freeToolNames: readonly string[]): string =>
    `工具 ${name} 未执行：本次回复的工具时间已用完，只能再调用不产生开销的工具` +
    `${freeToolListOf(freeToolNames)}，之后必须文字收尾。`;

/** What a declared tool other than leave_handoff answers in the hand-off round */
export const handoffRoundRefusalOf = (name: string): string =>
    `工具 ${name} 未执行：本次回复的免费轮次已用完，这一轮只能调用 ${LEAVE_HANDOFF_TOOL_NAME} 写下交接，` +
    '或者直接文字收尾。';

const secondsOf = (ms: number): number => Math.max(0, Math.round(ms / 1000));

/**
 * The tool budget as the model sees it: tool time spent (the only thing that
 * counts) next to the reply's actual wall time, so it can tell a slow provider
 * from its own tool use. No-cost-tool time is not charged, so a reply can
 * still hand its picture/card/file over after the budget is gone.
 */
export const toolTimeNotice = (timing: {
    readonly elapsedMs: number;
    readonly toolTimeMs: number;
    readonly deadlineMs: number;
}): string =>
    `[时间] 工具实际耗时 ${secondsOf(timing.toolTimeMs)}s / 预算 ${secondsOf(timing.deadlineMs)}s` +
    `（还剩 ${secondsOf(timing.deadlineMs - timing.toolTimeMs)}s）；本次回复实际已用 ` +
    `${secondsOf(timing.elapsedMs)}s。`;

/** What a tool result tells the model about the tool loop it is in */
export interface ToolBudget {
    /** Tool calls executed in this reply so far, this round included */
    readonly toolCalls: number;
    /** The clock makes the next round the final, tool-less one */
    readonly finalRound: boolean;
    /** Past the budget: only no-cost tools can run, and then it is the answer */
    readonly freeRound?: boolean;
    /** The last no-cost round ran: the next round is the handoff round, where leave_handoff is the only call left */
    readonly handoffRoundNext?: boolean;
    /** The no-cost tools this turn declares, in declaration order: what a no-cost round notice lists */
    readonly freeToolNames: readonly string[];
    /** Reply wall time, for the model to see (never the budget) */
    readonly elapsedMs: number;
    /** Tool time spent so far, the number the budget is compared with */
    readonly toolTimeMs: number;
    readonly deadlineMs: number;
}

/** The same results with the call count, the last-round notice and the clock appended */
export const withToolBudget = (
    executedCalls: readonly ExecutedToolCall[],
    budget: ToolBudget
): ExecutedToolCall[] =>
    executedCalls.map(({ call, result, durationMs }) => ({
        call,
        durationMs,
        result: {
            ...result,
            content:
                `${result.content}\n\n${
                    toolRoundNotice(
                        budget.toolCalls,
                        budget.finalRound,
                        budget.freeRound === true,
                        budget.handoffRoundNext === true,
                        budget.freeToolNames
                    )
                }\n` +
                toolTimeNotice(budget),
        },
    }));

/**
 * Tool time the reply's budget should charge for: every call's handler time
 * except the free ones. No-cost tools are free on purpose: the product tools
 * hand over what the reply made, the workspace tools finish the draft it is
 * handing over, the harness issue tools report a tool that wasted the model's
 * time, load_skill reads a static skill spec, and react_to_message is one tiny
 * Bot API call — a reply must never be unable to deliver, report or react
 * because it spent its budget looking. All of them are bounded by their own
 * per-reply limits.
 */
export const toolTimeSpentMs = (executedCalls: readonly ExecutedToolCall[]): number =>
    executedCalls.reduce(
        (total, executed) => (isTimeFreeToolName(executed.call.name) ? total : total + executed.durationMs),
        0
    );

/** Per-reply call counts for agentStats.toolUsage, plus the per-call log */
export interface ToolUsageTally {
    count(name: string): void;
    /** The call just counted ended in an error result */
    fail(name: string): void;
    /** The call just counted (and only then) gets its display record, in call order */
    record(record: AgentToolCallRecord): void;
    /** The records so far, in call order, as a copy: a checkpoint keeps its own */
    calls(): AgentToolCallRecord[];
    /** Records the safety cap dropped; 0 normally */
    truncatedCount(): number;
    snapshot(): AgentToolUsage[];
}

/**
 * The call's record with its clickable spans cut to the reply's remaining link
 * budget (design 2026-1120-1617 §4.1). The line itself is untouched: beyond the
 * budget the refs simply stay plain text.
 */
const trimLinksToBudget = (record: AgentToolCallRecord, remaining: number): AgentToolCallRecord => {
    const links = record.links ?? [];
    if (links.length <= remaining) return { ...record };
    const { links: _dropped, ...rest } = record;
    const kept = links.slice(0, Math.max(0, remaining));
    return kept.length === 0 ? rest : { ...rest, links: kept };
};

/**
 * `initialUsage` / `initialCalls`: what a resumed reply already counted and
 * logged, in their order. Call order is preserved across the resume.
 */
export const createToolUsageTally = (
    initialUsage: readonly AgentToolUsage[] = [],
    initialCalls: readonly AgentToolCallRecord[] = []
): ToolUsageTally => {
    // Map keeps first-use order, which is the order the usage line shows
    const countsByName = new Map<string, number>(initialUsage.map((usage) => [usage.name, usage.count]));
    const failuresByName = new Map<string, number>();
    for (const usage of initialUsage) {
        if (usage.failed !== undefined) failuresByName.set(usage.name, usage.failed);
    }
    const records: AgentToolCallRecord[] = initialCalls.slice(0, TOOL_LOG_MAX_RECORDS).map((record) => ({ ...record }));
    let droppedCount = Math.max(0, initialCalls.length - TOOL_LOG_MAX_RECORDS);
    // The link budget counts what a resumed reply already recorded (design 2026-1120-1617)
    let linkCount = records.reduce((total, record) => total + (record.links?.length ?? 0), 0);
    return {
        count: (name) => {
            countsByName.set(name, (countsByName.get(name) ?? 0) + 1);
        },
        fail: (name) => {
            failuresByName.set(name, (failuresByName.get(name) ?? 0) + 1);
        },
        record: (record) => {
            if (records.length >= TOOL_LOG_MAX_RECORDS) {
                droppedCount += 1;
                return;
            }
            records.push(trimLinksToBudget(record, Math.max(0, TOOL_LOG_MAX_LINKS - linkCount)));
            linkCount += records[records.length - 1]?.links?.length ?? 0;
        },
        calls: () => records.map((record) => ({ ...record })),
        truncatedCount: () => droppedCount,
        snapshot: () =>
            Array.from(countsByName, ([name, count]) => {
                const failed = failuresByName.get(name) ?? 0;
                // Absent when nothing failed, so a clean reply keeps its shape
                return failed > 0 ? { name, count, failed } : { name, count };
            }),
    };
};

/** One call just executed, before anything it produced has been yielded */
export interface ExecutedToolStep {
    readonly executed: ExecutedToolCall;
    /** The chunks this call produced for the reply, in the order they are about to be yielded */
    readonly products: readonly StreamChunk[];
    /** The stop signal was clear when the call started and had fired when it returned */
    readonly stoppedDuringCall: boolean;
}

export interface ToolRoundHooks {
    /**
     * Runs after each executed call, before its products are yielded: a
     * consumer that stops reading halfway through them has still been told
     * about the whole call
     */
    readonly onCallExecuted?: (step: ExecutedToolStep) => void;
}

/** What a result hands to the reply: images, stickers, files, widgets, then its record */
const productsOf = (result: ToolResult): StreamChunk[] => {
    const products: StreamChunk[] = [
        ...result.images.map(
            (image): StreamChunk => ({
                type: 'image',
                imageData: image.data,
                imageMimeType: image.mimeType,
                imageCaption: image.caption,
                ...(image.spoiler === true ? { imageSpoiler: true } : {}),
                ...(image.asSticker === true ? { imageAsSticker: true } : {}),
            })
        ),
        ...(result.stickers ?? []).map((sticker): StreamChunk => ({ type: 'sticker', sticker })),
        ...(result.files ?? []).map((file): StreamChunk => ({ type: 'file', file })),
        ...(result.widgets ?? []).map((widget): StreamChunk => ({ type: 'widget', widget })),
    ];
    if (result.record !== null) {
        products.push({ type: 'grounding', groundingMetadata: result.record });
    }
    return products;
};

/**
 * Runs the calls strictly in order (they may have side effects) and streams
 * what they produce: a status before each call, then its images and record,
 * and a final status clear. Returns the calls with their results.
 *
 * A call naming a tool this turn does not offer still gets its error result,
 * but neither a status line nor a place in the usage tally: nothing ran. An
 * offered call that fails is counted, and marked as failed. An offered call
 * that succeeds also counts its result's usageDetails as `<tool>:<detail>`.
 */
export async function* runToolRound(
    tools: TurnTools,
    calls: readonly ToolCall[],
    tally: ToolUsageTally,
    signal?: AbortSignal,
    hooks: ToolRoundHooks = {}
): AsyncGenerator<StreamChunk, ExecutedToolCall[], void> {
    const offeredNames = new Set(tools.definitions.map((definition) => definition.name));
    const executedCalls: ExecutedToolCall[] = [];
    let statusShown = false;
    // Read afresh each time: the signal can fire while a call runs
    const isStopped = (): boolean => signal?.aborted === true;

    for (const call of calls) {
        const counted = offeredNames.has(call.name);
        if (counted) {
            tally.count(call.name);
            yield { type: 'status', status: tools.statusOf(call.name, call.argumentsJson) };
            statusShown = true;
        }

        const stoppedBefore = isStopped();
        const startedAt = Date.now();
        const result = await tools.execute(call, signal);
        const durationMs = Date.now() - startedAt;
        if (counted && result.isError) tally.fail(call.name);
        // Before the record and onCallExecuted: a checkpoint taken now keeps the details too
        if (counted && !result.isError) {
            for (const detail of result.usageDetails ?? []) tally.count(toolUsageDetailName(call.name, detail));
        }
        const executed: ExecutedToolCall = { call, result, durationMs };
        executedCalls.push(executed);
        const products = productsOf(result);
        if (counted) {
            // Before onCallExecuted: the checkpoint kept when the reply stops
            // here must already hold the call that just ran. Building the
            // record never throws, and a failure of it must not end the round.
            try {
                tally.record(buildToolCallRecord(call, result, durationMs));
            } catch (error) {
                console.warn(
                    `[tools] could not record the ${call.name} call: ` +
                        (error instanceof Error ? error.message : String(error))
                );
            }
        }
        hooks.onCallExecuted?.({
            executed,
            products,
            stoppedDuringCall: !stoppedBefore && isStopped(),
        });
        yield* products;
    }

    if (statusShown) {
        yield { type: 'status' };
    }
    return executedCalls;
}
