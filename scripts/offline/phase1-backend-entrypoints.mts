/**
 * Offline cases for Phase 1 Batch 1A backend & core entrypoints:
 * 1. Per-chat `costUsd` in `buildStats` / `GET /api/stats` (chat tokens + image
 *    generation cost, subscription 0, unpriced null, parity with single-chat view)
 * 2. Private-chat persistent `MenuButton` via `setChatMenuButton` in `cmdLoad`
 *    (prod default, unset URL skip, `TEST_INSTANCE=1` private-only allowlist,
 *    graceful error handling)
 * 3. `/start web` direct login flow (one-step 8-char code issuance, never saved
 *    to `telegram_messages`, group refusal, disabled/panel-stopped refusal, rate
 *    limit, bare `/start` welcome card preservation)
 * 4. Command receipt `startapp` deep links on `/tasks` (`ct`), `/model` (`cs`),
 *    and `/share` / `/shareone` (`cl`), plus hard redline guard verifying normal
 *    AI replies (`ButtonState.NONE`) stay at 0 inline buttons
 * 5. Widget SSR bidirectional theme handshake (`k-on-bot:widget-ready` +
 *    `k-on-bot:widget-theme` with strict `event.source` and CSS var allowlist)
 *
 * Run: npx tsx scripts/offline/phase1-backend-entrypoints.mts
 */
import vm from 'node:vm';
import type { Update, User } from 'grammy/types';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import {
    callbackUpdate,
    createFakeBot,
    groupChat,
    messageUpdate,
    quietly,
    userOf,
    type FakeTelegram,
} from './fake-telegram.mts';

process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_NAME = 'K-ON';
process.env.OWNER_USER_ID = '5151';
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.WIDGET_RENDER_URL = '';
delete process.env.TEST_INSTANCE;
delete process.env.ALLOWED_CHAT_IDS;
delete process.env.WEB_LOGIN;
delete process.env.SHARE_COMMAND;
delete process.env.SHARE_ENABLED;
delete process.env.WEBAPP_BOT_SHORT_NAME;

const db = await setupOfflineDb();
const { Message } = db;
const dbIndex = await import('../../src/db/index.js');
const registry = await import('../../src/db/queries/panel-registry.js');
const { insertReplyMetric } = await import('../../src/db/queries/reply-metrics.js');
const { buildStats } = await import('../../src/panel/stats/build-stats.js');
const { setPanelRunning } = await import('../../src/panel/panel-state.js');
const { getWebAuthRuntime, resetWebAuthRuntimeForTests } = await import('../../src/panel/auth/web-auth-runtime.js');
const { loadChatSettingsCache } = await import('../../src/services/chat-settings-service.js');
const { cmdLoad } = await import('../../src/cmd/loader.js');
const { registerStartCommand } = await import('../../src/cmd/commands/start.js');
const { registerModelCommand } = await import('../../src/cmd/commands/model.js');
const { registerShareCommand } = await import('../../src/cmd/commands/share.js');
const { renderTasksListMessage } = await import('../../src/cmd/commands/schedule.js');
const { menuLoad } = await import('../../src/cmd/menu.js');
const { autoSave } = await import('../../src/ingest/auto-save.js');
const { decodeStartParam } = await import('../../src/shared/contracts/start-param.js');
const { buildResponseButtons } = await import('../../src/telegram/response-buttons.js');
const { widgetDocument, isCompleteHtmlDocument } = await import('../../src/widget-image/widget-page.js');

type ReplyMetricInput = import('../../src/db/queries/reply-metrics.js').ReplyMetricInput;
type ScheduledTask = import('../../src/services/scheduler-service.js').ScheduledTask;

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    body: () => Promise<void>
): Promise<void> => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await body();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const fieldsOf = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

interface ButtonSnapshot {
    readonly text: string;
    readonly url?: string;
    readonly callbackData?: string;
}

