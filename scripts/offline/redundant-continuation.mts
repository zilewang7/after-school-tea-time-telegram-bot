/**
 * Offline behavioral tests for avoiding redundant `（续）` continuation messages:
 * 1. Active interjection committed + long thinking (thinkingLink): streaming does not
 *    emit the link or send `（续）`; sendFinalResponse delivers bottom messages cleanly
 *    with zero deleteMessage calls.
 * 2. Active interjection committed + long overflowing body: streaming does not open
 *    `（续）` continuations; sendFinalResponse delivers all chunks at the bottom with
 *    zero deleteMessage calls.
 * 3. `done` chunk carrying final text after thinkingLink activation does not send `（续）`.
 * 4. Whitespace-only text chunk after thinkingLink activation does not emit the link
 *    or send `（续）`.
 * 5. Normal thinkingLink emit (no interjection) flushes the already-received body text
 *    onto the new continuation immediately without waiting for the 500ms throttle.
 *
 * Run: OFFLINE_DEBUG_HANDLES=1 pnpm test:offline redundant-continuation
 */
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.WEBAPP_BOT_SHORT_NAME = 'panel';
process.env.EDIT_COORDINATOR_TIME_SCALE = '0.01';
delete process.env.THINKING_LINK;

import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import {
    contextOf,
    createFakeTelegram,
    endOpenReplies,
    messageUpdate,
    quietly,
    trackReply,
    waitUntil,
} from './fake-telegram.mts';
import type { StreamChunk } from '../../src/ai/types.js';

await setupOfflineDb();

const responseHandler = await import('../../src/reply/response-handler.js');
const { CONTINUATION_PLACEHOLDER } = await import('../../src/shared/reply-copy.js');
const { INTERJECTION_SPLIT_NOTICE_TEXT } = await import('../../src/telegram/message-link.js');
const { THINKING_LINK_LABEL } = await import('../../src/telegram/formatters/thinking-link.js');

const SUPERGROUP_CHAT_BASE = -1001888000000;
const USER_ID = 603421700;
const MODEL = 'gemini-4-argon';
const results: CaseResult[] = [];

const payloadText = (payload: Record<string, unknown>): string =>
    typeof payload.text === 'string' ? payload.text : '';

const longThinking = (): string =>
    Array.from(
        { length: 28 },
        (_, i) => `**步骤 ${i + 1}**\n\n${'认真思考中，整理上下文与工具输出。'.repeat(10)}`
    ).join('\n\n');

const longBody = (): string =>
    Array.from(
        { length: 30 },
        (_, i) => `第 ${i + 1} 段正文：${'这是较长的最终回复内容，用来触发流式字符上限分片。'.repeat(8)}`
    ).join('\n\n');

const streamOf = async function* (chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
    for (const chunk of chunks) {
        yield chunk;
    }
};

const startReply = async (chatId: number) => {
    const telegram = createFakeTelegram();
    const userMessageId = takeMessageId();
    const ctx = contextOf(messageUpdate({ chatId, userId: USER_ID, messageId: userMessageId, text: '测试' }), telegram);
    const chatContext = await quietly(() =>
        responseHandler.createChatContext(ctx, { model: MODEL, richReplies: false })
    );
    if (chatContext === null) throw new Error('createChatContext returned null');
    trackReply(chatContext);
    return { telegram, chatContext, firstMessageId: chatContext.session.firstMessageId };
};

// 1. Active interjection + thinkingLink: zero `（续）`, zero deleteMessage
results.push(
    await runCase('active interjection + thinkingLink skips streaming （续） and deletes nothing', async () => {
        const started = await startReply(SUPERGROUP_CHAT_BASE - 1);
        const { telegram, chatContext, firstMessageId } = started;
        chatContext.session.activeInterjectionAnchorIds = [takeMessageId()];

        const chunks: StreamChunk[] = [
            { type: 'thinking', content: longThinking() },
            { type: 'text', content: '插话后的最终回复正文。' },
            { type: 'done' },
        ];
        const response = await quietly(() => responseHandler.processStream(streamOf(chunks), chatContext, 0));

        const continuationSends = telegram
            .callsOf('sendMessage')
            .filter((call) => payloadText(call.payload) === CONTINUATION_PLACEHOLDER);
        expect(
            continuationSends.length === 0,
            `no （续） sent during streaming (got ${continuationSends.length})`
        );
        expect(
            chatContext.session.thinkingLink?.emitted === false,
            'thinkingLink stayed unemitted until final interjection split'
        );

        await quietly(() => responseHandler.sendFinalResponse(chatContext, response));

        expect(
            telegram.callsOf('deleteMessage').length === 0,
            `no stale continuation deleted on final delivery (got ${telegram.callsOf('deleteMessage').length})`
        );
        const firstEdits = telegram
            .callsOf('editMessageText')
            .filter((call) => call.payload.message_id === firstMessageId);
        const lastFirstEdit = firstEdits.at(-1);
        expect(
            payloadText(lastFirstEdit?.payload ?? {}) === INTERJECTION_SPLIT_NOTICE_TEXT,
            `firstMessageId edited to redirect notice (got ${JSON.stringify(lastFirstEdit?.payload.text)})`
        );
        const bottomSends = telegram
            .callsOf('sendMessage')
            .filter((call) => call.payload.text !== undefined)
            .slice(1);
        expect(
            bottomSends.some((call) => payloadText(call.payload).startsWith(THINKING_LINK_LABEL)) &&
                bottomSends.some((call) => payloadText(call.payload).includes('插话后的最终回复正文。')),
            'final delivery sent both CoT link and body at the bottom'
        );
    })
);

