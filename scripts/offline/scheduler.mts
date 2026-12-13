/**
 * Offline tests for P2 Scheduled Tasks (Phase 1 + Phase 2 + Phase 3 guards):
 * - Zero-dependency 5-field cron parser, IANA timezone & DST solver, 15m min interval;
 * - Node.js 32-bit timer clamp (`computeWakeDelayMs`);
 * - SQLite partial unique dedupe index (active dedupe vs reuse after cancel/complete);
 * - Quotas (per-chat, per-user, global, per-reply), cross-chat isolation, Prompt Cache stability;
 * - `resolveToolAvailability` with `spawnDepth=1` anti-recursion guard;
 * - Static executor: allowlist/pause gates, `telegram_users` mention refresh,
 *   `allow_sending_without_reply: true`, `message_thread_id`, `writeBotMessageRow`;
 * - Crash reconciliation (`sentMessageId` idempotency), misfire grace & recurring skip;
 * - Permanent 403 error auto-cancelling chat recurring tasks vs transient backoff retry;
 * - `/tasks` cancel permission + 429 admin fallback & Panel `canCancelTaskInPanel` matrix;
 * - 30-day terminal cleanup & clean `stopScheduler()` with zero leaked timers.
 *
 * Run: OFFLINE_DEBUG_HANDLES=1 pnpm test:offline scheduler
 */
import { GrammyError, type Api } from 'grammy';
import type { Update } from 'grammy/types';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, groupChat, messageUpdate, userOf } from './fake-telegram.mts';

process.env.TOOL_CHAT_IDS = '-100100,-100200';
process.env.EDIT_COORDINATOR_TIME_SCALE = '0.01';

await setupOfflineDb();

const { getMessage, ScheduledTaskRecord } = await import('../../src/db/index.js');
const {
    deleteScheduledTasksByIds,
    listStaleTerminalScheduledTaskIds,
} = await import('../../src/db/queries/scheduled-task-queries.js');
const { upsertTelegramUser } = await import('../../src/db/queries/user-queries.js');
const { readToolConfig } = await import('../../src/config/tool-config.js');
const { buildStaticSystemPrompt } = await import('../../src/ai/system-prompt/builder.js');
const {
    RESERVED_TOOL_NAMES,
    SCHEDULE_TASK_TOOL_NAME,
    TIME_FREE_TOOL_NAMES,
} = await import('../../src/ai/tools/tool-names.js');
const {
    computeNextCronRun,
    parseCronExpression,
    parseRunAtIso,
    validateCronMinInterval,
} = await import('../../src/services/scheduler-cron.js');
const {
    cancelScheduledTask,
    createScheduledTask,
    getScheduledTask,
    listScheduledTasks,
} = await import('../../src/services/scheduler-service.js');
const {
    computeWakeDelayMs,
    MAX_TIMER_SLEEP_MS,
    reconcileInterruptedScheduledTasks,
    runSchedulerTickOnce,
    startScheduler,
    stopScheduler,
} = await import('../../src/services/scheduler-engine.js');
const { createScheduledTaskExecutor } = await import('../../src/reply/scheduled-task-executor.js');
const { createReplyTools } = await import('../../src/reply/tools/create-reply-tools.js');
const { buildReplyToolContext } = await import('../../src/reply/tools/reply-tool-context.js');
const { resolveToolAvailability } = await import('../../src/reply/tools/tool-availability.js');
const { buildStaticPromptOptions } = await import('../../src/reply/static-prompt-options.js');
const {
    canUserCancelTaskInTelegram,
    parseTaskIdFromCancelCallback,
    registerScheduleCommand,
    renderTasksListMessage,
} = await import('../../src/cmd/commands/schedule.js');
const { canCancelTaskInPanel } = await import('../../src/panel/routes/scheduled-tasks.js');
const { createUnusedApi } = await import('./fake-telegram.mts');

const results: CaseResult[] = [];
const run = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    results.push(await runCase(name, fn));
};

interface SentCall {
    readonly chatId: number;
    readonly text: string;
    readonly options: Readonly<Record<string, unknown>>;
}

