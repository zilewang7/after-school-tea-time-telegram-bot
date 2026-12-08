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
import type { Update } from 'grammy/types';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, groupChat, messageUpdate, userOf, type FakeTelegram } from './fake-telegram.mts';

// Set baseline env before importing src modules; harness already set DB_PATH.
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_USER_ID = '7777';
process.env.BOT_NAME = 'K-ON';
delete process.env.TEST_INSTANCE;
delete process.env.ALLOWED_CHAT_IDS;
delete process.env.SHARE_COMMAND;
delete process.env.SHARE_ENABLED;
delete process.env.WEBAPP_PUBLIC_URL;

const { saveMessage } = await setupOfflineDb();
const { cmdLoad } = await import('../../src/cmd/loader.js');
const { registerStartCommand } = await import('../../src/cmd/commands/start.js');
const { registerHelpCommand } = await import('../../src/cmd/commands/help.js');
const { registerContextCommand } = await import('../../src/cmd/commands/context.js');
const { imageChatModelRefusalText } = await import('../../src/reply/image-model-refusal.js');
const { IMAGE_MODEL_NOT_CHAT_MESSAGE } = await import('../../src/services/chat-settings-rules.js');

interface MenuEntry {
    command: string;
    description: string;
}

const CHAT_ID = -1009700000001;
const USER_ID = 71_001;

const CORE_MENU_COMMANDS = ['start', 'help', 'chat', 'add', 'model', 'pic', 'vid', 'panel', 'web', 'tasks'] as const;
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

const lastSentCall = (telegram: FakeTelegram) => telegram.callsOf('sendMessage').at(-1);

const lastSentText = (telegram: FakeTelegram): string => {
    const text = lastSentCall(telegram)?.payload.text;
    return typeof text === 'string' ? text : '';
};

interface EntityLike {
    type: string;
    offset: number;
    length: number;
    url?: string;
}

const isEntityLike = (value: unknown): value is EntityLike => {
    if (typeof value !== 'object' || value === null) return false;
    const type = Reflect.get(value, 'type');
    const offset = Reflect.get(value, 'offset');
    const length = Reflect.get(value, 'length');
    return typeof type === 'string' && typeof offset === 'number' && typeof length === 'number';
};

