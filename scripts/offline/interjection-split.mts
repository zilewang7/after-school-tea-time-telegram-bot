/**
 * Offline behavioral tests for active-interjection extra split:
 * 1. Active trigger interjection committed -> entities single-message reply splits to bottom,
 *    edits firstMessageId to `[已被此回复插话](t.me/c/...)` with disabled preview & no buttons,
 *    places final buttons on the new bottom message, and persists `interjectionSplit: true`.
 * 2. Active trigger interjection committed -> rich reply splits to fresh bottom rich message
 *    and edits firstMessageId to the redirect link.
 * 3. Active trigger interjection committed -> media-only reply keeps firstMessageId as the
 *    redirect link to the sent media message (instead of deleting firstMessageId).
 * 4. Passive reply-tree context only -> does NOT split.
 * 5. Context-only `/add` (`allowStandaloneFallback: false`) committed -> does NOT split.
 * 6. Promoted (`promoted_standalone`) or missed (`fallback_standalone`) interjection -> does NOT split.
 * 7. Private chat (`chatId > 0`) with active interjection -> splits to bottom and edits
 *    firstMessageId to plain text `已被此回复插话` (no `t.me/c/` entity).
 * 8. `refreshToFinalState` on an `interjectionSplit: true` version preserves the redirect stub
 *    at `firstMessageId` and refreshes the body message at `messageIds[1]`.
 *
 * Run: OFFLINE_DEBUG_HANDLES=1 pnpm test:offline interjection-split
 */
import { Context } from 'grammy';
import type { Update } from 'grammy/types';
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import {
    BOT_ME,
    createFakeTelegram,
    endOpenReplies,
    trackReply,
    type FakeTelegram,
    type TelegramCall,
} from './fake-telegram.mts';

process.env.EDIT_COORDINATOR_TIME_SCALE = '0.01';
process.env.OWNER_USER_ID = '9001';

await setupOfflineDb();

const { getBotResponse } = await import('../../src/db/index.js');
const { markPendingEditWhileProcessing } = await import('../../src/state.js');
const { createChatContext, sendFinalResponse } = await import('../../src/reply/response-handler.js');
const { isMediaOnlyVersion } = await import('../../src/services/bot-message/version-replay-helpers.js');
const { refreshToFinalState } = await import('../../src/services/bot-message/state-refresher.js');
const { INTERJECTION_SPLIT_NOTICE_TEXT, telegramMessageUrl } = await import(
    '../../src/telegram/message-link.js'
);
const {
    claimPendingInterjections,
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    createInterjectionHook,
    openInterjectionChannel,
    recordDrainedMessagesAndClaimCovered,
    tryEnqueueInterjection,
    tryPromoteInterjectionToStandalone,
} = await import('../../src/reply/interjection/index.js');

const SUPERGROUP_CHAT_BASE = -1001999000000;
const results: CaseResult[] = [];
let nextUpdateId = 30_000;

const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
);

const DEFAULT_CAPABILITIES = {
    supportsClientTools: true,
    supportsImageInput: false,
    supportsMediaInput: false,
    supportsAudioInput: false,
    supportsImageOutput: false,
    supportsThinking: false,
    supportsGoogleSearch: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    isImageGenerationModel: false,
};

const makeUserCtx = (
    telegram: FakeTelegram,
    input: {
        readonly chatId: number;
        readonly messageId: number;
        readonly userId: number;
        readonly text: string;
        readonly privateChat?: boolean;
    }
): Context => {
    const chat = input.privateChat
        ? { id: input.chatId, type: 'private' as const, first_name: 'Alice' }
        : { id: input.chatId, type: 'supergroup' as const, title: '插话测试群' };
    const update: Update = {
        update_id: (nextUpdateId += 1),
        message: {
            message_id: input.messageId,
            date: Math.floor(Date.now() / 1000),
            chat,
            from: { id: input.userId, is_bot: false, first_name: `U${input.userId}` },
            text: input.text,
        },
    };
    return new Context(update, telegram.api, BOT_ME);
};