const createMockSendApi = (
    handler?: (chatId: number, text: string, options: Readonly<Record<string, unknown>>) => Promise<{ message_id: number; date: number }>
): { readonly api: Api; readonly calls: SentCall[] } => {
    const calls: SentCall[] = [];
    let nextId = 9000;
    const api = new Proxy(createUnusedApi(), {
        get(target, prop, receiver) {
            if (prop === 'sendMessage') {
                return async (
                    chatId: number,
                    text: string,
                    options: Readonly<Record<string, unknown>> = {}
                ) => {
                    calls.push({ chatId, text, options });
                    if (handler !== undefined) {
                        return handler(chatId, text, options);
                    }
                    nextId += 1;
                    return { message_id: nextId, date: Math.floor(Date.now() / 1000) };
                };
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    return { api, calls };
};

const clearAllScheduledTasks = async (): Promise<void> => {
    await ScheduledTaskRecord.destroy({ where: {} });
};

await run('cron parser, IANA timezone DST solver, 15m min interval, and ISO run_at', () => {
    // High-frequency cron rejected (< 15 minutes)
    const everyMinute = parseCronExpression('* * * * *');
    expect(everyMinute.ok, 'parsed * * * * *');
    if (everyMinute.ok) {
        const checked = validateCronMinInterval(
            everyMinute.value,
            'Asia/Shanghai',
            Date.parse('2026-12-07T00:00:00Z')
        );
        expect(!checked.ok, 'rejects every-minute cron');
    }

    const everyTenMin = parseCronExpression('0,10,20,30,40,50 * * * *');
    expect(everyTenMin.ok, 'parsed 10-minute cron');
    if (everyTenMin.ok) {
        const checked = validateCronMinInterval(
            everyTenMin.value,
            'Asia/Shanghai',
            Date.parse('2026-12-07T00:00:00Z')
        );
        expect(!checked.ok, 'rejects 10-minute cron');
    }

    // Valid 15-minute and weekday 09:00 Asia/Shanghai
    const weekdayNine = parseCronExpression('0 9 * * 1-5');
    expect(weekdayNine.ok, 'parsed weekday 09:00');
    if (weekdayNine.ok) {
        const checked = validateCronMinInterval(
            weekdayNine.value,
            'Asia/Shanghai',
            // 2026-12-05 Saturday 10:00+08:00 -> next weekday is Monday 2026-12-07 09:00+08:00 = 01:00Z
            Date.parse('2026-12-05T02:00:00Z')
        );
        expect(checked.ok, 'accepts weekday 09:00');
        if (checked.ok) {
            expect(
                checked.firstRun.toISOString() === '2026-12-07T01:00:00.000Z',
                `expected 2026-12-07T01:00:00.000Z, got ${checked.firstRun.toISOString()}`
            );
        }
    }

    // DST spring-forward in America/New_York (2026-03-08 02:30 does not exist -> skips to 2026-03-09 02:30 EDT = 06:30Z)
    const dstCron = parseCronExpression('30 2 * * *');
    expect(dstCron.ok, 'parsed 02:30 daily');
    if (dstCron.ok) {
        const next = computeNextCronRun(
            dstCron.value,
            Date.parse('2026-03-08T06:00:00Z'), // 01:00 EST
            'America/New_York'
        );
        expect(next !== null, 'resolved DST next run');
        if (next !== null) {
            expect(
                next.toISOString() === '2026-03-09T06:30:00.000Z',
                `DST spring-forward skipped nonexistent 02:30, got ${next.toISOString()}`
            );
        }
    }

    // ISO parsing with explicit offset & local fallback
    const explicit = parseRunAtIso('2026-12-08T09:00:00+08:00', 'UTC');
    expect(explicit.ok && explicit.date.toISOString() === '2026-12-08T01:00:00.000Z', 'explicit +08:00 parsed');

    const local = parseRunAtIso('2026-12-08T09:00', 'Asia/Shanghai');
    expect(local.ok && local.date.toISOString() === '2026-12-08T01:00:00.000Z', 'local ISO uses fallback TZ');

    const invalid = parseRunAtIso('下周五晚上', 'Asia/Shanghai');
    expect(!invalid.ok, 'natural language run_at rejected');
});

await run('32-bit timer clamp protects long-horizon tasks (60 days)', () => {
    const nowMs = Date.parse('2026-12-07T00:00:00Z');
    const sixtyDaysLater = nowMs + 60 * 24 * 60 * 60 * 1000;
    const clamped = computeWakeDelayMs(sixtyDaysLater, nowMs);
    expect(clamped === MAX_TIMER_SLEEP_MS, `clamped to MAX_TIMER_SLEEP_MS (${clamped})`);
    expect(computeWakeDelayMs(nowMs - 5000, nowMs) === 0, 'past due clamps to 0');
    expect(computeWakeDelayMs(nowMs + 1500, nowMs) === 1500, 'short delay preserved');
});

await run('partial unique dedupe index deduplicates active rows and allows reuse after cancel', async () => {
    await clearAllScheduledTasks();
    const baseNow = new Date('2026-12-07T10:00:00Z');
    const cfg = readToolConfig({ TOOL_CHAT_IDS: '-100100' });

    const first = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 600,
        payloadText: '提醒开会',
        dedupeKey: 'standup-1',
        now: baseNow,
        config: cfg,
    });
    expect(first.ok && !first.value.deduplicated, 'first task created');

    const second = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 600,
        payloadText: '提醒开会（重试重复调用）',
        dedupeKey: 'standup-1',
        now: baseNow,
        config: cfg,
    });
    expect(
        second.ok && second.value.deduplicated && first.ok && second.value.task.id === first.value.task.id,
        'duplicate active dedupeKey returns existing task idempotently'
    );

    if (first.ok) {
        const cancelled = await cancelScheduledTask(-100100, first.value.task.id, { now: baseNow });
        expect(cancelled.ok && cancelled.value.cancelled, 'cancelled first task');
    }

    const third = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 600,
        payloadText: '重新创建同 key 任务',
        dedupeKey: 'standup-1',
        now: baseNow,
        config: cfg,
    });
    expect(
        third.ok && !third.value.deduplicated && first.ok && third.value.task.id !== first.value.task.id,
        'same dedupeKey allowed again after previous task became terminal'
    );
});

