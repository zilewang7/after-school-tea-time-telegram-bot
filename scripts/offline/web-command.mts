/**
 * Offline cases for `/web` (`src/cmd/commands/web.ts`):
 * - disabled flag (`WEB_LOGIN=0`) and stopped panel (`isPanelRunning=false`) refusal
 * - group chat refusal with and without `BOT_USER_NAME` deep link
 * - missing `ctx.from` guard
 * - private chat 8-char grouped Crockford code issuance (Telegram entities,
 *   zero legacy parse_mode, with and without `miniAppUrl` / `WEBAPP_PUBLIC_URL`)
 * - a copyable `<public>/login?code=<CODE>` URL in its own monospace entity
 * - rate-limit `retryAfterSeconds` response
 * - security invariant: issued login code reply is NEVER persisted to `telegram_messages`
 *
 * Run: npx tsx scripts/offline/web-command.mts
 */
import type { Update } from 'grammy/types';
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import { createFakeBot, groupChat, userOf, type FakeTelegram } from './fake-telegram.mts';

process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
delete process.env.WEB_LOGIN;
delete process.env.WEBAPP_PUBLIC_URL;
delete process.env.WEBAPP_BOT_SHORT_NAME;

const { Message } = await setupOfflineDb();
const { registerWebCommand } = await import('../../src/cmd/commands/web.js');
const { setPanelRunning } = await import('../../src/panel/panel-state.js');
const { getWebAuthRuntime, resetWebAuthRuntimeForTests } = await import(
    '../../src/panel/auth/web-auth-runtime.js'
);
const { autoSave } = await import('../../src/ingest/auto-save.js');

const GROUP_CHAT_ID = -1009700001001;
const PRIVATE_USER_ID = 82_001;
let updateCounter = 100;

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

const webCommandEntities = [{ type: 'bot_command' as const, offset: 0, length: 4 }];

const privateWebUpdate = (input: { userId?: number; chatId?: number; text?: string } = {}): Update => {
    const chatId = input.chatId ?? input.userId ?? PRIVATE_USER_ID;
    const text = input.text ?? '/web';
    const message = {
        message_id: takeMessageId(),
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: 'private' as const, first_name: `user-${chatId}` },
        from: userOf(input.userId ?? chatId),
        text,
        entities: webCommandEntities,
    };
    if (input.userId === undefined) {
        Reflect.deleteProperty(message, 'from');
    }
    return {
        update_id: (updateCounter += 1),
        message,
    };
};

const groupWebUpdate = (userId: number): Update => ({
    update_id: (updateCounter += 1),
    message: {
        message_id: takeMessageId(),
        date: Math.floor(Date.now() / 1000),
        chat: groupChat(GROUP_CHAT_ID),
        from: userOf(userId),
        text: '/web',
        entities: webCommandEntities,
    },
});

const lastSendMessage = (telegram: FakeTelegram) => telegram.callsOf('sendMessage').at(-1);

const lastSentText = (telegram: FakeTelegram): string => {
    const text = lastSendMessage(telegram)?.payload.text;
    return typeof text === 'string' ? text : '';
};

interface EntityLike {
    type: string;
    offset: number;
    length: number;
}

const isEntityLike = (value: unknown): value is EntityLike => {
    if (typeof value !== 'object' || value === null) return false;
    return (
        typeof Reflect.get(value, 'type') === 'string' &&
        typeof Reflect.get(value, 'offset') === 'number' &&
        typeof Reflect.get(value, 'length') === 'number'
    );
};

const lastSentEntities = (telegram: FakeTelegram): EntityLike[] => {
    const raw = lastSendMessage(telegram)?.payload.entities;
    return Array.isArray(raw) ? raw.filter(isEntityLike) : [];
};

const results: CaseResult[] = [];

results.push(
    await runCase('/web refuses when webLoginEnabled is false or panel is not running', async () => {
        const { bot, telegram } = createFakeBot();
        registerWebCommand(bot);

        // Panel stopped, web login enabled
        setPanelRunning(false);
        await withEnv({ WEB_LOGIN: undefined }, async () => {
            await bot.handleUpdate(privateWebUpdate({ userId: PRIVATE_USER_ID }));
            expect(
                lastSentText(telegram) === '网页版登录未启用',
                `panel stopped refuses (got ${JSON.stringify(lastSentText(telegram))})`
            );
        });

        // Panel running, WEB_LOGIN=0
        setPanelRunning(true);
        telegram.reset();
        await withEnv({ WEB_LOGIN: '0' }, async () => {
            await bot.handleUpdate(privateWebUpdate({ userId: PRIVATE_USER_ID }));
            expect(
                lastSentText(telegram) === '网页版登录未启用',
                `WEB_LOGIN=0 refuses (got ${JSON.stringify(lastSentText(telegram))})`
            );
        });

        setPanelRunning(false);
    })
);