const makeChannelForSession = (input: {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly userMessageId: number;
    readonly signal: AbortSignal;
    readonly onInjectedCommitted: (ids: readonly number[]) => void;
    readonly onActiveInterjectionCommitted: (ids: readonly number[]) => void;
}) =>
    openInterjectionChannel({
        chatId: input.chatId,
        firstMessageId: input.firstMessageId,
        userMessageId: input.userMessageId,
        rootId: input.userMessageId,
        conversationRootIds: [input.userMessageId],
        capabilities: DEFAULT_CAPABILITIES,
        chatTitle: '插话测试群',
        signal: input.signal,
        includedMessageIds: new Set([input.userMessageId]),
        contextNumbering: { numberOf: new Map([[input.userMessageId, 1]]), byId: new Map() },
        mutableContextIndex: new Map(),
        displayNumbering: new Map([[1, input.userMessageId]]),
        onInjectedCommitted: input.onInjectedCommitted,
        onActiveInterjectionCommitted: input.onActiveInterjectionCommitted,
    });

const makeAiResponse = (overrides?: Partial<{
    text: string;
    images: Buffer[];
    streamEnded: boolean;
}>) => ({
    text: overrides?.text ?? '最终回复内容',
    thinkingText: '',
    images: overrides?.images ?? [],
    streamEnded: overrides?.streamEnded ?? true,
});

const editsForMessage = (telegram: FakeTelegram, messageId: number): TelegramCall[] =>
    telegram.callsOf('editMessageText').filter((call) => call.payload.message_id === messageId);

const markupEditsForMessage = (telegram: FakeTelegram, messageId: number): TelegramCall[] =>
    telegram.callsOf('editMessageReplyMarkup').filter((call) => call.payload.message_id === messageId);

