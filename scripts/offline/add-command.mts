/**
 * Offline cases for `/add`:
 * - command parsing, serialization, storage, and summary labels
 * - context rendering (no "summons you to reply" wording, `/add r` video omission)
 * - idle context behavior via autoSave + registerChatHandler (group/DM, photo
 *   caption, quote, forward_origin, link splice, help, too-many, paused chat,
 *   other-bot ignore — never spawns a new AI reply)
 * - active-reply mid-reply interjection behavior (tool-loop steering with
 *   attached bystanders, direct reply to streaming bot with `/add <link>`,
 *   `/add r` video omission vs image preservation, missed-last-round cleanup
 *   with 👌 and zero standalone fallback, group cross-tree isolation, session
 *   cap degradation)
 *
 * Run: pnpm test:offline add-command
 */
import { Context } from 'grammy';
import type { Update } from 'grammy/types';
import { startStubServer } from './support/stub-server.mts';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import {
    BOT_ME,
    createFakeBot,
    createFakeTelegram,
    groupChat,
    waitUntil,
    type FakeTelegram,
} from './fake-telegram.mts';
import {
    idsOf,
    seedMessage as seedMessageWithDb,
    type SeedMessageOptions,
} from './support/seed-message.mts';

process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_USER_ID = String(BOT_ME.id);
process.env.BOT_NAME = 'K-ON';
process.env.OWNER_USER_ID = '9001';
process.env.EDIT_COORDINATOR_TIME_SCALE = '0.01';

let scriptedDsReply: ((body: Record<string, unknown>) => Promise<string> | string) | null = null;
let dsRequestCount = 0;
const dsStub = await startStubServer();
dsStub.handle((request, response) => {
    const bodyChunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => bodyChunks.push(chunk));
    request.on('end', () => {
        void (async () => {
            dsRequestCount += 1;
            const raw = Buffer.concat(bodyChunks).toString('utf8');
            const body: Record<string, unknown> = raw ? JSON.parse(raw) : {};
            const sseBody = scriptedDsReply
                ? await scriptedDsReply(body)
                : `data: ${JSON.stringify({
                      id: 'ds-default',
                      object: 'chat.completion.chunk',
                      created: 0,
                      model: 'deepseek-chat',
                      choices: [
                          {
                              index: 0,
                              delta: { role: 'assistant', content: '默认回答' },
                              finish_reason: 'stop',
                          },
                      ],
                  })}\n\ndata: [DONE]\n\n`;
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.end(sseBody);
        })();
    });
});

process.env.DEEPSEEK_API_URL = `${dsStub.url}/v1`;
process.env.DEEPSEEK_API_KEY = 'offline-stub';
process.env.OPENAI_API_URL = `${dsStub.url}/v1`;
process.env.OPENAI_API_KEY = 'offline-stub';
process.env.GEMINI_API_URL = dsStub.url;
process.env.GEMINI_API_KEY = 'offline-stub';
process.env.ANTHROPIC_API_URL = dsStub.url;
process.env.ANTHROPIC_API_KEY = 'offline-stub';
process.env.GROK_API_URL = `${dsStub.url}/v1`;
process.env.GROK_API_KEY = 'offline-stub';
process.env.DEFAULT_MODEL = 'deepseek-chat';
process.env.HISTORY_TOOLS = '0';
process.env.IMAGE_TOOLS = '0';
process.env.STICKER_TOOLS = '0';
process.env.FILE_TOOLS = '0';
process.env.HARNESS_ISSUES = '0';
process.env.LUOXU_PREVIEW_ENABLED = '0';

const db: OfflineDb = await setupOfflineDb();
const { Message, queries } = db;
const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);

const {
    isAddCommandText,
    isChatCommandText,
    isRecentSummonCommand,
    parseChatCommand,
    readStoredChatCommand,
    serializeChatCommand,
} = await import('../../src/shared/chat-command-parser.js');
const { messageSummaryTextOf } = await import('../../src/shared/message-kind-category.js');
const { autoSave } = await import('../../src/ingest/auto-save.js');
const { registerChatHandler } = await import('../../src/reply/chat-handler.js');
const { dealChatCommand } = await import('../../src/reply/commands/chat-command.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { clearContextRootCache } = await import('../../src/reply/context-root.js');
const { executeReplyTurn } = await import('../../src/reply/execute-reply-turn.js');
const {
    clearInterjectionStoreForTests,
    createInterjectionHook,
    INTERJECTION_WAITING_TEXT,
    listAcceptingChannels,
    openInterjectionChannel,
    setStandaloneReplyRunner,
    tryRouteAndEnqueueInterjection,
} = await import('../../src/reply/interjection/index.js');
const { createSession, stopResponse } = await import('../../src/services/bot-message-service.js');
const { loadChatSettingsCache, updateChatSettings } = await import(
    '../../src/services/chat-settings-service.js'
);
const { getMessage } = await import('../../src/db/index.js');

await loadChatSettingsCache();

let nextUpdateId = 40_000;

const TEXT_VISION_CAPABILITIES = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: true,
    supportsClientTools: true,
};

