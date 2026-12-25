/**
 * Offline cases for bot notices: a command reply (/model, /chat help, /help,
 * /pic errors) is written as the bot's own row, so `/chat` contexts, reply
 * trees and the panel can see it. The "long replies split into several
 * messages" concern does not apply here: a notice is one Telegram message and
 * an AI reply is stored once, under its first message id.
 *
 * Run: npx tsx scripts/offline/bot-notice.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import {
    contextOf,
    createFakeBot,
    createFakeTelegram,
    groupChat,
    messageUpdate,
    quietly,
    userOf,
} from './fake-telegram.mts';
import type { Update } from 'grammy/types';
import type { ChatRow } from '../../src/db/queries/panel-registry.js';

// Read when a notice is recorded, not at import time
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_NAME = 'K-ON';
process.env.BOT_USER_ID = '7777';

const db = await setupOfflineDb();
const { Message, queries } = db;
const { sendBotNotice, sendBotNoticeVia, updateBotNotice, updateBotNoticeVia } = await import('../../src/services/bot-notice-service.js');
const { writeBotMessageRow, BotResponse, ButtonState } = await import('../../src/db/index.js');
const { dealChatCommand } = await import('../../src/reply/commands/chat-command.js');
const { serializeChatCommand } = await import('../../src/reply/commands/chat-command-parser.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { buildConversationTreeView } = await import('../../src/panel/views/conversation-tree.js');
const { menuLoad } = await import('../../src/cmd/menu.js');
const { registerModelCommand } = await import('../../src/cmd/commands/model.js');

const BOT_USER_ID = 7777;
const ALICE = { id: 5001, name: 'Alice' };

/** A fresh chat per case, so one case's rows never leak into another's range */
let nextChatId = -1009000000000;
const takeChatId = (): number => (nextChatId -= 1);

/** A text update that replies to `replyToMessageId` (what `/chat` needs) */
const replyUpdate = (input: {
    chatId: number;
    messageId: number;
    userId: number;
    text: string;
    replyToMessageId: number;
}): Update => {
    const update = messageUpdate({
        chatId: input.chatId,
        messageId: input.messageId,
        userId: input.userId,
        text: input.text,
    });
    if (update.message) {
        update.message.reply_to_message = {
            message_id: input.replyToMessageId,
            date: Math.floor(Date.now() / 1000),
            chat: groupChat(input.chatId),
            from: userOf(input.userId),
            text: 'the replied-to message',
            // A replied-to message never nests its own reply
            reply_to_message: undefined,
        };
    }
    return update;
};

/** A button press on bot message `messageId` */
const callbackUpdateFor = (
    chatId: number,
    messageId: number,
    userId: number,
    data: string
): Update => ({
    update_id: takeMessageId(),
    callback_query: {
        id: `offline-callback-${messageId}`,
        from: userOf(userId),
        chat_instance: 'offline',
        data,
        message: {
            message_id: messageId,
            date: 0,
            chat: groupChat(chatId),
            from: { id: BOT_USER_ID, is_bot: true, first_name: 'K-ON', username: 'AfterSchoolTeatimeBot' },
            text: '当前模型：`gemini-4-argon`',
        },
    },
});