const buttonsOfMarkup = (markup: unknown): ButtonSnapshot[][] => {
    const rows = fieldsOf(markup).inline_keyboard;
    if (!Array.isArray(rows)) return [];
    return rows.map((row) =>
        (Array.isArray(row) ? row : []).map((button) => {
            const fields = fieldsOf(button);
            return {
                text: typeof fields.text === 'string' ? fields.text : '',
                ...(typeof fields.url === 'string' ? { url: fields.url } : {}),
                ...(typeof fields.callback_data === 'string' ? { callbackData: fields.callback_data } : {}),
            };
        })
    );
};

const startParamOfUrl = (url: string | undefined): string | null => {
    if (url === undefined) return null;
    try {
        return new URL(url).searchParams.get('startapp');
    } catch {
        return null;
    }
};

let updateSeq = 900;
const privateCommandUpdate = (userId: number, text: string, commandLength: number): Update => ({
    update_id: (updateSeq += 1),
    message: {
        message_id: takeMessageId(),
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private', first_name: `user-${userId}` },
        from: userOf(userId),
        text,
        entities: [{ type: 'bot_command', offset: 0, length: commandLength }],
    },
});

const groupCommandUpdate = (chatId: number, userId: number, text: string, commandLength: number): Update => ({
    update_id: (updateSeq += 1),
    message: {
        message_id: takeMessageId(),
        date: Math.floor(Date.now() / 1000),
        chat: groupChat(chatId),
        from: userOf(userId),
        text,
        entities: [{ type: 'bot_command', offset: 0, length: commandLength }],
    },
});

const lastSentText = (telegram: FakeTelegram): string => {
    const text = telegram.callsOf('sendMessage').at(-1)?.payload.text;
    return typeof text === 'string' ? text : '';
};

const extractInlineScript = (html: string): string | null => {
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    return match?.[1] ?? null;
};

const results: CaseResult[] = [];

// ---- 1. Per-chat costUsd in buildStats ----

