/**
 * Persistent single-timer scheduling engine backed by SQLite.
 *
 * Lives in L2 (`services/`): executes tasks through an injected `TaskExecutor`
 * callback wired in L4 (`src/index.ts`), so L2 never imports L3 (`reply/`).
 *
 * Reliability guarantees:
 * - Startup crash reconciliation inspects crashed `running` rows: a row that
 *   already recorded `sentMessageId` completes/advances without resending.
 * - Single `setTimeout` clamped to `MAX_TIMER_SLEEP_MS` (60s), avoiding
 *   Node.js's 32-bit (~24.8 day) timer overflow and absorbing clock drift.
 * - Atomic claiming runs in a short IMMEDIATE SQLite transaction; all network
 *   I/O runs strictly outside the transaction.
 * - Bounded graceful shutdown (`SCHEDULER_STOP_TIMEOUT_MS = 2_000`) fits
 *   comfortably inside Docker's 20s stop_grace_period.
 */
import { match } from 'ts-pattern';
import {
    cancelPendingRecurringTasksInChat,
    claimDueScheduledTasksByMode,
    finalizeScheduledTaskRow,
    getNextPendingScheduledTaskRunAt,
    listRunningScheduledTasks,
    recordScheduledTaskSentMessageId,
} from '../db/queries/scheduled-task-queries.js';
import type { ScheduleMode } from '../shared/contracts/scheduled-tasks.js';
import { settledWithin } from '../shared/settled-within.js';
import { emitTaskChangedEvent } from './panel-event-bus.js';
import {
    computeNextRecurringRun,
    registerScheduleChangeListener,
    retryBackoffMsForAttempt,
    toScheduledTask,
    type ScheduledTask,
} from './scheduler-service.js';

/** Clamp wake sleeps to 60s: prevents Node 32-bit setTimeout overflow and guards against clock jumps */
export const MAX_TIMER_SLEEP_MS = 60_000;
/** Hard drain budget during graceful shutdown so closeDatabase() keeps its WAL checkpoint window */
export const SCHEDULER_STOP_TIMEOUT_MS = 2_000;
/** Max concurrent static deliveries globally (per-chat pacing is enforced by edit-coordinator) */
export const MAX_CONCURRENT_STATIC = 6;
/** Max concurrent agent wakeups globally (bounds parallel LLM turns) */
export const MAX_CONCURRENT_AGENT = 2;
/** Default per-chat stagger jitter between consecutive due tasks in the same chat */
const DEFAULT_PER_CHAT_JITTER_MS = 1_000;
/** Default batch size per atomic claim */
const DEFAULT_CLAIM_BATCH_LIMIT = 10;

export type TaskExecutionResult =
    | { readonly kind: 'sent'; readonly sentMessageId: number }
    | { readonly kind: 'skipped'; readonly reason: string; readonly permanent?: boolean }
    | { readonly kind: 'transient_error'; readonly error: string }
    | {
          readonly kind: 'permanent_error';
          readonly error: string;
          /** When true (kicked/blocked/chat not found), also cancel remaining recurring tasks in the chat */
          readonly disableChatRecurring?: boolean;
      };

export interface TaskExecutionContext {
    readonly signal: AbortSignal;
    readonly now: Date;
    /** Positive milliseconds elapsed since scheduled `nextRunAt` */
    readonly delayMs: number;
    /** Persist the first Telegram message_id immediately after send for crash-recovery idempotency */
    readonly onSentMessageId: (messageId: number) => Promise<void>;
}

export type TaskExecutor = (
    task: ScheduledTask,
    context: TaskExecutionContext
) => Promise<TaskExecutionResult>;

export interface StartSchedulerOptions {
    readonly executor: TaskExecutor;
    /** Injectable clock for deterministic offline tests (default: Date.now) */
    readonly now?: () => number;
    /** Per-chat stagger delay between consecutive executions in ms (default: 1000; 0 in tests) */
    readonly perChatJitterMs?: number;
    readonly batchLimit?: number;
}