/** One user message row, written directly (no Telegram path involved) */
const seedUserMessage = async (
    chatId: number,
    messageId: number,
    options: { text: string; replyToId?: number | null; chatCommand?: string | null }
): Promise<void> => {
    await Message.create({
        chatId,
        messageId,
        fromBotSelf: false,
        userId: ALICE.id,
        date: new Date(),
        userName: ALICE.name,
        text: options.text,
        quoteText: null,
        file: null,
        fileMime: null,
        fileUniqueId: null,
        replyToId: options.replyToId ?? null,
        chatCommand: options.chatCommand ?? null,
        modelParts: null,
        mediaHint: null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
};

/** One notice row exactly as the service writes it */
const seedNotice = async (
    chatId: number,
    messageId: number,
    replyToId: number | null,
    text: string
): Promise<void> => {
    await writeBotMessageRow({
        chatId,
        messageId,
        replyToId,
        date: new Date(),
        text,
        modelParts: null,
        file: null,
        fileMime: null,
    });
};

const textOfTurn = (turn: { content: ReadonlyArray<{ text?: string }> }): string =>
    turn.content.map((part) => part.text ?? '').join('\n');

const cases: CaseResult[] = [];

cases.push(
    await runCase("a notice is sent unchanged and recorded as the bot's own row", async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const commandId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: commandId, userId: ALICE.id, text: '/model gemini-4-argon' }),
            telegram
        );

        const text = '切换为：`gemini-4-argon`';
        const sent = await sendBotNotice(ctx, text, { parse_mode: 'Markdown' });
        expect(sent, 'the notice was sent');

        const call = telegram.callsOf('sendMessage').at(-1);
        expect(call?.payload.text === text, 'the text is passed through verbatim');
        expect(call?.payload.parse_mode === 'Markdown', 'the parse mode is passed through');
        expect(call?.payload.reply_parameters === undefined, 'the visible message gains no reply link');

        const row = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(row !== null, 'the notice was recorded');
        expect(row?.text === text, 'with the same text');
        expect(row?.replyToId === commandId, 'answering the command message');
        expect(row?.userName === 'K-ON', 'under the bot name');
        expect(row?.userId === BOT_USER_ID, 'and the bot user id');
        expect(
            (row?.messageId ?? 0) > 500_000,
            `under the id Telegram returned for it, not the trigger id (got ${row?.messageId})`
        );
        const ageMs = Date.now() - new Date(row?.date ?? 0).getTime();
        expect(ageMs >= 0 && ageMs < 10_000, `recorded with a current date (age ${ageMs}ms)`);
    })
);

cases.push(
    await runCase('a notice sent from an Api-only caller is recorded too', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const triggerId = takeMessageId();

        const sent = await sendBotNoticeVia(telegram.api, chatId, triggerId, '生成视频失败：测试');
        expect(sent, 'the notice was sent');

        const row = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(row?.text === '生成视频失败：测试', 'the text is recorded');
        expect(row?.replyToId === triggerId, 'answering the triggering message');
    })
);

cases.push(
    await runCase('the /chat help is recorded as clean entity-rendered text with expandable details', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const commandId = takeMessageId();
        const previousUserName = process.env.BOT_USER_NAME;
        // Underscore in bot username must never break rendering
        process.env.BOT_USER_NAME = 'k_on_test_bot';
        try {
            const ctx = contextOf(
                messageUpdate({ chatId, messageId: commandId, userId: ALICE.id, text: '/chat' }),
                telegram
            );

            const outcome = await quietly(() => dealChatCommand(ctx));
            expect(outcome.type === 'help-shown', `bare /chat shows the help (got ${outcome.type})`);

            const call = telegram.callsOf('sendMessage').at(-1);
            expect(call?.payload.parse_mode === undefined, 'sends with entities, not legacy parse_mode');
            const entities = Array.isArray(call?.payload.entities) ? call.payload.entities : [];
            expect(
                entities.some(
                    (entity) =>
                        typeof entity === 'object' &&
                        entity !== null &&
                        Reflect.get(entity, 'type') === 'expandable_blockquote'
                ),
                'long parameter guide and examples are collapsed into an expandable_blockquote'
            );

            const row = await Message.findOne({ where: { chatId, fromBotSelf: true } });
            expect(row !== null, 'the help message was recorded');
            expect(
                (row?.text ?? '').startsWith('/chat 仅在需要添加上下文时使用'),
                `with clean rendered help text (got ${JSON.stringify(row?.text?.slice(0, 40))})`
            );
            expect(
                (row?.text ?? '').includes('@k_on_test_bot') && !(row?.text ?? '').includes('**'),
                'bot mention is preserved verbatim and no raw ** markdown remains'
            );
            expect(row?.replyToId === commandId, 'answering the /chat command');
        } finally {
            process.env.BOT_USER_NAME = previousUserName;
        }
    })
);