results.push(
    await runCase('buildStats populates per-chat costUsd across priced, image, subscription and unpriced chats', async () => {
        const now = new Date('2026-12-08T12:00:00Z');
        const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
        const CHAT_PRICED = -1009810000001;
        const CHAT_SUB = -1009810000002;
        const CHAT_UNPRICED = -1009810000003;

        await registry.upsertChatNow({ id: CHAT_PRICED, type: 'supergroup', title: 'Priced Group' });
        await registry.upsertChatNow({ id: CHAT_SUB, type: 'supergroup', title: 'Sub Group' });
        await registry.upsertChatNow({ id: CHAT_UNPRICED, type: 'supergroup', title: 'Unpriced Group' });

        let msgId = 81_000;
        const baseMetric = (overrides: Partial<ReplyMetricInput>): ReplyMetricInput => {
            msgId += 2;
            return {
                chatId: CHAT_PRICED,
                userMessageId: msgId - 1,
                firstMessageId: msgId,
                versionId: 1,
                triggerUserId: 6001,
                model: 'gemini-4-argon',
                platform: 'gemini',
                route: null,
                commandType: 'chat',
                isRetry: false,
                startedAt: oneHourAgo,
                requestStartedAt: new Date(oneHourAgo.getTime() + 100),
                firstChunkAt: new Date(oneHourAgo.getTime() + 400),
                finishedAt: new Date(oneHourAgo.getTime() + 900),
                outcome: 'ok',
                errorKind: null,
                errorSummary: null,
                rounds: 1,
                toolCalls: 0,
                toolFailures: 0,
                toolUsage: [],
                promptTokens: 100_000,
                cachedTokens: 0,
                cacheWriteTokens: null,
                outputTokens: 10_000,
                thoughtsTokens: null,
                imageOutputTokens: null,
                contextMessages: 2,
                contextImages: 0,
                textChars: 200,
                thinkingChars: 0,
                hasImage: false,
                imageCount: 0,
                hasSticker: false,
                hasFile: false,
                roundRetries: null,
                tierRequested: null,
                priorityRounds: null,
                priorityPromptTokens: null,
                priorityCachedTokens: null,
                priorityOutputTokens: null,
                resumedRounds: null,
                checkpointRounds: null,
                ...overrides,
            };
        };

        // Priced chat: chat tokens + in-reply image generation
        await insertReplyMetric(
            baseMetric({
                chatId: CHAT_PRICED,
                imageGenerationUsage: [
                    {
                        model: 'gemini-nano-banana-2.1',
                        generations: 1,
                        generationsWithUsage: 1,
                        promptTokens: 100,
                        cachedTokens: 0,
                        cacheWriteTokens: 0,
                        outputTokens: 2000,
                        thoughtsTokens: 0,
                        imageOutputTokens: 2000,
                    },
                ],
            })
        );
        // Subscription route chat: costUsd must be 0 (not null)
        await insertReplyMetric(
            baseMetric({
                chatId: CHAT_SUB,
                route: 'opencode-go',
                promptTokens: 50_000,
                outputTokens: 5_000,
            })
        );
        // Unpriced model chat: costUsd must be null (never fake 0)
        await insertReplyMetric(
            baseMetric({
                chatId: CHAT_UNPRICED,
                model: 'unknown-unpriced-offline-model',
                promptTokens: 50_000,
                outputTokens: 5_000,
            })
        );

        const allStats = await buildStats({ chatId: null, range: '24h', now });
        const singlePriced = await buildStats({ chatId: CHAT_PRICED, range: '24h', now });
        const singleSub = await buildStats({ chatId: CHAT_SUB, range: '24h', now });
        const singleUnpriced = await buildStats({ chatId: CHAT_UNPRICED, range: '24h', now });

        expect(allStats.chats !== null, 'all-chats stats returns per-chat rows');
        expect(singlePriced.chats === null, 'single-chat stats keeps chats=null');

        const byId = new Map((allStats.chats ?? []).map((row) => [row.chatId, row]));
        const pricedRow = byId.get(CHAT_PRICED);
        const subRow = byId.get(CHAT_SUB);
        const unpricedRow = byId.get(CHAT_UNPRICED);

        expect(
            pricedRow !== undefined && pricedRow.costUsd !== null && pricedRow.costUsd > 0,
            `priced chat has positive costUsd (got ${JSON.stringify(pricedRow)})`
        );
        expect(
            pricedRow?.costUsd === singlePriced.cost.costUsd,
            `priced chat row costUsd (${pricedRow?.costUsd}) matches single-chat total (${singlePriced.cost.costUsd})`
        );
        expect(
            subRow?.costUsd === 0 && singleSub.cost.costUsd === 0,
            `subscription chat has costUsd=0 (got row=${subRow?.costUsd}, single=${singleSub.cost.costUsd})`
        );
        expect(
            unpricedRow?.costUsd === null && singleUnpriced.cost.costUsd === null,
            `unpriced chat has costUsd=null (got row=${unpricedRow?.costUsd}, single=${singleUnpriced.cost.costUsd})`
        );
        expect(
            pricedRow?.costUsd === allStats.cost.costUsd,
            `sum of priced chats matches overall costUsd (${pricedRow?.costUsd} vs ${allStats.cost.costUsd})`
        );
    })
);

// ---- 2. Private chat persistent MenuButton ----

results.push(
    await runCase('cmdLoad registers default web_app MenuButton when WEBAPP_PUBLIC_URL is set and skips when empty', async () => {
        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: 'https://miniapp.test/',
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);

                const calls = telegram.callsOf('setChatMenuButton');
                expect(calls.length === 1, `setChatMenuButton called once in prod (got ${calls.length})`);
                expect(calls[0]?.payload.chat_id === undefined, 'prod registers global default without chat_id');
                expect(
                    JSON.stringify(calls[0]?.payload.menu_button) ===
                        JSON.stringify({
                            type: 'web_app',
                            text: '控制面板',
                            web_app: { url: 'https://miniapp.test' },
                        }),
                    `menu_button payload matches spec (got ${JSON.stringify(calls[0]?.payload.menu_button)})`
                );
            }
        );

        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: '',
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);
                expect(
                    telegram.callsOf('setChatMenuButton').length === 0,
                    'unset WEBAPP_PUBLIC_URL skips setChatMenuButton'
                );
            }
        );
    })
);