/** Pure clamp helper exported for unit testing 32-bit overflow protection */
export const computeWakeDelayMs = (nextRunAtMs: number, nowMs: number): number =>
    Math.min(Math.max(0, nextRunAtMs - nowMs), MAX_TIMER_SLEEP_MS);

const truncateError = (message: string): string => {
    const trimmed = message.trim();
    return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
};

const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> => {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
    });
};

interface EngineState {
    started: boolean;
    stopping: boolean;
    executor: TaskExecutor | null;
    now: () => number;
    perChatJitterMs: number;
    batchLimit: number;
    wakeTimer: ReturnType<typeof setTimeout> | null;
    abortController: AbortController | null;
    tickInFlight: boolean;
    tickRescheduleRequested: boolean;
    runningStatic: number;
    runningAgent: number;
    inFlightPromises: Set<Promise<void>>;
    chatQueues: Map<number, Promise<void>>;
}

const createInitialEngineState = (): EngineState => ({
    started: false,
    stopping: false,
    executor: null,
    now: Date.now,
    perChatJitterMs: DEFAULT_PER_CHAT_JITTER_MS,
    batchLimit: DEFAULT_CLAIM_BATCH_LIMIT,
    wakeTimer: null,
    abortController: null,
    tickInFlight: false,
    tickRescheduleRequested: false,
    runningStatic: 0,
    runningAgent: 0,
    inFlightPromises: new Set(),
    chatQueues: new Map(),
});

let engine: EngineState = createInitialEngineState();

const clearWakeTimer = (): void => {
    if (engine.wakeTimer !== null) {
        clearTimeout(engine.wakeTimer);
        engine.wakeTimer = null;
    }
};

/**
 * Reconcile any rows left in `status = 'running'` by a previous crash or
 * forced termination.
 *
 * - If `sentMessageId !== null`, Telegram already accepted the delivery: mark
 *   once tasks `completed` and advance recurring tasks without resending.
 * - If `sentMessageId === null`, evaluate misfire policy: recurring tasks skip
 *   to the next future slot; once tasks within grace reset to `pending`, else `missed`.
 */
export const reconcileInterruptedScheduledTasks = async (
    now: Date = new Date(engine.now())
): Promise<number> => {
    const runningRows = await listRunningScheduledTasks();
    if (runningRows.length === 0) return 0;

    let reconciled = 0;
    for (const row of runningRows) {
        const task = toScheduledTask(row);
        if (task.sentMessageId !== null) {
            const nextRunCount = task.runCount + 1;
            const nextRunAt = computeNextRecurringRun(task, nextRunCount, now);
            await finalizeScheduledTaskRow(
                task.id,
                nextRunAt === null
                    ? {
                          status: 'completed',
                          runCount: nextRunCount,
                          retryCount: 0,
                          lastError: null,
                          lastRunAt: now,
                          lockedAt: null,
                      }
                    : {
                          status: 'pending',
                          nextRunAt,
                          runCount: nextRunCount,
                          retryCount: 0,
                          lastError: null,
                          lastRunAt: now,
                          sentMessageId: null,
                          lockedAt: null,
                      },
                now
            );
            reconciled += 1;
            continue;
        }

        if (task.scheduleKind !== 'once') {
            const nextRunAt = computeNextRecurringRun(task, task.runCount, now);
            await finalizeScheduledTaskRow(
                task.id,
                nextRunAt === null
                    ? {
                          status: 'missed',
                          lastError: 'interrupted_during_restart',
                          lockedAt: null,
                      }
                    : {
                          status: 'pending',
                          nextRunAt,
                          retryCount: 0,
                          lastError: 'interrupted_during_restart_skipped',
                          lockedAt: null,
                      },
                now
            );
            reconciled += 1;
            continue;
        }

        const delayMs = Math.max(0, now.getTime() - task.nextRunAt.getTime());
        const withinGrace =
            task.misfirePolicy === 'always' ||
            (task.misfirePolicy === 'grace' && delayMs <= task.misfireGraceMs);

        await finalizeScheduledTaskRow(
            task.id,
            withinGrace
                ? {
                      status: 'pending',
                      lastError: 'recovered_after_restart',
                      lockedAt: null,
                  }
                : {
                      status: 'missed',
                      lastError: `missed_during_downtime_${Math.round(delayMs / 60_000)}m`,
                      lockedAt: null,
                  },
            now
        );
        reconciled += 1;
    }

    console.log(`[scheduler] reconciled ${reconciled} interrupted running task(s)`);
    return reconciled;
};

