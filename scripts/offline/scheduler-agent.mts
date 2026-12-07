/**
 * Offline tests for P2 Scheduled Tasks Phase 3 (`mode: 'agent'` proactive AI turns):
 * - End-to-end streaming AI reply turn + client tool call (`notepad`) + notepad
 *   volatile tail injection + `writeBotMessageRow` follow-up reply-tree continuity;
 * - Hard `spawnDepth=1` anti-recursion guard (`schedule_task` absent from both
 *   declared tools and static system prompt for Prompt Cache parity);
 * - Graceful degradation when anchor messages expired (>7d `autoClear`) using
 *   `contextSnapshot` + `payloadText` + `allow_sending_without_reply: true` +
 *   `message_thread_id`;
 * - Strict isolation from Interjection (`commandType: 'scheduled'`), `deploy:check`
 *   visibility (`buttonState = 'processing'`, synthetic `userMessageId = 0`),
 *   `AbortSignal` shutdown handling, and clean error/reconcile (`ButtonState.NONE`);
 * - Per-mode concurrency cap (`MAX_CONCURRENT_AGENT = 2`) without head-of-line
 *   blocking `static` tasks, tightened 120s tool budget, and `/tasks` + Panel mode views.
 *
 * Run: OFFLINE_DEBUG_HANDLES=1 pnpm test:offline scheduler-agent
 */
import type { TaskExecutionResult } from '../../src/services/scheduler-engine.js';
import { startStubServer } from './support/stub-server.mts';
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import {
    contextOf,
    createFakeTelegram,
    messageUpdate,
    quietly,
    waitUntil,
} from './fake-telegram.mts';
import { seedMessage as seedMessageWithDb } from './support/seed-message.mts';

process.env.BOT_TOKEN = '123456:test-bot-token';
process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.EDIT_COORDINATOR_TIME_SCALE = '0.01';
process.env.TOOL_CHAT_IDS = '-100777,-100778,-100779';
process.env.OWNER_USER_ID = '9001';
process.env.HISTORY_TOOLS = '0';
process.env.IMAGE_TOOLS = '0';
process.env.STICKER_TOOLS = '0';
process.env.FILE_TOOLS = '0';
process.env.HARNESS_ISSUES = '0';

type ScriptedResponse =
    | { readonly status?: number; readonly body: string }
    | Promise<{ readonly status?: number; readonly body: string }>;

const dsStub = await startStubServer();
let scriptedHandler: ((body: Record<string, unknown>, reqIndex: number) => ScriptedResponse) | null = null;
const recordedRequests: Record<string, unknown>[] = [];

dsStub.handle((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
        void (async () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const parsed: Record<string, unknown> = raw ? JSON.parse(raw) : {};
            const reqIndex = recordedRequests.length;
            recordedRequests.push(parsed);
            const reply = scriptedHandler
                ? await scriptedHandler(parsed, reqIndex)
                : {
                      status: 200,
                      body: sseTextResponse('默认定时回复'),
                  };
            const status = reply.status ?? 200;
            response.writeHead(status, {
                'Content-Type': status === 200 ? 'text/event-stream' : 'application/json',
            });
            response.end(reply.body);
        })();
    });
});

const sseTextResponse = (text: string): string =>
    [
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'deepseek-chat', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', created: 0, model: 'deepseek-chat', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'c3', object: 'chat.completion.chunk', created: 0, model: 'deepseek-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
    ].join('');

const sseToolCallResponse = (
    callId: string,
    toolName: string,
    argsObject: Record<string, unknown>
): string =>
    [
        `data: ${JSON.stringify({
            id: 't1',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'deepseek-chat',
            choices: [
                {
                    index: 0,
                    delta: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                            {
                                index: 0,
                                id: callId,
                                type: 'function',
                                function: { name: toolName, arguments: JSON.stringify(argsObject) },
                            },
                        ],
                    },
                    finish_reason: null,
                },
            ],
        })}\n\n`,
        `data: ${JSON.stringify({
            id: 't2',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'deepseek-chat',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        })}\n\n`,
        'data: [DONE]\n\n',
    ].join('');