const lastSentEntities = (telegram: FakeTelegram): EntityLike[] => {
    const raw = lastSentCall(telegram)?.payload.entities;
    return Array.isArray(raw) ? raw.filter(isEntityLike) : [];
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
    await runCase('cmdLoad menu with share disabled exposes only the 10 core commands', async () => {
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
                    `menu contains exact 10 core commands (got ${JSON.stringify(names)})`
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
                    lastSentText(telegram) === '请提供要回应的表情符号',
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
            const call = lastSentCall(telegram);
            const text = lastSentText(telegram);
            const entities = lastSentEntities(telegram);
            expect(call?.payload.parse_mode === undefined, '/start uses entities, not legacy parse_mode');
            expect(entities.some((entity) => entity.type === 'bold'), '/start formats headers as bold entities');
            expect(text !== 'Welcome', 'no longer sends bare Welcome');
            expect(text.includes('@AfterSchoolTeatimeBot'), 'includes configured bot mention');
            expect(text.includes('群聊') && text.includes('私聊'), 'explains group and private chat triggers');
            for (const cmd of ['/pic', '/vid', '/model', '/chat', '/add', '/panel', '/tasks', '/help']) {
                expect(text.includes(cmd), `/start mentions ${cmd}`);
            }
        });

        await withEnv({ BOT_USER_NAME: 'k_on_test_bot' }, async () => {
            telegram.reset();
            await sendCommand(bot, '/start');
            const text = lastSentText(telegram);
            const entities = lastSentEntities(telegram);
            expect(text.includes('@k_on_test_bot'), 'bot username with underscores stays verbatim');
            expect(!entities.some((entity) => entity.type === 'italic'), 'underscores in bot username never become italic');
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
                const call = lastSentCall(telegram);
                const text = lastSentText(telegram);
                const entities = lastSentEntities(telegram);
                expect(call?.payload.parse_mode === undefined, '/help uses entities, not legacy parse_mode');
                expect(
                    entities.some((entity) => entity.type === 'expandable_blockquote'),
                    '/help folds context details into an expandable_blockquote'
                );
                expect(entities.some((entity) => entity.type === 'bold'), '/help uses bold entities for section headings');
                expect(text.includes('@AfterSchoolTeatimeBot'), '/help includes configured bot mention');
                expect(text.includes('回复树') && text.includes('上下文'), '/help preserves reply-tree context guidance');
                expect(text.includes('可视化会话树'), '/help points to /panel visual conversation tree');
                for (const cmd of ['/chat', '/add', '/model', '/pic', '/vid', '/panel', '/web', '/tasks']) {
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
                expect(text.includes('/chat、/add'), '/help /share entry mentions both /chat and /add');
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

let contextUpdateCounter = 500;

const contextReplyUpdate = (input: {
    chatId: number;
    chatType: 'supergroup' | 'private';
    replyToMessageId: number;
}): Update => ({
    update_id: (contextUpdateCounter += 1),
    message: {
        message_id: takeMessageId(),
        date: Math.floor(Date.now() / 1000),
        chat:
            input.chatType === 'supergroup'
                ? groupChat(input.chatId)
                : { id: input.chatId, type: 'private', first_name: 'PrivateUser' },
        from: userOf(USER_ID),
        text: '/context',
        entities: [{ type: 'bot_command', offset: 0, length: 8 }],
        reply_to_message: {
            message_id: input.replyToMessageId,
            date: Math.floor(Date.now() / 1000) - 10,
            chat:
                input.chatType === 'supergroup'
                    ? groupChat(input.chatId)
                    : { id: input.chatId, type: 'private', first_name: 'PrivateUser' },
            text: 'target',
            reply_to_message: undefined,
        },
    },
});

results.push(
    await runCase('/context renders entities with expandable_blockquote, preserves backticks/backslashes verbatim, truncates >12 chars and handles errors', async () => {
        const supergroupChatId = -1001234567890;
        const linkChatPart = String(supergroupChatId).slice(4);
        const rootMsgId = takeMessageId();
        const childMsgId = takeMessageId();
        const now = new Date();

        await saveMessage({
            chatId: supergroupChatId,
            messageId: rootMsgId,
            userId: USER_ID,
            userName: 'Al`ice\\1',
            date: now,
            message: 'use `/chat` & a\\b',
        });
        await saveMessage({
            chatId: supergroupChatId,
            messageId: childMsgId,
            userId: USER_ID + 1,
            userName: 'Bob',
            date: new Date(now.getTime() + 1000),
            message: '😀😁😂😃😄😅😆😉😊😋😎😍😘',
            replyToId: rootMsgId,
        });

        const { bot, telegram } = createFakeBot();
        registerContextCommand(bot);

        // 1) Supergroup links + verbatim backticks/backslashes + >12 char truncation (safe across surrogate pairs)
        await bot.handleUpdate(
            contextReplyUpdate({
                chatId: supergroupChatId,
                chatType: 'supergroup',
                replyToMessageId: childMsgId,
            })
        );
        const sentCall = lastSentCall(telegram);
        const text = lastSentText(telegram);
        const entities = lastSentEntities(telegram);
        expect(sentCall?.payload.parse_mode === undefined, '/context sends entities without legacy MarkdownV2');
        expect(entities.some((entity) => entity.type === 'bold'), '/context header is bold');
        expect(entities.some((entity) => entity.type === 'expandable_blockquote'), '/context body uses expandable_blockquote');
        const linkUrls = entities
            .filter((entity) => entity.type === 'text_link' && typeof entity.url === 'string')
            .map((entity) => ({
                label: text.slice(entity.offset, entity.offset + entity.length),
                url: entity.url,
            }));
        expect(
            linkUrls.some((item) => item.label === '初始消息' && item.url === `https://t.me/c/${linkChatPart}/${rootMsgId}`),
            `supergroup header links to first message (got ${JSON.stringify(linkUrls)})`
        );
        expect(
            linkUrls.some((item) => item.label === '前往' && item.url === `https://t.me/c/${linkChatPart}/${rootMsgId}`) &&
                linkUrls.some((item) => item.label === '前往' && item.url === `https://t.me/c/${linkChatPart}/${childMsgId}`),
            `each line in supergroup carries a 前往 link (got ${JSON.stringify(linkUrls)})`
        );
        const codeSpans = entities
            .filter((entity) => entity.type === 'code')
            .map((entity) => text.slice(entity.offset, entity.offset + entity.length));
        expect(
            codeSpans.includes('Al`ice\\1:use `/chat...'),
            `entity code spans keep backticks and backslashes verbatim and truncate >12 chars (got ${JSON.stringify(codeSpans)})`
        );
        expect(
            codeSpans.includes('Bob:😀😁😂😃😄😅😆😉😊😋...'),
            `>12 char truncation slices by Unicode code points without splitting emojis (got ${JSON.stringify(codeSpans)})`
        );

        // 2) Private chat omits https://t.me/c/... links
        const privateChatId = 71_999;
        const privMsgId = takeMessageId();
        await saveMessage({
            chatId: privateChatId,
            messageId: privMsgId,
            userId: USER_ID,
            userName: 'Priv',
            date: now,
            message: 'a\\b `c`',
        });
        telegram.reset();
        await bot.handleUpdate(
            contextReplyUpdate({
                chatId: privateChatId,
                chatType: 'private',
                replyToMessageId: privMsgId,
            })
        );
        const privText = lastSentText(telegram);
        const privEntities = lastSentEntities(telegram);
        expect(!privEntities.some((entity) => entity.type === 'text_link'), 'private chat omits supergroup message links');
        expect(
            privText.includes('Priv:a\\b `c`'),
            `short message kept verbatim without mangling (got ${JSON.stringify(privText)})`
        );

        // 3) Missing context message -> 没有找到上下文
        telegram.reset();
        await bot.handleUpdate(
            contextReplyUpdate({
                chatId: supergroupChatId,
                chatType: 'supergroup',
                replyToMessageId: takeMessageId(),
            })
        );
        expect(
            lastSentText(telegram) === '没有找到上下文',
            `unknown reply target says 没有找到上下文 (got ${JSON.stringify(lastSentText(telegram))})`
        );

        // 4) Error fallback when reply throws persistently -> 获取上下文失败，请稍后重试
        let refusedCalls = 0;
        const failing = createFakeBot({
            refuse: (call) => {
                if (call.method === 'sendMessage' && refusedCalls < 1) {
                    refusedCalls += 1;
                    return { error_code: 500, description: 'Internal Server Error' };
                }
                return null;
            },
        });
        registerContextCommand(failing.bot);
        const originalError = console.error;
        console.error = () => {};
        try {
            await failing.bot.handleUpdate(
                contextReplyUpdate({
                    chatId: supergroupChatId,
                    chatType: 'supergroup',
                    replyToMessageId: childMsgId,
                })
            );
            expect(
                lastSentText(failing.telegram) === '获取上下文失败，请稍后重试',
                `context error falls back cleanly (got ${JSON.stringify(lastSentText(failing.telegram))})`
            );
        } finally {
            console.error = originalError;
        }
    })
);

results.push(
    await runCase('cmdLoad registers menu per allowed chat when TEST_INSTANCE=1', async () => {
        await withEnv(
            {
                TEST_INSTANCE: '1',
                ALLOWED_CHAT_IDS: '-100111,-100222',
                WEBAPP_PUBLIC_URL: '',
                SHARE_COMMAND: undefined,
                SHARE_ENABLED: undefined,
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);

                const calls = telegram.callsOf('setMyCommands');
                expect(calls.length === 2, `TEST_INSTANCE=1 registers per-chat menu twice (got ${calls.length})`);
                const scopes = calls.map((call) => call.payload.scope);
                expect(
                    JSON.stringify(scopes) ===
                        JSON.stringify([
                            { type: 'chat', chat_id: -100111 },
                            { type: 'chat', chat_id: -100222 },
                        ]),
                    `setMyCommands scoped per allowed chat (got ${JSON.stringify(scopes)})`
                );
            }
        );

        await withEnv(
            {
                TEST_INSTANCE: '1',
                ALLOWED_CHAT_IDS: '',
                WEBAPP_PUBLIC_URL: '',
            },
            async () => {
                const { bot, telegram } = createFakeBot();
                await cmdLoad(bot);
                expect(
                    telegram.callsOf('setMyCommands').length === 0,
                    'TEST_INSTANCE=1 with empty ALLOWED_CHAT_IDS skips setMyCommands'
                );
            }
        );
    })
);

reportResults(results);