// 2. Active interjection + overflowing body: zero `（续）`, zero deleteMessage
results.push(
    await runCase('active interjection + overflowing body skips streaming （续） and deletes nothing', async () => {
        const started = await startReply(SUPERGROUP_CHAT_BASE - 2);
        const { telegram, chatContext, firstMessageId } = started;
        chatContext.session.activeInterjectionAnchorIds = [takeMessageId()];

        const body = longBody();
        const mid = Math.floor(body.length / 2);
        const chunks: StreamChunk[] = [
            { type: 'text', content: body.slice(0, mid) },
            { type: 'text', content: body.slice(mid) },
            { type: 'done' },
        ];
        const response = await quietly(() => responseHandler.processStream(streamOf(chunks), chatContext, 0));

        const continuationSends = telegram
            .callsOf('sendMessage')
            .filter((call) => payloadText(call.payload) === CONTINUATION_PLACEHOLDER);
        expect(
            continuationSends.length === 0,
            `no （续） sent during overflowing stream (got ${continuationSends.length})`
        );

        await quietly(() => responseHandler.sendFinalResponse(chatContext, response));

        expect(
            telegram.callsOf('deleteMessage').length === 0,
            `no stale continuation deleted (got ${telegram.callsOf('deleteMessage').length})`
        );
        expect(
            chatContext.session.messageIds[0] === firstMessageId && chatContext.session.messageIds.length >= 3,
            `firstMessageId stub + multi-chunk bottom messages (got ${JSON.stringify(chatContext.session.messageIds)})`
        );
    })
);

// 3. `done` chunk carrying final text after thinkingLink activation does not send `（续）`
results.push(
    await runCase('done chunk carrying final text after thinkingLink does not send （续）', async () => {
        const started = await startReply(SUPERGROUP_CHAT_BASE - 3);
        const { telegram, chatContext } = started;

        const chunks: StreamChunk[] = [
            { type: 'thinking', content: longThinking() },
            {
                type: 'done',
                rawResponse: {
                    output_text: '仅在 done 里出现的正文',
                },
            },
        ];
        const response = await quietly(() => responseHandler.processStream(streamOf(chunks), chatContext, 0));

        const continuationSends = telegram
            .callsOf('sendMessage')
            .filter((call) => payloadText(call.payload) === CONTINUATION_PLACEHOLDER);
        expect(
            continuationSends.length === 0,
            `done chunk did not send （续） (got ${continuationSends.length})`
        );

        await quietly(() => responseHandler.sendFinalResponse(chatContext, response));

        const allContinuationSends = telegram
            .callsOf('sendMessage')
            .filter((call) => payloadText(call.payload) === CONTINUATION_PLACEHOLDER);
        expect(
            allContinuationSends.length === 0,
            `final delivery never sent （续） (got ${allContinuationSends.length})`
        );
        expect(
            telegram.callsOf('sendMessage').some((call) => payloadText(call.payload).includes('仅在 done 里出现的正文')),
            'final body was sent directly'
        );
    })
);

// 4. Whitespace-only text chunk after thinkingLink does not emit link or send `（续）`
results.push(
    await runCase('whitespace-only text chunk after thinkingLink does not send （续）', async () => {
        const started = await startReply(SUPERGROUP_CHAT_BASE - 4);
        const { telegram, chatContext } = started;

        const chunks: StreamChunk[] = [
            { type: 'thinking', content: longThinking() },
            { type: 'text', content: '\n\n   \n' },
            { type: 'done' },
        ];
        const response = await quietly(() => responseHandler.processStream(streamOf(chunks), chatContext, 0));

        const continuationSends = telegram
            .callsOf('sendMessage')
            .filter((call) => payloadText(call.payload) === CONTINUATION_PLACEHOLDER);
        expect(
            continuationSends.length === 0,
            `whitespace-only chunk did not send （续） (got ${continuationSends.length})`
        );
        expect(chatContext.session.thinkingLink?.emitted === false, 'thinkingLink was not emitted for whitespace');

        await quietly(() => responseHandler.sendFinalResponse(chatContext, response));
        expect(
            telegram.callsOf('deleteMessage').length === 0,
            `no empty continuation had to be deleted (got ${telegram.callsOf('deleteMessage').length})`
        );
    })
);

// 5. Normal thinkingLink emit flushes initial body immediately without waiting for updateInterval
results.push(
    await runCase('normal thinkingLink emit flushes initial body immediately', async () => {
        const started = await startReply(SUPERGROUP_CHAT_BASE - 5);
        const { telegram, chatContext } = started;

        const chunks: StreamChunk[] = [
            { type: 'thinking', content: longThinking() },
            { type: 'text', content: '首段正文立刻出现' },
        ];
        // Use large updateInterval so only an immediate flush after emitThinkingLink can edit the continuation
        await quietly(() => responseHandler.processStream(streamOf(chunks), chatContext, 60_000));

        const continuationId = chatContext.session.messageIds[1];
        expect(continuationId !== undefined, 'continuation created for normal thinkingLink');
        if (continuationId === undefined) return;

        await waitUntil(
            'initial body flushed to continuation immediately',
            () =>
                telegram
                    .callsOf('editMessageText')
                    .some(
                        (call) =>
                            call.payload.message_id === continuationId &&
                            payloadText(call.payload).includes('首段正文立刻出现')
                    ),
            1500
        );
    })
);

endOpenReplies();
reportResults(results);
