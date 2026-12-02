/**
 * Offline cases for Phase 1.1 Sub-design C:
 * - narrowed public `/` command menu (`cmdLoad`) with share disabled vs enabled
 * - hidden command handlers remain registered even when omitted from the menu
 * - rewritten `/start` and `/help` replies (including BOT_USER_NAME fallback and
 *   conditional `/share` / `/shareone` entries)
 * - updated image-model refusal copy referencing `/pic` instead of hidden commands
 *
 * Run: npx tsx scripts/offline/start-help-menu.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, messageUpdate, type FakeTelegram } from './fake-telegram.mts';

// Set baseline env before importing src modules; harness already set DB_PATH.
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_USER_ID = '7777';
process.env.BOT_NAME = 'K-ON';
delete process.env.TEST_INSTANCE;
delete process.env.ALLOWED_CHAT_IDS;
delete process.env.SHARE_COMMAND;
delete process.env.SHARE_ENABLED;
delete process.env.WEBAPP_PUBLIC_URL;

await setupOfflineDb();
const { cmdLoad } = await import('../../src/cmd/loader.js');
const { registerStartCommand } = await import('../../src/cmd/commands/start.js');
const { registerHelpCommand } = await import('../../src/cmd/commands/help.js');
const { imageChatModelRefusalText } = await import('../../src/reply/image-model-refusal.js');
const { IMAGE_MODEL_NOT_CHAT_MESSAGE } = await import('../../src/services/chat-settings-rules.js');

interface MenuEntry {
    command: string;
    description: string;
}

const CHAT_ID = -1009700000001;
const USER_ID = 71_001;

const CORE_MENU_COMMANDS = ['start', 'help', 'chat', 'model', 'pic', 'vid', 'panel', 'web'] as const;
const HIDDEN_COMMANDS = [
    'apply',
    'react',
    'context',
    'picunsafe',
    'vidunsafe',
    'picgrok',
    'picbanana',
    'picgpt',
] as const;

/** Temporarily override env vars for one block and restore their exact prior state */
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

const isMenuEntry = (value: unknown): value is MenuEntry => {
    if (typeof value !== 'object' || value === null) return false;
    const command = Reflect.get(value, 'command');
    const description = Reflect.get(value, 'description');
    return typeof command === 'string' && typeof description === 'string';
};

const readLastMenu = (telegram: FakeTelegram): MenuEntry[] => {
    const calls = telegram.callsOf('setMyCommands');
    const last = calls[calls.length - 1];
    const raw = last?.payload.commands;
    if (!Array.isArray(raw)) return [];
    return raw.filter(isMenuEntry);
};

const lastSentText = (telegram: FakeTelegram): string => {
    const calls = telegram.callsOf('sendMessage');
    const text = calls[calls.length - 1]?.payload.text;
    return typeof text === 'string' ? text : '';
};

const sendCommand = async (
    bot: ReturnType<typeof createFakeBot>['bot'],
    text: string
): Promise<void> => {
    await bot.handleUpdate(
        messageUpdate({
            chatId: CHAT_ID,
            messageId: takeMessageId(),
            userId: USER_ID,
            text,
        })
    );
};

const results: CaseResult[] = [];

results.push(
    await runCase('cmdLoad menu with share disabled exposes only the 8 core commands', async () => {
        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: '',
                SHARE_COMMAND: undefined,
                SHARE_ENABLED: undefined,
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);

                expect(telegram.callsOf('setMyCommands').length === 1, 'setMyCommands called once');
                const menu = readLastMenu(telegram);
                const names = menu.map((entry) => entry.command);
                expect(
                    JSON.stringify(names) === JSON.stringify([...CORE_MENU_COMMANDS]),
                    `menu contains exact 8 core commands (got ${JSON.stringify(names)})`
                );
                for (const hidden of [...HIDDEN_COMMANDS, 'share', 'shareone']) {
                    expect(!names.includes(hidden), `hidden command /${hidden} is excluded from menu`);
                }
                expect(
                    menu.every((entry) => entry.description.trim().length > 0 && entry.description !== '没有帮助'),
                    'every menu entry has a real non-empty description'
                );
            }
        );
    })
);

results.push(
    await runCase('cmdLoad menu with share enabled appends share and shareone', async () => {
        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: 'https://miniapp.test',
                SHARE_COMMAND: undefined,
                SHARE_ENABLED: undefined,
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);

                const names = readLastMenu(telegram).map((entry) => entry.command);
                expect(
                    JSON.stringify(names) === JSON.stringify([...CORE_MENU_COMMANDS, 'share', 'shareone']),
                    `menu appends share and shareone when enabled (got ${JSON.stringify(names)})`
                );
            }
        );

        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: 'https://miniapp.test',
                SHARE_COMMAND: '0',
                SHARE_ENABLED: undefined,
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);

                const names = readLastMenu(telegram).map((entry) => entry.command);
                expect(
                    JSON.stringify(names) === JSON.stringify([...CORE_MENU_COMMANDS]),
                    `SHARE_COMMAND=0 hides share commands from menu (got ${JSON.stringify(names)})`
                );
            }
        );
    })
);