// 1. Active trigger interjection committed -> entities single-message splits to fresh bottom message
results.push(
    await runCase('active trigger interjection splits entities reply to bottom and redirects stub', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 101;
        const userMsgId = takeMessageId();
        const interjectionMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '原问题' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        const channel = makeChannelForSession({
            chatId,
            firstMessageId,
            userMessageId: userMsgId,
            signal: chatContext.session.streamController.signal,
            onInjectedCommitted: (ids) => {
                chatContext.session.interjectionMessageIds = [...ids];
            },
            onActiveInterjectionCommitted: (ids) => {
                chatContext.session.activeInterjectionAnchorIds = [...ids];
            },
        });
        const hook = createInterjectionHook(channel);

        const anchorCtx = makeUserCtx(telegram, {
            chatId,
            messageId: interjectionMsgId,
            userId: 1002,
            text: '@bot 顺便问一句',
        });
        const enq = tryEnqueueInterjection(channel, {
            anchorCtx,
            anchorMessageId: interjectionMsgId,
            earlierMessageIds: [],
            senderUserId: 1002,
            allowStandaloneFallback: true,
            startNoticeSend: async () => null,
        });
        expect(enq.accepted && !enq.alreadyIncluded, 'active interjection enqueued');
        claimPendingInterjections(channel, 2);
        recordDrainedMessagesAndClaimCovered(channel, [interjectionMsgId], 2);
        hook.markInjected?.();
        closeInterjectionChannel(channel);

        expect(
            JSON.stringify(chatContext.session.activeInterjectionAnchorIds) ===
                JSON.stringify([interjectionMsgId]),
            `activeInterjectionAnchorIds recorded (got ${JSON.stringify(chatContext.session.activeInterjectionAnchorIds)})`
        );

        // Simulate user editing original message while processing so final buttons are applied
        markPendingEditWhileProcessing(chatId, userMsgId);

        chatContext.session.textBuffer = '合并插话后的最终回复';
        await sendFinalResponse(chatContext, makeAiResponse({ text: '合并插话后的最终回复' }));

        const sentMessages = telegram.callsOf('sendMessage');
        // sentMessages[0] is placeholder (firstMessageId), sentMessages[1] is the new bottom message
        expect(sentMessages.length === 2, `expected 2 sendMessage calls (got ${sentMessages.length})`);
        const newMsgId = chatContext.session.messageIds[1];
        expect(
            newMsgId !== undefined && newMsgId !== firstMessageId,
            `new bottom message sent (first=${firstMessageId}, new=${newMsgId})`
        );
        if (newMsgId === undefined) return;

        const stubEdit = editsForMessage(telegram, firstMessageId).at(-1);
        expect(stubEdit !== undefined, 'firstMessageId was edited to redirect stub');
        expect(
            stubEdit?.payload.text === INTERJECTION_SPLIT_NOTICE_TEXT,
            `stub text is ${INTERJECTION_SPLIT_NOTICE_TEXT} (got ${String(stubEdit?.payload.text)})`
        );
        const expectedUrl = telegramMessageUrl(chatId, newMsgId);
        expect(expectedUrl !== undefined, 'supergroup url built');
        expect(
            JSON.stringify(stubEdit?.payload.entities) ===
                JSON.stringify([
                    {
                        type: 'text_link',
                        offset: 0,
                        length: INTERJECTION_SPLIT_NOTICE_TEXT.length,
                        url: expectedUrl,
                    },
                ]),
            `stub has text_link entity to ${expectedUrl} (got ${JSON.stringify(stubEdit?.payload.entities)})`
        );
        expect(
            JSON.stringify(stubEdit?.payload.link_preview_options) === JSON.stringify({ is_disabled: true }),
            `stub disables link preview (got ${JSON.stringify(stubEdit?.payload.link_preview_options)})`
        );
        expect(
            stubEdit?.payload.reply_markup === undefined,
            `stub edit clears buttons (got ${JSON.stringify(stubEdit?.payload.reply_markup)})`
        );
        expect(
            markupEditsForMessage(telegram, firstMessageId).length === 0,
            'no final buttons applied to firstMessageId'
        );
        expect(
            markupEditsForMessage(telegram, newMsgId).length === 1,
            `final buttons land on new bottom message ${newMsgId}`
        );

        const stored = await getBotResponse(chatId, firstMessageId);
        const version = stored?.getCurrentVersion();
        expect(
            JSON.stringify(version?.messageIds) === JSON.stringify([firstMessageId, newMsgId]),
            `stored version.messageIds is [first, new] (got ${JSON.stringify(version?.messageIds)})`
        );
        expect(
            version?.currentMessageId === newMsgId,
            `stored currentMessageId is ${newMsgId} (got ${version?.currentMessageId})`
        );
        expect(version?.interjectionSplit === true, 'stored version.interjectionSplit is true');
    })
);

// 2. Active trigger interjection committed -> rich reply splits to fresh bottom rich message
results.push(
    await runCase('active trigger interjection splits rich reply to bottom and redirects stub', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 102;
        const userMsgId = takeMessageId();
        const interjectionMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '富文本问题' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: true });
        expect(chatContext !== null, 'rich chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        chatContext.session.activeInterjectionAnchorIds = [interjectionMsgId];
        chatContext.session.textBuffer = '**富文本**最终回复';

        await sendFinalResponse(chatContext, makeAiResponse({ text: '**富文本**最终回复' }));

        const richSends = telegram.callsOf('sendRichMessage');
        expect(richSends.length === 1, `expected 1 sendRichMessage (got ${richSends.length})`);

        const newMsgId = chatContext.session.messageIds[1];
        expect(
            newMsgId !== undefined && newMsgId !== firstMessageId,
            `new rich bottom message sent (first=${firstMessageId}, new=${newMsgId})`
        );
        if (newMsgId === undefined) return;

        const stubEdit = editsForMessage(telegram, firstMessageId).at(-1);
        const expectedUrl = telegramMessageUrl(chatId, newMsgId);
        expect(
            stubEdit?.payload.text === INTERJECTION_SPLIT_NOTICE_TEXT &&
                JSON.stringify(stubEdit?.payload.entities) ===
                    JSON.stringify([
                        {
                            type: 'text_link',
                            offset: 0,
                            length: INTERJECTION_SPLIT_NOTICE_TEXT.length,
                            url: expectedUrl,
                        },
                    ]),
            `firstMessageId edited to redirect link (got ${JSON.stringify(stubEdit?.payload)})`
        );

        const stored = await getBotResponse(chatId, firstMessageId);
        const version = stored?.getCurrentVersion();
        expect(
            JSON.stringify(version?.messageIds) === JSON.stringify([firstMessageId, newMsgId]) &&
                version?.interjectionSplit === true &&
                version?.delivery === 'rich',
            `rich split version persisted cleanly (got ${JSON.stringify({ messageIds: version?.messageIds, interjectionSplit: version?.interjectionSplit, delivery: version?.delivery })})`
        );
    })
);

