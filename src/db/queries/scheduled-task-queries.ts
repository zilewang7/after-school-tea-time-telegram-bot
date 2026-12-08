/**
 * Queries for `scheduled_tasks`: CRUD, quota counts, atomic due-task claiming
 * under SQLite IMMEDIATE transactions, crash-recovery lookups, and terminal sweep.
 */
import { Op, TransactionType } from '@sequelize/core';
import {
    SCHEDULE_ACTIVE_STATUSES,
    SCHEDULE_TERMINAL_STATUSES,
    type ScheduleKind,
    type ScheduleMisfirePolicy,
    type ScheduleMode,
    type ScheduleStatus,
    type ScheduleStatusFilter,
} from '../../shared/contracts/scheduled-tasks.js';
import { withBusyRetry } from '../busy-retry.js';
import { sequelize } from '../config.js';
import { ScheduledTaskRecord } from '../scheduledTaskDTO.js';

export interface CreateScheduledTaskRowInput {
    readonly chatId: number;
    readonly creatorUserId: number | null;
    readonly sourceMessageId: number | null;
    readonly sourceRootId: number | null;
    readonly targetMessageId: number | null;
    readonly targetThreadId: number | null;
    readonly targetUserIdsJson: string | null;
    readonly targetFallbackNamesJson: string | null;
    readonly scheduleKind: ScheduleKind;
    readonly nextRunAt: Date;
    readonly intervalSeconds: number | null;
    readonly cronExpr: string | null;
    readonly timezone: string;
    readonly maxRuns: number | null;
    readonly expiresAt: Date | null;
    readonly mode: ScheduleMode;
    readonly title: string;
    readonly payloadText: string;
    readonly contextSnapshot: string | null;
    readonly dedupeKey: string | null;
    readonly misfirePolicy: ScheduleMisfirePolicy;
    readonly misfireGraceMs: number;
    readonly maxRetries: number;
}

export interface UpdateScheduledTaskRowInput {
    readonly nextRunAt?: Date;
    readonly intervalSeconds?: number | null;
    readonly cronExpr?: string | null;
    readonly timezone?: string;
    readonly scheduleKind?: ScheduleKind;
    readonly mode?: ScheduleMode;
    readonly maxRuns?: number | null;
    readonly expiresAt?: Date | null;
    readonly title?: string;
    readonly payloadText?: string;
    readonly contextSnapshot?: string | null;
    readonly targetMessageId?: number | null;
    readonly targetUserIdsJson?: string | null;
    readonly targetFallbackNamesJson?: string | null;
    readonly misfirePolicy?: ScheduleMisfirePolicy;
    readonly misfireGraceMs?: number;
}

export interface SchedulerOverviewCounts {
    readonly pendingCount: number;
    readonly runningCount: number;
    readonly nextRunAt: Date | null;
}

export const createScheduledTaskRow = async (
    input: CreateScheduledTaskRowInput
): Promise<ScheduledTaskRecord> =>
    withBusyRetry(
        () =>
            ScheduledTaskRecord.create({
                chatId: input.chatId,
                creatorUserId: input.creatorUserId,
                sourceMessageId: input.sourceMessageId,
                sourceRootId: input.sourceRootId,
                targetMessageId: input.targetMessageId,
                targetThreadId: input.targetThreadId,
                targetUserIdsJson: input.targetUserIdsJson,
                targetFallbackNamesJson: input.targetFallbackNamesJson,
                scheduleKind: input.scheduleKind,
                nextRunAt: input.nextRunAt,
                intervalSeconds: input.intervalSeconds,
                cronExpr: input.cronExpr,
                timezone: input.timezone,
                maxRuns: input.maxRuns,
                runCount: 0,
                expiresAt: input.expiresAt,
                mode: input.mode,
                title: input.title,
                payloadText: input.payloadText,
                contextSnapshot: input.contextSnapshot,
                status: 'pending',
                dedupeKey: input.dedupeKey,
                misfirePolicy: input.misfirePolicy,
                misfireGraceMs: input.misfireGraceMs,
                retryCount: 0,
                maxRetries: input.maxRetries,
                lastError: null,
                lockedAt: null,
                lastRunAt: null,
                sentMessageId: null,
            }),
        `create scheduled task in chat ${input.chatId}`
    );