cases.push(
    await runCase('the /add help uses entities with expandable details and no legacy parse_mode', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const commandId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: commandId, userId: ALICE.id, text: '/add' }),
            telegram
        );

        const outcome = await quietly(() => dealChatCommand(ctx));
        expect(outcome.type === 'help-shown', `bare /add shows the help (got ${outcome.type})`);

        const call = telegram.callsOf('sendMessage').at(-1);
        expect(call?.payload.parse_mode === undefined, '/add help sends with entities, not parse_mode');
        const entities = Array.isArray(call?.payload.entities) ? call.payload.entities : [];
        expect(
            entities.some(
                (entity) =>
                    typeof entity === 'object' &&
                    entity !== null &&
                    Reflect.get(entity, 'type') === 'expandable_blockquote'
            ),
            '/add help collapses details into an expandable_blockquote'
        );
        const sentText = typeof call?.payload.text === 'string' ? call.payload.text : '';
        expect(
            sentText.startsWith('/add 语法与 /chat 相同') && !sentText.includes('**'),
            `clean rendered /add help (got ${JSON.stringify(sentText.slice(0, 40))})`
        );
    })
);

cases.push(
    await runCase('a /chat summon counts a bot notice among the messages it attaches', async () => {
        const chatId = takeChatId();
        const target = takeMessageId();
        const modelCommand = takeMessageId();
        const notice = takeMessageId();
        const chatCommand = takeMessageId();

        await seedUserMessage(chatId, target, { text: 'opencode go' });
        await seedUserMessage(chatId, modelCommand, { text: '/model@AfterSchoolTeatimeBot' });
        await seedNotice(chatId, notice, modelCommand, '切换为：`gemini-4-argon`');
        await seedUserMessage(chatId, chatCommand, {
            replyToId: target,
            text: '/chat 3',
            chatCommand: serializeChatCommand({
                selection: { type: 'count', count: 3 },
                userScope: { type: 'anyone', limit: Infinity },
                prompt: null,
            }),
        });

        const telegram = createFakeTelegram();
        const ctx = contextOf(
            replyUpdate({
                chatId,
                messageId: chatCommand,
                userId: ALICE.id,
                text: '/chat 3',
                replyToMessageId: target,
            }),
            telegram
        );

        const outcome = await quietly(() => dealChatCommand(ctx));
        expect(outcome.type === 'ready', `a valid summon is ready (got ${outcome.type})`);

        const linked = await queries.getLinkedMessageIds(chatId, [chatCommand]);
        const attached = linked.get(chatCommand) ?? [];
        expect(attached.includes(notice), 'the bot notice is one of the attached messages');
        expect(attached.includes(modelCommand), 'the command message is attached as any other message');
    })
);