// 3. Active trigger interjection committed -> media-only reply keeps firstMessageId as redirect link
results.push(
    await runCase('active trigger interjection keeps firstMessageId as redirect for media-only reply', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 103;
        const userMsgId = takeMessageId();
        const interjectionMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '画张图' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'media-only chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        chatContext.session.activeInterjectionAnchorIds = [interjectionMsgId];
        chatContext.session.textBuffer = '';

        await sendFinalResponse(chatContext, makeAiResponse({ text: '', images: [ONE_PIXEL_PNG] }));

        const deletedFirst = telegram
            .callsOf('deleteMessage')
            .some((call) => call.payload.message_id === firstMessageId);
        expect(!deletedFirst, 'firstMessageId must NOT be deleted on interjection-split media-only reply');

        const photoSends = telegram.callsOf('sendPhoto');
        expect(photoSends.length === 1, `expected 1 sendPhoto call (got ${photoSends.length})`);

        const mediaMsgId = chatContext.session.messageIds[1];
        expect(
            mediaMsgId !== undefined && mediaMsgId !== firstMessageId,
            `media message id recorded after stub (messageIds=${JSON.stringify(chatContext.session.messageIds)})`
        );
        if (mediaMsgId === undefined) return;

        const stubEdit = editsForMessage(telegram, firstMessageId).at(-1);
        const expectedUrl = telegramMessageUrl(chatId, mediaMsgId);
        expect(
            stubEdit?.payload.text === INTERJECTION_SPLIT_NOTICE_TEXT &&
                JSON.stringify(stubEdit?.payload.entities) ===
                    JSON.stringify([
                        {
                            type: 'text_link',
                            offset: 0,
                            length: INTERJECTION_SPLIT_NOTICE_TEXT.length,
                            url: expectedUrl,
                        },
                    ]),
            `firstMessageId edited to redirect to media message ${mediaMsgId}`
        );

        const stored = await getBotResponse(chatId, firstMessageId);
        const version = stored?.getCurrentVersion();
        expect(version !== null && version !== undefined, 'stored version exists');
        if (version !== null && version !== undefined) {
            expect(version.interjectionSplit === true, 'version.interjectionSplit is true');
            expect(
                isMediaOnlyVersion(version) === false,
                'isMediaOnlyVersion returns false when interjectionSplit is true'
            );
        }
    })
);