await run('tool registration, quotas, cross-chat isolation, Prompt Cache stability & spawnDepth guard', async () => {
    await clearAllScheduledTasks();
    expect(RESERVED_TOOL_NAMES.includes(SCHEDULE_TASK_TOOL_NAME), 'in RESERVED_TOOL_NAMES');
    expect(TIME_FREE_TOOL_NAMES.has(SCHEDULE_TASK_TOOL_NAME), 'in TIME_FREE_TOOL_NAMES');

    const cfg = readToolConfig({
        TOOL_CHAT_IDS: '-100100',
        SCHEDULER_MAX_PER_CHAT: '4',
        SCHEDULER_MAX_PER_USER: '4',
        SCHEDULER_MAX_GLOBAL: '10',
    });

    // Follows TOOL_CHAT_IDS by default, toggleable per chat in panel; spawnDepth > 0 always disables
    const normalAvail = resolveToolAvailability('gpt-5.4', -100100, cfg, null, undefined, { spawnDepth: 0 });
    const unlistedAvail = resolveToolAvailability('gpt-5.4', -100999, cfg, null, undefined, { spawnDepth: 0 });
    const panelOnAvail = resolveToolAvailability('gpt-5.4', -100999, cfg, { scheduler: true }, undefined, { spawnDepth: 0 });
    const panelOffAvail = resolveToolAvailability('gpt-5.4', -100100, cfg, { scheduler: false }, undefined, { spawnDepth: 0 });
    const spawnedAvail = resolveToolAvailability('gpt-5.4', -100100, cfg, null, undefined, { spawnDepth: 1 });
    expect(normalAvail.scheduler === true, 'normal turn in TOOL_CHAT_IDS offers scheduler');
    expect(unlistedAvail.scheduler === false, 'unlisted chat defaults scheduler off');
    expect(panelOnAvail.scheduler === true, 'panel override turns scheduler on for unlisted chat');
    expect(panelOffAvail.scheduler === false, 'panel override turns scheduler off for listed chat');
    expect(spawnedAvail.scheduler === false, 'spawnDepth=1 disables scheduler');

    const contextIndex = new Map([
        [
            3,
            {
                number: 3,
                messageId: 777,
                fromBot: false,
                authorUserId: 2002,
                authorName: 'Alice',
                images: [],
                imageCount: 0,
            },
        ],
    ]);
    const toolCtx = buildReplyToolContext({
        chat: { id: -100100, type: 'supergroup', title: 'Test Group' },
        triggerMessage: { messageId: 778, userId: 1001, userName: 'Bob', text: '提醒一下' },
        threadId: 55,
        contextIndex,
        signal: new AbortController().signal,
        api: createUnusedApi(),
    });

    const beforeTools = createReplyTools('gpt-5.4', toolCtx, null);
    const beforePrompt = buildStaticSystemPrompt(
        'gpt-5.4',
        buildStaticPromptOptions(beforeTools.availability, beforeTools.availableSkills)
    );
    const beforeDefs = JSON.stringify(beforeTools.tools.definitions);

    // Create 3 tasks (hits per-reply cap = 3); 4th create in same reply must fail
    const execute = (args: Record<string, unknown>) =>
        beforeTools.tools.execute({
            id: 'call-1',
            name: SCHEDULE_TASK_TOOL_NAME,
            argumentsJson: JSON.stringify(args),
        });

    const r1 = await execute({
        action: 'create',
        delay_seconds: 120,
        text: '跟进需求',
        reply_to_message: 3,
        mention_users: [2002],
    });
    expect(!r1.isError && r1.content.includes('已创建定时任务'), `1st create succeeded: ${r1.content}`);

    const r2 = await execute({ action: 'create', delay_seconds: 180, text: '任务 2' });
    const r3 = await execute({ action: 'create', delay_seconds: 240, text: '任务 3' });
    const r4 = await execute({ action: 'create', delay_seconds: 300, text: '任务 4' });
    expect(!r2.isError && !r3.isError, '2nd & 3rd creates succeeded');
    expect(r4.isError && r4.content.includes('单次回复最多创建'), '4th create blocked by per-reply cap');

    // Cross-chat isolation: a tool in chat -100200 cannot see or cancel tasks from -100100
    const createdInA = await listScheduledTasks(-100100, { filter: 'active' });
    expect(createdInA.length === 3, '3 tasks persisted in chat A');
    expect(createdInA[0]?.targetMessageId === 777, '#3 resolved to Telegram messageId 777');
    expect(createdInA[0]?.targetThreadId === 55, 'Forum threadId 55 persisted');

    const otherCtx = buildReplyToolContext({
        chat: { id: -100200, type: 'supergroup', title: 'Other Group' },
        triggerMessage: { messageId: 10, userId: 3003, userName: 'Carol', text: '查任务' },
        contextIndex: new Map(),
        signal: new AbortController().signal,
        api: createUnusedApi(),
    });
    const otherTools = createReplyTools('gpt-5.4', otherCtx, null);
    const crossList = await otherTools.tools.execute({
        id: 'call-2',
        name: SCHEDULE_TASK_TOOL_NAME,
        argumentsJson: JSON.stringify({ action: 'list' }),
    });
    expect(!crossList.isError && crossList.content.includes('没有待执行'), 'chat B sees 0 tasks');
    const crossCancel = await otherTools.tools.execute({
        id: 'call-3',
        name: SCHEDULE_TASK_TOOL_NAME,
        argumentsJson: JSON.stringify({ action: 'cancel', task_id: createdInA[0]?.id }),
    });
    expect(crossCancel.isError && crossCancel.content.includes('未找到'), 'chat B cannot cancel chat A task');

    // Prompt Cache byte stability after mutating scheduled_tasks
    const afterTools = createReplyTools('gpt-5.4', toolCtx, null);
    const afterPrompt = buildStaticSystemPrompt(
        'gpt-5.4',
        buildStaticPromptOptions(afterTools.availability, afterTools.availableSkills)
    );
    const afterDefs = JSON.stringify(afterTools.tools.definitions);
    expect(beforePrompt === afterPrompt, 'static system prompt byte-identical after creating tasks');
    expect(beforeDefs === afterDefs, 'tool definitions byte-identical after creating tasks');
});