export const findScheduledTaskById = (
    chatId: number,
    taskId: number
): Promise<ScheduledTaskRecord | null> =>
    ScheduledTaskRecord.findOne({ where: { id: taskId, chatId } });

export const findActiveTaskByDedupeKey = (
    chatId: number,
    dedupeKey: string
): Promise<ScheduledTaskRecord | null> =>
    ScheduledTaskRecord.findOne({
        where: {
            chatId,
            dedupeKey,
            status: { [Op.in]: [...SCHEDULE_ACTIVE_STATUSES] },
        },
    });

export const listScheduledTasksForChat = (
    chatId: number,
    options: { readonly filter?: ScheduleStatusFilter; readonly limit?: number } = {}
): Promise<ScheduledTaskRecord[]> => {
    const filter = options.filter ?? 'active';
    const limit = options.limit ?? 50;
    const statusWhere =
        filter === 'active'
            ? { status: { [Op.in]: [...SCHEDULE_ACTIVE_STATUSES] } }
            : filter === 'terminal'
              ? { status: { [Op.in]: [...SCHEDULE_TERMINAL_STATUSES] } }
              : {};
    const order: [string, 'ASC' | 'DESC'][] =
        filter === 'terminal'
            ? [
                  ['updatedAt', 'DESC'],
                  ['id', 'DESC'],
              ]
            : [
                  ['nextRunAt', 'ASC'],
                  ['id', 'ASC'],
              ];
    return ScheduledTaskRecord.findAll({
        where: { chatId, ...statusWhere },
        order,
        limit,
    });
};

export interface GlobalScheduledTasksQuery {
    readonly filter?: ScheduleStatusFilter;
    readonly chatId?: number;
    readonly mode?: ScheduleMode;
    readonly beforeId?: number;
    readonly limit?: number;
}

/** Site-wide scheduled task listing for Owner ops overview, cursor-paged by id DESC */
export const listScheduledTasksGlobal = async (
    options: GlobalScheduledTasksQuery = {}
): Promise<{ readonly rows: ScheduledTaskRecord[]; readonly nextBeforeId: number | null }> => {
    const filter = options.filter ?? 'active';
    const limit = Math.min(Math.max(1, options.limit ?? 50), 100);
    const where: Record<string, unknown> = {};
    if (filter === 'active') {
        where.status = { [Op.in]: [...SCHEDULE_ACTIVE_STATUSES] };
    } else if (filter === 'terminal') {
        where.status = { [Op.in]: [...SCHEDULE_TERMINAL_STATUSES] };
    }
    if (options.chatId !== undefined) {
        where.chatId = options.chatId;
    }
    if (options.mode !== undefined) {
        where.mode = options.mode;
    }
    if (options.beforeId !== undefined) {
        where.id = { [Op.lt]: options.beforeId };
    }

    const fetched = await ScheduledTaskRecord.findAll({
        where,
        order: [['id', 'DESC']],
        limit: limit + 1,
    });
    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const nextBeforeId = hasMore ? (rows.at(-1)?.id ?? null) : null;
    return { rows, nextBeforeId };
};

export const countActiveScheduledTasksInChat = (chatId: number): Promise<number> =>
    ScheduledTaskRecord.count({
        where: {
            chatId,
            status: { [Op.in]: [...SCHEDULE_ACTIVE_STATUSES] },
        },
    });

export const countActiveScheduledTasksForUserInChat = (
    chatId: number,
    creatorUserId: number
): Promise<number> =>
    ScheduledTaskRecord.count({
        where: {
            chatId,
            creatorUserId,
            status: { [Op.in]: [...SCHEDULE_ACTIVE_STATUSES] },
        },
    });

export const countActiveScheduledTasksGlobal = (): Promise<number> =>
    ScheduledTaskRecord.count({
        where: {
            status: { [Op.in]: [...SCHEDULE_ACTIVE_STATUSES] },
        },
    });