results.push(
    await runCase('cmdLoad keeps hidden command handlers registered', async () => {
        await withEnv(
            {
                TEST_INSTANCE: undefined,
                WEBAPP_PUBLIC_URL: '',
                SHARE_COMMAND: '0',
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);

                await sendCommand(bot, '/context');
                expect(
                    lastSentText(telegram) === '请回复要查看的消息',
                    `/context handler stays registered (got ${JSON.stringify(lastSentText(telegram))})`
                );

                telegram.reset();
                await sendCommand(bot, '/react');
                expect(
                    lastSentText(telegram) === 'No emoji found',
                    `/react handler stays registered (got ${JSON.stringify(lastSentText(telegram))})`
                );

                telegram.reset();
                await sendCommand(bot, '/share');
                expect(
                    lastSentText(telegram).includes('分享功能'),
                    `/share handler stays registered when menu entry is hidden (got ${JSON.stringify(lastSentText(telegram))})`
                );
            }
        );
    })
);

results.push(
    await runCase('/start replies with concise Chinese welcome card and BOT_USER_NAME fallback', async () => {
        const { bot, telegram } = createFakeBot();
        registerStartCommand(bot);

        await withEnv({ BOT_USER_NAME: 'AfterSchoolTeatimeBot' }, async () => {
            await sendCommand(bot, '/start');
            const text = lastSentText(telegram);
            expect(text !== 'Welcome', 'no longer sends bare Welcome');
            expect(text.includes('@AfterSchoolTeatimeBot'), 'includes configured bot mention');
            expect(text.includes('群聊') && text.includes('私聊'), 'explains group and private chat triggers');
            for (const cmd of ['/pic', '/vid', '/model', '/chat', '/panel', '/help']) {
                expect(text.includes(cmd), `/start mentions ${cmd}`);
            }
        });

        await withEnv({ BOT_USER_NAME: undefined }, async () => {
            telegram.reset();
            await sendCommand(bot, '/start');
            const text = lastSentText(telegram);
            expect(text.includes('@bot') && !text.includes('undefined'), 'falls back to @bot when BOT_USER_NAME is unset');
        });

        await withEnv({ BOT_USER_NAME: '   ' }, async () => {
            telegram.reset();
            await sendCommand(bot, '/start');
            const text = lastSentText(telegram);
            expect(text.includes('@bot') && !text.includes('undefined'), 'falls back to @bot when BOT_USER_NAME is blank');
        });
    })
);

results.push(
    await runCase('/help explains reply-tree context, points to /panel, and gates /share lines', async () => {
        const { bot, telegram } = createFakeBot();
        registerHelpCommand(bot);

        await withEnv(
            {
                BOT_USER_NAME: 'AfterSchoolTeatimeBot',
                WEBAPP_PUBLIC_URL: '',
                SHARE_COMMAND: undefined,
                SHARE_ENABLED: undefined,
            },
            async () => {
                await sendCommand(bot, '/help');
                const text = lastSentText(telegram);
                expect(text.includes('@AfterSchoolTeatimeBot'), '/help includes configured bot mention');
                expect(text.includes('回复树') && text.includes('上下文'), '/help preserves reply-tree context guidance');
                expect(text.includes('可视化会话树'), '/help points to /panel visual conversation tree');
                for (const cmd of ['/chat', '/model', '/pic', '/vid', '/panel', '/web']) {
                    expect(text.includes(cmd), `/help includes ${cmd}`);
                }
                expect(!text.includes('/context'), '/help no longer recommends /context');
                expect(!text.includes('/share') && !text.includes('/shareone'), '/help omits share lines when share is disabled');
            }
        );

        await withEnv(
            {
                BOT_USER_NAME: 'AfterSchoolTeatimeBot',
                WEBAPP_PUBLIC_URL: 'https://miniapp.test',
                SHARE_COMMAND: undefined,
                SHARE_ENABLED: undefined,
            },
            async () => {
                telegram.reset();
                await sendCommand(bot, '/help');
                const text = lastSentText(telegram);
                expect(text.includes('/share') && text.includes('/shareone'), '/help includes /share and /shareone when enabled');
                expect(!text.includes('/context'), '/help still omits /context when share is enabled');
            }
        );

        await withEnv(
            {
                BOT_USER_NAME: undefined,
                WEBAPP_PUBLIC_URL: '',
            },
            async () => {
                telegram.reset();
                await sendCommand(bot, '/help');
                const text = lastSentText(telegram);
                expect(text.includes('@bot') && !text.includes('undefined'), '/help falls back to @bot when BOT_USER_NAME is unset');
            }
        );
    })
);

results.push(
    await runCase('image chat model refusal copy points to /pic instead of hidden commands', async () => {
        const runtimeRefusal = imageChatModelRefusalText('gemini-nano-banana-2.1');
        expect(runtimeRefusal.includes('/pic'), 'imageChatModelRefusalText mentions /pic');
        expect(
            !runtimeRefusal.includes('/picbanana') && !runtimeRefusal.includes('/picgpt'),
            `imageChatModelRefusalText omits hidden commands (got ${JSON.stringify(runtimeRefusal)})`
        );

        expect(IMAGE_MODEL_NOT_CHAT_MESSAGE.includes('/pic'), 'IMAGE_MODEL_NOT_CHAT_MESSAGE mentions /pic');
        expect(
            !IMAGE_MODEL_NOT_CHAT_MESSAGE.includes('/picbanana') && !IMAGE_MODEL_NOT_CHAT_MESSAGE.includes('/picgpt'),
            `IMAGE_MODEL_NOT_CHAT_MESSAGE omits hidden commands (got ${JSON.stringify(IMAGE_MODEL_NOT_CHAT_MESSAGE)})`
        );
    })
);

reportResults(results);