process.env.DEEPSEEK_API_URL = `${dsStub.url}/v1`;
process.env.DEEPSEEK_API_KEY = 'offline-stub';
process.env.DEFAULT_MODEL = 'deepseek-chat';

const db: OfflineDb = await setupOfflineDb();

const {
    BotResponse,
    ButtonState,
    createBotResponse,
    findProcessingResponses,
    getBotResponse,
    getMessage,
    ScheduledTaskRecord,
} = await import('../../src/db/index.js');
const { upsertChatNow } = await import('../../src/db/queries/panel-registry.js');
const { upsertTelegramUser } = await import('../../src/db/queries/user-queries.js');
const { loadChatSettingsCache } = await import('../../src/services/chat-settings-service.js');
const { loadModelCatalog } = await import('../../src/services/model-catalog-service.js');
const { loadPromptTemplatesCache } = await import('../../src/services/prompt-templates-cache.js');
const { upsertNotepadEntry, readNotepadEntries } = await import('../../src/services/notepad-service.js');
const { getRepliesHistory } = await import('../../src/services/context-history-service.js');
const {
    findActiveSessionByBotMessageId,
    reconcileInterruptedResponses,
} = await import('../../src/services/bot-message-service.js');
const {
    createScheduledTask,
    getScheduledTask,
    toScheduledTaskView,
} = await import('../../src/services/scheduler-service.js');
const {
    drainInFlightScheduledTasks,
    MAX_CONCURRENT_AGENT,
    runSchedulerTickOnce,
    startScheduler,
    stopScheduler,
} = await import('../../src/services/scheduler-engine.js');
const { createScheduledTaskExecutor } = await import('../../src/reply/scheduled-task-executor.js');
const {
    SCHEDULED_AGENT_TOOL_DEADLINE_MS,
    SCHEDULED_AGENT_TOOL_WALL_MS,
    SYNTHETIC_SCHEDULED_USER_MESSAGE_ID,
} = await import('../../src/reply/scheduled-agent-turn.js');
const { createReplyTools } = await import('../../src/reply/tools/create-reply-tools.js');
const { buildReplyToolContext } = await import('../../src/reply/tools/reply-tool-context.js');
const { SCHEDULE_TASK_TOOL_NAME } = await import('../../src/ai/tools/tool-names.js');
const { findTargetInterjectionChannel } = await import('../../src/reply/interjection/index.js');
const { renderTasksListMessage } = await import('../../src/cmd/commands/schedule.js');

await loadModelCatalog();
await loadChatSettingsCache();
await loadPromptTemplatesCache();

const results: CaseResult[] = [];
const run = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    results.push(await runCase(name, fn));
};

const clearScheduledTasks = async (): Promise<void> => {
    await ScheduledTaskRecord.destroy({ where: {} });
};

const asText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | null =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : null;

const extractToolNames = (body: Record<string, unknown>): string[] => {
    const tools = body.tools;
    if (!Array.isArray(tools)) return [];
    const names: string[] = [];
    for (const item of tools) {
        const record = asRecord(item);
        const fn = record === null ? null : asRecord(record.function);
        if (fn !== null && typeof fn.name === 'string') names.push(fn.name);
    }
    return names;
};

const CHAT_A = -100777;
const CHAT_B = -100778;
const CHAT_C = -100779;

await upsertChatNow({ id: CHAT_A, type: 'supergroup', title: '测试开发群A' });
await upsertChatNow({ id: CHAT_B, type: 'supergroup', title: '测试开发群B' });
await upsertChatNow({ id: CHAT_C, type: 'supergroup', title: '测试开发群C' });
await upsertTelegramUser({
    userId: 3001,
    firstName: '小红',
    lastName: null,
    username: 'xiaohong',
    isBot: false,
});