results.push(
    await runCase('/web refuses in group chats and includes deep link only when BOT_USER_NAME is set', async () => {
        const { bot, telegram } = createFakeBot();
        registerWebCommand(bot);
        setPanelRunning(true);

        await withEnv({ WEB_LOGIN: undefined, BOT_USER_NAME: 'AfterSchoolTeatimeBot' }, async () => {
            await bot.handleUpdate(groupWebUpdate(PRIVATE_USER_ID));
            const text = lastSentText(telegram);
            expect(
                text === '登录码只能在私聊里获取：https://t.me/AfterSchoolTeatimeBot',
                `group refusal with BOT_USER_NAME (got ${JSON.stringify(text)})`
            );
        });

        telegram.reset();
        await withEnv({ WEB_LOGIN: undefined, BOT_USER_NAME: '' }, async () => {
            await bot.handleUpdate(groupWebUpdate(PRIVATE_USER_ID));
            const text = lastSentText(telegram);
            expect(
                text === '登录码只能在和我的私聊里获取。',
                `group refusal without BOT_USER_NAME (got ${JSON.stringify(text)})`
            );
            expect(!text.includes('https://t.me/'), 'omits deep link when BOT_USER_NAME is empty');
        });

        setPanelRunning(false);
    })
);

results.push(
    await runCase('/web guards against missing ctx.from in private chat', async () => {
        const { bot, telegram } = createFakeBot();
        registerWebCommand(bot);
        setPanelRunning(true);
        resetWebAuthRuntimeForTests();

        await withEnv({ WEB_LOGIN: undefined }, async () => {
            await bot.handleUpdate(privateWebUpdate({ chatId: 90_001 }));
            const text = lastSentText(telegram);
            expect(
                text === '无法识别你的账号，请稍后再试',
                `missing ctx.from returns guard text (got ${JSON.stringify(text)})`
            );
            expect(getWebAuthRuntime().codes.size() === 0, 'no login code was issued');
        });

        setPanelRunning(false);
    })
);

results.push(
    await runCase('/web issues 8-char grouped code via entities with and without miniAppUrl (safe with underscores)', async () => {
        const { bot, telegram } = createFakeBot();
        registerWebCommand(bot);
        setPanelRunning(true);

        // With WEBAPP_PUBLIC_URL and underscore BOT_USER_NAME (+ custom short name) -> includes miniAppUrl safely
        resetWebAuthRuntimeForTests();
        await withEnv(
            {
                WEB_LOGIN: undefined,
                WEBAPP_PUBLIC_URL: 'https://panel.example.test/',
                BOT_USER_NAME: 'k_on_test_bot',
                WEBAPP_BOT_SHORT_NAME: 'app',
            },
            async () => {
                await bot.handleUpdate(privateWebUpdate({ userId: 82_101 }));
                const call = lastSendMessage(telegram);
                const text = lastSentText(telegram);
                const entities = lastSentEntities(telegram);
                expect(call?.payload.parse_mode === undefined, 'uses entities without legacy Markdown parse_mode');
                const codeEntity = entities.find((entity) => entity.type === 'code');
                const code = codeEntity ? text.slice(codeEntity.offset, codeEntity.offset + codeEntity.length) : '';
                expect(
                    /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(code),
                    `issued 8-char grouped Crockford code as code entity (got ${JSON.stringify(code)} in ${JSON.stringify(text)})`
                );
                const codeSpans = entities
                    .filter((entity) => entity.type === 'code')
                    .map((entity) => text.slice(entity.offset, entity.offset + entity.length));
                const loginUrl = codeSpans.find((span) => span.includes('/login?code='));
                expect(
                    loginUrl === `https://panel.example.test/login?code=${code.replace('-', '')}`,
                    `the login URL carries the raw code in its own monospace entity (got ${JSON.stringify(loginUrl)})`
                );
                expect(
                    !entities.some((entity) => entity.type === 'url' || entity.type === 'text_link'),
                    'the login URL is not a clickable link entity'
                );
                expect(text.includes('点按复制下面的登录链接'), 'tells the user to tap to copy the login URL');
                expect(
                    loginUrl !== undefined && text.indexOf(code) < text.indexOf(loginUrl),
                    'the short code stays visible above the login URL'
                );
                expect(entities.some((entity) => entity.type === 'bold'), 'formats label as bold entity');
                expect(!entities.some((entity) => entity.type === 'italic'), 'underscores in BOT_USER_NAME never become italic');
                expect(text.includes('https://panel.example.test'), 'includes trimmed public URL');
                expect(
                    text.includes('https://t.me/k_on_test_bot/app'),
                    'includes miniAppUrl verbatim when BOT_USER_NAME has underscores'
                );
                expect(
                    getWebAuthRuntime().codes.redeem(code) === 82_101,
                    'issued grouped code redeems to the requesting user'
                );
            }
        );

        // Without BOT_USER_NAME and without WEBAPP_PUBLIC_URL -> falls back to 控制面板 and omits miniAppUrl
        telegram.reset();
        resetWebAuthRuntimeForTests();
        await withEnv(
            {
                WEB_LOGIN: undefined,
                WEBAPP_PUBLIC_URL: '',
                BOT_USER_NAME: '',
                WEBAPP_BOT_SHORT_NAME: undefined,
            },
            async () => {
                await bot.handleUpdate(privateWebUpdate({ userId: 82_102 }));
                const call = lastSendMessage(telegram);
                const text = lastSentText(telegram);
                const entities = lastSentEntities(telegram);
                expect(call?.payload.parse_mode === undefined, 'uses entities without legacy Markdown parse_mode');
                const codeEntity = entities.find((entity) => entity.type === 'code');
                const code = codeEntity ? text.slice(codeEntity.offset, codeEntity.offset + codeEntity.length) : '';
                expect(
                    /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(code),
                    `issued grouped code without miniAppUrl (got ${JSON.stringify(text)})`
                );
                expect(text.includes('浏览器打开控制面板'), 'falls back to 控制面板 when WEBAPP_PUBLIC_URL is empty');
                expect(!text.includes('/login?code='), 'no login URL without WEBAPP_PUBLIC_URL');
                expect(!text.includes('也可以直接在 Telegram 里打开面板'), 'omits miniAppUrl line when BOT_USER_NAME is unset');
            }
        );

        setPanelRunning(false);
    })
);