// 4. Passive reply-tree context only (no active trigger interjection) -> does NOT split
results.push(
    await runCase('passive reply-tree context alone does NOT trigger split', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 104;
        const userMsgId = takeMessageId();
        const passiveMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '原问题' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        const channel = makeChannelForSession({
            chatId,
            firstMessageId,
            userMessageId: userMsgId,
            signal: chatContext.session.streamController.signal,
            onInjectedCommitted: (ids) => {
                chatContext.session.interjectionMessageIds = [...ids];
            },
            onActiveInterjectionCommitted: (ids) => {
                chatContext.session.activeInterjectionAnchorIds = [...ids];
            },
        });
        const hook = createInterjectionHook(channel);

        // Passive drain only: no trigger entry enqueued
        recordDrainedMessagesAndClaimCovered(channel, [passiveMsgId], 2);
        hook.markInjected?.();
        closeInterjectionChannel(channel);

        expect(
            JSON.stringify(chatContext.session.interjectionMessageIds) === JSON.stringify([passiveMsgId]),
            'passive message recorded in interjectionMessageIds'
        );
        expect(
            (chatContext.session.activeInterjectionAnchorIds?.length ?? 0) === 0,
            'passive message NOT recorded in activeInterjectionAnchorIds'
        );

        chatContext.session.textBuffer = '普通原地回复';
        await sendFinalResponse(chatContext, makeAiResponse({ text: '普通原地回复' }));

        expect(
            telegram.callsOf('sendMessage').length === 1,
            'only placeholder sendMessage called (no split)'
        );
        const firstEdit = editsForMessage(telegram, firstMessageId).at(-1);
        expect(
            firstEdit?.payload.text === '普通原地回复',
            `firstMessageId edited in place (got ${String(firstEdit?.payload.text)})`
        );

        const stored = await getBotResponse(chatId, firstMessageId);
        const version = stored?.getCurrentVersion();
        expect(
            JSON.stringify(version?.messageIds) === JSON.stringify([firstMessageId]) &&
                version?.interjectionSplit === undefined,
            'stored version stays single-message without interjectionSplit'
        );
    })
);

// 5. Context-only `/add` (`allowStandaloneFallback: false`) committed -> does NOT split
results.push(
    await runCase('context-only /add interjection committed does NOT trigger split', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 105;
        const userMsgId = takeMessageId();
        const addMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '原问题' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        const channel = makeChannelForSession({
            chatId,
            firstMessageId,
            userMessageId: userMsgId,
            signal: chatContext.session.streamController.signal,
            onInjectedCommitted: (ids) => {
                chatContext.session.interjectionMessageIds = [...ids];
            },
            onActiveInterjectionCommitted: (ids) => {
                chatContext.session.activeInterjectionAnchorIds = [...ids];
            },
        });
        const hook = createInterjectionHook(channel);

        const addCtx = makeUserCtx(telegram, { chatId, messageId: addMsgId, userId: 1002, text: '/add 补充材料' });
        const enq = tryEnqueueInterjection(channel, {
            anchorCtx: addCtx,
            anchorMessageId: addMsgId,
            earlierMessageIds: [],
            senderUserId: 1002,
            allowStandaloneFallback: false,
            startNoticeSend: async () => null,
        });
        expect(enq.accepted && !enq.alreadyIncluded, '/add entry enqueued');
        claimPendingInterjections(channel, 2);
        recordDrainedMessagesAndClaimCovered(channel, [addMsgId], 2);
        hook.markInjected?.();
        closeInterjectionChannel(channel);

        expect(
            (chatContext.session.activeInterjectionAnchorIds?.length ?? 0) === 0,
            '/add does NOT add to activeInterjectionAnchorIds'
        );

        chatContext.session.textBuffer = '带上/add的原地回复';
        await sendFinalResponse(chatContext, makeAiResponse({ text: '带上/add的原地回复' }));

        expect(telegram.callsOf('sendMessage').length === 1, 'no extra bottom message sent for /add');
        const stored = await getBotResponse(chatId, firstMessageId);
        expect(stored?.getCurrentVersion()?.interjectionSplit === undefined, 'interjectionSplit absent');
    })
);