await run(
    'agent mode end-to-end: tool call, notepad volatile tail, spawnDepth=1 anti-recursion, writeBotMessageRow reply tree',
    async () => {
        await clearScheduledTasks();
        recordedRequests.length = 0;

        const telegram = createFakeTelegram();
        const anchorMsgId = await seedMessageWithDb(db, {
            chatId: CHAT_A,
            userId: 3001,
            userName: '小红',
            text: '明天早上帮我结合小本本发个项目进度汇总',
        });

        const seededNote = await upsertNotepadEntry({
            chatId: CHAT_A,
            key: 'release-plan',
            title: '发版计划',
            content: '本周四 20:00 发布定时任务 Phase 3',
            pinned: true,
            source: 'user',
            sourceUserId: 3001,
        });
        expect(seededNote.ok, 'seeded pinned notepad entry');

        // Verify schedule_task tool accepts mode='agent', displays AI会话, and updates cleanly
        const fakeContextIndex = new Map([
            [
                1,
                {
                    number: 1,
                    messageId: anchorMsgId,
                    fromBot: false,
                    authorUserId: 3001,
                    authorName: '小红',
                    images: [],
                    imageCount: 0,
                },
            ],
        ]);
        const replyTools = createReplyTools(
            'deepseek-chat',
            buildReplyToolContext({
                chat: { id: CHAT_A, type: 'supergroup', title: '测试开发群A' },
                triggerMessage: {
                    messageId: anchorMsgId,
                    userId: 3001,
                    userName: '小红',
                    text: '帮我定时汇总',
                },
                threadId: 88,
                contextIndex: fakeContextIndex,
                conversationRootIds: [anchorMsgId],
                signal: new AbortController().signal,
                api: telegram.api,
            })
        );
        const hasScheduleTool = replyTools.tools.definitions.some(
            (def) => def.name === SCHEDULE_TASK_TOOL_NAME
        );
        expect(hasScheduleTool, 'schedule_task tool is registered');

        const baseTime = Date.parse('2026-12-08T01:00:00.000Z');
        let clockMs = baseTime;
        const createdRes = await replyTools.tools.execute({
            id: 'sched-create-1',
            name: SCHEDULE_TASK_TOOL_NAME,
            argumentsJson: JSON.stringify({
                action: 'create',
                mode: 'agent',
                delay_seconds: 60,
                title: '晨报汇总',
                text: '结合小本本写一条简洁的晨报，并把今日汇报记录写进小本本。',
                reply_to_message: 1,
                mention_users: [3001],
                context_snapshot: '小红要求汇报发版进度',
            }),
        });
        expect(!createdRes.isError, `tool create failed: ${createdRes.content}`);
        expect(createdRes.content.includes('AI会话'), `expected AI会话 in: ${createdRes.content}`);

        const listRes = await replyTools.tools.execute({
            id: 'sched-list-1',
            name: SCHEDULE_TASK_TOOL_NAME,
            argumentsJson: JSON.stringify({ action: 'list' }),
        });
        expect(!listRes.isError && listRes.content.includes('[AI会话 · 一次性]'), `list missing mode badge: ${listRes.content}`);

        // Script a 2-round agent run: Round 1 calls notepad(upsert), Round 2 answers
        scriptedHandler = (_body, reqIndex) => {
            if (reqIndex === 0) {
                return {
                    status: 200,
                    body: sseToolCallResponse('call_notepad_1', 'notepad', {
                        action: 'upsert',
                        key: 'morning-log',
                        title: '今日晨报记录',
                        content: '2026-12-08 晨报已发送',
                    }),
                };
            }
            return {
                status: 200,
                body: sseTextResponse('早安 [小红](tg://user?id=3001)！本周四 20:00 发布 Phase 3，进度正常。'),
            };
        };

        await startScheduler({
            executor: createScheduledTaskExecutor({
                api: telegram.api,
                isGroupAllowed: () => true,
            }),
            now: () => clockMs,
            perChatJitterMs: 0,
        });

        try {
            // Advance past due time (create used real Date.now inside tool, so update clock far ahead)
            clockMs = Date.now() + 120_000;
            const claimed = await quietly(() => runSchedulerTickOnce());
            expect(claimed === 1, `expected 1 claimed agent task, got ${claimed}`);
        } finally {
            await stopScheduler(1_000);
        }

        // Verify 2 model rounds executed
        expect(recordedRequests.length === 2, `expected 2 model rounds, got ${recordedRequests.length}`);
        const firstReq = recordedRequests[0]!;
        const declaredToolNames = extractToolNames(firstReq);
        expect(declaredToolNames.includes('notepad'), `expected notepad tool, got ${declaredToolNames.join(',')}`);
        expect(
            !declaredToolNames.includes(SCHEDULE_TASK_TOOL_NAME),
            'spawnDepth=1 must exclude schedule_task from declared tools'
        );

        const serializedReq = asText(firstReq);
        expect(
            !serializedReq.includes('`schedule_task`'),
            'static system prompt must stay aligned with disabled schedule_task (Prompt Cache parity)'
        );
        expect(
            serializedReq.includes('本周四 20:00 发布定时任务 Phase 3'),
            'pinned notepad volatile tail must be injected into scheduled agent turn'
        );
        expect(
            serializedReq.includes('明天早上帮我结合小本本发个项目进度汇总'),
            'existing anchor message reply tree must be included in scheduled agent context'
        );
        expect(
            serializedReq.includes('小红要求汇报发版进度'),
            'contextSnapshot must be included in scheduled wakeup prompt'
        );

        // Verify notepad write executed by the scheduled agent tool call
        const writtenNotes = await readNotepadEntries(CHAT_A, ['morning-log']);
        expect(
            writtenNotes.found[0]?.content === '2026-12-08 晨报已发送',
            `expected notepad tool write to persist, got ${JSON.stringify(writtenNotes)}`
        );

        // Verify Telegram placeholder carried allow_sending_without_reply + message_thread_id
        const sendCalls = telegram.callsOf('sendMessage');
        expect(sendCalls.length === 1, `expected 1 sendMessage placeholder, got ${sendCalls.length}`);
        const sendPayload = sendCalls[0]!.payload;
        const replyParams = asRecord(sendPayload.reply_parameters);
        expect(replyParams?.message_id === anchorMsgId, `expected reply to anchor ${anchorMsgId}`);
        expect(replyParams?.allow_sending_without_reply === true, 'must set allow_sending_without_reply: true');
        expect(sendPayload.message_thread_id === 88, `expected message_thread_id=88, got ${String(sendPayload.message_thread_id)}`);

        // Verify final BotResponse & telegram_messages persistence
        const taskRow = await ScheduledTaskRecord.findOne({ where: { chatId: CHAT_A } });
        expect(taskRow !== null && taskRow.status === 'completed', `expected completed task, got ${taskRow?.status}`);
        expect(taskRow!.sentMessageId !== null && taskRow!.sentMessageId > 0, 'sentMessageId must be persisted');
        const sentMsgId = taskRow!.sentMessageId!;

        const botResponse = await getBotResponse(CHAT_A, sentMsgId);
        expect(botResponse !== null, 'BotResponse row must exist for scheduled agent turn');
        expect(
            botResponse!.userMessageId === SYNTHETIC_SCHEDULED_USER_MESSAGE_ID,
            `expected synthetic userMessageId=0, got ${botResponse!.userMessageId}`
        );
        expect(botResponse!.getMetadata().commandType === 'scheduled', 'commandType must be scheduled');
        expect(botResponse!.buttonState === ButtonState.NONE, `expected ButtonState.NONE, got ${botResponse!.buttonState}`);

        const botMessageRow = await getMessage(CHAT_A, sentMsgId);
        expect(botMessageRow !== null && botMessageRow.fromBotSelf === true, 'writeBotMessageRow must persist scheduled reply');
        expect(botMessageRow!.replyToId === anchorMsgId, `expected replyToId=${anchorMsgId}, got ${String(botMessageRow!.replyToId)}`);
        expect(
            (botMessageRow!.text ?? '').includes('本周四 20:00 发布 Phase 3'),
            `unexpected stored bot text: ${botMessageRow!.text}`
        );

        // Verify a user replying to the scheduled bot message naturally continues the reply tree
        const followUpId = await seedMessageWithDb(db, {
            chatId: CHAT_A,
            userId: 3001,
            userName: '小红',
            text: '收到，谢谢汇总！',
            replyToId: sentMsgId,
        });
        const history = await getRepliesHistory(CHAT_A, followUpId, { excludeSelf: false });
        const historyIds = history.map((msg) => msg.messageId);
        expect(
            historyIds.includes(anchorMsgId) && historyIds.includes(sentMsgId) && historyIds.includes(followUpId),
            `expected reply tree to connect anchor -> scheduled bot msg -> follow-up, got [${historyIds.join(',')}]`
        );
    }
);