const settleTaskAfterExecution = async (
    task: ScheduledTask,
    result: TaskExecutionResult,
    now: Date
): Promise<void> => {
    await match(result)
        .with({ kind: 'sent' }, async ({ sentMessageId }) => {
            const nextRunCount = task.runCount + 1;
            const nextRunAt = computeNextRecurringRun(task, nextRunCount, now);
            await finalizeScheduledTaskRow(
                task.id,
                nextRunAt === null
                    ? {
                          status: 'completed',
                          runCount: nextRunCount,
                          retryCount: 0,
                          lastError: null,
                          lastRunAt: now,
                          sentMessageId,
                          lockedAt: null,
                      }
                    : {
                          status: 'pending',
                          nextRunAt,
                          runCount: nextRunCount,
                          retryCount: 0,
                          lastError: null,
                          lastRunAt: now,
                          sentMessageId,
                          lockedAt: null,
                      },
                now
            );
            emitTaskChangedEvent({
                chatId: task.chatId,
                taskId: task.id,
                action: 'fired',
                status: nextRunAt === null ? 'completed' : 'pending',
                nextRunAt: nextRunAt === null ? null : nextRunAt.toISOString(),
            });
        })
        .with({ kind: 'skipped' }, async ({ reason, permanent }) => {
            const safeReason = truncateError(reason);
            if (permanent === true) {
                await finalizeScheduledTaskRow(
                    task.id,
                    {
                        status: 'cancelled',
                        lastError: safeReason,
                        lockedAt: null,
                    },
                    now
                );
                emitTaskChangedEvent({
                    chatId: task.chatId,
                    taskId: task.id,
                    action: 'cancelled',
                    status: 'cancelled',
                    nextRunAt: null,
                });
                return;
            }
            const nextRunAt = computeNextRecurringRun(task, task.runCount, now);
            await finalizeScheduledTaskRow(
                task.id,
                nextRunAt === null
                    ? {
                          status: 'missed',
                          lastError: safeReason,
                          lockedAt: null,
                      }
                    : {
                          status: 'pending',
                          nextRunAt,
                          retryCount: 0,
                          lastError: safeReason,
                          lockedAt: null,
                      },
                now
            );
            emitTaskChangedEvent({
                chatId: task.chatId,
                taskId: task.id,
                action: 'fired',
                status: nextRunAt === null ? 'missed' : 'pending',
                nextRunAt: nextRunAt === null ? null : nextRunAt.toISOString(),
            });
        })
        .with({ kind: 'transient_error' }, async ({ error }) => {
            const nextRetry = task.retryCount + 1;
            const safeError = truncateError(error);
            if (nextRetry <= task.maxRetries) {
                const backoffMs = retryBackoffMsForAttempt(nextRetry);
                const retryRunAt = new Date(now.getTime() + backoffMs);
                await finalizeScheduledTaskRow(
                    task.id,
                    {
                        status: 'pending',
                        nextRunAt: retryRunAt,
                        retryCount: nextRetry,
                        lastError: safeError,
                        lockedAt: null,
                    },
                    now
                );
                emitTaskChangedEvent({
                    chatId: task.chatId,
                    taskId: task.id,
                    action: 'fired',
                    status: 'pending',
                    nextRunAt: retryRunAt.toISOString(),
                });
                return;
            }
            // Retry budget exhausted for this occurrence
            const nextRunAt = computeNextRecurringRun(task, task.runCount, now);
            await finalizeScheduledTaskRow(
                task.id,
                nextRunAt === null
                    ? {
                          status: 'failed',
                          retryCount: nextRetry,
                          lastError: safeError,
                          lockedAt: null,
                      }
                    : {
                          status: 'pending',
                          nextRunAt,
                          retryCount: 0,
                          lastError: safeError,
                          lockedAt: null,
                      },
                now
            );
            emitTaskChangedEvent({
                chatId: task.chatId,
                taskId: task.id,
                action: 'fired',
                status: nextRunAt === null ? 'failed' : 'pending',
                nextRunAt: nextRunAt === null ? null : nextRunAt.toISOString(),
            });
        })
        .with({ kind: 'permanent_error' }, async ({ error, disableChatRecurring }) => {
            const safeError = truncateError(error);
            await finalizeScheduledTaskRow(
                task.id,
                {
                    status: 'failed',
                    lastError: safeError,
                    lockedAt: null,
                },
                now
            );
            emitTaskChangedEvent({
                chatId: task.chatId,
                taskId: task.id,
                action: 'fired',
                status: 'failed',
                nextRunAt: null,
            });
            if (disableChatRecurring === true) {
                const cancelled = await cancelPendingRecurringTasksInChat(
                    task.chatId,
                    `chat_disabled: ${safeError}`,
                    now
                );
                if (cancelled > 0) {
                    console.warn(
                        `[scheduler] cancelled ${cancelled} recurring task(s) in chat ${task.chatId} after permanent error: ${safeError}`
                    );
                }
            }
        })
        .exhaustive();
};