await run('due static delivery: mentions refresh, allow_sending_without_reply, threadId, writeBotMessageRow', async () => {
    await clearAllScheduledTasks();
    await upsertTelegramUser({
        userId: 4004,
        username: 'alice_new',
        firstName: '小爱',
        lastName: null,
        isBot: false,
    });

    let currentNow = Date.parse('2026-12-07T12:00:00Z');
    const cfg = readToolConfig({ TOOL_CHAT_IDS: '-100100' });
    const created = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        targetMessageId: 500,
        targetThreadId: 42,
        targetUserIds: [4004],
        targetFallbackNames: { '4004': 'OldName' },
        delaySeconds: 60,
        payloadText: '该发版检查啦！',
        now: new Date(currentNow),
        config: cfg,
    });
    expect(created.ok, 'created due task');

    const { api, calls } = createMockSendApi();
    const executor = createScheduledTaskExecutor({
        api,
        getConfig: () => cfg,
        isGroupAllowed: () => true,
        isPaused: () => false,
        isChatSchedulerEnabled: () => true,
    });

    await startScheduler({
        executor,
        now: () => currentNow,
        perChatJitterMs: 0,
    });

    try {
        // Not due yet
        const beforeDue = await runSchedulerTickOnce();
        expect(beforeDue === 0 && calls.length === 0, 'not fired before nextRunAt');

        // Advance clock past due time
        currentNow += 65_000;
        const fired = await runSchedulerTickOnce();
        expect(fired === 1 && calls.length === 1, 'fired exactly once when due');

        const sent = calls[0];
        expect(sent !== undefined, 'captured sendMessage call');
        if (sent !== undefined) {
            expect(sent.chatId === -100100, 'sent to right chatId');
            expect(sent.text.includes('小爱'), 'refreshed latest firstName from telegram_users');
            expect(sent.text.includes('该发版检查啦！'), 'body included');
            expect(sent.options.message_thread_id === 42, 'forwarded message_thread_id');
            const replyParams = sent.options.reply_parameters;
            expect(
                typeof replyParams === 'object' &&
                    replyParams !== null &&
                    'message_id' in replyParams &&
                    replyParams.message_id === 500 &&
                    'allow_sending_without_reply' in replyParams &&
                    replyParams.allow_sending_without_reply === true,
                'reply_parameters includes allow_sending_without_reply: true'
            );
            const entities = sent.options.entities;
            expect(
                Array.isArray(entities) &&
                    entities.some(
                        (entity) =>
                            typeof entity === 'object' &&
                            entity !== null &&
                            'type' in entity &&
                            entity.type === 'text_link' &&
                            'url' in entity &&
                            entity.url === 'tg://user?id=4004'
                    ),
                'rendered clickable tg://user?id=4004 entity'
            );
        }

        if (created.ok) {
            const refreshed = await getScheduledTask(-100100, created.value.task.id);
            expect(refreshed?.status === 'completed', 'task transitioned to completed');
            expect(refreshed?.sentMessageId !== null, 'sentMessageId persisted');
            if (refreshed?.sentMessageId !== null && refreshed !== null) {
                const storedBotMsg = await getMessage(-100100, refreshed.sentMessageId);
                expect(
                    storedBotMsg !== null &&
                        storedBotMsg.fromBotSelf === true &&
                        storedBotMsg.replyToId === 500,
                    'persisted bot message row for follow-up context tree'
                );
            }
        }
    } finally {
        await stopScheduler(1_000);
    }
});