const makeUserMessageUpdate = (input: {
    readonly chatId: number;
    readonly messageId: number;
    readonly userId: number;
    readonly firstName?: string;
    readonly text?: string;
    readonly caption?: string;
    readonly group?: boolean;
    readonly replyToMessageId?: number;
    readonly replyToAuthorName?: string;
    readonly replyToBot?: boolean;
    readonly quoteText?: string;
    readonly forwardFromName?: string;
    readonly withPhoto?: boolean;
}): Update => {
    const chat =
        input.group === false
            ? { id: input.chatId, type: 'private' as const, first_name: input.firstName ?? 'Alice' }
            : groupChat(input.chatId);
    const baseMessage = {
        message_id: input.messageId,
        date: Math.floor(Date.now() / 1000),
        chat,
        from: { id: input.userId, is_bot: false, first_name: input.firstName ?? `U${input.userId}` },
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.caption === undefined ? {} : { caption: input.caption }),
        ...(input.withPhoto
            ? {
                  photo: [
                      {
                          file_id: `photo-id-${input.messageId}`,
                          file_unique_id: `photo-uid-${input.messageId}`,
                          width: 100,
                          height: 100,
                          file_size: 123,
                      },
                  ],
              }
            : {}),
        ...(input.quoteText === undefined
            ? {}
            : { quote: { text: input.quoteText, position: 0 } }),
        ...(input.forwardFromName === undefined
            ? {}
            : {
                  forward_origin: {
                      type: 'hidden_user' as const,
                      date: Math.floor(Date.now() / 1000) - 60,
                      sender_user_name: input.forwardFromName,
                  },
              }),
        ...(input.replyToMessageId === undefined
            ? {}
            : {
                  reply_to_message: {
                      message_id: input.replyToMessageId,
                      date: Math.floor(Date.now() / 1000) - 30,
                      chat,
                      from: input.replyToBot
                          ? BOT_ME
                          : { id: 777, is_bot: false, first_name: input.replyToAuthorName ?? 'Other' },
                      text: 'target',
                      reply_to_message: undefined,
                  },
              }),
    };
    return {
        update_id: (nextUpdateId += 1),
        message: baseMessage,
    };
};

const makeUserMessageCtx = (
    telegram: FakeTelegram,
    input: Parameters<typeof makeUserMessageUpdate>[0]
): Context => new Context(makeUserMessageUpdate(input), telegram.api, BOT_ME);

