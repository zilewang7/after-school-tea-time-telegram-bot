/**
 * Scheduled task domain model, validation, quota enforcement, dedupe, CRUD,
 * and next-run / misfire computation.
 */
import { match } from 'ts-pattern';
import { getTimeZone } from '../config/runtime.js';
import { getToolConfig, type ToolConfig } from '../config/tool-config.js';
import type { ScheduledTaskRecord } from '../db/scheduledTaskDTO.js';
import {
    cancelScheduledTaskRow,
    countActiveScheduledTasksForUserInChat,
    countActiveScheduledTasksGlobal,
    countActiveScheduledTasksInChat,
    createScheduledTaskRow,
    findActiveTaskByDedupeKey,
    findScheduledTaskById,
    listScheduledTasksForChat,
    listScheduledTasksGlobal,
    updatePendingScheduledTaskRowWithLock,
    type GlobalScheduledTasksQuery,
} from '../db/queries/scheduled-task-queries.js';
import { resolveChatTimeZone } from './chat-settings-cache.js';
import { countCodePoints } from '../shared/code-points.js';
import {
    isScheduleMode,
    SCHEDULE_CONTEXT_SNAPSHOT_MAX_CODE_POINTS,
    SCHEDULE_DEDUPE_KEY_MAX_LENGTH,
    SCHEDULE_DEFAULT_MAX_RETRIES,
    SCHEDULE_DEFAULT_MISFIRE_GRACE_MS,
    SCHEDULE_DEFAULT_RECURRING_TTL_DAYS,
    SCHEDULE_MAX_DELAY_SECONDS,
    SCHEDULE_MAX_INTERVAL_SECONDS,
    SCHEDULE_MAX_MENTION_USERS,
    SCHEDULE_MAX_RUNS_LIMIT,
    SCHEDULE_MIN_DELAY_SECONDS,
    SCHEDULE_MIN_INTERVAL_SECONDS,
    SCHEDULE_PAYLOAD_MAX_CODE_POINTS,
    SCHEDULE_TITLE_MAX_CODE_POINTS,
    type ScheduleKind,
    type ScheduleMisfirePolicy,
    type ScheduleMode,
    type ScheduleStatus,
    type ScheduleStatusFilter,
    type ScheduledTaskPreviewResponse,
    type ScheduledTaskTargetUserView,
    type ScheduledTaskView,
} from '../shared/contracts/scheduled-tasks.js';
import { emitTaskChangedEvent } from './panel-event-bus.js';
import {
    computeNextCronRun,
    isValidTimeZone,
    parseCronExpression,
    parseRunAtIso,
    validateCronMinInterval,
} from './scheduler-cron.js';

export interface ScheduledTask {
    readonly id: number;
    readonly chatId: number;
    readonly creatorUserId: number | null;
    readonly sourceMessageId: number | null;
    readonly sourceRootId: number | null;
    readonly targetMessageId: number | null;
    readonly targetThreadId: number | null;
    readonly targetUserIds: readonly number[];
    readonly targetFallbackNames: Readonly<Record<string, string>>;
    readonly scheduleKind: ScheduleKind;
    readonly nextRunAt: Date;
    readonly intervalSeconds: number | null;
    readonly cronExpr: string | null;
    readonly timezone: string;
    readonly maxRuns: number | null;
    readonly runCount: number;
    readonly expiresAt: Date | null;
    readonly mode: ScheduleMode;
    readonly title: string;
    readonly payloadText: string;
    readonly contextSnapshot: string | null;
    readonly status: ScheduleStatus;
    readonly dedupeKey: string | null;
    readonly misfirePolicy: ScheduleMisfirePolicy;
    readonly misfireGraceMs: number;
    readonly retryCount: number;
    readonly maxRetries: number;
    readonly lastError: string | null;
    readonly lockedAt: Date | null;
    readonly lastRunAt: Date | null;
    readonly sentMessageId: number | null;
    readonly createdAt: Date;
    readonly updatedAt: Date;
}

export interface CreateScheduledTaskInput {
    readonly chatId: number;
    readonly creatorUserId: number | null;
    readonly sourceMessageId?: number | null;
    readonly sourceRootId?: number | null;
    readonly targetMessageId?: number | null;
    readonly targetThreadId?: number | null;
    readonly targetUserIds?: readonly number[];
    readonly targetFallbackNames?: Readonly<Record<string, string>>;
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
    /** Delivery mode: 'static' (default, direct send) or 'agent' (proactive AI session) */
    readonly mode?: ScheduleMode;
    readonly title?: string;
    readonly payloadText: string;
    readonly contextSnapshot?: string | null;
    readonly dedupeKey?: string | null;
    readonly misfireGraceMs?: number;
    readonly now?: Date;
    readonly config?: ToolConfig;
}