// 6. Promoted (`promoted_standalone`) or missed (`fallback_standalone`) interjection -> does NOT split
results.push(
    await runCase('promoted_standalone and fallback_standalone interjections do NOT trigger split', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 106;
        const userMsgId = takeMessageId();
        const promotedMsgId = takeMessageId();
        const missedMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '原问题' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        const channel = makeChannelForSession({
            chatId,
            firstMessageId,
            userMessageId: userMsgId,
            signal: chatContext.session.streamController.signal,
            onInjectedCommitted: (ids) => {
                chatContext.session.interjectionMessageIds = [...ids];
            },
            onActiveInterjectionCommitted: (ids) => {
                chatContext.session.activeInterjectionAnchorIds = [...ids];
            },
        });
        const hook = createInterjectionHook(channel);

        // Entry 1: promoted to standalone via [单独回复]
        const promotedCtx = makeUserCtx(telegram, {
            chatId,
            messageId: promotedMsgId,
            userId: 1002,
            text: '@bot 单独回我',
        });
        const enqPromoted = tryEnqueueInterjection(channel, {
            anchorCtx: promotedCtx,
            anchorMessageId: promotedMsgId,
            earlierMessageIds: [],
            senderUserId: 1002,
            allowStandaloneFallback: true,
            startNoticeSend: async () => null,
        });
        expect(enqPromoted.accepted && !enqPromoted.alreadyIncluded, 'promoted entry enqueued');
        if (enqPromoted.accepted && !enqPromoted.alreadyIncluded) {
            const promoted = tryPromoteInterjectionToStandalone(enqPromoted.entry.id, 1002, true, false);
            expect(promoted.kind === 'promoted', 'entry promoted to standalone');
        }

        // Even if a round commits while promoted entry exists, it must not mark active interjection
        claimPendingInterjections(channel, 2);
        hook.markInjected?.();

        // Entry 2: arrives after last round and falls back on channel close
        const missedCtx = makeUserCtx(telegram, {
            chatId,
            messageId: missedMsgId,
            userId: 1003,
            text: '@bot 晚了一步',
        });
        const enqMissed = tryEnqueueInterjection(channel, {
            anchorCtx: missedCtx,
            anchorMessageId: missedMsgId,
            earlierMessageIds: [],
            senderUserId: 1003,
            allowStandaloneFallback: true,
            startNoticeSend: async () => null,
        });
        expect(enqMissed.accepted && !enqMissed.alreadyIncluded, 'missed entry enqueued');

        closeInterjectionChannel(channel);
        expect(channel.fallbackQueue.length === 1, 'missed entry moved to fallbackQueue');
        expect(
            (chatContext.session.activeInterjectionAnchorIds?.length ?? 0) === 0,
            'neither promoted nor fallback entry added to activeInterjectionAnchorIds'
        );

        chatContext.session.textBuffer = '未发生插话分拆';
        await sendFinalResponse(chatContext, makeAiResponse({ text: '未发生插话分拆' }));

        expect(telegram.callsOf('sendMessage').length === 1, 'no split message sent');
        const stored = await getBotResponse(chatId, firstMessageId);
        expect(stored?.getCurrentVersion()?.interjectionSplit === undefined, 'interjectionSplit absent');
    })
);

// 7. Private chat (`chatId > 0`) with active interjection -> splits and uses plain text stub
results.push(
    await runCase('private chat active interjection splits to bottom with plain text redirect stub', async () => {
        clearInterjectionStoreForTests();
        const chatId = 778899;
        const userMsgId = takeMessageId();
        const interjectionMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, {
            chatId,
            messageId: userMsgId,
            userId: chatId,
            text: '私聊问题',
            privateChat: true,
        });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'private chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        chatContext.session.activeInterjectionAnchorIds = [interjectionMsgId];
        chatContext.session.textBuffer = '私聊底部新回复';

        await sendFinalResponse(chatContext, makeAiResponse({ text: '私聊底部新回复' }));

        expect(telegram.callsOf('sendMessage').length === 2, 'private chat split sends bottom message');
        const stubEdit = editsForMessage(telegram, firstMessageId).at(-1);
        expect(
            stubEdit?.payload.text === INTERJECTION_SPLIT_NOTICE_TEXT,
            `private stub text is plain ${INTERJECTION_SPLIT_NOTICE_TEXT}`
        );
        expect(
            Array.isArray(stubEdit?.payload.entities) ? stubEdit.payload.entities.length === 0 : stubEdit?.payload.entities === undefined,
            `private stub has no t.me/c/ link entity (got ${JSON.stringify(stubEdit?.payload.entities)})`
        );
        expect(
            JSON.stringify(stubEdit?.payload.link_preview_options) === JSON.stringify({ is_disabled: true }),
            'private stub disables link preview'
        );
    })
);