results.push(
    await runCase('cmdLoad restricts MenuButton to positive allowed private chats on TEST_INSTANCE and survives API errors', async () => {
        await withEnv(
            {
                TEST_INSTANCE: '1',
                ALLOWED_CHAT_IDS: '-100111,2001,-100222,2002',
                WEBAPP_PUBLIC_URL: 'https://miniapp.test',
            },
            async () => {
                const { bot, telegram } = createFakeBot({
                    refuse: (call) =>
                        call.method === 'setChatMenuButton' && call.payload.chat_id === 2001
                            ? { error_code: 400, description: 'Bad Request: chat not found' }
                            : null,
                });
                await quietly(() => cmdLoad(bot));

                const calls = telegram.callsOf('setChatMenuButton');
                expect(calls.length === 2, `only positive private chats receive setChatMenuButton (got ${calls.length})`);
                expect(
                    JSON.stringify(calls.map((call) => call.payload.chat_id)) === JSON.stringify([2001, 2002]),
                    `group ids skipped and error on first chat did not block second (got ${JSON.stringify(calls.map((c) => c.payload.chat_id))})`
                );
            }
        );

        await withEnv(
            {
                TEST_INSTANCE: '1',
                ALLOWED_CHAT_IDS: '-100111,-100222',
                WEBAPP_PUBLIC_URL: 'https://miniapp.test',
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);
                expect(
                    telegram.callsOf('setChatMenuButton').length === 0,
                    'TEST_INSTANCE=1 with only group chats never calls setChatMenuButton'
                );
            }
        );

        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: 'https://miniapp.test',
            },
            async () => {
                const { bot, telegram } = createFakeBot({
                    refuse: (call) =>
                        call.method === 'setChatMenuButton'
                            ? { error_code: 500, description: 'Internal Server Error' }
                            : null,
                });
                await quietly(() => cmdLoad(bot));
                expect(
                    telegram.callsOf('setChatMenuButton').length === 1,
                    'prod API failure is logged and swallowed without crashing cmdLoad'
                );
            }
        );
    })
);

// ---- 3. /start web direct login flow ----

results.push(
    await runCase('/start web issues one-time login code in private chat without persisting to telegram_messages', async () => {
        resetWebAuthRuntimeForTests();
        setPanelRunning(true);
        const USER_ID = 93_001;
        const { bot, telegram } = createFakeBot();
        autoSave(bot);
        registerStartCommand(bot);

        try {
            await withEnv({ WEB_LOGIN: undefined, WEBAPP_PUBLIC_URL: 'https://miniapp.test' }, async () => {
                await quietly(() => bot.handleUpdate(privateCommandUpdate(USER_ID, '/start web', 6)));
                const sendCall = telegram.callsOf('sendMessage').at(-1);
                const text = lastSentText(telegram);
                expect(text.includes('网页版登录码：'), `private /start web issues login code (got ${JSON.stringify(text)})`);
                expect(sendCall?.payload.parse_mode === undefined, 'uses entities instead of parse_mode');

                const codeMatch = /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(text);
                expect(codeMatch !== null, `reply contains 8-char grouped login code (got ${JSON.stringify(text)})`);
                const rawCode = (codeMatch?.[1] ?? '').replace('-', '');
                const redeemedUserId = getWebAuthRuntime().codes.redeem(rawCode);
                expect(
                    redeemedUserId === USER_ID,
                    `issued code redeems cleanly for user ${USER_ID} (got ${redeemedUserId})`
                );

                // Security invariant: the bot reply containing the login code must NEVER enter telegram_messages
                const storedRows = await Message.findAll({ where: { chatId: USER_ID } });
                const hasCodeInDb = storedRows.some((row) => (row.text ?? '').includes(codeMatch?.[1] ?? 'NOMATCH'));
                expect(!hasCodeInDb, 'issued login code message is never stored in telegram_messages');

                // Cooldown rate limit applies identically to /start web
                telegram.reset();
                await quietly(() => bot.handleUpdate(privateCommandUpdate(USER_ID, '/start web', 6)));
                expect(
                    lastSentText(telegram).includes('获取太频繁了'),
                    `immediate second /start web hits cooldown (got ${JSON.stringify(lastSentText(telegram))})`
                );
            });

            // Bare /start still sends welcome card
            telegram.reset();
            await quietly(() => bot.handleUpdate(privateCommandUpdate(USER_ID, '/start', 6)));
            expect(
                lastSentText(telegram).includes('你好！我是群聊 AI 助手'),
                'bare /start preserves welcome card'
            );

            // Group /start web refuses and does not issue code
            telegram.reset();
            await quietly(() => bot.handleUpdate(groupCommandUpdate(-1009810000099, USER_ID, '/start web', 6)));
            expect(
                lastSentText(telegram).includes('私聊里获取'),
                `group /start web refuses with private-chat hint (got ${JSON.stringify(lastSentText(telegram))})`
            );

            // Disabled WEB_LOGIN refuses
            telegram.reset();
            await withEnv({ WEB_LOGIN: '0' }, async () => {
                await quietly(() => bot.handleUpdate(privateCommandUpdate(USER_ID, '/start web', 6)));
                expect(
                    lastSentText(telegram) === '网页版登录未启用',
                    `WEB_LOGIN=0 refuses /start web (got ${JSON.stringify(lastSentText(telegram))})`
                );
            });
        } finally {
            setPanelRunning(false);
            resetWebAuthRuntimeForTests();
        }
    })
);