export interface UpdateScheduledTaskInput {
    readonly chatId: number;
    readonly taskId: number;
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
    readonly mode?: ScheduleMode;
    readonly title?: string;
    readonly payloadText?: string;
    readonly contextSnapshot?: string | null;
    readonly targetMessageId?: number | null;
    readonly targetUserIds?: readonly number[];
    readonly targetFallbackNames?: Readonly<Record<string, string>>;
    readonly expectedUpdatedAt?: Date | null;
    readonly now?: Date;
}

export type SchedulerServiceResult<T> =
    | { readonly ok: true; readonly value: T }
    | {
          readonly ok: false;
          readonly code: 'invalid' | 'quota' | 'not_found' | 'conflict';
          readonly message: string;
          readonly currentUpdatedAt?: string;
      };

/** Nudge callback installed by scheduler-engine so CRUD wakes the timer without circular imports */
let onScheduleChanged: (() => void) | null = null;

export const registerScheduleChangeListener = (listener: (() => void) | null): void => {
    onScheduleChanged = listener;
};

const notifyScheduleChanged = (): void => {
    onScheduleChanged?.();
};

const parseUserIdsJson = (raw: string | null): readonly number[] => {
    if (raw === null || raw === '') return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const ids: number[] = [];
        for (const item of parsed) {
            if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0) {
                ids.push(item);
            }
        }
        return ids;
    } catch {
        return [];
    }
};

const parseFallbackNamesJson = (raw: string | null): Readonly<Record<string, string>> => {
    if (raw === null || raw === '') return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
        const result: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === 'string' && value.trim() !== '') {
                result[key] = value.trim();
            }
        }
        return result;
    } catch {
        return {};
    }
};

export const toScheduledTask = (row: ScheduledTaskRecord): ScheduledTask => ({
    id: row.id,
    chatId: row.chatId,
    creatorUserId: row.creatorUserId ?? null,
    sourceMessageId: row.sourceMessageId ?? null,
    sourceRootId: row.sourceRootId ?? null,
    targetMessageId: row.targetMessageId ?? null,
    targetThreadId: row.targetThreadId ?? null,
    targetUserIds: parseUserIdsJson(row.targetUserIdsJson ?? null),
    targetFallbackNames: parseFallbackNamesJson(row.targetFallbackNamesJson ?? null),
    scheduleKind: row.scheduleKind,
    nextRunAt: row.nextRunAt,
    intervalSeconds: row.intervalSeconds ?? null,
    cronExpr: row.cronExpr ?? null,
    timezone: row.timezone,
    maxRuns: row.maxRuns ?? null,
    runCount: row.runCount,
    expiresAt: row.expiresAt ?? null,
    mode: row.mode,
    title: row.title,
    payloadText: row.payloadText,
    contextSnapshot: row.contextSnapshot ?? null,
    status: row.status,
    dedupeKey: row.dedupeKey ?? null,
    misfirePolicy: row.misfirePolicy,
    misfireGraceMs: row.misfireGraceMs,
    retryCount: row.retryCount,
    maxRetries: row.maxRetries,
    lastError: row.lastError ?? null,
    lockedAt: row.lockedAt ?? null,
    lastRunAt: row.lastRunAt ?? null,
    sentMessageId: row.sentMessageId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
});

export interface ScheduledTaskViewExtras {
    readonly canEdit?: boolean;
    readonly creatorName?: string | null;
    readonly targetUsers?: readonly ScheduledTaskTargetUserView[];
}

export const toScheduledTaskView = (
    task: ScheduledTask,
    canCancel: boolean,
    extras?: ScheduledTaskViewExtras
): ScheduledTaskView => ({
    id: task.id,
    chatId: task.chatId,
    creatorUserId: task.creatorUserId,
    ...(extras?.creatorName !== undefined ? { creatorName: extras.creatorName } : {}),
    sourceMessageId: task.sourceMessageId,
    targetMessageId: task.targetMessageId,
    targetThreadId: task.targetThreadId,
    targetUserIds: task.targetUserIds,
    ...(extras?.targetUsers !== undefined ? { targetUsers: extras.targetUsers } : {}),
    scheduleKind: task.scheduleKind,
    nextRunAt: task.nextRunAt.toISOString(),
    intervalSeconds: task.intervalSeconds,
    cronExpr: task.cronExpr,
    timezone: task.timezone,
    maxRuns: task.maxRuns,
    runCount: task.runCount,
    expiresAt: task.expiresAt === null ? null : task.expiresAt.toISOString(),
    mode: task.mode,
    title: task.title,
    payloadText: task.payloadText,
    status: task.status,
    retryCount: task.retryCount,
    maxRetries: task.maxRetries,
    lastError: task.lastError,
    lastRunAt: task.lastRunAt === null ? null : task.lastRunAt.toISOString(),
    sentMessageId: task.sentMessageId,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    canCancel,
    ...(extras?.canEdit !== undefined ? { canEdit: extras.canEdit } : {}),
});