await run(
    'agent mode graceful degradation when anchor message expired (>7d autoClear) + threadId + allow_sending_without_reply',
    async () => {
        await clearScheduledTasks();
        recordedRequests.length = 0;
        const telegram = createFakeTelegram();

        const now = new Date('2026-12-08T02:00:00.000Z');
        const created = await createScheduledTask({
            chatId: CHAT_A,
            creatorUserId: 3001,
            sourceMessageId: 888881,
            sourceRootId: 888880,
            targetMessageId: 888882, // does not exist in telegram_messages (simulating >7d purge)
            targetThreadId: 42,
            targetUserIds: [3001],
            delaySeconds: 60,
            mode: 'agent',
            title: '过期消息降级汇报',
            payloadText: '请根据背景摘要提醒大家更新文档。',
            contextSnapshot: '8 天前讨论过 API 变更需要同步更新文档',
            now,
        });
        expect(created.ok, 'create expired-anchor agent task');

        scriptedHandler = () => ({
            status: 200,
            body: sseTextResponse('提醒大家同步更新 API 变更文档！'),
        });

        let clockMs = now.getTime() + 120_000;
        await startScheduler({
            executor: createScheduledTaskExecutor({
                api: telegram.api,
                isGroupAllowed: () => true,
            }),
            now: () => clockMs,
            perChatJitterMs: 0,
        });

        try {
            const claimed = await quietly(() => runSchedulerTickOnce());
            expect(claimed === 1, `expected 1 claimed task, got ${claimed}`);
        } finally {
            await stopScheduler(1_000);
        }

        expect(recordedRequests.length === 1, 'model called once despite missing DB anchor');
        const serialized = asText(recordedRequests[0]);
        expect(serialized.includes('8 天前讨论过 API 变更需要同步更新文档'), 'contextSnapshot preserved');
        expect(serialized.includes('超出 7 天保留期'), 'degradation note included');

        const sendPayload = telegram.callsOf('sendMessage')[0]!.payload;
        const replyParams = asRecord(sendPayload.reply_parameters);
        expect(replyParams?.message_id === 888882, 'still passes targetMessageId');
        expect(replyParams?.allow_sending_without_reply === true, 'carries allow_sending_without_reply: true');
        expect(sendPayload.message_thread_id === 42, 'carries message_thread_id=42');

        const finished = await getScheduledTask(CHAT_A, created.ok ? created.value.task.id : 0);
        expect(finished?.status === 'completed', `expected completed, got ${finished?.status}`);
    }
);