const reactionsForMessage = (telegram: FakeTelegram, messageId: number): string[] =>
    telegram
        .callsOf('setMessageReaction')
        .filter((call) => call.payload.message_id === messageId)
        .flatMap((call) => {
            const list = call.payload.reaction;
            if (!Array.isArray(list)) return [];
            return list
                .map((item) =>
                    typeof item === 'object' && item !== null ? Reflect.get(item, 'emoji') : null
                )
                .filter((emoji): emoji is string => typeof emoji === 'string');
        });

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: '/add syntax parsing, serialization, storage reading, and summary labels',
        body: async () => {
            const parse = (text: string) => parseChatCommand(text, '张三');

            expect(parse('/adding stuff').type === 'none', 'a longer word is not /add');
            expect(parse('/add@SomeOtherBot 5 补充').type === 'none', 'another bot /add is ignored');
            expect(!isAddCommandText('/chat 5'), '/chat is not matched by isAddCommandText');
            expect(isChatCommandText('/add 5'), '/add is matched by isChatCommandText');
            expect(isAddCommandText('/add'), 'bare /add is matched by isAddCommandText');
            expect(
                isAddCommandText('/add@AfterSchoolTeatimeBot r'),
                '@BotName /add is matched by isAddCommandText'
            );

            const bare = parse('/add');
            expect(bare.type === 'invalid' && bare.command === 'add', 'bare /add asks for /add help');
            const malformed = parse('/add 5a 补充');
            expect(
                malformed.type === 'invalid' && malformed.command === 'add',
                'malformed /add asks for /add help'
            );
            const badLinkScope = parse('/add https://t.me/c/1234567890/5678 -s');
            expect(
                badLinkScope.type === 'invalid' && badLinkScope.command === 'add',
                'user scope on /add <link> is invalid'
            );

            const counted = parse('/add 5 -李四/王五 顺便看下');
            expect(
                counted.type === 'valid' &&
                    counted.spec.command === 'add' &&
                    counted.spec.selection.type === 'count' &&
                    counted.spec.selection.count === 5 &&
                    counted.spec.userScope.type === 'named' &&
                    JSON.stringify(counted.spec.userScope.names) === '["李四","王五","张三"]' &&
                    counted.spec.prompt === '顺便看下',
                '/add N with named user scope and trailing prompt parses identically to /chat'
            );

            const recent = parse('/add@AfterSchoolTeatimeBot r -s');
            expect(
                recent.type === 'valid' &&
                    recent.spec.command === 'add' &&
                    recent.spec.selection.type === 'recent' &&
                    recent.spec.userScope.type === 'named' &&
                    recent.spec.prompt === null,
                '/add@BotName r -s parses cleanly'
            );
            if (recent.type !== 'valid') throw new Error('unreachable');

            const storedRecent = serializeChatCommand(recent.spec);
            const readRecent = readStoredChatCommand(storedRecent);
            expect(
                readRecent.mode === 'add' &&
                    readRecent.command === 'add' &&
                    readRecent.recentBurst === true,
                `stored /add r decodes as mode=add recentBurst=true (got ${JSON.stringify(readRecent)})`
            );
            expect(isRecentSummonCommand(storedRecent), '/add r inherits recent-burst video omission');
            expect(
                messageSummaryTextOf({ text: '', chatCommand: storedRecent }) === '[/add]',
                'wordless /add renders as [/add] summary'
            );

            const chatRecent = parse('/chat r');
            if (chatRecent.type !== 'valid') throw new Error('unreachable');
            const storedChatRecent = serializeChatCommand(chatRecent.spec);
            expect(
                messageSummaryTextOf({ text: '', chatCommand: storedChatRecent }) === '[/chat]',
                'wordless /chat keeps [/chat] summary'
            );

            const linked = parse('/add https://t.me/c/1234567890/5678 https://t.me/c/1234567890/5680 附言');
            expect(
                linked.type === 'valid' &&
                    linked.spec.command === 'add' &&
                    linked.spec.selection.type === 'link' &&
                    linked.spec.selection.links.length === 2 &&
                    linked.spec.prompt === '附言',
                '/add <link> parses multiple links and trailing prompt'
            );
            if (linked.type !== 'valid') throw new Error('unreachable');
            const storedLinked = serializeChatCommand(linked.spec);
            const readLinked = readStoredChatCommand(storedLinked);
            expect(
                readLinked.mode === 'link' &&
                    readLinked.command === 'add' &&
                    JSON.stringify(readLinked.linkedMessageIds) === '[5678,5680]',
                `stored /add <link> preserves command=add and linkedMessageIds (got ${JSON.stringify(readLinked)})`
            );
            expect(
                messageSummaryTextOf({ text: '', chatCommand: storedLinked }) === '[/add]',
                'wordless /add <link> renders as [/add] summary'
            );
        },
    },
    {
        name: '/add context annotations never claim to summon a reply, and /add r omits video bytes',
        body: async () => {
            const root = await seedMessage({ text: '开场白' });
            const middle = await seedMessage({ replyToId: root, text: '中间消息' });
            const bystander = await seedMessage({ text: '旁观消息' });
            const parsedAdd = parseChatCommand('/add 2', 'Other');
            if (parsedAdd.type !== 'valid') throw new Error('unreachable');

            const addMsgId = takeMessageId();
            await db.saveMessage({
                chatId: OFFLINE_CHAT_ID,
                messageId: addMsgId,
                userId: 101,
                userName: 'Alice',
                date: new Date(),
                message: '',
                replyToId: middle,
                chatCommand: serializeChatCommand(parsedAdd.spec),
            });
            await queries.saveMessageLinks(OFFLINE_CHAT_ID, addMsgId, [bystander]);

            const followUp = await seedMessage({ replyToId: addMsgId, text: '现在请总结一下' });
            const followUpRow = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: followUp },
            });
            if (!followUpRow) throw new Error('missing followUp');

            const built = await buildContext(followUpRow, {
                capabilities: TEXT_VISION_CAPABILITIES,
                model: 'deepseek-chat',
            });
            const allText = built.messages
                .flatMap((turn) => turn.content)
                .filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join('\n');

            expect(
                allText.includes('[added the messages after #2 to the context]'),
                `mid-tree /add renders context addition annotation (got:\n${allText})`
            );
            expect(
                !allText.includes('summons you to reply'),
                'a /add message must never tell the model it summoned a reply'
            );
            expect(allText.includes('旁观消息'), 'bystander linked by /add is present in context');

            // /add r omits video bytes while keeping its text annotation
            const videoUniqueId = `add-r-video-${takeMessageId()}`;
            await db.putCachedMedia({
                fileUniqueId: videoUniqueId,
                data: Buffer.from('fake-video-bytes'),
                sizeBytes: 16,
                mime: 'video/mp4',
                kind: 'video',
                durationSeconds: 10,
            });
            const anchor = await seedMessage({ text: 'recent anchor' });
            const videoMsg = await seedMessage({
                text: '看看视频',
                mediaHint: 'a video',
                fileUniqueId: videoUniqueId,
            });
            const parsedRecent = parseChatCommand('/add r', 'Other');
            if (parsedRecent.type !== 'valid') throw new Error('unreachable');
            const addRecentId = takeMessageId();
            await db.saveMessage({
                chatId: OFFLINE_CHAT_ID,
                messageId: addRecentId,
                userId: 101,
                userName: 'Alice',
                date: new Date(),
                message: '',
                replyToId: anchor,
                chatCommand: serializeChatCommand(parsedRecent.spec),
            });
            await queries.saveMessageLinks(OFFLINE_CHAT_ID, addRecentId, [videoMsg]);

            const addRecentRow = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: addRecentId },
            });
            if (!addRecentRow) throw new Error('missing addRecentRow');
            const builtRecent = await buildContext(addRecentRow, {
                capabilities: TEXT_VISION_CAPABILITIES,
                model: 'deepseek-chat',
            });
            const hasVideoPart = builtRecent.messages.some((turn) =>
                turn.content.some((part) => part.type === 'media' || part.type === 'image')
            );
            const recentText = builtRecent.messages
                .flatMap((turn) => turn.content)
                .filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join('\n');
            expect(!hasVideoPart, '/add r leaves video bytes out of model input');
            expect(
                recentText.includes('[added messages to the context]'),
                '/add r at root renders [added messages to the context]'
            );
            expect(
                recentText.includes('not included in this context, you cannot see it'),
                '/add r video is annotated as omitted'
            );
        },
    },
    {
        name: 'idle /add attaches messages (text, caption, quote, forward, DM /add r, link splice) and reacts 👌 without starting an AI reply',
        body: async () => {
            clearInterjectionStoreForTests();
            clearContextRootCache();
            dsRequestCount = 0;

            const { bot, telegram } = createFakeBot();
            autoSave(bot);
            registerChatHandler(bot);

            // 1. Group `/add 3` with photo caption + quote + forward_origin
            const target = await seedMessage({ text: '消息一', userName: 'Bob' });
            const bystander1 = await seedMessage({ text: '消息二', userName: 'Carol' });
            const bystander2 = await seedMessage({ text: '消息三', userName: 'Dave' });
            const addMsgId = takeMessageId();

            await bot.handleUpdate(
                makeUserMessageUpdate({
                    chatId: OFFLINE_CHAT_ID,
                    messageId: addMsgId,
                    userId: 201,
                    firstName: 'Alice',
                    caption: '/add 3 附带图片说明',
                    withPhoto: true,
                    replyToMessageId: target,
                    replyToAuthorName: 'Bob',
                    quoteText: '被引用片段',
                    forwardFromName: 'OriginalSender',
                })
            );
            await waitUntil('group /add 3 👌 reaction', () =>
                reactionsForMessage(telegram, addMsgId).includes('👌')
            );

            const savedAdd = await getMessage(OFFLINE_CHAT_ID, addMsgId);
            expect(savedAdd !== null, '/add message is saved in telegram_messages');
            if (savedAdd === null) return;
            expect(savedAdd.text === '附带图片说明', 'command prefix is stripped from stored caption');
            expect(
                savedAdd.chatCommand !== null &&
                    readStoredChatCommand(savedAdd.chatCommand).mode === 'add',
                'chatCommand column marks row as mode=add'
            );
            expect(savedAdd.replyToId === target, 'replyToId points to target');
            expect(savedAdd.quoteText === '被引用片段', 'quoteText is preserved');
            expect(
                savedAdd.forwardOrigin === 'user OriginalSender',
                `forwardOrigin is preserved (got ${String(savedAdd.forwardOrigin)})`
            );
            expect(
                Boolean(savedAdd.mediaHint?.startsWith('a picture')),
                `photo mediaHint is captured (got ${String(savedAdd.mediaHint)})`
            );

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, addMsgId, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) ===
                    JSON.stringify([target, bystander1, bystander2, addMsgId]),
                `context tree holds target + 2 bystanders + /add (got ${JSON.stringify(idsOf(history))})`
            );
            expect(dsRequestCount === 0, 'idle group /add must NOT call AI model');
            expect(telegram.callsOf('sendMessage').length === 0, 'idle group /add sends no reply message');

            // 2. Private chat `/add r` must NOT trigger a reply even though DMs normally always reply
            telegram.reset();
            const dmChatId = 77_001;
            const dmMsg1 = await seedMessage({ chatId: dmChatId, text: '私聊历史1' });
            const dmMsg2 = await seedMessage({ chatId: dmChatId, text: '私聊历史2' });
            const dmAddId = takeMessageId();

            await bot.handleUpdate(
                makeUserMessageUpdate({
                    chatId: dmChatId,
                    messageId: dmAddId,
                    userId: 77_001,
                    firstName: 'PrivateAlice',
                    text: '/add r',
                    group: false,
                })
            );
            await waitUntil('DM /add r 👌 reaction', () =>
                reactionsForMessage(telegram, dmAddId).includes('👌')
            );
            const dmHistory = await queries.getRepliesHistory(dmChatId, dmAddId, {
                excludeSelf: false,
            });
            expect(
                idsOf(dmHistory).includes(dmMsg1) && idsOf(dmHistory).includes(dmMsg2),
                `DM /add r links recent messages (got ${JSON.stringify(idsOf(dmHistory))})`
            );
            expect(dsRequestCount === 0, 'DM /add r must NOT call AI model');
            expect(telegram.callsOf('sendMessage').length === 0, 'DM /add r sends no reply message');

            // 3. `/add <link>` splices another conversation cleanly
            telegram.reset();
            const otherRoot = await seedMessage({ text: '另一段对话根' });
            const otherChild = await seedMessage({ replyToId: otherRoot, text: '另一段对话续' });
            const chatShortId = String(OFFLINE_CHAT_ID).slice(4);
            const linkAddId = takeMessageId();

            await bot.handleUpdate(
                makeUserMessageUpdate({
                    chatId: OFFLINE_CHAT_ID,
                    messageId: linkAddId,
                    userId: 201,
                    firstName: 'Alice',
                    text: `/add https://t.me/c/${chatShortId}/${otherChild}`,
                    replyToMessageId: addMsgId,
                    replyToAuthorName: 'Alice',
                })
            );
            await waitUntil('/add <link> 👌 reaction', () =>
                reactionsForMessage(telegram, linkAddId).includes('👌')
            );
            const splicedHistory = await queries.getRepliesHistory(OFFLINE_CHAT_ID, linkAddId, {
                excludeSelf: false,
            });
            expect(
                idsOf(splicedHistory).includes(otherRoot) && idsOf(splicedHistory).includes(otherChild),
                'spliced conversation root and child are in the tree'
            );
            expect(dsRequestCount === 0, '/add <link> must NOT call AI model');
        },
    },
    {
        name: '/add failure and guard paths (help, missing target, paused chat, other bot)',
        body: async () => {
            clearInterjectionStoreForTests();
            clearContextRootCache();
            dsRequestCount = 0;

            const { bot, telegram } = createFakeBot();
            autoSave(bot);
            registerChatHandler(bot);

            // 1. Bare `/add` shows /add help notice (not stored in telegram_messages)
            const bareId = takeMessageId();
            await bot.handleUpdate(
                makeUserMessageUpdate({
                    chatId: OFFLINE_CHAT_ID,
                    messageId: bareId,
                    userId: 202,
                    text: '/add',
                })
            );
            await waitUntil('bare /add help notice', () =>
                telegram.callsOf('sendMessage').length === 1
            );
            const helpCall = telegram.callsOf('sendMessage')[0];
            const helpText = String(helpCall?.payload.text ?? '');
            const helpEntities = Array.isArray(helpCall?.payload.entities)
                ? helpCall.payload.entities
                : [];
            expect(
                helpCall?.payload.parse_mode === undefined &&
                    helpEntities.some(
                        (entity) =>
                            typeof entity === 'object' &&
                            entity !== null &&
                            Reflect.get(entity, 'type') === 'expandable_blockquote'
                    ),
                'bare /add help uses entities with expandable_blockquote and no legacy parse_mode'
            );
            expect(
                helpText.includes('/add') && helpText.includes('不会触发新回复'),
                `bare /add sends /add help copy (got ${helpText.slice(0, 80)})`
            );
            expect(
                reactionsForMessage(telegram, bareId).length === 0,
                'help path does not react 👌'
            );

            // 2. `/add 5` without reply target also shows /add help
            telegram.reset();
            const noTargetOutcome = await dealChatCommand(
                makeUserMessageCtx(telegram, {
                    chatId: OFFLINE_CHAT_ID,
                    messageId: takeMessageId(),
                    userId: 202,
                    text: '/add 5',
                })
            );
            expect(noTargetOutcome.type === 'help-shown', '/add 5 without reply target shows help');

            // 3. `/add@OtherBot 5` is ignored completely
            telegram.reset();
            const target = await seedMessage({ text: 'target for other bot' });
            const otherBotAddId = takeMessageId();
            await bot.handleUpdate(
                makeUserMessageUpdate({
                    chatId: OFFLINE_CHAT_ID,
                    messageId: otherBotAddId,
                    userId: 202,
                    text: '/add@SomeOtherBot 5',
                    replyToMessageId: target,
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(
                telegram.callsOf('sendMessage').length === 0 &&
                    reactionsForMessage(telegram, otherBotAddId).length === 0,
                '/add@OtherBot produces no notice and no reaction'
            );

            // 4. Paused chat reacts 😴 and skips /add linking
            telegram.reset();
            const pausedChatId = -1009998887771;
            const pausedTarget = await seedMessage({ chatId: pausedChatId, text: 'paused target' });
            const pausedBystander = await seedMessage({ chatId: pausedChatId, text: 'paused bystander' });
            await updateChatSettings({
                chatId: pausedChatId,
                patch: { paused: true },
                actor: { userId: 9001, isOwner: true },
            });
            try {
                const pausedAddId = takeMessageId();
                await bot.handleUpdate(
                    makeUserMessageUpdate({
                        chatId: pausedChatId,
                        messageId: pausedAddId,
                        userId: 202,
                        text: '/add 2',
                        replyToMessageId: pausedTarget,
                    })
                );
                await waitUntil('paused chat /add 😴 reaction', () =>
                    reactionsForMessage(telegram, pausedAddId).includes('😴')
                );
                const links = await queries.getLinkedMessageIds(pausedChatId, [pausedAddId]);
                expect(
                    (links.get(pausedAddId) ?? []).length === 0 &&
                        !idsOf([
                            ...(await queries.getRepliesHistory(pausedChatId, pausedAddId, {
                                excludeSelf: false,
                            })),
                        ]).includes(pausedBystander),
                    'paused chat does not execute /add link selection'
                );
            } finally {
                await updateChatSettings({
                    chatId: pausedChatId,
                    patch: { paused: false },
                    actor: { userId: 9001, isOwner: true },
                });
            }
            expect(dsRequestCount === 0, 'none of the guard paths call the AI model');
        },
    },
    {
        name: '/add during an active reply injects both the command and attached bystanders into the next tool round, without standalone buttons or extra replies',
        body: async () => {
            clearInterjectionStoreForTests();
            clearContextRootCache();
            dsRequestCount = 0;

            const { bot, telegram } = createFakeBot();
            autoSave(bot);
            registerChatHandler(bot);

            await updateChatSettings({
                chatId: OFFLINE_CHAT_ID,
                patch: { toolOverrides: { reaction: true } },
                actor: { userId: 9001, isOwner: true },
            });

            const standaloneCalls: number[] = [];
            setStandaloneReplyRunner(async (targetCtx) => {
                standaloneCalls.push(targetCtx.message?.message_id ?? -1);
            });

            const rootId = await seedMessage({ text: '请先对这条消息点个赞再回答我' });
            const bystander1 = await seedMessage({ text: '旁观线索A：答案是42' });
            const bystander2 = await seedMessage({ text: '旁观线索B：顺便提到蓝莓' });
            const addMsgId = takeMessageId();

            const capturedRoundBodies: Record<string, unknown>[] = [];
            let round = 0;

            scriptedDsReply = async (body) => {
                round += 1;
                capturedRoundBodies.push(body);
                if (round === 1) {
                    // While round 1 is about to call the reaction tool, user sends `/add 3 结合这两条补充`
                    await bot.handleUpdate(
                        makeUserMessageUpdate({
                            chatId: OFFLINE_CHAT_ID,
                            messageId: addMsgId,
                            userId: 301,
                            firstName: 'Alice',
                            text: '/add 3 结合这两条补充',
                            replyToMessageId: rootId,
                            replyToAuthorName: 'U1',
                        })
                    );
                    await waitUntil('/add waiting notice sent', () =>
                        telegram
                            .callsOf('sendMessage')
                            .some((call) => call.payload.text === INTERJECTION_WAITING_TEXT)
                    );

                    const waitingCall = telegram
                        .callsOf('sendMessage')
                        .find((call) => call.payload.text === INTERJECTION_WAITING_TEXT);
                    expect(
                        waitingCall?.payload.reply_markup === undefined,
                        '/add waiting notice carries NO [单独回复] button'
                    );

                    return (
                        `data: ${JSON.stringify({
                            id: 'ds-r1',
                            object: 'chat.completion.chunk',
                            created: 0,
                            model: 'deepseek-chat',
                            choices: [
                                {
                                    index: 0,
                                    delta: {
                                        role: 'assistant',
                                        tool_calls: [
                                            {
                                                index: 0,
                                                id: 'call_react_1',
                                                type: 'function',
                                                function: {
                                                    name: 'react_to_message',
                                                    arguments: JSON.stringify({
                                                        message_number: 1,
                                                        emoji: '👍',
                                                    }),
                                                },
                                            },
                                        ],
                                    },
                                    finish_reason: null,
                                },
                            ],
                        })}\n\n` +
                        `data: ${JSON.stringify({
                            id: 'ds-r1-end',
                            object: 'chat.completion.chunk',
                            created: 0,
                            model: 'deepseek-chat',
                            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                        })}\n\n` +
                        'data: [DONE]\n\n'
                    );
                }

                return (
                    `data: ${JSON.stringify({
                        id: 'ds-r2',
                        object: 'chat.completion.chunk',
                        created: 0,
                        model: 'deepseek-chat',
                        choices: [
                            {
                                index: 0,
                                delta: { role: 'assistant', content: '已结合42与蓝莓完成回答' },
                                finish_reason: 'stop',
                            },
                        ],
                    })}\n\n` + 'data: [DONE]\n\n'
                );
            };

            try {
                await executeReplyTurn({
                    ctx: makeUserMessageCtx(telegram, {
                        chatId: OFFLINE_CHAT_ID,
                        messageId: rootId,
                        userId: 301,
                        text: '请先对这条消息点个赞再回答我',
                    }),
                    logTag: 'offline-add-interject',
                    mode: { kind: 'new', userMessageId: rootId },
                });

                expect(round === 2, `expected 2 model rounds (got ${round})`);
                const round2Serialized = JSON.stringify(capturedRoundBodies[1] ?? {});
                expect(
                    round2Serialized.includes('旁观线索A：答案是42'),
                    'round 2 receives bystander 1 attached by /add 3'
                );
                expect(
                    round2Serialized.includes('旁观线索B：顺便提到蓝莓'),
                    'round 2 receives bystander 2 attached by /add 3'
                );
                expect(
                    round2Serialized.includes('结合这两条补充'),
                    'round 2 receives the prompt text of /add 3'
                );
                expect(
                    !round2Serialized.includes('/add 3'),
                    'raw `/add 3` syntax is stripped before reaching the model'
                );
                expect(
                    reactionsForMessage(telegram, addMsgId).includes('👀'),
                    'injected /add receives 👀 reaction'
                );
                expect(
                    !reactionsForMessage(telegram, addMsgId).includes('👌'),
                    'injected /add does not also post idle 👌 reaction'
                );
                expect(
                    telegram.callsOf('deleteMessage').length >= 1,
                    'transient waiting notice is deleted after injection'
                );
                expect(
                    standaloneCalls.length === 0,
                    'injected /add never spawns a standalone reply'
                );
                // Verify links are still persisted for future turns
                const linked = await queries.getLinkedMessageIds(OFFLINE_CHAT_ID, [addMsgId]);
                expect(
                    JSON.stringify(linked.get(addMsgId) ?? []) ===
                        JSON.stringify([bystander1, bystander2]),
                    'message_links remain persisted for subsequent context builds'
                );
            } finally {
                scriptedDsReply = null;
                setStandaloneReplyRunner(null);
                await updateChatSettings({
                    chatId: OFFLINE_CHAT_ID,
                    patch: { toolOverrides: null },
                    actor: { userId: 9001, isOwner: true },
                });
            }
        },
    },
    {
        name: '/add <link> replying directly to a streaming bot message expands the whole linked conversation into the live reply, and /add r respects video omission while preserving images',
        body: async () => {
            clearInterjectionStoreForTests();
            clearContextRootCache();
            const telegram = createFakeTelegram();

            const rootId = await seedMessage({ text: '主会话问题' });
            // Simulate an active streaming bot message (NOT persisted to telegram_messages yet)
            const session = await createSession(
                makeUserMessageCtx(telegram, {
                    chatId: OFFLINE_CHAT_ID,
                    messageId: rootId,
                    userId: 301,
                    text: '主会话问题',
                }),
                rootId,
                { model: 'deepseek-chat', commandType: 'chat', rootId }
            );
            expect(session !== null, 'streaming session created');
            if (session === null) return;
            const streamingBotMsgId = session.firstMessageId;
            const controller = new AbortController();
            const rootRow = await queries.getContextMessage(OFFLINE_CHAT_ID, rootId);
            if (!rootRow) throw new Error('missing rootRow');

            const channel = openInterjectionChannel({
                chatId: OFFLINE_CHAT_ID,
                firstMessageId: streamingBotMsgId,
                userMessageId: rootId,
                rootId,
                conversationRootIds: [rootId],
                capabilities: TEXT_VISION_CAPABILITIES,
                chatTitle: '测试群',
                signal: controller.signal,
                includedMessageIds: new Set([rootId]),
                contextNumbering: {
                    numberOf: new Map([[rootId, 1]]),
                    byId: new Map([[rootId, rootRow]]),
                },
                mutableContextIndex: new Map([
                    [
                        1,
                        {
                            number: 1,
                            messageId: rootId,
                            fromBot: false,
                            authorUserId: rootRow.userId,
                            authorName: rootRow.userName,
                            images: [],
                            imageCount: 0,
                        },
                    ],
                ]),
                displayNumbering: new Map([[1, rootId]]),
            });
            const hook = createInterjectionHook(channel);

            try {
                // Separate conversation with a user root + historical bot reply
                const otherRoot = await seedMessage({ text: '另一串开头：预算500' });
                const otherBotReply = await seedMessage({
                    replyToId: otherRoot,
                    text: '上次我回复过：建议选A方案',
                    fromBotSelf: true,
                    userName: 'K-ON',
                });
                const otherFollowUp = await seedMessage({
                    replyToId: otherBotReply,
                    text: '用户追问：A方案含税吗',
                });

                const chatShortId = String(OFFLINE_CHAT_ID).slice(4);
                const addLinkId = takeMessageId();
                const linkCtx = makeUserMessageCtx(telegram, {
                    chatId: OFFLINE_CHAT_ID,
                    messageId: addLinkId,
                    userId: 302,
                    firstName: 'Bob',
                    text: `/add https://t.me/c/${chatShortId}/${otherFollowUp} 参考这串`,
                    replyToMessageId: streamingBotMsgId,
                    replyToBot: true,
                });
                const parsedLink = parseChatCommand(linkCtx.message?.text, 'K-ON');
                if (parsedLink.type !== 'valid') throw new Error('unreachable');
                await db.saveMessage({
                    chatId: OFFLINE_CHAT_ID,
                    messageId: addLinkId,
                    userId: 302,
                    userName: 'Bob',
                    date: new Date(),
                    message: parsedLink.spec.prompt ?? '',
                    replyToId: streamingBotMsgId,
                    chatCommand: serializeChatCommand(parsedLink.spec),
                });

                const linkOutcome = await dealChatCommand(linkCtx);
                expect(linkOutcome.type === 'added' && linkOutcome.attached === 1, '/add <link> returns added');
                const acceptedLink = await tryRouteAndEnqueueInterjection(linkCtx, [], {
                    allowStandaloneFallback: false,
                });
                expect(acceptedLink, 'direct reply to streaming bot routes /add <link> via Rule 1');

                const drained1 = await hook.drainForNextRound(2);
                const drained1Text = drained1
                    .flatMap((turn) => turn.content)
                    .filter((part) => part.type === 'text')
                    .map((part) => part.text ?? '')
                    .join('\n');
                expect(
                    drained1Text.includes('另一串开头：预算500') &&
                        drained1Text.includes('上次我回复过：建议选A方案') &&
                        drained1Text.includes('[your earlier reply]') &&
                        drained1Text.includes('用户追问：A方案含税吗') &&
                        drained1Text.includes('参考这串'),
                    `drained /add <link> includes entire spliced thread including earlier bot reply (got:\n${drained1Text})`
                );
                hook.markInjected?.();

                // Now test `/add r` interjection: video omitted, image preserved
                const imgUid = `add-r-img-${takeMessageId()}`;
                const vidUid = `add-r-vid-${takeMessageId()}`;
                await db.putCachedMedia({
                    fileUniqueId: imgUid,
                    data: Buffer.from('png-bytes'),
                    sizeBytes: 9,
                    mime: 'image/png',
                    kind: 'image',
                });
                await db.putCachedMedia({
                    fileUniqueId: vidUid,
                    data: Buffer.from('mp4-bytes'),
                    sizeBytes: 9,
                    mime: 'video/mp4',
                    kind: 'video',
                    durationSeconds: 5,
                });
                const recentImg = await seedMessage({
                    text: '这是一张图',
                    mediaHint: 'a picture',
                    fileUniqueId: imgUid,
                });
                const recentVid = await seedMessage({
                    text: '这是一段视频',
                    mediaHint: 'a video',
                    fileUniqueId: vidUid,
                });
                const addRecentId = takeMessageId();
                const parsedRecent = parseChatCommand('/add r', 'K-ON');
                if (parsedRecent.type !== 'valid') throw new Error('unreachable');
                await db.saveMessage({
                    chatId: OFFLINE_CHAT_ID,
                    messageId: addRecentId,
                    userId: 302,
                    userName: 'Bob',
                    date: new Date(),
                    message: '',
                    replyToId: streamingBotMsgId,
                    chatCommand: serializeChatCommand(parsedRecent.spec),
                });
                await queries.saveMessageLinks(OFFLINE_CHAT_ID, addRecentId, [recentImg, recentVid]);

                const recentCtx = makeUserMessageCtx(telegram, {
                    chatId: OFFLINE_CHAT_ID,
                    messageId: addRecentId,
                    userId: 302,
                    firstName: 'Bob',
                    text: '/add r',
                    replyToMessageId: streamingBotMsgId,
                    replyToBot: true,
                });
                expect(
                    await tryRouteAndEnqueueInterjection(recentCtx, [], {
                        allowStandaloneFallback: false,
                    }),
                    '/add r enqueued into live channel'
                );

                const drained2 = await hook.drainForNextRound(3);
                const hasImage = drained2.some((turn) =>
                    turn.content.some((part) => part.type === 'image')
                );
                const hasVideo = drained2.some((turn) =>
                    turn.content.some((part) => part.type === 'media')
                );
                const drained2Text = drained2
                    .flatMap((turn) => turn.content)
                    .filter((part) => part.type === 'text')
                    .map((part) => part.text ?? '')
                    .join('\n');
                expect(hasImage, '/add r interjection preserves image bytes');
                expect(!hasVideo, '/add r interjection omits video bytes');
                expect(
                    drained2Text.includes('not included in this context, you cannot see it'),
                    '/add r interjection annotates omitted video'
                );
                hook.markInjected?.();
            } finally {
                hook.onLoopEnd?.();
                await Promise.all(channel.entries.map((entry) => entry.noticeReady));
                await stopResponse(session.chatId, session.firstMessageId);
            }
        },
    },
    {
        name: '/add that misses the final round cleans up its waiting notice, reacts 👌, and NEVER starts a standalone reply; unrelated trees and capped sessions also stay silent',
        body: async () => {
            clearInterjectionStoreForTests();
            clearContextRootCache();
            dsRequestCount = 0;

            const { bot, telegram } = createFakeBot();
            autoSave(bot);
            registerChatHandler(bot);

            await updateChatSettings({
                chatId: OFFLINE_CHAT_ID,
                patch: { toolOverrides: { reaction: true } },
                actor: { userId: 9001, isOwner: true },
            });

            const standaloneCalls: number[] = [];
            setStandaloneReplyRunner(async (targetCtx) => {
                standaloneCalls.push(targetCtx.message?.message_id ?? -1);
            });

            const rootA = await seedMessage({ text: '树A的提问' });
            const bystanderA = await seedMessage({ text: '树A旁观补充' });
            const rootB = await seedMessage({ text: '无关的树B' });
            const bystanderB = await seedMessage({ text: '树B旁观补充' });
            const lateAddId = takeMessageId();
            const treeBAddId = takeMessageId();
            const cappedAddId = takeMessageId();

            process.env.INTERJECTION_MAX_PER_SESSION = '1';

            scriptedDsReply = async () => {
                // 1. Late `/add` in tree A arrives during the final pure-text round -> accepted, but misses any further tool round
                await bot.handleUpdate(
                    makeUserMessageUpdate({
                        chatId: OFFLINE_CHAT_ID,
                        messageId: lateAddId,
                        userId: 401,
                        firstName: 'Alice',
                        text: '/add 2 顺便记一下',
                        replyToMessageId: rootA,
                        replyToAuthorName: 'U1',
                    })
                );
                await waitUntil('late /add waiting notice', () =>
                    telegram
                        .callsOf('sendMessage')
                        .some((call) => call.payload.text === INTERJECTION_WAITING_TEXT)
                );

                // 2. Second `/add` in tree A hits session cap=1 -> degrades to 👌 immediately without opening a reply
                await bot.handleUpdate(
                    makeUserMessageUpdate({
                        chatId: OFFLINE_CHAT_ID,
                        messageId: cappedAddId,
                        userId: 401,
                        firstName: 'Alice',
                        text: '/add 1 超出上限的补充',
                        replyToMessageId: rootA,
                        replyToAuthorName: 'U1',
                    })
                );
                await waitUntil('capped /add immediate 👌', () =>
                    reactionsForMessage(telegram, cappedAddId).includes('👌')
                );

                // 3. `/add` in unrelated tree B must NOT cross-tree interject -> immediate 👌
                await bot.handleUpdate(
                    makeUserMessageUpdate({
                        chatId: OFFLINE_CHAT_ID,
                        messageId: treeBAddId,
                        userId: 402,
                        firstName: 'Bob',
                        text: '/add 2',
                        replyToMessageId: rootB,
                        replyToAuthorName: 'U1',
                    })
                );
                await waitUntil('unrelated tree B /add immediate 👌', () =>
                    reactionsForMessage(telegram, treeBAddId).includes('👌')
                );

                return (
                    `data: ${JSON.stringify({
                        id: 'ds-final-only',
                        object: 'chat.completion.chunk',
                        created: 0,
                        model: 'deepseek-chat',
                        choices: [
                            {
                                index: 0,
                                delta: { role: 'assistant', content: '主回复已完成' },
                                finish_reason: 'stop',
                            },
                        ],
                    })}\n\n` + 'data: [DONE]\n\n'
                );
            };

            try {
                await executeReplyTurn({
                    ctx: makeUserMessageCtx(telegram, {
                        chatId: OFFLINE_CHAT_ID,
                        messageId: rootA,
                        userId: 401,
                        text: '树A的提问',
                    }),
                    logTag: 'offline-add-missed',
                    mode: { kind: 'new', userMessageId: rootA },
                });

                expect(
                    standaloneCalls.length === 0,
                    `missed /add must NEVER spawn a standalone reply (got ${JSON.stringify(standaloneCalls)})`
                );
                expect(
                    dsRequestCount === 1,
                    `only the original reply turn called the model (got ${dsRequestCount})`
                );
                expect(
                    reactionsForMessage(telegram, lateAddId).includes('👌'),
                    'missed /add is settled with 👌 reaction after channel close'
                );
                expect(
                    telegram.callsOf('deleteMessage').length >= 1,
                    'missed /add waiting notice is deleted cleanly'
                );
                expect(listAcceptingChannels(OFFLINE_CHAT_ID).length === 0, 'channel closed cleanly');

                // Links for both tree A and tree B remain in the database
                const linksA = await queries.getLinkedMessageIds(OFFLINE_CHAT_ID, [lateAddId]);
                expect(
                    (linksA.get(lateAddId) ?? []).includes(bystanderA),
                    'late /add links remain persisted on tree A'
                );
                const linksB = await queries.getLinkedMessageIds(OFFLINE_CHAT_ID, [treeBAddId]);
                expect(
                    (linksB.get(treeBAddId) ?? []).includes(bystanderB),
                    'tree B /add links remain persisted on tree B'
                );
            } finally {
                delete process.env.INTERJECTION_MAX_PER_SESSION;
                scriptedDsReply = null;
                setStandaloneReplyRunner(null);
                await updateChatSettings({
                    chatId: OFFLINE_CHAT_ID,
                    patch: { toolOverrides: null },
                    actor: { userId: 9001, isOwner: true },
                });
            }
        },
    },
];

const results: CaseResult[] = [];
try {
    for (const testCase of cases) {
        results.push(await runCase(testCase.name, testCase.body));
    }
} finally {
    await dsStub.close();
}

reportResults(results);