const deriveTitle = (rawTitle: string | undefined, payloadText: string): string => {
    const candidate = (rawTitle ?? '').replace(/\s+/g, ' ').trim();
    const source =
        candidate !== ''
            ? candidate
            : (payloadText.split(/\r?\n/).find((line) => line.trim() !== '') ?? payloadText)
                  .replace(/\s+/g, ' ')
                  .trim();
    const chars = Array.from(source);
    return chars.length > SCHEDULE_TITLE_MAX_CODE_POINTS
        ? `${chars.slice(0, SCHEDULE_TITLE_MAX_CODE_POINTS - 1).join('')}…`
        : source;
};

const normalizeMentionUsers = (
    ids: readonly number[] | undefined
): SchedulerServiceResult<readonly number[]> => {
    if (ids === undefined || ids.length === 0) return { ok: true, value: [] };
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const id of ids) {
        if (!Number.isSafeInteger(id) || id <= 0) {
            return { ok: false, code: 'invalid', message: `mention_users 包含非法用户 ID：${id}` };
        }
        if (!seen.has(id)) {
            seen.add(id);
            unique.push(id);
        }
    }
    if (unique.length > SCHEDULE_MAX_MENTION_USERS) {
        return {
            ok: false,
            code: 'invalid',
            message: `单条定时任务最多 @ ${SCHEDULE_MAX_MENTION_USERS} 位用户。`,
        };
    }
    return { ok: true, value: unique };
};

interface ResolvedScheduleSpec {
    readonly scheduleKind: ScheduleKind;
    readonly nextRunAt: Date;
    readonly intervalSeconds: number | null;
    readonly cronExpr: string | null;
    readonly timezone: string;
    readonly maxRuns: number | null;
    readonly expiresAt: Date | null;
    readonly misfirePolicy: ScheduleMisfirePolicy;
    readonly misfireGraceMs: number;
}