await run(
    'interjection isolation (commandType=scheduled), deploy:check PROCESSING visibility, and AbortSignal shutdown',
    async () => {
        await clearScheduledTasks();
        recordedRequests.length = 0;
        const telegram = createFakeTelegram();

        const now = new Date('2026-12-08T03:00:00.000Z');
        const created = await createScheduledTask({
            chatId: CHAT_A,
            creatorUserId: 3001,
            delaySeconds: 60,
            mode: 'agent',
            title: '长流式定时会话',
            payloadText: '输出长总结',
            now,
        });
        expect(created.ok, 'created held agent task');

        const releaseRef: { fn: (() => void) | null } = { fn: null };
        let streamEntered = false;
        scriptedHandler = () => {
            streamEntered = true;
            return new Promise((resolve) => {
                releaseRef.fn = () => resolve({ status: 200, body: sseTextResponse('被中断前内容') });
            });
        };

        const clockMs = now.getTime() + 120_000;
        await startScheduler({
            executor: createScheduledTaskExecutor({
                api: telegram.api,
                isGroupAllowed: () => true,
            }),
            now: () => clockMs,
            perChatJitterMs: 0,
        });

        let firstMsgId = 0;
        try {
            const claimed = await quietly(() => runSchedulerTickOnce({ waitForCompletion: false }));
            expect(claimed === 1, 'claimed held agent task');
            await waitUntil('scheduled agent stream opened', () => streamEntered);

            // 1. Visible to `deploy:check` (`findProcessingResponses` = WHERE buttonState = 'processing')
            const processing = await findProcessingResponses();
            const scheduledRow = processing.find(
                (row) => row.chatId === CHAT_A && row.getMetadata().commandType === 'scheduled'
            );
            expect(scheduledRow !== undefined, 'in-flight scheduled BotResponse must be visible to deploy:check');
            expect(
                scheduledRow!.userMessageId === SYNTHETIC_SCHEDULED_USER_MESSAGE_ID,
                'synthetic userMessageId=0 prevents edited_message collisions'
            );
            firstMsgId = scheduledRow!.messageId;

            // 2. Active session has commandType === 'scheduled'
            const activeSession = findActiveSessionByBotMessageId(CHAT_A, firstMsgId);
            expect(activeSession !== null && activeSession.commandType === 'scheduled', 'activeSession commandType is scheduled');

            // 3. Direct reply to the streaming scheduled bot message MUST NOT trigger interjection
            const replyId = takeMessageId();
            const baseUpdate = messageUpdate({
                chatId: CHAT_A,
                messageId: replyId,
                userId: 3001,
                text: '等等补充一句',
            });
            const replyCtx = contextOf(
                {
                    ...baseUpdate,
                    message: {
                        ...baseUpdate.message!,
                        reply_to_message: {
                            message_id: firstMsgId,
                            date: 0,
                            chat: { id: CHAT_A, type: 'supergroup', title: '测试开发群A' },
                            from: { id: 7777, is_bot: true, first_name: 'Bot' },
                            text: '⏳ 正在思考…',
                            reply_to_message: undefined,
                        },
                    },
                },
                telegram
            );
            const targetChannel = await findTargetInterjectionChannel(replyCtx, replyId);
            expect(targetChannel === null, 'scheduled session must be strictly isolated from InterjectionChannel');

            // 4. stopScheduler aborts the in-flight agent stream via AbortSignal and drains cleanly
            const stopPromise = quietly(() => stopScheduler(1_500));
            await waitUntil('streamController aborted by stopScheduler', () =>
                activeSession!.streamController.isAborted()
            );
            releaseRef.fn?.();
            const drained = await stopPromise;
            expect(drained, 'stopScheduler must drain cleanly on abort');
        } finally {
            releaseRef.fn?.();
            await stopScheduler(1_000);
        }

        // After abort finalization, BotResponse is no longer stuck in PROCESSING and has no retry buttons
        const afterStop = await getBotResponse(CHAT_A, firstMsgId);
        expect(afterStop?.buttonState === ButtonState.NONE, `expected ButtonState.NONE after abort, got ${afterStop?.buttonState}`);
    }
);