await run('crash recovery idempotency (sentMessageId prevents double-send) & misfire policies', async () => {
    await clearAllScheduledTasks();
    const baseMs = Date.parse('2026-12-07T14:00:00Z');
    const cfg = readToolConfig({ TOOL_CHAT_IDS: '-100100' });

    // 1. Crashed `running` row WITH sentMessageId -> must complete without resending
    const alreadySent = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 60,
        payloadText: '崩溃前已发出的提醒',
        now: new Date(baseMs),
        config: cfg,
    });
    expect(alreadySent.ok, 'created alreadySent');
    if (alreadySent.ok) {
        await ScheduledTaskRecord.update(
            { status: 'running', sentMessageId: 8888, lockedAt: new Date(baseMs + 60_000) },
            { where: { id: alreadySent.value.task.id } }
        );
    }

    // 2. One-off task overdue beyond 30-min grace -> marked `missed` without sending
    const overdueOnce = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 60,
        payloadText: '过期超过宽限窗口的提醒',
        misfireGraceMs: 5 * 60_000,
        now: new Date(baseMs),
        config: cfg,
    });
    expect(overdueOnce.ok, 'created overdueOnce');

    // 3. Recurring interval task overdue by 3 hours -> skips overdue slots, advances strictly > now
    const overdueRecurring = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        intervalSeconds: 1800, // 30 min
        payloadText: '每半小时播报',
        now: new Date(baseMs),
        config: cfg,
    });
    expect(overdueRecurring.ok, 'created overdueRecurring');

    const laterMs = baseMs + 3 * 60 * 60 * 1000;
    const reconciled = await reconcileInterruptedScheduledTasks(new Date(laterMs));
    expect(reconciled === 1, 'reconciled 1 crashed running row');

    if (alreadySent.ok) {
        const after = await getScheduledTask(-100100, alreadySent.value.task.id);
        expect(after?.status === 'completed' && after.runCount === 1, 'already-sent row completed idempotently');
    }

    const { api, calls } = createMockSendApi();
    const executor = createScheduledTaskExecutor({
        api,
        getConfig: () => cfg,
        isGroupAllowed: () => true,
        isPaused: () => false,
        isChatSchedulerEnabled: () => true,
    });

    await startScheduler({ executor, now: () => laterMs, perChatJitterMs: 0 });
    try {
        await runSchedulerTickOnce();
        expect(calls.length === 0, 'neither overdue once nor overdue recurring flooded chat');

        if (overdueOnce.ok) {
            const afterOnce = await getScheduledTask(-100100, overdueOnce.value.task.id);
            expect(afterOnce?.status === 'missed', 'overdue once task marked missed');
        }
        if (overdueRecurring.ok) {
            const afterRec = await getScheduledTask(-100100, overdueRecurring.value.task.id);
            expect(
                afterRec?.status === 'pending' && afterRec.nextRunAt.getTime() > laterMs,
                'overdue recurring task skipped past slots and rescheduled in future'
            );
        }
    } finally {
        await stopScheduler(1_000);
    }
});