const resolveScheduleSpec = (input: {
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
    readonly misfireGraceMs?: number;
    readonly now: Date;
}): SchedulerServiceResult<ResolvedScheduleSpec> => {
    const timezone = (input.timezone ?? '').trim() || getTimeZone();
    if (!isValidTimeZone(timezone)) {
        return { ok: false, code: 'invalid', message: `无效的 IANA 时区：${timezone}` };
    }

    const hasDelay = input.delaySeconds !== undefined;
    const hasRunAt = input.runAt !== undefined;
    const hasInterval = input.intervalSeconds !== undefined;
    const hasCron = input.cronExpr !== undefined && input.cronExpr.trim() !== '';

    if (hasDelay && hasRunAt) {
        return { ok: false, code: 'invalid', message: 'delay_seconds 与 run_at 只能二选一。' };
    }
    if (hasInterval && hasCron) {
        return { ok: false, code: 'invalid', message: 'interval_seconds 与 cron 不能同时指定。' };
    }

    const nowMs = input.now.getTime();
    let explicitStart: Date | null = null;

    if (hasDelay) {
        const delay = input.delaySeconds ?? 0;
        if (
            !Number.isFinite(delay) ||
            !Number.isInteger(delay) ||
            delay < SCHEDULE_MIN_DELAY_SECONDS ||
            delay > SCHEDULE_MAX_DELAY_SECONDS
        ) {
            return {
                ok: false,
                code: 'invalid',
                message: `delay_seconds 必须是 ${SCHEDULE_MIN_DELAY_SECONDS} 到 ${SCHEDULE_MAX_DELAY_SECONDS} 之间的整数秒。`,
            };
        }
        explicitStart = new Date(nowMs + delay * 1000);
    } else if (hasRunAt) {
        const parsed = parseRunAtIso(input.runAt ?? '', timezone);
        if (!parsed.ok) {
            return { ok: false, code: 'invalid', message: parsed.error };
        }
        const deltaSeconds = (parsed.date.getTime() - nowMs) / 1000;
        if (deltaSeconds < SCHEDULE_MIN_DELAY_SECONDS) {
            return {
                ok: false,
                code: 'invalid',
                message: `触发时间必须至少在当前时间 ${SCHEDULE_MIN_DELAY_SECONDS} 秒之后。`,
            };
        }
        if (deltaSeconds > SCHEDULE_MAX_DELAY_SECONDS) {
            return {
                ok: false,
                code: 'invalid',
                message: '触发时间不能超过未来 365 天。',
            };
        }
        explicitStart = parsed.date;
    }

    if (hasCron) {
        const parsedCron = parseCronExpression(input.cronExpr ?? '');
        if (!parsedCron.ok) {
            return { ok: false, code: 'invalid', message: parsedCron.error };
        }
        const anchorMs = explicitStart !== null ? explicitStart.getTime() - 1 : nowMs;
        const checked = validateCronMinInterval(parsedCron.value, timezone, anchorMs);
        if (!checked.ok) {
            return { ok: false, code: 'invalid', message: checked.error };
        }
        const maxRuns = validateMaxRuns(input.maxRuns);
        if (!maxRuns.ok) return maxRuns;
        const expiresAt = new Date(nowMs + SCHEDULE_DEFAULT_RECURRING_TTL_DAYS * 24 * 60 * 60 * 1000);
        return {
            ok: true,
            value: {
                scheduleKind: 'cron',
                nextRunAt: checked.firstRun,
                intervalSeconds: null,
                cronExpr: parsedCron.value.raw,
                timezone,
                maxRuns: maxRuns.value,
                expiresAt,
                // Recurring tasks always skip missed slots instead of flooding
                misfirePolicy: 'skip',
                misfireGraceMs: SCHEDULE_DEFAULT_MISFIRE_GRACE_MS,
            },
        };
    }

    if (hasInterval) {
        const interval = input.intervalSeconds ?? 0;
        if (
            !Number.isFinite(interval) ||
            !Number.isInteger(interval) ||
            interval < SCHEDULE_MIN_INTERVAL_SECONDS ||
            interval > SCHEDULE_MAX_INTERVAL_SECONDS
        ) {
            return {
                ok: false,
                code: 'invalid',
                message: `interval_seconds 必须是 ${SCHEDULE_MIN_INTERVAL_SECONDS}（15 分钟）到 ${SCHEDULE_MAX_INTERVAL_SECONDS} 秒之间的整数。`,
            };
        }
        const maxRuns = validateMaxRuns(input.maxRuns);
        if (!maxRuns.ok) return maxRuns;
        const nextRunAt = explicitStart ?? new Date(nowMs + interval * 1000);
        const expiresAt = new Date(nowMs + SCHEDULE_DEFAULT_RECURRING_TTL_DAYS * 24 * 60 * 60 * 1000);
        return {
            ok: true,
            value: {
                scheduleKind: 'interval',
                nextRunAt,
                intervalSeconds: interval,
                cronExpr: null,
                timezone,
                maxRuns: maxRuns.value,
                expiresAt,
                misfirePolicy: 'skip',
                misfireGraceMs: SCHEDULE_DEFAULT_MISFIRE_GRACE_MS,
            },
        };
    }

    if (explicitStart === null) {
        return {
            ok: false,
            code: 'invalid',
            message: '必须提供 delay_seconds、run_at、interval_seconds 或 cron 中的至少一种触发时间。',
        };
    }

    const graceMs =
        input.misfireGraceMs !== undefined &&
        Number.isFinite(input.misfireGraceMs) &&
        input.misfireGraceMs >= 0
            ? Math.floor(input.misfireGraceMs)
            : SCHEDULE_DEFAULT_MISFIRE_GRACE_MS;

    return {
        ok: true,
        value: {
            scheduleKind: 'once',
            nextRunAt: explicitStart,
            intervalSeconds: null,
            cronExpr: null,
            timezone,
            maxRuns: 1,
            expiresAt: null,
            misfirePolicy: 'grace',
            misfireGraceMs: graceMs,
        },
    };
};

const validateMaxRuns = (
    raw: number | undefined
): SchedulerServiceResult<number | null> => {
    if (raw === undefined) return { ok: true, value: null };
    if (!Number.isInteger(raw) || raw < 1 || raw > SCHEDULE_MAX_RUNS_LIMIT) {
        return {
            ok: false,
            code: 'invalid',
            message: `max_runs 必须是 1 到 ${SCHEDULE_MAX_RUNS_LIMIT} 之间的整数。`,
        };
    }
    return { ok: true, value: raw };
};