export const getNextPendingScheduledTaskRunAt = async (
    modes?: readonly ScheduleMode[]
): Promise<Date | null> => {
    if (modes !== undefined && modes.length === 0) return null;
    const row = await ScheduledTaskRecord.findOne({
        where: {
            status: 'pending',
            ...(modes === undefined ? {} : { mode: { [Op.in]: [...modes] } }),
        },
        order: [
            ['nextRunAt', 'ASC'],
            ['id', 'ASC'],
        ],
        attributes: ['nextRunAt'],
    });
    return row ? row.nextRunAt : null;
};

export const getSchedulerOverviewCounts = async (): Promise<SchedulerOverviewCounts> => {
    const [pendingCount, runningCount, nextRunAt] = await Promise.all([
        ScheduledTaskRecord.count({ where: { status: 'pending' } }),
        ScheduledTaskRecord.count({ where: { status: 'running' } }),
        getNextPendingScheduledTaskRunAt(),
    ]);
    return { pendingCount, runningCount, nextRunAt };
};

export const listRunningScheduledTasks = (): Promise<ScheduledTaskRecord[]> =>
    ScheduledTaskRecord.findAll({
        where: { status: 'running' },
        order: [
            ['nextRunAt', 'ASC'],
            ['id', 'ASC'],
        ],
    });

/**
 * Atomically claim due pending tasks respecting independent per-mode concurrency
 * budgets (`static` vs `agent`) in one IMMEDIATE SQLite transaction.
 */
export const claimDueScheduledTasksByMode = async (
    now: Date,
    limits: { readonly static: number; readonly agent: number }
): Promise<ScheduledTaskRecord[]> => {
    const staticLimit = Math.max(0, limits.static);
    const agentLimit = Math.max(0, limits.agent);
    if (staticLimit === 0 && agentLimit === 0) return [];
    return withBusyRetry(
        () =>
            sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
                const dueStatic =
                    staticLimit > 0
                        ? await ScheduledTaskRecord.findAll({
                              where: {
                                  status: 'pending',
                                  mode: 'static',
                                  nextRunAt: { [Op.lte]: now },
                              },
                              order: [
                                  ['nextRunAt', 'ASC'],
                                  ['id', 'ASC'],
                              ],
                              limit: staticLimit,
                              transaction,
                          })
                        : [];
                const dueAgent =
                    agentLimit > 0
                        ? await ScheduledTaskRecord.findAll({
                              where: {
                                  status: 'pending',
                                  mode: 'agent',
                                  nextRunAt: { [Op.lte]: now },
                              },
                              order: [
                                  ['nextRunAt', 'ASC'],
                                  ['id', 'ASC'],
                              ],
                              limit: agentLimit,
                              transaction,
                          })
                        : [];
                const due = [...dueStatic, ...dueAgent].sort(
                    (left, right) =>
                        left.nextRunAt.getTime() - right.nextRunAt.getTime() || left.id - right.id
                );
                if (due.length === 0) return [];

                const ids = due.map((row) => row.id);
                await ScheduledTaskRecord.update(
                    {
                        status: 'running',
                        lockedAt: now,
                        sentMessageId: null,
                        updatedAt: now,
                    },
                    {
                        where: {
                            id: { [Op.in]: ids },
                            status: 'pending',
                        },
                        transaction,
                    }
                );
                for (const row of due) {
                    row.status = 'running';
                    row.lockedAt = now;
                    row.sentMessageId = null;
                    row.updatedAt = now;
                }
                return due;
            }),
        'claim due scheduled tasks by mode'
    );
};

/**
 * Atomically claim up to `limit` due pending tasks inside an IMMEDIATE SQLite
 * transaction so overlapping ticks never double-run the same row. Network I/O
 * always runs after this transaction commits and releases the write lock.
 */