cases.push(
    await runCase('a context quotes the notice and pulls in the command it answers', async () => {
        const chatId = takeChatId();
        const target = takeMessageId();
        const modelCommand = takeMessageId();
        const notice = takeMessageId();
        const chatCommand = takeMessageId();

        await seedUserMessage(chatId, target, { text: 'opencode go' });
        await seedUserMessage(chatId, modelCommand, { text: '/model@AfterSchoolTeatimeBot' });
        await seedNotice(chatId, notice, modelCommand, '切换为：`gemini-4-argon`');
        await seedUserMessage(chatId, chatCommand, {
            replyToId: target,
            text: '/chat 1',
            chatCommand: serializeChatCommand({
                selection: { type: 'count', count: 1 },
                userScope: { type: 'anyone', limit: Infinity },
                prompt: null,
            }),
        });
        // The notice was attached by the /chat command; its command message was not
        await queries.saveMessageLinks(chatId, chatCommand, [notice]);

        const commandRow = await Message.findOne({ where: { chatId, messageId: chatCommand } });
        if (!commandRow) throw new Error('seeded /chat command not found');

        const { messages } = await quietly(() => buildContext(commandRow));
        const assistantTurn = messages.find((turn) => turn.role === 'assistant');
        expect(assistantTurn !== undefined, 'the notice is an assistant turn');
        if (!assistantTurn) throw new Error('assistant turn missing');
        expect(
            /^\[#\d+\]\n/.test(textOfTurn(assistantTurn)),
            `the turn carries its context number (got ${JSON.stringify(textOfTurn(assistantTurn))})`
        );
        expect(
            textOfTurn(assistantTurn).includes('切换为：`gemini-4-argon`'),
            `the notice text is quoted (got ${JSON.stringify(textOfTurn(assistantTurn))})`
        );
        expect(
            messages.some(
                (turn) => turn.role === 'user' && textOfTurn(turn).includes('/model@AfterSchoolTeatimeBot')
            ),
            'the command message the notice answers is pulled into the context'
        );
    })
);

cases.push(
    await runCase('/model records its overview and keeps the edited menu in step', async () => {
        const chatId = takeChatId();
        const { bot, telegram } = createFakeBot();
        registerModelCommand(bot);
        menuLoad(bot);

        const commandId = takeMessageId();
        await quietly(() =>
            bot.handleUpdate(
                messageUpdate({ chatId, messageId: commandId, userId: ALICE.id, text: '/model' })
            )
        );

        const overview = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(overview !== null, 'the /model overview was recorded');
        expect((overview?.text ?? '').includes('当前模型：'), 'with the overview text');
        expect(overview?.replyToId === commandId, 'answering the /model command');

        const menuMessageId = overview?.messageId;
        if (menuMessageId === undefined) throw new Error('recorded overview has no message id');

        // A button press edits that same message in place: the stored text must follow
        telegram.reset();
        await quietly(() =>
            bot.handleUpdate(
                callbackUpdateFor(chatId, menuMessageId, ALICE.id, 'mdl:gemini-4-argon')
            )
        );

        const switched = await Message.findOne({ where: { chatId, messageId: menuMessageId } });
        expect(
            (switched?.text ?? '').includes('切换为：'),
            `the edited menu text replaces the stored overview (got ${JSON.stringify(switched?.text)})`
        );
        expect(switched?.replyToId === commandId, 'and keeps answering the /model command');
    })
);

cases.push(
    await runCase('/model <id> records the switch itself', async () => {
        const chatId = takeChatId();
        const { bot } = createFakeBot();
        registerModelCommand(bot);

        const commandId = takeMessageId();
        await quietly(() =>
            bot.handleUpdate(
                messageUpdate({
                    chatId,
                    messageId: commandId,
                    userId: ALICE.id,
                    text: '/model my-offline-model',
                })
            )
        );

        const row = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(row !== null, 'the switch was recorded');
        expect((row?.text ?? '').includes('切换为：'), 'with the switch text');
        expect((row?.text ?? '').includes('my-offline-model'), 'naming the new model');
        expect(row?.replyToId === commandId, 'answering the /model command');
    })
);

cases.push(
    await runCase('an edited message is recorded once and later updates rewrite that row', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const triggerId = takeMessageId();
        const editedMessageId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: triggerId, userId: ALICE.id, text: '/picgrok cat' }),
            telegram
        );

        // The generation commands turn their "Processing..." placeholder into the
        // error notice: no row exists yet, the edit creates it
        await updateBotNotice(ctx, editedMessageId, '生成图片失败：第一次', triggerId);
        const first = await Message.findOne({ where: { chatId, messageId: editedMessageId } });
        expect(first !== null, 'a message edited into a notice is recorded');
        expect(first?.fromBotSelf === true, "as the bot's own row");
        expect(first?.replyToId === triggerId, 'answering the triggering command');
        expect(first?.text === '生成图片失败：第一次', 'with the text it was edited to');

        // A second edit rewrites the same row (the /model menu's buttons do this)
        await updateBotNotice(ctx, editedMessageId, '生成图片失败：第二次');
        const rows = await Message.findAll({ where: { chatId, messageId: editedMessageId } });
        expect(rows.length === 1, 'one message id keeps exactly one row');
        expect(rows[0]?.text === '生成图片失败：第二次', 'with the latest text');
        expect(rows[0]?.replyToId === triggerId, 'and the original reply target');
    })
);