const evaluateMisfireBeforeRun = async (task: ScheduledTask, now: Date): Promise<boolean> => {
    const delayMs = Math.max(0, now.getTime() - task.nextRunAt.getTime());

    if (task.scheduleKind !== 'once') {
        // Recurring tasks skip stale slots older than grace rather than bursting overdue runs
        if (delayMs > task.misfireGraceMs) {
            const nextRunAt = computeNextRecurringRun(task, task.runCount, now);
            await finalizeScheduledTaskRow(
                task.id,
                nextRunAt === null
                    ? {
                          status: 'missed',
                          lastError: `misfired_${Math.round(delayMs / 60_000)}m`,
                          lockedAt: null,
                      }
                    : {
                          status: 'pending',
                          nextRunAt,
                          retryCount: 0,
                          lastError: `misfired_skipped_${Math.round(delayMs / 60_000)}m`,
                          lockedAt: null,
                      },
                now
            );
            return false;
        }
        return true;
    }

    if (task.misfirePolicy === 'grace' && delayMs > task.misfireGraceMs) {
        await finalizeScheduledTaskRow(
            task.id,
            {
                status: 'missed',
                lastError: `misfired_over_grace_${Math.round(delayMs / 60_000)}m`,
                lockedAt: null,
            },
            now
        );
        return false;
    }
    if (task.misfirePolicy === 'skip' && delayMs > 60_000) {
        await finalizeScheduledTaskRow(
            task.id,
            {
                status: 'missed',
                lastError: `misfired_skipped_${Math.round(delayMs / 60_000)}m`,
                lockedAt: null,
            },
            now
        );
        return false;
    }
    return true;
};

