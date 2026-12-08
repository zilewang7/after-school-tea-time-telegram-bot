/**
 * Offline cases for `/widget_status` and `/widget_probe`
 * (`src/cmd/commands/widget.ts` + `src/telegram/widget-readiness.ts`):
 * - non-owner and unconfigured `OWNER_USER_ID` stay completely silent (0 API calls)
 * - owner `/widget_status` covers cloud/local/renderer healthy, unconfigured,
 *   unavailable, and thrown-error fallback
 * - owner `/widget_probe` covers explicit `<chat_id>`, omitted fallback to
 *   `ctx.chat.id`, invalid arg (`abc` -> `NaN`) usage hint, and probe
 *   success / failure / thrown-error fallback
 *
 * Run: npx tsx scripts/offline/widget-commands.mts
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, reportResults, runCase, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, messageUpdate, type FakeTelegram } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';

const cloudStub = await startStubServer();
const localStub = await startStubServer();
const rendererStub = await startStubServer();

// Set env before importing src modules: getToolConfig and defaultWidgetRenderClient cache on first call.
process.env.WIDGET_API_ROOT = cloudStub.url;
process.env.WIDGET_RENDER_URL = rendererStub.url;
process.env.WIDGET_ALLOW_HTML = '1';
process.env.WIDGET_GROUP_FALLBACK = '1';
process.env.SHARE_ENABLED = '1';
process.env.TOOL_CHAT_IDS = '-100111,42,-100222';
process.env.OWNER_USER_ID = '90001';
delete process.env.BOT_PROXY;
delete process.env.BOT_TOKEN;
delete process.env.TG_LOCAL_API_ROOT;

const { registerWidgetCommands } = await import('../../src/cmd/commands/widget.js');
const { createWidgetRenderClient } = await import('../../src/widget-image/render-client.js');

const OWNER_ID = 90_001;
const STRANGER_ID = 90_002;
const CURRENT_CHAT_ID = -1009700002001;
const TARGET_CHAT_ID = -1009700002999;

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

const readRequestJson = (request: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            try {
                const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                resolve(
                    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
                        ? Object.fromEntries(Object.entries(parsed))
                        : {}
                );
            } catch {
                resolve({});
            }
        });
    });

const respondJson = (response: ServerResponse, status: number, payload: unknown): void => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
};

const lastSentText = (telegram: FakeTelegram): string => {
    const text = telegram.callsOf('sendMessage').at(-1)?.payload.text;
    return typeof text === 'string' ? text : '';
};

const sendCommand = async (
    bot: ReturnType<typeof createFakeBot>['bot'],
    userId: number,
    text: string,
    chatId = CURRENT_CHAT_ID
): Promise<void> => {
    await bot.handleUpdate(
        messageUpdate({
            chatId,
            messageId: takeMessageId(),
            userId,
            text,
        })
    );
};

const results: CaseResult[] = [];

results.push(
    await runCase('non-owner and unconfigured OWNER_USER_ID stay completely silent (0 API calls)', async () => {
        const { bot, telegram } = createFakeBot();
        registerWidgetCommands(bot);

        // Configured OWNER_USER_ID, non-owner caller
        await withEnv({ OWNER_USER_ID: String(OWNER_ID) }, async () => {
            await sendCommand(bot, STRANGER_ID, '/widget_status');
            await sendCommand(bot, STRANGER_ID, '/widget_probe');
            await sendCommand(bot, STRANGER_ID, `/widget_probe ${TARGET_CHAT_ID}`);
            expect(telegram.calls.length === 0, `non-owner triggers 0 Telegram calls (got ${telegram.calls.length})`);
        });

        // Unconfigured OWNER_USER_ID (empty or non-numeric)
        for (const rawOwner of [undefined, '', 'not-a-number']) {
            telegram.reset();
            await withEnv({ OWNER_USER_ID: rawOwner }, async () => {
                await sendCommand(bot, OWNER_ID, '/widget_status');
                await sendCommand(bot, OWNER_ID, '/widget_probe');
                expect(
                    telegram.calls.length === 0,
                    `OWNER_USER_ID=${JSON.stringify(rawOwner)} triggers 0 Telegram calls`
                );
            });
        }
    })
);

// Run this before any successful widget probe caches getWidgetApi() while BOT_TOKEN is unset.
results.push(
    await runCase('owner /widget_probe catches thrown error when BOT_TOKEN is missing', async () => {
        const { bot, telegram } = createFakeBot();
        registerWidgetCommands(bot);

        const originalError = console.error;
        console.error = () => {};
        try {
            await withEnv({ OWNER_USER_ID: String(OWNER_ID), BOT_TOKEN: undefined }, async () => {
                await sendCommand(bot, OWNER_ID, `/widget_probe ${TARGET_CHAT_ID}`);
                const text = lastSentText(telegram);
                expect(
                    text === 'widget 探测失败，见日志。',
                    `thrown probe error replies with fallback message (got ${JSON.stringify(text)})`
                );
            });
        } finally {
            console.error = originalError;
        }
    })
);

results.push(
    await runCase('owner /widget_status reports cloud, local and renderer healthy / unconfigured / unavailable states', async () => {
        const { bot, telegram } = createFakeBot();
        registerWidgetCommands(bot);

        // 1) cloud available (400 chat not found), local unconfigured, renderer healthy
        cloudStub.handle((_request, response) => {
            respondJson(response, 400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        });
        rendererStub.handle((_request, response) => {
            respondJson(response, 200, { ok: true, chromium: '130.0.1', uptimeMs: 42_000 });
        });

        await withEnv(
            {
                OWNER_USER_ID: String(OWNER_ID),
                BOT_TOKEN: '0:offline-widget-token',
                TG_LOCAL_API_ROOT: undefined,
            },
            async () => {
                await sendCommand(bot, OWNER_ID, '/widget_status');
                const statusCall = telegram.callsOf('sendMessage').at(-1);
                const text = lastSentText(telegram);
                expect(statusCall?.payload.parse_mode === undefined, '/widget_status uses entities, not parse_mode');
                expect(
                    Array.isArray(statusCall?.payload.entities) &&
                        statusCall.payload.entities.some(
                            (entity) =>
                                typeof entity === 'object' &&
                                entity !== null &&
                                'type' in entity &&
                                entity.type === 'pre'
                        ),
                    '/widget_status renders diagnostic output as a pre block'
                );
                expect(text.includes(`WIDGET_API_ROOT=${cloudStub.url}`), 'reports WIDGET_API_ROOT');
                expect(text.includes('TOOL_CHAT_IDS=-100111,42,-100222'), 'reports TOOL_CHAT_IDS');
                expect(text.includes('cloud methods: available (Bad Request: chat not found)'), 'cloud 400 chat not found counts as available');
                expect(text.includes('local root: unset'), 'unset local root reported');
                expect(text.includes('local methods: n/a'), 'unset local methods reported as n/a');
                expect(text.includes('group widget chats: -100222,-100111'), 'lists sorted negative group chat ids only');
                expect(text.includes('renderer=yes (chromium 130.0.1, uptime 42s)'), 'healthy renderer reported');
                expect(text.includes('groupFallback=on') && text.includes('share=on'), 'reports fallback and share flags');
            }
        );

        // 2) cloud 404 NOT available, local healthy (200), renderer 503 unavailable
        telegram.reset();
        cloudStub.handle((_request, response) => {
            respondJson(response, 404, { ok: false, error_code: 404, description: 'Not Found' });
        });
        localStub.handle((_request, response) => {
            respondJson(response, 400, { ok: false, error_code: 400, description: 'Bad Request: parameter html is required' });
        });
        rendererStub.handle((_request, response) => {
            respondJson(response, 503, { ok: false, error: 'chromium exited', chromium: '130.0.1' });
        });

        await withEnv(
            {
                OWNER_USER_ID: String(OWNER_ID),
                BOT_TOKEN: '0:offline-widget-token',
                TG_LOCAL_API_ROOT: localStub.url,
            },
            async () => {
                await sendCommand(bot, OWNER_ID, '/widget_status');
                const text = lastSentText(telegram);
                expect(text.includes('cloud methods: NOT available (method not found (404))'), 'cloud 404 reported as NOT available');
                expect(text.includes(`local root: ${localStub.url}`), 'configured local root shown');
                expect(text.includes('local methods: available'), 'local parameter error counts as available');
                expect(text.includes('renderer=no (HTTP 503'), 'renderer 503 reported as no');
            }
        );

        // 3) local unavailable (404), cloud probe fails with missing token (caught inside probeWidgetApiRoot),
        //    renderer connection refused
        telegram.reset();
        localStub.handle((_request, response) => {
            respondJson(response, 404, { ok: false, error_code: 404, description: 'Not Found' });
        });
        rendererStub.handle((_request, response) => {
            response.destroy();
        });

        await withEnv(
            {
                OWNER_USER_ID: String(OWNER_ID),
                BOT_TOKEN: undefined,
                TG_LOCAL_API_ROOT: localStub.url,
            },
            async () => {
                await sendCommand(bot, OWNER_ID, '/widget_status');
                const text = lastSentText(telegram);
                expect(
                    text.includes('cloud methods: NOT available (probe failed: BOT_TOKEN must be provided)'),
                    `probe failure surfaced cleanly (got ${JSON.stringify(text)})`
                );
                expect(text.includes('local methods: NOT available'), 'local failure reported as NOT available');
                expect(text.includes('renderer=no ('), 'renderer connection drop reported as no');
            }
        );

        // 4) unconfigured renderer client reports configured=false and missing env detail
        const unconfiguredRenderer = createWidgetRenderClient({ baseUrl: '' });
        expect(unconfiguredRenderer.isConfigured() === false, 'empty baseUrl renderer reports unconfigured');
        const unconfiguredHealth = await unconfiguredRenderer.health();
        expect(
            unconfiguredHealth.ok === false && unconfiguredHealth.detail.includes('WIDGET_RENDER_URL'),
            'unconfigured renderer health names WIDGET_RENDER_URL'
        );

        // 5) thrown error during /widget_status reply triggers fallback reply
        let failedFirstReply = false;
        const failing = createFakeBot({
            refuse: (call) => {
                if (
                    call.method === 'sendMessage' &&
                    typeof call.payload.text === 'string' &&
                    call.payload.text.startsWith('WIDGET_API_ROOT=') &&
                    !failedFirstReply
                ) {
                    failedFirstReply = true;
                    return { error_code: 500, description: 'Internal Server Error' };
                }
                return null;
            },
        });
        registerWidgetCommands(failing.bot);
        cloudStub.handle((_request, response) => {
            respondJson(response, 400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        });
        rendererStub.handle((_request, response) => {
            respondJson(response, 200, { ok: true, chromium: '130.0.1', uptimeMs: 1000 });
        });
        const originalError = console.error;
        console.error = () => {};
        try {
            await withEnv(
                {
                    OWNER_USER_ID: String(OWNER_ID),
                    BOT_TOKEN: '0:offline-widget-token',
                    TG_LOCAL_API_ROOT: undefined,
                },
                async () => {
                    await sendCommand(failing.bot, OWNER_ID, '/widget_status');
                    expect(
                        lastSentText(failing.telegram) === '取 widget 状态失败，见日志。',
                        `status exception falls back cleanly (got ${JSON.stringify(lastSentText(failing.telegram))})`
                    );
                }
            );
        } finally {
            console.error = originalError;
        }
    })
);

results.push(
    await runCase('owner /widget_probe handles explicit chat_id, omitted fallback, invalid arg and probe outcomes', async () => {
        const { bot, telegram } = createFakeBot();
        registerWidgetCommands(bot);

        const recordedMethods: Array<{ method: string; body: Record<string, unknown> }> = [];

        // Invalid arg -> usage hint, zero Bot API widget calls
        cloudStub.handle((request, response) => {
            void readRequestJson(request).then((body) => {
                recordedMethods.push({ method: request.url ?? '', body });
                respondJson(response, 200, { ok: true, result: { message_id: 1 } });
            });
        });

        await withEnv({ OWNER_USER_ID: String(OWNER_ID), BOT_TOKEN: '0:offline-widget-token' }, async () => {
            await sendCommand(bot, OWNER_ID, '/widget_probe abc');
            const probeUsageCall = telegram.callsOf('sendMessage').at(-1);
            expect(
                lastSentText(telegram) === '用法：/widget_probe <chat_id>（省略则探当前聊天）',
                `invalid arg returns usage hint (got ${JSON.stringify(lastSentText(telegram))})`
            );
            expect(
                Array.isArray(probeUsageCall?.payload.entities) &&
                    probeUsageCall.payload.entities.some(
                        (entity) =>
                            typeof entity === 'object' &&
                            entity !== null &&
                            'type' in entity &&
                            entity.type === 'code'
                    ),
                '/widget_probe usage highlights syntax with inline code entity'
            );
            expect(recordedMethods.length === 0, 'invalid arg does not hit widget API');

            // Explicit <chat_id>: sendWidget + deleteMessage succeed
            telegram.reset();
            cloudStub.handle((request, response) => {
                void readRequestJson(request).then((body) => {
                    const method = (request.url ?? '').split('/').at(-1) ?? '';
                    recordedMethods.push({ method, body });
                    if (method === 'sendWidget') {
                        respondJson(response, 200, {
                            ok: true,
                            result: { message_id: 777, date: 0, chat: { id: TARGET_CHAT_ID, type: 'supergroup' } },
                        });
                        return;
                    }
                    respondJson(response, 200, { ok: true, result: true });
                });
            });

            await sendCommand(bot, OWNER_ID, `/widget_probe ${TARGET_CHAT_ID}`);
            expect(
                lastSentText(telegram) === 'widget probe OK: sent and deleted message 777',
                `explicit chat_id probe succeeds (got ${JSON.stringify(lastSentText(telegram))})`
            );
            expect(
                recordedMethods.length === 2 &&
                    recordedMethods[0]?.method === 'sendWidget' &&
                    recordedMethods[0]?.body.chat_id === TARGET_CHAT_ID &&
                    recordedMethods[1]?.method === 'deleteMessage' &&
                    recordedMethods[1]?.body.message_id === 777,
                'explicit chat_id sent widget and deleted message 777'
            );

            // Omitted <chat_id> falls back to ctx.chat.id; delete failure still reports OK with detail
            telegram.reset();
            recordedMethods.length = 0;
            cloudStub.handle((request, response) => {
                void readRequestJson(request).then((body) => {
                    const method = (request.url ?? '').split('/').at(-1) ?? '';
                    recordedMethods.push({ method, body });
                    if (method === 'sendWidget') {
                        respondJson(response, 200, {
                            ok: true,
                            result: { message_id: 888, date: 0, chat: { id: CURRENT_CHAT_ID, type: 'supergroup' } },
                        });
                        return;
                    }
                    respondJson(response, 400, {
                        ok: false,
                        error_code: 400,
                        description: 'Bad Request: message cannot be deleted',
                    });
                });
            });

            await sendCommand(bot, OWNER_ID, '/widget_probe');
            const omittedReply = lastSentText(telegram);
            expect(
                omittedReply.startsWith('widget probe OK: sent message 888 (delete failed:'),
                `omitted arg probes ctx.chat.id and reports delete failure (got ${JSON.stringify(omittedReply)})`
            );
            expect(
                recordedMethods[0]?.body.chat_id === CURRENT_CHAT_ID,
                'omitted arg fell back to ctx.chat.id'
            );

            // sendWidget failure (Telegram 400 error) -> FAILED response
            telegram.reset();
            cloudStub.handle((_request, response) => {
                respondJson(response, 400, {
                    ok: false,
                    error_code: 400,
                    description: 'Bad Request: widgets are not allowed in this chat',
                });
            });

            await sendCommand(bot, OWNER_ID, `/widget_probe ${TARGET_CHAT_ID}`);
            expect(
                lastSentText(telegram) === 'widget probe FAILED: Bad Request: widgets are not allowed in this chat',
                `sendWidget error reports FAILED with description (got ${JSON.stringify(lastSentText(telegram))})`
            );
        });
    })
);

await Promise.all([cloudStub.close(), localStub.close(), rendererStub.close()]);
reportResults(results);