results.push(
    await runCase('/web enforces rate limit and reports retryAfterSeconds', async () => {
        const { bot, telegram } = createFakeBot();
        registerWebCommand(bot);
        setPanelRunning(true);
        resetWebAuthRuntimeForTests();

        await withEnv({ WEB_LOGIN: undefined, BOT_USER_NAME: 'AfterSchoolTeatimeBot' }, async () => {
            await bot.handleUpdate(privateWebUpdate({ userId: 82_201 }));
            const firstText = lastSentText(telegram);
            expect(firstText.includes('网页版登录码：'), 'first request issues a code');

            telegram.reset();
            await bot.handleUpdate(privateWebUpdate({ userId: 82_201 }));
            const secondCall = lastSendMessage(telegram);
            const secondText = lastSentText(telegram);
            const matched = /^获取太频繁了，(\d+) 秒后再试$/.exec(secondText);
            expect(matched !== null, `rate-limited response reports retryAfterSeconds (got ${JSON.stringify(secondText)})`);
            const seconds = Number(matched?.[1] ?? 0);
            expect(seconds >= 1 && seconds <= 30, `cooldown seconds within (0, 30] (got ${seconds})`);
            expect(secondCall?.payload.parse_mode === undefined, 'rate-limit notice does not set parse_mode');
        });

        setPanelRunning(false);
    })
);

results.push(
    await runCase('security invariant: issued /web login code reply is never saved to telegram_messages', async () => {
        const { bot, telegram } = createFakeBot();
        // Match production middleware order: autoSave runs before command handlers
        autoSave(bot);
        registerWebCommand(bot);
        setPanelRunning(true);
        resetWebAuthRuntimeForTests();

        const privateChatId = 82_999;
        await withEnv(
            {
                WEB_LOGIN: undefined,
                WEBAPP_PUBLIC_URL: 'https://panel.example.test',
                BOT_USER_NAME: 'AfterSchoolTeatimeBot',
            },
            async () => {
                await bot.handleUpdate(privateWebUpdate({ userId: privateChatId, chatId: privateChatId }));
                const sentText = lastSentText(telegram);
                const codeEntity = lastSentEntities(telegram).find((entity) => entity.type === 'code');
                const groupedCode = codeEntity ? sentText.slice(codeEntity.offset, codeEntity.offset + codeEntity.length) : '';
                expect(
                    /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(groupedCode),
                    'login code was actually sent to Telegram'
                );
                const rawCode = groupedCode.replace('-', '');

                const storedRows = await Message.findAll({ where: { chatId: privateChatId } });
                const botRows = storedRows.filter((row) => row.fromBotSelf);
                expect(botRows.length === 0, `no bot reply row persisted in telegram_messages (found ${botRows.length})`);
                for (const row of storedRows) {
                    const text = row.text ?? '';
                    expect(!text.includes(groupedCode), 'grouped code never appears in telegram_messages');
                    expect(!text.includes(rawCode), 'raw code never appears in telegram_messages');
                    expect(!text.includes('网页版登录码'), 'login credential prompt never appears in telegram_messages');
                }
            }
        );

        setPanelRunning(false);
    })
);

reportResults(results);