await run(
    'agent error finalizes cleanly with ButtonState.NONE and reconcileInterruptedResponses clears scheduled buttons',
    async () => {
        await clearScheduledTasks();
        recordedRequests.length = 0;
        const telegram = createFakeTelegram();

        // Seed an unrelated real user BotResponse to verify zero collision
        const realUserMsgId = takeMessageId();
        const realBotMsgId = takeMessageId();
        await createBotResponse(CHAT_A, realBotMsgId, realUserMsgId, {
            model: 'deepseek-chat',
            hasImage: false,
            commandType: 'chat',
        });

        const now = new Date('2026-12-08T04:00:00.000Z');
        const created = await createScheduledTask({
            chatId: CHAT_A,
            creatorUserId: 3001,
            delaySeconds: 60,
            mode: 'agent',
            title: '模型报错测试',
            payloadText: '触发一次上游 500 错误',
            now,
        });
        expect(created.ok, 'created failing agent task');

        scriptedHandler = () => ({
            status: 500,
            body: JSON.stringify({ error: { message: 'upstream boom' } }),
        });

        await startScheduler({
            executor: createScheduledTaskExecutor({
                api: telegram.api,
                isGroupAllowed: () => true,
            }),
            now: () => now.getTime() + 120_000,
            perChatJitterMs: 0,
        });

        try {
            await quietly(() => runSchedulerTickOnce());
        } finally {
            await stopScheduler(1_000);
        }

        const taskAfter = await getScheduledTask(CHAT_A, created.ok ? created.value.task.id : 0);
        expect(taskAfter?.sentMessageId !== null, 'sentMessageId recorded so crash never duplicates');
        const erroredResponse = await getBotResponse(CHAT_A, taskAfter!.sentMessageId!);
        expect(
            erroredResponse?.buttonState === ButtonState.NONE,
            `errored scheduled response must not leave RETRY_ONLY button, got ${erroredResponse?.buttonState}`
        );

        // Unrelated user BotResponse stayed untouched
        const realResponse = await getBotResponse(CHAT_A, realBotMsgId);
        expect(realResponse?.userMessageId === realUserMsgId, 'real user BotResponse untouched');
        await BotResponse.destroy({ where: { chatId: CHAT_A, messageId: realBotMsgId } });

        // Crashed scheduled PROCESSING row reconciles to ButtonState.NONE (not RETRY_ONLY)
        const crashedMsgId = takeMessageId();
        const crashed = await createBotResponse(CHAT_A, crashedMsgId, SYNTHETIC_SCHEDULED_USER_MESSAGE_ID, {
            model: 'deepseek-chat',
            hasImage: false,
            commandType: 'scheduled',
        });
        crashed.buttonState = ButtonState.PROCESSING;
        await crashed.save();

        telegram.reset();
        const reconciled = await quietly(() => reconcileInterruptedResponses(telegram.api));
        expect(reconciled >= 1, 'reconciled crashed scheduled response');
        const afterReconcile = await getBotResponse(CHAT_A, crashedMsgId);
        expect(
            afterReconcile?.buttonState === ButtonState.NONE,
            `crashed scheduled response must reconcile to NONE, got ${afterReconcile?.buttonState}`
        );
        const markupCall = telegram
            .callsOf('editMessageReplyMarkup')
            .find((call) => call.payload.message_id === crashedMsgId);
        const replyMarkup = asRecord(markupCall?.payload.reply_markup);
        expect(
            Array.isArray(replyMarkup?.inline_keyboard) && replyMarkup.inline_keyboard.length === 0,
            'reconcile must clear inline keyboard on crashed scheduled response'
        );
    }
);