const isUniqueConstraintError = (error: unknown): boolean => {
    if (!(error instanceof Error)) return false;
    const text = `${error.name} ${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`;
    return /UniqueConstraintError|UNIQUE constraint failed/i.test(text);
};

/** Compute the next UTC firing time for a recurring task strictly after `now`, or null if exhausted/expired */
export const computeNextRecurringRun = (
    task: Pick<
        ScheduledTask,
        'scheduleKind' | 'intervalSeconds' | 'cronExpr' | 'timezone' | 'maxRuns' | 'expiresAt'
    >,
    nextRunCount: number,
    now: Date
): Date | null => {
    if (task.scheduleKind === 'once') return null;
    if (task.maxRuns !== null && nextRunCount >= task.maxRuns) return null;

    const nowMs = now.getTime();
    const candidate = match(task.scheduleKind)
        .with('interval', () => {
            const interval = task.intervalSeconds;
            if (interval === null || interval < SCHEDULE_MIN_INTERVAL_SECONDS) return null;
            return new Date(nowMs + interval * 1000);
        })
        .with('cron', () => {
            if (task.cronExpr === null) return null;
            const parsed = parseCronExpression(task.cronExpr);
            if (!parsed.ok) return null;
            return computeNextCronRun(parsed.value, nowMs, task.timezone);
        })
        .exhaustive();

    if (candidate === null) return null;
    if (task.expiresAt !== null && candidate.getTime() > task.expiresAt.getTime()) {
        return null;
    }
    return candidate;
};

const PREVIEW_MAX_RUNS = 3;

export interface PreviewScheduledTaskInput {
    readonly chatId?: number;
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
    readonly now?: Date;
}

/** Validate a schedule spec without persisting and compute up to 3 upcoming firing times */
export const previewScheduledTask = (
    input: PreviewScheduledTaskInput
): SchedulerServiceResult<ScheduledTaskPreviewResponse> => {
    const now = input.now ?? new Date();
    const fallbackTimezone =
        input.timezone !== undefined && input.timezone.trim() !== ''
            ? input.timezone
            : input.chatId !== undefined
              ? resolveChatTimeZone(input.chatId)
              : undefined;
    const spec = resolveScheduleSpec({
        delaySeconds: input.delaySeconds,
        runAt: input.runAt,
        intervalSeconds: input.intervalSeconds,
        cronExpr: input.cronExpr,
        timezone: fallbackTimezone,
        maxRuns: input.maxRuns,
        now,
    });
    if (!spec.ok) return spec;

    const runs: Date[] = [spec.value.nextRunAt];
    let current = spec.value.nextRunAt;
    while (runs.length < PREVIEW_MAX_RUNS) {
        const next = computeNextRecurringRun(spec.value, runs.length, current);
        if (next === null) break;
        runs.push(next);
        current = next;
    }

    return {
        ok: true,
        value: {
            scheduleKind: spec.value.scheduleKind,
            timezone: spec.value.timezone,
            nextRuns: runs.map((date) => date.toISOString()),
            expiresAt: spec.value.expiresAt === null ? null : spec.value.expiresAt.toISOString(),
        },
    };
};

/** Exponential retry backoff in milliseconds: 30s -> 120s -> 600s */
export const retryBackoffMsForAttempt = (nextRetryCount: number): number => {
    if (nextRetryCount <= 1) return 30_000;
    if (nextRetryCount === 2) return 120_000;
    return 600_000;
};

export interface CreateScheduledTaskOutcome {
    readonly task: ScheduledTask;
    /** True when an existing active task with the same dedupeKey was returned instead of creating a duplicate */
    readonly deduplicated: boolean;
}

