/**
 * Offline cases for unified Markdown rendering/delivery (`markdown-message.ts`)
 * and recorded Markdown bot notices (`bot-notice-service.ts`).
 *
 * Run: npx tsx scripts/offline/markdown-message.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import {
    contextOf,
    createFakeTelegram,
    groupChat,
    messageUpdate,
    quietly,
    userOf,
} from './fake-telegram.mts';
import { GrammyError, InlineKeyboard } from 'grammy';
import type { Update } from 'grammy/types';
import { concatMessages } from 'telegram-md-entities';

process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_NAME = 'K-ON';
process.env.BOT_USER_ID = '7777';

const db = await setupOfflineDb();
const { Message } = db;
const {
    editMarkdown,
    editMarkdownVia,
    isRenderedMessage,
    renderExpandableBlock,
    renderTelegramMarkdown,
    replyMarkdown,
    sendMarkdownVia,
} = await import('../../src/telegram/markdown-message.js');
const {
    editMarkdownNotice,
    editMarkdownNoticeVia,
    sendMarkdownNotice,
    sendMarkdownNoticeVia,
} = await import('../../src/services/bot-notice-service.js');
const { boldText, codeText, plainText } = await import('../../src/telegram/formatters/entity-text.js');
const { TELEGRAM_MAX_LENGTH } = await import('../../src/telegram/formatters/message-budget.js');

const ALICE = { id: 6001, name: 'Alice' };

let nextChatId = -1009500000000;
const takeChatId = (): number => (nextChatId -= 1);

const callbackUpdateFor = (
    chatId: number,
    messageId: number,
    userId: number,
    data: string
): Update => ({
    update_id: takeMessageId(),
    callback_query: {
        id: `offline-md-cb-${messageId}`,
        from: userOf(userId),
        chat_instance: 'offline',
        data,
        message: {
            message_id: messageId,
            date: 0,
            chat: groupChat(chatId),
            from: userOf(7777),
            text: 'placeholder',
        },
    },
});

const entitiesOfPayload = (payload: Readonly<Record<string, unknown>> | undefined): unknown[] =>
    Array.isArray(payload?.entities) ? payload.entities : [];

const isDisabledPreview = (payload: Readonly<Record<string, unknown>> | undefined): boolean => {
    const preview = payload?.link_preview_options;
    return (
        typeof preview === 'object' &&
        preview !== null &&
        'is_disabled' in preview &&
        preview.is_disabled === true
    );
};

const cases: CaseResult[] = [];

cases.push(
    await runCase('renderTelegramMarkdown renders Markdown + <details> and passes RenderedMessage through', async () => {
        const md = [
            '**指令说明**',
            '',
            '<details>',
            '**常用示例**',
            '- `/pic 猫` — 文生图',
            '- [帮助](https://example.com)',
            '</details>',
        ].join('\n');

        expect(!isRenderedMessage(md), 'raw string is not a RenderedMessage');
        const rendered = renderTelegramMarkdown(md);
        expect(isRenderedMessage(rendered), 'rendered output is a RenderedMessage');
        expect(rendered.text.includes('指令说明'), 'heading text preserved');
        expect(rendered.text.includes('• /pic 猫 — 文生图'), 'list and inline code rendered cleanly');
        expect(!rendered.text.includes('<details>'), 'details tag stripped from plain text');
        expect(
            rendered.entities.some((entity) => entity.type === 'expandable_blockquote'),
            '<details> produces expandable_blockquote entity'
        );
        expect(
            rendered.entities.some((entity) => entity.type === 'code'),
            'inline code inside <details> is preserved'
        );
        expect(
            rendered.entities.some((entity) => entity.type === 'text_link' && entity.url === 'https://example.com'),
            'link inside <details> is preserved'
        );

        const prebuilt = concatMessages(boldText('状态：'), codeText('ok_1'));
        const passthrough = renderTelegramMarkdown(prebuilt);
        expect(passthrough === prebuilt, 'pre-built RenderedMessage passes through unchanged');
    })
);

cases.push(
    await runCase('renderExpandableBlock wraps dynamic text safely and flattens nested blocks', async () => {
        const rawStoryboard = '*italic?* _under_ ~strike~ `tick` <details>raw</details>';
        const block = renderExpandableBlock(plainText(rawStoryboard), '🎬 分镜');
        expect(block.text === `🎬 分镜\n${rawStoryboard}`, 'title + literal untrusted body preserved');
        expect(
            block.entities.some((entity) => entity.type === 'expandable_blockquote' && entity.offset === 0 && entity.length === block.text.length),
            'outer expandable_blockquote covers entire block'
        );
        expect(
            block.entities.some((entity) => entity.type === 'bold' && entity.offset === 0 && entity.length === '🎬 分镜'.length),
            'title is bold'
        );
        expect(block.entities.length === 2, 'untrusted characters created no stray entities');

        const withCodeFence = renderExpandableBlock('before\n```ts\nconst x = 1;\n```');
        expect(
            withCodeFence.entities.every((entity) => entity.type !== 'pre'),
            'nested pre block is flattened inside expandable_blockquote'
        );

        const titleOnly = renderExpandableBlock(plainText(''), '仅标题');
        expect(titleOnly.text === '仅标题', 'empty body with title keeps title only');

        const empty = renderExpandableBlock(plainText(''));
        expect(empty.text === '' && empty.entities.length === 0, 'empty body without title stays empty');
    })
);

cases.push(
    await runCase('replyMarkdown sends entities, disables link previews by default, and allows override', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: takeMessageId(), userId: ALICE.id, text: '/help' }),
            telegram
        );

        const delivered = await replyMarkdown(ctx, '**你好** `/help` https://example.com');
        expect(delivered.messages.length === 1, 'sent one message');
        expect(delivered.text === '你好 /help https://example.com', 'returns clean plain text');

        const firstCall = telegram.callsOf('sendMessage').at(-1);
        expect(firstCall?.payload.parse_mode === undefined, 'does not send parse_mode');
        expect(entitiesOfPayload(firstCall?.payload).length === 2, 'sends rendered entities');
        expect(isDisabledPreview(firstCall?.payload), 'link preview disabled by default');

        await replyMarkdown(ctx, '纯文本无实体', { link_preview_options: { is_disabled: false } });
        const secondCall = telegram.callsOf('sendMessage').at(-1);
        expect(secondCall?.payload.entities === undefined, 'omits entities when none exist');
        const preview = secondCall?.payload.link_preview_options;
        expect(
            typeof preview === 'object' && preview !== null && 'is_disabled' in preview && preview.is_disabled === false,
            'explicit link_preview_options overrides default'
        );
    })
);

cases.push(
    await runCase('replyMarkdown and sendMarkdownVia split long messages with reply_parameters on first and reply_markup on last', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const triggerId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: triggerId, userId: ALICE.id, text: '/help' }),
            telegram
        );

        const longMarkdown = Array.from(
            { length: 90 },
            (_, idx) => `- 第 ${idx + 1} 条：\`/cmd-${idx + 1}\` ${'详细说明文本'.repeat(8)}`
        ).join('\n');
        const keyboard = new InlineKeyboard().text('确定', 'ok');

        const delivered = await replyMarkdown(ctx, longMarkdown, {
            reply_parameters: { message_id: triggerId },
            reply_markup: keyboard,
        });

        const calls = telegram.callsOf('sendMessage');
        expect(calls.length >= 2, `split into multiple chunks (got ${calls.length})`);
        expect(delivered.messages.length === calls.length, 'returns every sent message');
        expect(calls[0]?.payload.reply_parameters !== undefined, 'reply_parameters attached to first chunk');
        expect(calls[0]?.payload.reply_markup === undefined, 'reply_markup omitted from non-last chunk');
        expect(calls[calls.length - 1]?.payload.reply_parameters === undefined, 'reply_parameters omitted from follow-up chunk');
        expect(calls[calls.length - 1]?.payload.reply_markup !== undefined, 'reply_markup attached to last chunk');
        for (const call of calls) {
            const text = typeof call.payload.text === 'string' ? call.payload.text : '';
            expect(text.length <= TELEGRAM_MAX_LENGTH, `chunk length ${text.length} within budget`);
            expect(isDisabledPreview(call.payload), 'every chunk disables link preview by default');
        }

        telegram.reset();
        const viaDelivered = await sendMarkdownVia(telegram.api, chatId, longMarkdown, {
            reply_parameters: { message_id: triggerId },
            reply_markup: keyboard,
        });
        const viaCalls = telegram.callsOf('sendMessage');
        expect(viaCalls.length >= 2, `sendMarkdownVia also splits (got ${viaCalls.length})`);
        expect(viaDelivered.messages.length === viaCalls.length, 'sendMarkdownVia returns all messages');
        expect(viaCalls[0]?.payload.reply_parameters !== undefined, 'sendMarkdownVia reply_parameters on first chunk');
        expect(viaCalls[viaCalls.length - 1]?.payload.reply_markup !== undefined, 'sendMarkdownVia reply_markup on last chunk');
    })
);

cases.push(
    await runCase('400 entity refusal retries once as plain text while keeping options on send and edit', async () => {
        const chatId = takeChatId();
        const triggerId = takeMessageId();
        const keyboard = new InlineKeyboard().text('重试', 'retry');
        const telegram = createFakeTelegram({
            refuse: (call) =>
                call.payload.entities !== undefined
                    ? { error_code: 400, description: 'Bad Request: ENTITY_BOUNDS_INVALID' }
                    : null,
        });

        const ctx = contextOf(
            messageUpdate({ chatId, messageId: triggerId, userId: ALICE.id, text: '/help' }),
            telegram
        );

        const delivered = await quietly(() =>
            replyMarkdown(ctx, '**粗体** `/cmd`', {
                reply_parameters: { message_id: triggerId },
                reply_markup: keyboard,
            })
        );
        expect(delivered.messages.length === 1, 'fallback reply delivered');
        const sendCalls = telegram.callsOf('sendMessage');
        expect(sendCalls.length === 2, `attempted entities then plain fallback (got ${sendCalls.length})`);
        expect(sendCalls[0]?.payload.entities !== undefined, 'first attempt carried entities');
        expect(sendCalls[1]?.payload.entities === undefined, 'fallback omitted entities');
        expect(sendCalls[1]?.payload.reply_parameters !== undefined, 'fallback preserved reply_parameters');
        expect(sendCalls[1]?.payload.reply_markup !== undefined, 'fallback preserved reply_markup');
        expect(isDisabledPreview(sendCalls[1]?.payload), 'fallback preserved link_preview_options');

        telegram.reset();
        const cbMsgId = takeMessageId();
        const cbCtx = contextOf(callbackUpdateFor(chatId, cbMsgId, ALICE.id, 'act'), telegram);
        const edited = await quietly(() =>
            editMarkdown(cbCtx, '**更新完成**', { reply_markup: keyboard })
        );
        expect(edited.text === '更新完成', 'editMarkdown returned rendered message');
        const editCalls = telegram.callsOf('editMessageText');
        expect(editCalls.length === 2, `edit attempted entities then plain fallback (got ${editCalls.length})`);
        expect(editCalls[0]?.payload.entities !== undefined, 'first edit carried entities');
        expect(editCalls[1]?.payload.entities === undefined, 'fallback edit omitted entities');
        expect(editCalls[1]?.payload.reply_markup !== undefined, 'fallback edit preserved reply_markup');
    })
);

cases.push(
    await runCase('editMarkdown and editMarkdownVia rethrow "message is not modified" and non-400 errors without retrying', async () => {
        const chatId = takeChatId();
        const msgId = takeMessageId();

        const notModifiedTg = createFakeTelegram({
            refuse: () => ({
                error_code: 400,
                description: 'Bad Request: message is not modified: specified new message content is exactly the same',
            }),
        });
        const cbCtx = contextOf(callbackUpdateFor(chatId, msgId, ALICE.id, 'noop'), notModifiedTg);

        let caughtNotModified: unknown = null;
        try {
            await editMarkdown(cbCtx, '**未变化**');
        } catch (error) {
            caughtNotModified = error;
        }
        expect(caughtNotModified instanceof GrammyError, 'rethrew GrammyError on message is not modified');
        expect(notModifiedTg.callsOf('editMessageText').length === 1, 'did NOT retry on message is not modified');

        notModifiedTg.reset();
        let caughtViaNotModified: unknown = null;
        try {
            await editMarkdownVia(notModifiedTg.api, chatId, msgId, '**未变化**');
        } catch (error) {
            caughtViaNotModified = error;
        }
        expect(caughtViaNotModified instanceof GrammyError, 'editMarkdownVia rethrew message is not modified');
        expect(notModifiedTg.callsOf('editMessageText').length === 1, 'editMarkdownVia did NOT retry');

        const forbiddenTg = createFakeTelegram({
            refuse: () => ({ error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
        });
        let caughtForbidden: unknown = null;
        try {
            await sendMarkdownVia(forbiddenTg.api, chatId, '**你好**');
        } catch (error) {
            caughtForbidden = error;
        }
        expect(caughtForbidden instanceof GrammyError, 'rethrew 403 error');
        expect(forbiddenTg.callsOf('sendMessage').length === 1, 'did NOT retry 403');
    })
);

cases.push(
    await runCase('editMarkdownVia clamps overflow text to a single message with ellipsis', async () => {
        const chatId = takeChatId();
        const msgId = takeMessageId();
        const telegram = createFakeTelegram();
        const huge = `**标题**\n${'甲乙丙丁戊己庚辛'.repeat(700)}`;

        const fitted = await editMarkdownVia(telegram.api, chatId, msgId, huge);
        expect(fitted.text.length <= TELEGRAM_MAX_LENGTH, `clamped length ${fitted.text.length} <= ${TELEGRAM_MAX_LENGTH}`);
        expect(fitted.text.endsWith('…'), 'clamped edit ends with ellipsis');
        const call = telegram.callsOf('editMessageText').at(-1);
        expect(call?.payload.text === fitted.text, 'API received exact clamped text');
    })
);

cases.push(
    await runCase('sendMarkdownNotice and sendMarkdownNoticeVia record clean plain text in DB and never throw', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const cmdId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: cmdId, userId: ALICE.id, text: '/help' }),
            telegram
        );

        const ok = await sendMarkdownNotice(ctx, '**帮助**\n\n<details>\n使用 `/pic 猫` 生成图片\n</details>');
        expect(ok, 'sendMarkdownNotice returned true');

        const sendCall = telegram.callsOf('sendMessage').at(-1);
        expect(entitiesOfPayload(sendCall?.payload).some((entity) => typeof entity === 'object' && entity !== null && 'type' in entity && entity.type === 'expandable_blockquote'), 'sent expandable_blockquote entity');

        const row = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(row !== null, 'recorded in telegram_messages');
        expect(row?.text === '帮助\n\n使用 /pic 猫 生成图片', `clean plain text stored (got ${JSON.stringify(row?.text)})`);
        expect(row?.replyToId === cmdId, 'linked to triggering command');

        const chatId2 = takeChatId();
        const trigger2 = takeMessageId();
        const okVia = await sendMarkdownNoticeVia(telegram.api, chatId2, trigger2, '失败：`超时`');
        expect(okVia, 'sendMarkdownNoticeVia returned true');
        const row2 = await Message.findOne({ where: { chatId: chatId2, fromBotSelf: true } });
        expect(row2?.text === '失败：超时', 'sendMarkdownNoticeVia stored clean plain text');
        expect(row2?.replyToId === trigger2, 'sendMarkdownNoticeVia linked replyToId');

        const failingTg = createFakeTelegram({
            refuse: () => ({ error_code: 403, description: 'Forbidden' }),
        });
        const failingCtx = contextOf(
            messageUpdate({ chatId: takeChatId(), messageId: takeMessageId(), userId: ALICE.id, text: '/help' }),
            failingTg
        );
        const failed = await quietly(() => sendMarkdownNotice(failingCtx, '**不会抛错**'));
        expect(failed === false, 'sendMarkdownNotice returns false instead of throwing on failure');
    })
);

cases.push(
    await runCase('editMarkdownNotice and editMarkdownNoticeVia edit with entities and update stored clean text', async () => {
        const chatId = takeChatId();
        const telegram = createFakeTelegram();
        const cmdId = takeMessageId();
        const ctx = contextOf(
            messageUpdate({ chatId, messageId: cmdId, userId: ALICE.id, text: '/model' }),
            telegram
        );

        await sendMarkdownNotice(ctx, '当前模型：`gpt-5`');
        const initialRow = await Message.findOne({ where: { chatId, fromBotSelf: true } });
        expect(initialRow !== null, 'initial notice recorded');
        const noticeMsgId = initialRow?.messageId ?? 0;

        const edited = await editMarkdownNotice(ctx, noticeMsgId, '切换为：`gemini-3`');
        expect(edited, 'editMarkdownNotice returned true');
        const updatedRow = await Message.findOne({ where: { chatId, messageId: noticeMsgId } });
        expect(updatedRow?.text === '切换为：gemini-3', 'DB row updated with clean plain text');

        const editedVia = await editMarkdownNoticeVia(telegram.api, chatId, noticeMsgId, '**已重置**：`default`');
        expect(editedVia, 'editMarkdownNoticeVia returned true');
        const updatedRow2 = await Message.findOne({ where: { chatId, messageId: noticeMsgId } });
        expect(updatedRow2?.text === '已重置：default', 'editMarkdownNoticeVia updated DB row');

        const notModTg = createFakeTelegram({
            refuse: () => ({ error_code: 400, description: 'Bad Request: message is not modified' }),
        });
        const notModOk = await quietly(() =>
            editMarkdownNoticeVia(notModTg.api, chatId, noticeMsgId, '**未改动**')
        );
        expect(notModOk === false, 'editMarkdownNoticeVia returns false on message is not modified without throwing');
        expect(notModTg.callsOf('editMessageText').length === 1, 'no retry on message is not modified');
    })
);

reportResults(cases);