await run(
    'MAX_CONCURRENT_AGENT=2 cap without blocking static tasks, 120s budget, and /tasks + Panel mode views',
    async () => {
        await clearScheduledTasks();
        expect(MAX_CONCURRENT_AGENT === 2, `expected MAX_CONCURRENT_AGENT=2, got ${MAX_CONCURRENT_AGENT}`);
        expect(SCHEDULED_AGENT_TOOL_DEADLINE_MS === 120_000, 'tightened 120s tool deadline');
        expect(SCHEDULED_AGENT_TOOL_WALL_MS === 300_000, 'tightened 300s wall cap');

        const now = new Date('2026-12-08T05:00:00.000Z');
        const t1 = await createScheduledTask({
            chatId: CHAT_A,
            creatorUserId: 3001,
            delaySeconds: 60,
            mode: 'agent',
            title: 'Agent-1',
            payloadText: 'p1',
            now,
        });
        const t2 = await createScheduledTask({
            chatId: CHAT_B,
            creatorUserId: 3001,
            delaySeconds: 60,
            mode: 'agent',
            title: 'Agent-2',
            payloadText: 'p2',
            now,
        });
        const t3 = await createScheduledTask({
            chatId: CHAT_C,
            creatorUserId: 3001,
            delaySeconds: 60,
            mode: 'agent',
            title: 'Agent-3',
            payloadText: 'p3',
            now,
        });
        // Put static task in CHAT_C (different chat from held Agent-1/CHAT_A & Agent-2/CHAT_B)
        // so per-chat serialization doesn't serialize it behind Agent-1.
        const tStatic = await createScheduledTask({
            chatId: CHAT_C,
            creatorUserId: 3001,
            delaySeconds: 60,
            mode: 'static',
            title: 'Static-1',
            payloadText: 'static reminder',
            now,
        });
        expect(t1.ok && t2.ok && t3.ok && tStatic.ok, 'created 3 agent + 1 static tasks');

        // Verify /tasks rendering and Panel view expose mode clearly
        if (t1.ok && tStatic.ok) {
            const listMsg = renderTasksListMessage([t1.value.task, tStatic.value.task], now.getTime());
            expect(listMsg.text.includes('[AI会话 · 一次]'), `/tasks missing AI会话 badge: ${listMsg.text}`);
            expect(listMsg.text.includes('[直发 · 一次]'), `/tasks missing 直发 badge: ${listMsg.text}`);

            const agentView = toScheduledTaskView(t1.value.task, true);
            const staticView = toScheduledTaskView(tStatic.value.task, true);
            expect(agentView.mode === 'agent' && staticView.mode === 'static', 'Panel view exposes mode');
        }

        // Concurrency test with controlled gates
        const activeAgentIds = new Set<number>();
        let peakAgents = 0;
        let staticDoneWhileAgentsHeld = false;
        const releaseGates: Array<() => void> = [];
        let msgSeq = 7000;

        await startScheduler({
            executor: async (task): Promise<TaskExecutionResult> => {
                if (task.mode === 'static') {
                    if (activeAgentIds.size === 2) {
                        staticDoneWhileAgentsHeld = true;
                    }
                    msgSeq += 1;
                    return { kind: 'sent', sentMessageId: msgSeq };
                }
                activeAgentIds.add(task.id);
                peakAgents = Math.max(peakAgents, activeAgentIds.size);
                await new Promise<void>((resolve) => {
                    releaseGates.push(resolve);
                });
                activeAgentIds.delete(task.id);
                msgSeq += 1;
                return { kind: 'sent', sentMessageId: msgSeq };
            },
            now: () => now.getTime() + 120_000,
            perChatJitterMs: 0,
        });

        try {
            const firstClaim = await runSchedulerTickOnce({ waitForCompletion: false });
            // 2 agent slots + 1 static task = 3 claimed; Agent-3 remains pending!
            expect(firstClaim === 3, `expected 3 claimed (2 agent + 1 static), got ${firstClaim}`);
            await waitUntil('2 agent tasks entered executor', () => releaseGates.length === 2);
            expect(peakAgents === 2, `peak concurrent agent tasks must be capped at 2, got ${peakAgents}`);

            // Second tick while 2 agents are still held must claim 0 more agent tasks
            const secondClaim = await runSchedulerTickOnce({ waitForCompletion: false });
            expect(secondClaim === 0, `expected 0 claimed while agent slots full, got ${secondClaim}`);

            // Release the 2 held agents; wait for Agent-3 to be picked up and finish
            for (const release of releaseGates.splice(0)) release();
            await waitUntil('3rd agent task entered executor', () => releaseGates.length >= 1);
            for (const release of releaseGates.splice(0)) release();
            await drainInFlightScheduledTasks();

            expect(peakAgents === 2, `peak concurrent agents never exceeded 2 (got ${peakAgents})`);
            expect(staticDoneWhileAgentsHeld, 'static task ran while agent slots were full');
            if (t3.ok) {
                const thirdAfter = await getScheduledTask(CHAT_C, t3.value.task.id);
                expect(thirdAfter?.status === 'completed', `3rd agent task should finish after slot freed, got ${thirdAfter?.status}`);
            }
        } finally {
            for (const release of releaseGates.splice(0)) release();
            await stopScheduler(1_000);
        }
    }
);

await dsStub.close();
reportResults(results);