await run('403 permanent error disables chat recurring tasks, transient retries with backoff, pause/allowlist gates', async () => {
    await clearAllScheduledTasks();
    let nowMs = Date.parse('2026-12-07T16:00:00Z');
    const cfg = readToolConfig({ TOOL_CHAT_IDS: '-100100,-100200,-100300' });

    // Chat -100100: permanent 403 kicked -> fails current task and cancels another pending recurring task in same chat
    const kickedTask = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 30,
        intervalSeconds: 900,
        payloadText: '周期任务 1',
        now: new Date(nowMs),
        config: cfg,
    });
    const siblingRecurring = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 3600,
        intervalSeconds: 1800,
        payloadText: '同群周期任务 2',
        now: new Date(nowMs),
        config: cfg,
    });

    // Chat -100200: transient 500 -> backoff retry
    const transientTask = await createScheduledTask({
        chatId: -100200,
        creatorUserId: 1002,
        delaySeconds: 30,
        payloadText: '瞬态重试任务',
        now: new Date(nowMs),
        config: cfg,
    });

    // Chat -100300: paused -> skipped
    const pausedTask = await createScheduledTask({
        chatId: -100300,
        creatorUserId: 1003,
        delaySeconds: 30,
        payloadText: '暂停群任务',
        now: new Date(nowMs),
        config: cfg,
    });

    // Chat -100400: not in allowlist -> permanently cancelled
    const blockedChatTask = await createScheduledTask({
        chatId: -100400,
        creatorUserId: 1004,
        delaySeconds: 30,
        payloadText: '非白名单群任务',
        now: new Date(nowMs),
        config: cfg,
    });

    const { api } = createMockSendApi(async (chatId) => {
        if (chatId === -100100) {
            throw new GrammyError(
                'Call to sendMessage failed',
                { ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the group chat' },
                'sendMessage',
                {}
            );
        }
        throw new Error('ECONNRESET upstream timeout');
    });

    const executor = createScheduledTaskExecutor({
        api,
        getConfig: () => cfg,
        isGroupAllowed: (chatId) => chatId !== -100400,
        isPaused: (chatId) => chatId === -100300,
        isChatSchedulerEnabled: () => true,
    });

    await startScheduler({ executor, now: () => nowMs, perChatJitterMs: 0 });
    try {
        nowMs += 40_000;
        await runSchedulerTickOnce();

        if (kickedTask.ok && siblingRecurring.ok) {
            const afterKicked = await getScheduledTask(-100100, kickedTask.value.task.id);
            const afterSibling = await getScheduledTask(-100100, siblingRecurring.value.task.id);
            expect(afterKicked?.status === 'failed', '403 kicked marks task failed');
            expect(afterSibling?.status === 'cancelled', '403 kicked auto-cancels sibling recurring task');
        }
        if (transientTask.ok) {
            const afterTransient = await getScheduledTask(-100200, transientTask.value.task.id);
            expect(
                afterTransient?.status === 'pending' &&
                    afterTransient.retryCount === 1 &&
                    afterTransient.nextRunAt.getTime() === nowMs + 30_000,
                'transient failure schedules retry #1 after 30s backoff'
            );
        }
        if (pausedTask.ok) {
            const afterPaused = await getScheduledTask(-100300, pausedTask.value.task.id);
            expect(afterPaused?.status === 'missed' && afterPaused.lastError === 'chat_paused', 'paused chat skipped');
        }
        if (blockedChatTask.ok) {
            const afterBlocked = await getScheduledTask(-100400, blockedChatTask.value.task.id);
            expect(
                afterBlocked?.status === 'cancelled' && afterBlocked.lastError === 'chat_not_allowed',
                'non-allowlisted chat permanently cancelled'
            );
        }
    } finally {
        await stopScheduler(1_000);
    }
});