cases.push(
    await runCase('an edit from an Api-only caller is recorded with the same guards', async () => {
        const chatId = takeChatId();
        const triggerId = takeMessageId();
        const editedMessageId = takeMessageId();
        const telegram = createFakeTelegram();

        // A generation placeholder turned into a failure: no row exists yet
        await updateBotNoticeVia(telegram.api, chatId, editedMessageId, '生成图片失败：测试', triggerId);
        const first = await Message.findOne({ where: { chatId, messageId: editedMessageId } });
        expect(first !== null, 'the edit is recorded');
        expect(first?.fromBotSelf === true, "as the bot's own row");
        expect(first?.text === '生成图片失败：测试', 'with the text it was edited to');
        expect(first?.replyToId === triggerId, 'answering the triggering message');

        // A later edit of the same message rewrites that row, not a second one
        await updateBotNoticeVia(telegram.api, chatId, editedMessageId, '生成图片失败：第二次');
        const rows = await Message.findAll({ where: { chatId, messageId: editedMessageId } });
        expect(rows.length === 1, 'one message id keeps exactly one row');
        expect(rows[0]?.text === '生成图片失败：第二次', 'with the latest text');
        expect(rows[0]?.replyToId === triggerId, 'and the original reply target');

        // A user's message is never overwritten...
        const userMessageId = takeMessageId();
        await seedUserMessage(chatId, userMessageId, { text: '一条用户消息' });
        await updateBotNoticeVia(telegram.api, chatId, userMessageId, '不该出现');
        const userRow = await Message.findOne({ where: { chatId, messageId: userMessageId } });
        expect(userRow?.text === '一条用户消息', "a user's message keeps its text");
        expect(userRow?.fromBotSelf === false, 'and is not turned into a bot row');

        // ...and neither is the first message of an AI reply (finalize owns that row)
        const replyId = takeMessageId();
        await BotResponse.create({
            chatId,
            messageId: replyId,
            userMessageId: triggerId,
            currentVersionIndex: 0,
            versions: '[]',
            buttonState: ButtonState.NONE,
            metadata: '{}',
        });
        await updateBotNoticeVia(telegram.api, chatId, replyId, '不该覆盖 AI 回复');
        const aiRow = await Message.findOne({ where: { chatId, messageId: replyId } });
        expect(aiRow === null, 'an AI reply is left to the finalize path');
    })
);

cases.push(
    await runCase('the panel tree renders a notice node with no reply detail to open', async () => {
        const chatId = takeChatId();
        const root = takeMessageId();
        const notice = takeMessageId();
        await seedUserMessage(chatId, root, { text: 'the starting point' });
        await seedNotice(chatId, notice, root, '切换为：`gemini-4-argon`');

        const chat: ChatRow = {
            chatId,
            type: 'supergroup',
            title: '测试群',
            username: null,
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
        };
        const view = await quietly(() => buildConversationTreeView(chat, 'observer', root));
        const node = view.nodes.find((candidate) => candidate.messageId === notice);
        expect(node !== undefined, 'the notice is a node of the tree');
        if (node === undefined) throw new Error('notice node missing');
        if (node.kind !== 'bot') throw new Error(`expected a bot node, got ${node.kind}`);
        expect(node.reply.versionCount === 0, 'with no stored reply versions');
        expect(node.reply.text === '切换为：`gemini-4-argon`', 'and the row text as its body');
    })
);

cases.push(
    await runCase('a plain notice longer than Telegram 4096 limit splits into multiple chunks and records full text', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const commandId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: commandId, userId: ALICE.id, text: '/hubtoken scan' }),
            telegram
        );

        const lines = Array.from({ length: 120 }, (_, i) => `- #${10000 + i} channel-${i} (0.5x)：未通过（测试超长巡检报告分段发送能力）`);
        const longText = ['Hub 渠道指纹巡检', ...lines].join('\n');
        expect(longText.length > 4096, `fixture exceeds 4096 chars (got ${longText.length})`);

        const sent = await sendBotNotice(ctx, longText);
        expect(sent, 'long notice sent successfully');

        const calls = telegram.callsOf('sendMessage');
        expect(calls.length >= 2, `split into multiple Telegram messages (got ${calls.length})`);
        for (const call of calls) {
            const chunkText = String(call.payload.text ?? '');
            expect(chunkText.length > 0 && chunkText.length <= 4096, `each chunk fits <= 4096 (got ${chunkText.length})`);
        }

        const row = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(row?.text === longText, 'full notice text recorded under first sent message');
    })
);

reportResults(cases);