export const createScheduledTask = async (
    input: CreateScheduledTaskInput
): Promise<SchedulerServiceResult<CreateScheduledTaskOutcome>> => {
    const now = input.now ?? new Date();
    const config = input.config ?? getToolConfig();
    const mode = input.mode ?? 'static';
    if (!isScheduleMode(mode)) {
        return {
            ok: false,
            code: 'invalid',
            message: 'mode 必须是 static（静态直发）或 agent（AI 主动唤醒会话）。',
        };
    }

    const payloadText = input.payloadText.trim();
    if (payloadText === '') {
        return { ok: false, code: 'invalid', message: '定时任务发送内容 text 不能为空。' };
    }
    if (countCodePoints(payloadText) > SCHEDULE_PAYLOAD_MAX_CODE_POINTS) {
        return {
            ok: false,
            code: 'invalid',
            message: `定时任务正文不能超过 ${SCHEDULE_PAYLOAD_MAX_CODE_POINTS} 字。`,
        };
    }

    const contextSnapshot =
        input.contextSnapshot === undefined || input.contextSnapshot === null
            ? null
            : input.contextSnapshot.trim() || null;
    if (
        contextSnapshot !== null &&
        countCodePoints(contextSnapshot) > SCHEDULE_CONTEXT_SNAPSHOT_MAX_CODE_POINTS
    ) {
        return {
            ok: false,
            code: 'invalid',
            message: `context_snapshot 不能超过 ${SCHEDULE_CONTEXT_SNAPSHOT_MAX_CODE_POINTS} 字。`,
        };
    }

    const dedupeKey =
        input.dedupeKey === undefined || input.dedupeKey === null
            ? null
            : input.dedupeKey.trim() || null;
    if (dedupeKey !== null && dedupeKey.length > SCHEDULE_DEDUPE_KEY_MAX_LENGTH) {
        return {
            ok: false,
            code: 'invalid',
            message: `dedupe_key 长度不能超过 ${SCHEDULE_DEDUPE_KEY_MAX_LENGTH} 字符。`,
        };
    }

    const mentions = normalizeMentionUsers(input.targetUserIds);
    if (!mentions.ok) return mentions;

    const effectiveTimezone =
        input.timezone !== undefined && input.timezone.trim() !== ''
            ? input.timezone
            : resolveChatTimeZone(input.chatId);
    const spec = resolveScheduleSpec({
        delaySeconds: input.delaySeconds,
        runAt: input.runAt,
        intervalSeconds: input.intervalSeconds,
        cronExpr: input.cronExpr,
        timezone: effectiveTimezone,
        maxRuns: input.maxRuns,
        misfireGraceMs: input.misfireGraceMs,
        now,
    });
    if (!spec.ok) return spec;

    // Dedupe check before quotas so an idempotent retry never fails with a false quota error
    if (dedupeKey !== null) {
        const existing = await findActiveTaskByDedupeKey(input.chatId, dedupeKey);
        if (existing !== null) {
            return { ok: true, value: { task: toScheduledTask(existing), deduplicated: true } };
        }
    }

    const [chatActive, globalActive, userActive] = await Promise.all([
        countActiveScheduledTasksInChat(input.chatId),
        countActiveScheduledTasksGlobal(),
        input.creatorUserId !== null
            ? countActiveScheduledTasksForUserInChat(input.chatId, input.creatorUserId)
            : Promise.resolve(0),
    ]);

    if (chatActive >= config.schedulerMaxPerChat) {
        return {
            ok: false,
            code: 'quota',
            message: `本聊天待执行定时任务已达上限（${config.schedulerMaxPerChat} 条），请先取消不需要的任务。`,
        };
    }
    if (input.creatorUserId !== null && userActive >= config.schedulerMaxPerUser) {
        return {
            ok: false,
            code: 'quota',
            message: `你在本聊天的待执行定时任务已达上限（${config.schedulerMaxPerUser} 条），请先取消旧任务。`,
        };
    }
    if (globalActive >= config.schedulerMaxGlobal) {
        return {
            ok: false,
            code: 'quota',
            message: `全局待执行定时任务已达上限（${config.schedulerMaxGlobal} 条），请稍后再试。`,
        };
    }

    const title = deriveTitle(input.title, payloadText);
    const targetUserIdsJson = mentions.value.length > 0 ? JSON.stringify(mentions.value) : null;
    const fallbackEntries = Object.entries(input.targetFallbackNames ?? {}).filter(
        ([, name]) => name.trim() !== ''
    );
    const targetFallbackNamesJson =
        fallbackEntries.length > 0 ? JSON.stringify(Object.fromEntries(fallbackEntries)) : null;

    try {
        const row = await createScheduledTaskRow({
            chatId: input.chatId,
            creatorUserId: input.creatorUserId,
            sourceMessageId: input.sourceMessageId ?? null,
            sourceRootId: input.sourceRootId ?? null,
            targetMessageId: input.targetMessageId ?? null,
            targetThreadId: input.targetThreadId ?? null,
            targetUserIdsJson,
            targetFallbackNamesJson,
            scheduleKind: spec.value.scheduleKind,
            nextRunAt: spec.value.nextRunAt,
            intervalSeconds: spec.value.intervalSeconds,
            cronExpr: spec.value.cronExpr,
            timezone: spec.value.timezone,
            maxRuns: spec.value.maxRuns,
            expiresAt: spec.value.expiresAt,
            mode,
            title,
            payloadText,
            contextSnapshot,
            dedupeKey,
            misfirePolicy: spec.value.misfirePolicy,
            misfireGraceMs: spec.value.misfireGraceMs,
            maxRetries: SCHEDULE_DEFAULT_MAX_RETRIES,
        });
        notifyScheduleChanged();
        const task = toScheduledTask(row);
        emitTaskChangedEvent({
            chatId: task.chatId,
            taskId: task.id,
            action: 'created',
            status: task.status,
            nextRunAt: task.nextRunAt.toISOString(),
        });
        return { ok: true, value: { task, deduplicated: false } };
    } catch (error) {
        // Race against the partial unique index: return the winning active row idempotently
        if (dedupeKey !== null && isUniqueConstraintError(error)) {
            const existing = await findActiveTaskByDedupeKey(input.chatId, dedupeKey);
            if (existing !== null) {
                return { ok: true, value: { task: toScheduledTask(existing), deduplicated: true } };
            }
        }
        throw error;
    }
};