await run('/tasks permissions (creator, owner, admin, 429 fallback) & panel cancel matrix', async () => {
    expect(parseTaskIdFromCancelCallback('sched:cancel:42') === 42, 'parsed cancel callback id');
    expect(parseTaskIdFromCancelCallback('sched:cancel:abc') === null, 'rejected non-numeric callback');
    expect(parseTaskIdFromCancelCallback('resp:dismiss') === null, 'ignored unrelated callback');

    const groupTask = { chatId: -100100, creatorUserId: 1001, status: 'pending' as const };

    // Creator allowed without getChatMember
    let apiCalls = 0;
    const creatorOk = await canUserCancelTaskInTelegram(groupTask, 1001, {
        isOwner: () => false,
        getChatMemberStatus: async () => {
            apiCalls += 1;
            return 'member';
        },
    });
    expect(creatorOk.allowed && apiCalls === 0, 'creator allowed with zero API calls');

    // Group admin allowed via getChatMember
    const adminOk = await canUserCancelTaskInTelegram(groupTask, 2002, {
        isOwner: () => false,
        getChatMemberStatus: async () => 'administrator',
    });
    expect(adminOk.allowed, 'group administrator allowed');

    // Ordinary member denied
    const memberDenied = await canUserCancelTaskInTelegram(groupTask, 3003, {
        isOwner: () => false,
        getChatMemberStatus: async () => 'member',
    });
    expect(!memberDenied.allowed, 'ordinary non-creator member denied');

    // 429 from getChatMember degrades gracefully to creator/owner only
    const throttledFallback = await canUserCancelTaskInTelegram(groupTask, 2002, {
        isOwner: () => false,
        getChatMemberStatus: async () => {
            throw new Error('429 Too Many Requests');
        },
    });
    expect(!throttledFallback.allowed && throttledFallback.message.includes('暂时无法校验'), '429 degrades gracefully');

    // Panel permission matrix aligned with resolveChatAccess + settingsLocked
    const authOf = (id: number, isOwner: boolean) => ({
        user: { id, firstName: 'User', lastName: null, username: null, isOwner },
    });
    const ownerAllow = canCancelTaskInPanel({
        auth: authOf(999, true),
        access: 'observer',
        task: groupTask,
        settingsLocked: true,
    });
    expect(ownerAllow.allowed, 'panel owner allowed even when locked');

    const creatorLockedAllow = canCancelTaskInPanel({
        auth: authOf(1001, false),
        access: 'member',
        task: groupTask,
        settingsLocked: true,
    });
    expect(creatorLockedAllow.allowed, 'panel creator member allowed even when locked');

    const memberUnlockedAllow = canCancelTaskInPanel({
        auth: authOf(3003, false),
        access: 'member',
        task: groupTask,
        settingsLocked: false,
    });
    expect(memberUnlockedAllow.allowed, 'panel member allowed when unlocked');

    const memberLockedDeny = canCancelTaskInPanel({
        auth: authOf(3003, false),
        access: 'member',
        task: groupTask,
        settingsLocked: true,
    });
    expect(!memberLockedDeny.allowed && memberLockedDeny.code === 'locked', 'panel non-creator member gets locked when settingsLocked');
});

await run('30-day terminal cleanup preserves active tasks and deletes stale terminal rows', async () => {
    await clearAllScheduledTasks();
    const nowMs = Date.parse('2026-12-07T18:00:00Z');
    const cfg = readToolConfig({ TOOL_CHAT_IDS: '-100100' });

    const active = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 600,
        payloadText: '活跃任务不可被清理',
        now: new Date(nowMs),
        config: cfg,
    });
    const oldTerminal = await createScheduledTask({
        chatId: -100100,
        creatorUserId: 1001,
        delaySeconds: 600,
        payloadText: '40 天前已完成的任务',
        now: new Date(nowMs),
        config: cfg,
    });
    expect(active.ok && oldTerminal.ok, 'created cleanup fixtures');

    if (oldTerminal.ok) {
        const fortyDaysAgo = new Date(nowMs - 40 * 24 * 60 * 60 * 1000);
        await ScheduledTaskRecord.update(
            { status: 'completed', updatedAt: fortyDaysAgo },
            { where: { id: oldTerminal.value.task.id }, silent: true }
        );
    }

    const thirtyDaysAgo = new Date(nowMs - 30 * 24 * 60 * 60 * 1000);
    const staleIds = await listStaleTerminalScheduledTaskIds(thirtyDaysAgo);
    expect(
        oldTerminal.ok && staleIds.length === 1 && staleIds[0] === oldTerminal.value.task.id,
        'selected only >30d terminal row'
    );
    const deleted = await deleteScheduledTasksByIds(staleIds);
    expect(deleted === 1, 'deleted 1 stale terminal row');

    if (active.ok) {
        const stillThere = await getScheduledTask(-100100, active.value.task.id);
        expect(stillThere !== null && stillThere.status === 'pending', 'active pending task untouched');
    }
});