const runOneTaskInChatQueue = (task: ScheduledTask): Promise<void> => {
    const previous = engine.chatQueues.get(task.chatId) ?? Promise.resolve();
    const hasPendingInChat = engine.chatQueues.has(task.chatId);

    const run = previous
        .catch(() => undefined)
        .then(async () => {
            const executor = engine.executor;
            const signal = engine.abortController?.signal ?? new AbortController().signal;
            if (executor === null || engine.stopping || signal.aborted) return;

            if (hasPendingInChat && engine.perChatJitterMs > 0) {
                await sleepAbortable(engine.perChatJitterMs, signal);
                if (engine.stopping || signal.aborted) return;
            }

            const now = new Date(engine.now());
            const shouldRun = await evaluateMisfireBeforeRun(task, now);
            if (!shouldRun) return;

            const delayMs = Math.max(0, now.getTime() - task.nextRunAt.getTime());
            let result: TaskExecutionResult;
            try {
                result = await executor(task, {
                    signal,
                    now,
                    delayMs,
                    onSentMessageId: (messageId) =>
                        recordScheduledTaskSentMessageId(task.id, messageId, new Date(engine.now())),
                });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                result = { kind: 'transient_error', error: message };
            }

            await settleTaskAfterExecution(task, result, new Date(engine.now()));
        });

    const tracked = run.finally(() => {
        if (engine.chatQueues.get(task.chatId) === tracked) {
            engine.chatQueues.delete(task.chatId);
        }
        if (task.mode === 'agent') {
            engine.runningAgent = Math.max(0, engine.runningAgent - 1);
        } else {
            engine.runningStatic = Math.max(0, engine.runningStatic - 1);
        }
        engine.inFlightPromises.delete(tracked);
        if (engine.started && !engine.stopping) {
            void scheduleNextWakeup();
        }
    });

    if (task.mode === 'agent') {
        engine.runningAgent += 1;
    } else {
        engine.runningStatic += 1;
    }
    engine.chatQueues.set(task.chatId, tracked);
    engine.inFlightPromises.add(tracked);
    return tracked;
};

const availableModeSlots = (): { readonly static: number; readonly agent: number } => ({
    static: Math.min(engine.batchLimit, Math.max(0, MAX_CONCURRENT_STATIC - engine.runningStatic)),
    agent: Math.min(engine.batchLimit, Math.max(0, MAX_CONCURRENT_AGENT - engine.runningAgent)),
});

const eligibleModesForNextWakeup = (): ScheduleMode[] => {
    const slots = availableModeSlots();
    const modes: ScheduleMode[] = [];
    if (slots.static > 0) modes.push('static');
    if (slots.agent > 0) modes.push('agent');
    return modes;
};

/** Schedule the single wake timer for the earliest pending task with available concurrency slots (clamped to 60s) */
const scheduleNextWakeup = async (): Promise<void> => {
    clearWakeTimer();
    if (!engine.started || engine.stopping) return;

    const modes = eligibleModesForNextWakeup();
    if (modes.length === 0) {
        // Every mode slot is occupied: the finishing task's `.finally()` re-arms immediately,
        // while a 60s backstop guards against any missed wakeup.
        engine.wakeTimer = setTimeout(() => {
            void runSchedulerTickOnce({ waitForCompletion: false });
        }, MAX_TIMER_SLEEP_MS);
        engine.wakeTimer.unref?.();
        return;
    }

    let nextRunAt: Date | null;
    try {
        nextRunAt = await getNextPendingScheduledTaskRunAt(modes);
    } catch (error) {
        console.warn('[scheduler] failed to query next pending task:', error);
        if (engine.started && !engine.stopping) {
            engine.wakeTimer = setTimeout(() => {
                void runSchedulerTickOnce({ waitForCompletion: false });
            }, MAX_TIMER_SLEEP_MS);
            engine.wakeTimer.unref?.();
        }
        return;
    }

    if (!engine.started || engine.stopping) return;
    const delayMs =
        nextRunAt === null
            ? MAX_TIMER_SLEEP_MS
            : computeWakeDelayMs(nextRunAt.getTime(), engine.now());

    engine.wakeTimer = setTimeout(() => {
        void runSchedulerTickOnce({ waitForCompletion: false });
    }, delayMs);
    engine.wakeTimer.unref?.();
};

export interface RunSchedulerTickOptions {
    /**
     * Wait for dispatched tasks in this tick to finish before returning.
     * Defaults to `true` for deterministic offline test stepping; the internal
     * wake timer passes `false` so long-running agent turns never block static ticks.
     */
    readonly waitForCompletion?: boolean;
}

/**
 * Claim and dispatch due tasks once, then re-arm the wake timer.
 * Exported so offline tests can step the scheduler deterministically.
 */