// ---- 4. Command receipt startapp deep links & normal AI reply 0-button guard ----

results.push(
    await runCase('/tasks, /model, and /share attach chatSub startapp buttons while normal AI replies keep 0 buttons', async () => {
        await loadChatSettingsCache();
        const CHAT_ID = -1009810000501;
        const USER_ID = 93_501;

        setPanelRunning(true);
        try {
            // 4a. /tasks (empty and populated) -> ct<chatId>
            const sampleTask: ScheduledTask = {
                id: 7,
                chatId: CHAT_ID,
                creatorUserId: USER_ID,
                sourceMessageId: null,
                sourceRootId: null,
                targetMessageId: null,
                targetThreadId: null,
                targetUserIds: [],
                targetFallbackNames: {},
                scheduleKind: 'once',
                nextRunAt: new Date(Date.now() + 3_600_000),
                intervalSeconds: null,
                cronExpr: null,
                timezone: 'Asia/Shanghai',
                maxRuns: 1,
                runCount: 0,
                expiresAt: null,
                mode: 'static',
                title: '喝水提醒',
                payloadText: '记得喝水',
                contextSnapshot: null,
                status: 'pending',
                dedupeKey: null,
                misfirePolicy: 'skip',
                misfireGraceMs: 600_000,
                retryCount: 0,
                maxRetries: 2,
                lastError: null,
                lockedAt: null,
                lastRunAt: null,
                sentMessageId: null,
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            const emptyTasksView = renderTasksListMessage([], Date.now(), CHAT_ID);
            const emptyButtons = buttonsOfMarkup(emptyTasksView.keyboard).flat();
            const emptyTarget = decodeStartParam(startParamOfUrl(emptyButtons[0]?.url));
            expect(
                emptyButtons.length === 1 &&
                    emptyTarget?.kind === 'chatSub' &&
                    emptyTarget.chatId === CHAT_ID &&
                    emptyTarget.page === 'tasks',
                `/tasks empty receipt links to chatSub:tasks (got ${JSON.stringify(emptyButtons)})`
            );

            const activeTasksView = renderTasksListMessage([sampleTask], Date.now(), CHAT_ID);
            const activeRows = buttonsOfMarkup(activeTasksView.keyboard);
            const panelRowButton = activeRows.at(-1)?.[0];
            const activeTarget = decodeStartParam(startParamOfUrl(panelRowButton?.url));
            expect(
                activeRows.length === 2 &&
                    activeTarget?.kind === 'chatSub' &&
                    activeTarget.chatId === CHAT_ID &&
                    activeTarget.page === 'tasks',
                `/tasks list appends chatSub:tasks button row (got ${JSON.stringify(activeRows)})`
            );

            // 4b. /model -> cs<chatId>
            const { bot: modelBot, telegram: modelTelegram } = createFakeBot();
            registerModelCommand(modelBot);
            menuLoad(modelBot);
            await quietly(() => modelBot.handleUpdate(messageUpdate({ chatId: CHAT_ID, messageId: takeMessageId(), userId: USER_ID, text: '/model' })));
            const modelRows = buttonsOfMarkup(modelTelegram.callsOf('sendMessage').at(-1)?.payload.reply_markup);
            const modelPanelBtn = modelRows[1]?.[0];
            const modelTarget = decodeStartParam(startParamOfUrl(modelPanelBtn?.url));
            expect(
                modelRows.length === 2 &&
                    modelTarget?.kind === 'chatSub' &&
                    modelTarget.chatId === CHAT_ID &&
                    modelTarget.page === 'settings',
                `/model receipt appends chatSub:settings button row (got ${JSON.stringify(modelRows)})`
            );

            // Clicking collapse keeps the settings button row
            modelTelegram.reset();
            await quietly(() =>
                modelBot.handleUpdate(callbackUpdate({ chatId: CHAT_ID, messageId: takeMessageId(), userId: USER_ID, data: 'mdl:collapse' }))
            );
            const collapsedRows = buttonsOfMarkup(
                modelTelegram.callsOf('editMessageReplyMarkup').at(-1)?.payload.reply_markup
            );
            expect(
                decodeStartParam(startParamOfUrl(collapsedRows[1]?.[0]?.url))?.kind === 'chatSub',
                'collapsing model menu preserves chatSub:settings button'
            );

            // 4c. /share -> cl<chatId>
            const { bot: shareBot, telegram: shareTelegram } = createFakeBot();
            registerShareCommand(shareBot);
            const rootId = takeMessageId();
            const replyId = takeMessageId();
            await db.saveMessage({
                chatId: CHAT_ID,
                messageId: rootId,
                userId: USER_ID,
                date: new Date(),
                userName: 'alice',
                message: '需要分享的会话问题',
            });
            await db.saveMessage({
                chatId: CHAT_ID,
                messageId: replyId,
                userId: 7777,
                date: new Date(),
                userName: 'K-ON',
                message: 'bot 回复正文',
                replyToId: rootId,
            });
            const botReply = await dbIndex.createBotResponse(CHAT_ID, replyId, rootId, {
                model: 'offline-model',
                hasImage: false,
            });
            botReply.setVersions([
                {
                    versionId: 1,
                    createdAt: new Date().toISOString(),
                    messageIds: [replyId],
                    currentMessageId: replyId,
                    text: 'bot 回复正文',
                    wasStoppedByUser: false,
                },
            ]);
            botReply.currentVersionIndex = 0;
            await botReply.save();

            const botUser: User = { id: 7777, is_bot: true, first_name: 'K-ON', username: 'AfterSchoolTeatimeBot' };
            const shareUpdate: Update = {
                update_id: (updateSeq += 1),
                message: {
                    message_id: takeMessageId(),
                    date: Math.floor(Date.now() / 1000),
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: '/share',
                    entities: [{ type: 'bot_command', offset: 0, length: 6 }],
                    reply_to_message: {
                        message_id: replyId,
                        date: Math.floor(Date.now() / 1000),
                        chat: groupChat(CHAT_ID),
                        from: botUser,
                        text: 'bot 回复正文',
                        reply_to_message: undefined,
                    },
                },
            };
            await quietly(() => shareBot.handleUpdate(shareUpdate));
            const shareRows = buttonsOfMarkup(shareTelegram.callsOf('sendMessage').at(-1)?.payload.reply_markup);
            const shareTarget = decodeStartParam(startParamOfUrl(shareRows[0]?.[0]?.url));
            expect(
                shareRows.length === 1 &&
                    shareTarget?.kind === 'chatSub' &&
                    shareTarget.chatId === CHAT_ID &&
                    shareTarget.page === 'shares',
                `/share receipt attaches chatSub:shares button (got ${JSON.stringify(shareRows)})`
            );

            // 4d. Failure path: panel stopped omits buttons cleanly
            setPanelRunning(false);
            const offlineEmptyTasks = renderTasksListMessage([], Date.now(), CHAT_ID);
            expect(offlineEmptyTasks.keyboard === undefined, 'stopped panel omits /tasks panel button');

            modelTelegram.reset();
            await quietly(() => modelBot.handleUpdate(messageUpdate({ chatId: CHAT_ID, messageId: takeMessageId(), userId: USER_ID, text: '/model' })));
            const offlineModelRows = buttonsOfMarkup(modelTelegram.callsOf('sendMessage').at(-1)?.payload.reply_markup);
            expect(offlineModelRows.length === 1, 'stopped panel keeps 1-row /model keyboard');

            // 4e. HARD REDLINE: normal group AI reply stays at 0 inline buttons even with panel active
            setPanelRunning(true);
            expect(
                buildResponseButtons(dbIndex.ButtonState.NONE) === undefined &&
                    buildResponseButtons(dbIndex.ButtonState.NONE, 0, 1, { resumable: false }) === undefined,
                'normal AI replies (ButtonState.NONE) keep 0 inline buttons'
            );
        } finally {
            setPanelRunning(false);
        }
    })
);

// ---- 5. Widget SSR bidirectional theme handshake ----

results.push(
    await runCase('widgetDocument injects bidirectional theme handshake and validates postMessage safely', async () => {
        const staticHtml = widgetDocument('<div class="card">hello</div>', { theme: 'light' });
        expect(!staticHtml.includes('k-on-bot:widget-ready'), 'sidecar render omits ready handshake');
        expect(!staticHtml.includes('k-on-bot:widget-theme'), 'sidecar render omits theme listener');

        const completeHtml = '<!doctype html><html><body>full</body></html>';
        expect(isCompleteHtmlDocument(completeHtml) && widgetDocument(completeHtml, { reportHeight: true }) === completeHtml, 'complete document left untouched');

        const iframeHtml = widgetDocument('<div class="card">hello</div>', { theme: 'light', reportHeight: true });
        expect(iframeHtml.includes('k-on-bot:widget-ready'), 'iframe document includes widget-ready');
        expect(iframeHtml.includes('k-on-bot:widget-theme'), 'iframe document includes widget-theme listener');
        const script = extractInlineScript(iframeHtml);
        expect(script !== null && script.length > 0, 'extracted bridge script from <head>');

        // Execute bridge script in a minimal vm iframe sandbox
        const posted: Array<{ payload: unknown; targetOrigin: string }> = [];
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const cssProps = new Map<string, string>();
        const activeTimers: ReturnType<typeof setInterval>[] = [];

        const rootStyle = {
            colorScheme: 'light',
            setProperty: (name: string, value: string) => {
                cssProps.set(name, value);
            },
        };
        const fakeParent = {
            postMessage: (payload: unknown, targetOrigin: string) => {
                posted.push({ payload, targetOrigin });
            },
        };
        const fakeWindow: Record<string, unknown> = {
            parent: fakeParent,
            addEventListener: (eventName: string, handler: (event: unknown) => void) => {
                const list = listeners.get(eventName) ?? [];
                list.push(handler);
                listeners.set(eventName, list);
            },
        };
        const fakeDocument = {
            readyState: 'complete',
            documentElement: { style: rootStyle },
            body: {
                scrollHeight: 180,
                getBoundingClientRect: () => ({ height: 180 }),
            },
            addEventListener: () => undefined,
        };

        const context = vm.createContext({
            window: fakeWindow,
            document: fakeDocument,
            setInterval: (fn: () => void, ms: number) => {
                const handle = setInterval(fn, ms);
                activeTimers.push(handle);
                return handle;
            },
            clearInterval: (handle: ReturnType<typeof setInterval>) => {
                clearInterval(handle);
            },
        });

        try {
            vm.runInContext(script ?? '', context);

            const readyMsg = posted.find(
                (entry) => fieldsOf(entry.payload).type === 'k-on-bot:widget-ready'
            );
            expect(
                readyMsg !== undefined &&
                    fieldsOf(readyMsg.payload).version === 1 &&
                    fieldsOf(readyMsg.payload).supportsThemeSync === true,
                `bridge announces widget-ready with supportsThemeSync=true (got ${JSON.stringify(posted)})`
            );

            const messageHandlers = listeners.get('message') ?? [];
            expect(messageHandlers.length === 1, 'bridge registers message listener');
            const dispatchMessage = (event: unknown): void => {
                for (const handler of messageHandlers) handler(event);
            };

            // 1. Valid dark theme switch from window.parent
            dispatchMessage({
                source: fakeParent,
                data: { type: 'k-on-bot:widget-theme', theme: 'dark' },
            });
            expect(rootStyle.colorScheme === 'dark', 'dark theme updates root colorScheme');
            expect(
                cssProps.get('--tg-theme-bg-color') === '#17212b' &&
                    cssProps.get('--tg-theme-text-color') === '#f5f5f5',
                'dark theme applies dark palette variables'
            );

            // 2. Valid light theme + mixed valid/malicious themeVars
            cssProps.clear();
            dispatchMessage({
                source: fakeParent,
                data: {
                    type: 'k-on-bot:widget-theme',
                    theme: 'light',
                    themeVars: {
                        '--tg-theme-bg-color': ' #fafafa ',
                        '--tg-theme-hint-color': 'rgba(10, 20, 30, 0.5)',
                        '--evil-var': '#123456',
                        '--tg-theme-link-color': 'red; background:url(https://evil.test)',
                        '--tg-theme-button-color': 'expression(alert(1))',
                    },
                },
            });
            expect(rootStyle.colorScheme === 'light', 'light theme updates root colorScheme');
            expect(cssProps.get('--tg-theme-bg-color') === '#fafafa', 'valid hex override applied and trimmed');
            expect(
                cssProps.get('--tg-theme-hint-color') === 'rgba(10, 20, 30, 0.5)',
                'valid rgba override applied'
            );
            expect(!cssProps.has('--evil-var'), 'non --tg-theme-* key rejected');
            expect(
                cssProps.get('--tg-theme-link-color') === '#2678b6',
                'unsafe CSS injection rejected and default palette kept'
            );
            expect(
                cssProps.get('--tg-theme-button-color') === '#3390ec',
                'unsafe expression() value rejected and default palette kept'
            );

            // 3. Untrusted source / invalid theme / wrong type are ignored
            dispatchMessage({
                source: { otherWindow: true },
                data: { type: 'k-on-bot:widget-theme', theme: 'dark' },
            });
            expect(rootStyle.colorScheme === 'light', 'non-parent event.source is ignored');

            dispatchMessage({
                source: fakeParent,
                data: { type: 'k-on-bot:widget-theme', theme: 'sepia' },
            });
            expect(rootStyle.colorScheme === 'light', 'invalid theme value is ignored');

            dispatchMessage({
                source: fakeParent,
                data: { type: 'other:event', theme: 'dark' },
            });
            expect(rootStyle.colorScheme === 'light', 'unrelated message type is ignored');
        } finally {
            for (const timer of activeTimers) clearInterval(timer);
        }

        // 4. Outside an iframe (window.parent === window), bridge is inert
        const topPosted: unknown[] = [];
        const topWindow: Record<string, unknown> = {
            postMessage: (payload: unknown) => topPosted.push(payload),
            addEventListener: () => {
                throw new Error('top-level window must not register bridge listeners');
            },
        };
        topWindow.parent = topWindow;
        vm.runInContext(script ?? '', vm.createContext({ window: topWindow, document: fakeDocument }));
        expect(topPosted.length === 0, 'bridge is inert when window.parent === window');
    })
);

reportResults(results);