await run('/tasks Markdown entities, expandable folding on >5 tasks, usage fold & inline cancel text refresh', async () => {
    await clearAllScheduledTasks();
    const nowMs = Date.parse('2026-12-07T18:00:00Z');
    const cfg = readToolConfig({ TOOL_CHAT_IDS: '-100100' });
    const chatId = -100100;
    const creatorId = 1001;

    const specialTitle = '提醒 *加粗* _下划线_ `代码` ~删除~';
    const t1 = await createScheduledTask({
        chatId,
        creatorUserId: creatorId,
        delaySeconds: 600,
        title: specialTitle,
        payloadText: specialTitle,
        now: new Date(nowMs),
        config: cfg,
    });
    const t2 = await createScheduledTask({
        chatId,
        creatorUserId: creatorId,
        delaySeconds: 1200,
        title: '第二条任务',
        payloadText: '第二条任务',
        now: new Date(nowMs),
        config: cfg,
    });
    expect(t1.ok && t2.ok, 'created 2 tasks for /tasks formatting test');

    const { bot, telegram } = createFakeBot();
    registerScheduleCommand(bot);

    // 1) /tasks list sends entities with no raw backticks or parse_mode, keeping special title verbatim
    await bot.handleUpdate(
        messageUpdate({ chatId, messageId: takeMessageId(), userId: creatorId, text: '/tasks' })
    );
    const listCall = telegram.callsOf('sendMessage').at(-1);
    const listText = typeof listCall?.payload.text === 'string' ? listCall.payload.text : '';
    const listEntities = Array.isArray(listCall?.payload.entities) ? listCall.payload.entities : [];
    expect(listCall?.payload.parse_mode === undefined, '/tasks uses entities, not parse_mode');
    expect(listEntities.length > 0, '/tasks sends entities');
    expect(!listText.includes('`/tasks cancel'), 'no raw literal backticks around /tasks cancel');
    expect(listText.includes('/tasks cancel <ID>'), 'includes clean /tasks cancel <ID> hint');
    expect(listText.includes(specialTitle), 'special Markdown characters in task title stay literal');

    // 2) /tasks invalid subcommand sends Markdown usage with expandable_blockquote
    telegram.reset();
    await bot.handleUpdate(
        messageUpdate({ chatId, messageId: takeMessageId(), userId: creatorId, text: '/tasks bogus' })
    );
    const usageCall = telegram.callsOf('sendMessage').at(-1);
    const usageText = typeof usageCall?.payload.text === 'string' ? usageCall.payload.text : '';
    const usageEntities = Array.isArray(usageCall?.payload.entities) ? usageCall.payload.entities : [];
    expect(usageCall?.payload.parse_mode === undefined, '/tasks usage uses entities');
    expect(usageText.includes('/tasks list') && usageText.includes('/tasks cancel <ID>'), 'usage documents list & cancel');
    expect(
        usageEntities.some(
            (entity) => typeof entity === 'object' && entity !== null && 'type' in entity && entity.type === 'expandable_blockquote'
        ),
        '/tasks usage folds details into expandable_blockquote'
    );

    // 3) Inline cancel button refreshes BOTH list text and keyboard in place
    if (t1.ok && t2.ok) {
        telegram.reset();
        const menuMsgId = takeMessageId();
        const cancelCb: Update = {
            update_id: takeMessageId(),
            callback_query: {
                id: 'sched-cancel-cb-1',
                from: userOf(creatorId),
                chat_instance: 'offline',
                data: `sched:cancel:${t1.value.task.id}`,
                message: {
                    message_id: menuMsgId,
                    date: 0,
                    chat: groupChat(chatId),
                    from: userOf(7777),
                    text: listText,
                },
            },
        };
        await bot.handleUpdate(cancelCb);
        const editCall = telegram.callsOf('editMessageText').at(-1);
        const editedText = typeof editCall?.payload.text === 'string' ? editCall.payload.text : '';
        expect(editCall !== undefined, 'inline cancel edits message text in place');
        expect(editCall?.payload.parse_mode === undefined, 'inline cancel edit uses entities');
        expect(
            !editedText.includes(`#${t1.value.task.id} ·`) && editedText.includes(`#${t2.value.task.id}`),
            'cancelled task removed and remaining task kept in refreshed text'
        );
    }

    // 4) >5 active tasks keeps all active IDs visible outside and folds schedule metadata into expandable_blockquote
    const manyTasks = [];
    for (let idx = 0; idx < 6; idx += 1) {
        const created = await createScheduledTask({
            chatId,
            creatorUserId: creatorId + 100 + idx,
            delaySeconds: 1800 + idx * 300,
            title: `批量任务 ${idx + 1}`,
            payloadText: `批量任务 ${idx + 1}`,
            now: new Date(nowMs),
            config: cfg,
        });
        if (created.ok) manyTasks.push(created.value.task);
    }
    expect(manyTasks.length === 6, `created 6 active tasks for compact view (got ${manyTasks.length})`);
    const compactView = renderTasksListMessage(manyTasks, nowMs);
    const quoteEntity = compactView.message.entities.find((entity) => entity.type === 'expandable_blockquote');
    expect(quoteEntity !== undefined, '>5 tasks folds schedule details into expandable_blockquote');
    if (quoteEntity !== undefined) {
        const outsideBeforeQuote = compactView.text.slice(0, quoteEntity.offset);
        for (const task of manyTasks) {
            expect(
                outsideBeforeQuote.includes(`#${task.id}`),
                `task #${task.id} stays visible outside expandable_blockquote`
            );
        }
    }
});

reportResults(results);