export const runSchedulerTickOnce = async (
    options: RunSchedulerTickOptions = {}
): Promise<number> => {
    const waitForCompletion = options.waitForCompletion ?? true;
    if (!engine.started || engine.stopping) return 0;
    if (engine.tickInFlight) {
        engine.tickRescheduleRequested = true;
        return 0;
    }

    engine.tickInFlight = true;
    clearWakeTimer();
    let claimedCount = 0;
    let dispatches: Promise<void>[] = [];

    try {
        const slots = availableModeSlots();
        if (slots.static > 0 || slots.agent > 0) {
            const now = new Date(engine.now());
            const claimed = await claimDueScheduledTasksByMode(now, slots);
            claimedCount = claimed.length;
            dispatches = claimed.map((row) => {
                const claimedTask = toScheduledTask(row);
                emitTaskChangedEvent({
                    chatId: claimedTask.chatId,
                    taskId: claimedTask.id,
                    action: 'fired',
                    status: 'running',
                    nextRunAt: claimedTask.nextRunAt.toISOString(),
                });
                return runOneTaskInChatQueue(claimedTask);
            });
        }
    } catch (error) {
        console.error('[scheduler] tick failed:', error);
    } finally {
        engine.tickInFlight = false;
        const shouldRunAgain = engine.tickRescheduleRequested;
        engine.tickRescheduleRequested = false;
        if (engine.started && !engine.stopping) {
            if (shouldRunAgain) {
                void runSchedulerTickOnce({ waitForCompletion: false });
            } else {
                await scheduleNextWakeup();
            }
        }
    }

    if (waitForCompletion && dispatches.length > 0) {
        await Promise.allSettled(dispatches);
    }
    return claimedCount;
};

/** Wait for all currently executing tasks in the engine (helper for concurrency tests) */
export const drainInFlightScheduledTasks = async (): Promise<void> => {
    while (engine.inFlightPromises.size > 0) {
        await Promise.allSettled(engine.inFlightPromises);
    }
};

/** Re-evaluate the wake timer after a task is created, modified or cancelled */
export const nudgeScheduler = (): void => {
    if (!engine.started || engine.stopping) return;
    if (engine.tickInFlight) {
        engine.tickRescheduleRequested = true;
        return;
    }
    void scheduleNextWakeup();
};

/** Start the persistent scheduler: reconcile crashed running rows and arm the wake timer */
export const startScheduler = async (options: StartSchedulerOptions): Promise<void> => {
    if (engine.started) return;
    engine = {
        ...createInitialEngineState(),
        started: true,
        executor: options.executor,
        now: options.now ?? Date.now,
        perChatJitterMs: options.perChatJitterMs ?? DEFAULT_PER_CHAT_JITTER_MS,
        batchLimit: options.batchLimit ?? DEFAULT_CLAIM_BATCH_LIMIT,
        abortController: new AbortController(),
    };
    registerScheduleChangeListener(nudgeScheduler);

    await reconcileInterruptedScheduledTasks(new Date(engine.now())).catch((error: unknown) => {
        console.error('[scheduler] startup reconciliation failed:', error);
    });
    await scheduleNextWakeup();
};

/**
 * Stop the scheduler cleanly within `timeoutMs` (default 2s) so shutdown()
 * keeps its SQLite WAL checkpoint budget intact. Safe to call repeatedly.
 */
export const stopScheduler = async (
    timeoutMs: number = SCHEDULER_STOP_TIMEOUT_MS
): Promise<boolean> => {
    registerScheduleChangeListener(null);
    if (!engine.started) {
        clearWakeTimer();
        return true;
    }
    engine.stopping = true;
    clearWakeTimer();
    engine.abortController?.abort();

    const pending = [...engine.inFlightPromises];
    const drained =
        pending.length === 0
            ? true
            : await settledWithin(
                  Promise.allSettled(pending).then(() => undefined),
                  timeoutMs
              );

    engine = createInitialEngineState();
    return drained;
};

export const isSchedulerRunning = (): boolean => engine.started && !engine.stopping;