export const claimDueScheduledTasks = async (
    now: Date,
    limit: number
): Promise<ScheduledTaskRecord[]> => {
    if (limit <= 0) return [];
    return withBusyRetry(
        () =>
            sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
                const due = await ScheduledTaskRecord.findAll({
                    where: {
                        status: 'pending',
                        nextRunAt: { [Op.lte]: now },
                    },
                    order: [
                        ['nextRunAt', 'ASC'],
                        ['id', 'ASC'],
                    ],
                    limit,
                    transaction,
                });
                if (due.length === 0) return [];

                const ids = due.map((row) => row.id);
                await ScheduledTaskRecord.update(
                    {
                        status: 'running',
                        lockedAt: now,
                        sentMessageId: null,
                        updatedAt: now,
                    },
                    {
                        where: {
                            id: { [Op.in]: ids },
                            status: 'pending',
                        },
                        transaction,
                    }
                );
                for (const row of due) {
                    row.status = 'running';
                    row.lockedAt = now;
                    row.sentMessageId = null;
                    row.updatedAt = now;
                }
                return due;
            }),
        'claim due scheduled tasks'
    );
};

/** Record the sent message ID right after Telegram accepts the send (crash-idempotency marker) */
export const recordScheduledTaskSentMessageId = async (
    taskId: number,
    sentMessageId: number,
    now: Date
): Promise<void> => {
    await withBusyRetry(
        () =>
            ScheduledTaskRecord.update(
                { sentMessageId, updatedAt: now },
                { where: { id: taskId } }
            ),
        `record sentMessageId for scheduled task #${taskId}`
    );
};

export type UpdatePendingScheduledTaskRowOutcome =
    | { readonly kind: 'updated'; readonly row: ScheduledTaskRecord }
    | { readonly kind: 'stale'; readonly currentUpdatedAt: Date }
    | { readonly kind: 'not_pending' };

export const updatePendingScheduledTaskRowWithLock = async (
    chatId: number,
    taskId: number,
    patch: UpdateScheduledTaskRowInput,
    now: Date,
    expectedUpdatedAt?: Date | null
): Promise<UpdatePendingScheduledTaskRowOutcome> =>
    withBusyRetry(
        () =>
            sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
                const row = await ScheduledTaskRecord.findOne({
                    where: { id: taskId, chatId, status: 'pending' },
                    transaction,
                });
                if (!row) return { kind: 'not_pending' };
                if (
                    expectedUpdatedAt !== undefined &&
                    expectedUpdatedAt !== null &&
                    row.updatedAt.getTime() !== expectedUpdatedAt.getTime()
                ) {
                    return { kind: 'stale', currentUpdatedAt: row.updatedAt };
                }
                row.set({
                    ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
                    ...(patch.intervalSeconds === undefined
                        ? {}
                        : { intervalSeconds: patch.intervalSeconds }),
                    ...(patch.cronExpr === undefined ? {} : { cronExpr: patch.cronExpr }),
                    ...(patch.timezone === undefined ? {} : { timezone: patch.timezone }),
                    ...(patch.scheduleKind === undefined ? {} : { scheduleKind: patch.scheduleKind }),
                    ...(patch.mode === undefined ? {} : { mode: patch.mode }),
                    ...(patch.maxRuns === undefined ? {} : { maxRuns: patch.maxRuns }),
                    ...(patch.expiresAt === undefined ? {} : { expiresAt: patch.expiresAt }),
                    ...(patch.title === undefined ? {} : { title: patch.title }),
                    ...(patch.payloadText === undefined ? {} : { payloadText: patch.payloadText }),
                    ...(patch.contextSnapshot === undefined
                        ? {}
                        : { contextSnapshot: patch.contextSnapshot }),
                    ...(patch.targetMessageId === undefined
                        ? {}
                        : { targetMessageId: patch.targetMessageId }),
                    ...(patch.targetUserIdsJson === undefined
                        ? {}
                        : { targetUserIdsJson: patch.targetUserIdsJson }),
                    ...(patch.targetFallbackNamesJson === undefined
                        ? {}
                        : { targetFallbackNamesJson: patch.targetFallbackNamesJson }),
                    ...(patch.misfirePolicy === undefined ? {} : { misfirePolicy: patch.misfirePolicy }),
                    ...(patch.misfireGraceMs === undefined
                        ? {}
                        : { misfireGraceMs: patch.misfireGraceMs }),
                    updatedAt: now,
                });
                await row.save({ transaction });
                return { kind: 'updated', row };
            }),
        `update scheduled task #${taskId}`
    );