// 8. `refreshToFinalState` on an `interjectionSplit: true` version preserves stub and refreshes body
results.push(
    await runCase('refreshToFinalState preserves redirect stub and refreshes body message', async () => {
        clearInterjectionStoreForTests();
        const chatId = SUPERGROUP_CHAT_BASE - 108;
        const userMsgId = takeMessageId();
        const interjectionMsgId = takeMessageId();
        const telegram = createFakeTelegram();

        const ctx = makeUserCtx(telegram, { chatId, messageId: userMsgId, userId: 1001, text: '需要刷新' });
        const chatContext = await createChatContext(ctx, { model: 'deepseek-chat', richReplies: false });
        expect(chatContext !== null, 'chatContext created');
        if (chatContext === null) return;
        trackReply(chatContext);

        const firstMessageId = chatContext.session.firstMessageId;
        chatContext.session.activeInterjectionAnchorIds = [interjectionMsgId];
        chatContext.session.textBuffer = '刷新后的正文';

        await sendFinalResponse(chatContext, makeAiResponse({ text: '刷新后的正文' }));

        const bodyMsgId = chatContext.session.messageIds[1];
        expect(bodyMsgId !== undefined && bodyMsgId !== firstMessageId, 'split delivered body message');
        if (bodyMsgId === undefined) return;

        // Fresh FakeTelegram to observe only what refreshToFinalState sends
        const refreshTelegram = createFakeTelegram();
        const refreshed = await refreshToFinalState(refreshTelegram.api, chatId, firstMessageId);
        expect(refreshed === true, 'refreshToFinalState returned true');

        const bodyEdit = editsForMessage(refreshTelegram, bodyMsgId).at(-1);
        expect(
            bodyEdit?.payload.text === '刷新后的正文',
            `body message ${bodyMsgId} refreshed with final text (got ${String(bodyEdit?.payload.text)})`
        );

        const stubEdit = editsForMessage(refreshTelegram, firstMessageId).at(-1);
        const expectedUrl = telegramMessageUrl(chatId, bodyMsgId);
        expect(
            stubEdit?.payload.text === INTERJECTION_SPLIT_NOTICE_TEXT &&
                JSON.stringify(stubEdit?.payload.entities) ===
                    JSON.stringify([
                        {
                            type: 'text_link',
                            offset: 0,
                            length: INTERJECTION_SPLIT_NOTICE_TEXT.length,
                            url: expectedUrl,
                        },
                    ]),
            `redirect stub ${firstMessageId} preserved on refresh (got ${JSON.stringify(stubEdit?.payload)})`
        );
        expect(
            refreshTelegram.callsOf('sendMessage').length === 0 &&
                refreshTelegram.callsOf('deleteMessage').length === 0,
            'refresh neither sent extra messages nor deleted the stub'
        );

        const stored = await getBotResponse(chatId, firstMessageId);
        const version = stored?.getCurrentVersion();
        expect(
            JSON.stringify(version?.messageIds) === JSON.stringify([firstMessageId, bodyMsgId]) &&
                version?.currentMessageId === bodyMsgId,
            `stored version messageIds preserved after refresh (got ${JSON.stringify(version?.messageIds)})`
        );
    })
);

endOpenReplies();
clearInterjectionStoreForTests();
reportResults(results);