export const listScheduledTasks = async (
    chatId: number,
    options?: { readonly filter?: ScheduleStatusFilter; readonly limit?: number }
): Promise<readonly ScheduledTask[]> => {
    const rows = await listScheduledTasksForChat(chatId, options);
    return rows.map(toScheduledTask);
};

export const listGlobalScheduledTasks = async (
    options?: GlobalScheduledTasksQuery
): Promise<{ readonly tasks: readonly ScheduledTask[]; readonly nextBeforeId: number | null }> => {
    const { rows, nextBeforeId } = await listScheduledTasksGlobal(options);
    return {
        tasks: rows.map(toScheduledTask),
        nextBeforeId,
    };
};

export const getScheduledTask = async (
    chatId: number,
    taskId: number
): Promise<ScheduledTask | null> => {
    const row = await findScheduledTaskById(chatId, taskId);
    return row === null ? null : toScheduledTask(row);
};

export const updateScheduledTask = async (
    input: UpdateScheduledTaskInput
): Promise<SchedulerServiceResult<ScheduledTask>> => {
    const now = input.now ?? new Date();
    const existing = await findScheduledTaskById(input.chatId, input.taskId);
    if (existing === null) {
        return { ok: false, code: 'not_found', message: `未找到本聊天的定时任务 #${input.taskId}。` };
    }
    if (existing.status !== 'pending') {
        return {
            ok: false,
            code: 'conflict',
            message: `定时任务 #${input.taskId} 当前状态为 ${existing.status}，无法修改。`,
        };
    }
    if (
        input.expectedUpdatedAt !== undefined &&
        input.expectedUpdatedAt !== null &&
        existing.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
    ) {
        return {
            ok: false,
            code: 'conflict',
            message: '定时任务已被他人修改，请刷新后重试',
            currentUpdatedAt: existing.updatedAt.toISOString(),
        };
    }

    if (input.mode !== undefined && !isScheduleMode(input.mode)) {
        return {
            ok: false,
            code: 'invalid',
            message: 'mode 必须是 static（静态直发）或 agent（AI 主动唤醒会话）。',
        };
    }

    const nextPayload =
        input.payloadText === undefined ? existing.payloadText : input.payloadText.trim();
    if (nextPayload === '') {
        return { ok: false, code: 'invalid', message: '定时任务发送内容 text 不能为空。' };
    }
    if (countCodePoints(nextPayload) > SCHEDULE_PAYLOAD_MAX_CODE_POINTS) {
        return {
            ok: false,
            code: 'invalid',
            message: `定时任务正文不能超过 ${SCHEDULE_PAYLOAD_MAX_CODE_POINTS} 字。`,
        };
    }

    const nextContextSnapshot =
        input.contextSnapshot === undefined
            ? existing.contextSnapshot
            : input.contextSnapshot === null
              ? null
              : input.contextSnapshot.trim() || null;
    if (
        nextContextSnapshot !== null &&
        countCodePoints(nextContextSnapshot) > SCHEDULE_CONTEXT_SNAPSHOT_MAX_CODE_POINTS
    ) {
        return {
            ok: false,
            code: 'invalid',
            message: `context_snapshot 不能超过 ${SCHEDULE_CONTEXT_SNAPSHOT_MAX_CODE_POINTS} 字。`,
        };
    }

    const hasScheduleMutation =
        input.delaySeconds !== undefined ||
        input.runAt !== undefined ||
        input.intervalSeconds !== undefined ||
        input.cronExpr !== undefined ||
        input.timezone !== undefined ||
        input.maxRuns !== undefined;

    let schedulePatch: ResolvedScheduleSpec | null = null;
    if (hasScheduleMutation) {
        const spec = resolveScheduleSpec({
            delaySeconds: input.delaySeconds,
            runAt: input.runAt,
            intervalSeconds:
                input.intervalSeconds !== undefined
                    ? input.intervalSeconds
                    : input.cronExpr === undefined && existing.scheduleKind === 'interval'
                      ? (existing.intervalSeconds ?? undefined)
                      : undefined,
            cronExpr:
                input.cronExpr !== undefined
                    ? input.cronExpr
                    : input.intervalSeconds === undefined && existing.scheduleKind === 'cron'
                      ? (existing.cronExpr ?? undefined)
                      : undefined,
            timezone: input.timezone ?? existing.timezone,
            maxRuns: input.maxRuns ?? existing.maxRuns ?? undefined,
            misfireGraceMs: existing.misfireGraceMs,
            now,
        });
        if (!spec.ok) return spec;
        schedulePatch = spec.value;
    }

    const mentions =
        input.targetUserIds === undefined ? null : normalizeMentionUsers(input.targetUserIds);
    if (mentions !== null && !mentions.ok) return mentions;

    const nextTitle =
        input.title !== undefined
            ? deriveTitle(input.title, nextPayload)
            : input.payloadText !== undefined
              ? deriveTitle(existing.title, nextPayload)
              : existing.title;

    const outcome = await updatePendingScheduledTaskRowWithLock(
        input.chatId,
        input.taskId,
        {
            ...(schedulePatch === null
                ? {}
                : {
                      scheduleKind: schedulePatch.scheduleKind,
                      nextRunAt: schedulePatch.nextRunAt,
                      intervalSeconds: schedulePatch.intervalSeconds,
                      cronExpr: schedulePatch.cronExpr,
                      timezone: schedulePatch.timezone,
                      maxRuns: schedulePatch.maxRuns,
                      expiresAt: schedulePatch.expiresAt,
                      misfirePolicy: schedulePatch.misfirePolicy,
                      misfireGraceMs: schedulePatch.misfireGraceMs,
                  }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            title: nextTitle,
            payloadText: nextPayload,
            contextSnapshot: nextContextSnapshot,
            ...(input.targetMessageId === undefined
                ? {}
                : { targetMessageId: input.targetMessageId }),
            ...(mentions === null
                ? {}
                : {
                      targetUserIdsJson:
                          mentions.value.length > 0 ? JSON.stringify(mentions.value) : null,
                  }),
            ...(input.targetFallbackNames === undefined
                ? {}
                : {
                      targetFallbackNamesJson:
                          Object.keys(input.targetFallbackNames).length > 0
                              ? JSON.stringify(input.targetFallbackNames)
                              : null,
                  }),
        },
        now,
        input.expectedUpdatedAt
    );

    if (outcome.kind === 'stale') {
        return {
            ok: false,
            code: 'conflict',
            message: '定时任务已被他人修改，请刷新后重试',
            currentUpdatedAt: outcome.currentUpdatedAt.toISOString(),
        };
    }
    if (outcome.kind !== 'updated') {
        return {
            ok: false,
            code: 'conflict',
            message: `定时任务 #${input.taskId} 已开始执行或已结束，无法修改。`,
        };
    }

    notifyScheduleChanged();
    const updated = toScheduledTask(outcome.row);
    emitTaskChangedEvent({
        chatId: updated.chatId,
        taskId: updated.id,
        action: 'updated',
        status: updated.status,
        nextRunAt: updated.nextRunAt.toISOString(),
    });
    return { ok: true, value: updated };
};

export const cancelScheduledTask = async (
    chatId: number,
    taskId: number,
    options: { readonly reason?: string | null; readonly now?: Date } = {}
): Promise<SchedulerServiceResult<{ readonly cancelled: boolean; readonly task: ScheduledTask }>> => {
    const now = options.now ?? new Date();
    const result = await cancelScheduledTaskRow(chatId, taskId, options.reason ?? null, now);
    if (result.row === null) {
        return { ok: false, code: 'not_found', message: `未找到本聊天的定时任务 #${taskId}。` };
    }
    const task = toScheduledTask(result.row);
    if (result.cancelled) {
        notifyScheduleChanged();
        emitTaskChangedEvent({
            chatId: task.chatId,
            taskId: task.id,
            action: 'cancelled',
            status: task.status,
            nextRunAt: null,
        });
    }
    return {
        ok: true,
        value: {
            cancelled: result.cancelled,
            task,
        },
    };
};