export const updatePendingScheduledTaskRow = async (
    chatId: number,
    taskId: number,
    patch: UpdateScheduledTaskRowInput,
    now: Date
): Promise<ScheduledTaskRecord | null> => {
    const outcome = await updatePendingScheduledTaskRowWithLock(chatId, taskId, patch, now);
    return outcome.kind === 'updated' ? outcome.row : null;
};

export const cancelScheduledTaskRow = async (
    chatId: number,
    taskId: number,
    reason: string | null,
    now: Date
): Promise<{ readonly cancelled: boolean; readonly row: ScheduledTaskRecord | null }> =>
    withBusyRetry(
        () =>
            sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
                const row = await ScheduledTaskRecord.findOne({
                    where: { id: taskId, chatId },
                    transaction,
                });
                if (!row) return { cancelled: false, row: null };
                if (row.status !== 'pending' && row.status !== 'running') {
                    return { cancelled: false, row };
                }
                row.status = 'cancelled';
                row.lockedAt = null;
                if (reason !== null) row.lastError = reason;
                row.updatedAt = now;
                await row.save({ transaction });
                return { cancelled: true, row };
            }),
        `cancel scheduled task #${taskId}`
    );

export const finalizeScheduledTaskRow = async (
    taskId: number,
    patch: {
        readonly status: ScheduleStatus;
        readonly nextRunAt?: Date;
        readonly runCount?: number;
        readonly retryCount?: number;
        readonly lastError?: string | null;
        readonly lastRunAt?: Date | null;
        readonly sentMessageId?: number | null;
        readonly lockedAt?: Date | null;
    },
    now: Date
): Promise<boolean> => {
    const [affected] = await withBusyRetry(
        () =>
            ScheduledTaskRecord.update(
                {
                    status: patch.status,
                    ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
                    ...(patch.runCount === undefined ? {} : { runCount: patch.runCount }),
                    ...(patch.retryCount === undefined ? {} : { retryCount: patch.retryCount }),
                    ...(patch.lastError === undefined ? {} : { lastError: patch.lastError }),
                    ...(patch.lastRunAt === undefined ? {} : { lastRunAt: patch.lastRunAt }),
                    ...(patch.sentMessageId === undefined
                        ? {}
                        : { sentMessageId: patch.sentMessageId }),
                    lockedAt: patch.lockedAt === undefined ? null : patch.lockedAt,
                    updatedAt: now,
                },
                {
                    where: {
                        id: taskId,
                        // Never overwrite a user-initiated cancellation with a late execution result
                        status: { [Op.ne]: 'cancelled' },
                    },
                }
            ),
        `finalize scheduled task #${taskId}`
    );
    return affected > 0;
};

/** Stop all remaining pending recurring tasks in a chat after permanent delivery errors (kicked/blocked) */
export const cancelPendingRecurringTasksInChat = async (
    chatId: number,
    reason: string,
    now: Date
): Promise<number> => {
    const [affected] = await withBusyRetry(
        () =>
            ScheduledTaskRecord.update(
                {
                    status: 'cancelled',
                    lastError: reason,
                    lockedAt: null,
                    updatedAt: now,
                },
                {
                    where: {
                        chatId,
                        status: 'pending',
                        scheduleKind: { [Op.in]: ['interval', 'cron'] },
                    },
                }
            ),
        `cancel recurring scheduled tasks in chat ${chatId}`
    );
    return affected;
};

export const listStaleTerminalScheduledTaskIds = async (before: Date): Promise<number[]> => {
    const rows = await ScheduledTaskRecord.findAll({
        where: {
            status: { [Op.in]: [...SCHEDULE_TERMINAL_STATUSES] },
            updatedAt: { [Op.lt]: before },
        },
        attributes: ['id'],
    });
    return rows.map((row) => row.id);
};

export const deleteScheduledTasksByIds = async (ids: readonly number[]): Promise<number> => {
    if (ids.length === 0) return 0;
    return withBusyRetry(
        () => ScheduledTaskRecord.destroy({ where: { id: { [Op.in]: [...ids] } } }),
        `delete ${ids.length} stale scheduled tasks`
    );
};
