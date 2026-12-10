/**
 * Offline tests for mid-reply context message edit diff injection:
 * - short single-line before/after diff & multi-line LCS diff
 * - no-op / reverted edit produces no noise
 * - drain + markInjected commits updated snapshot and clears pendingEditWhileProcessing
 *   for the trigger message (while preserving it if channel closes before delivery)
 * - media replacement attaches new image bytes and updates mutableContextIndex
 */
import type { InterjectionChannel } from '../../src/reply/interjection/index.js';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

const { Message } = await setupOfflineDb();
const { putCachedMedia } = await import('../../src/services/media-cache-service.js');
const {
    consumePendingEditWhileProcessing,
    markPendingEditWhileProcessing,
} = await import('../../src/state.js');
const {
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    computeMessageEditDiff,
    drainInterjectionsForNextRound,
    markClaimedInterjectionsInjected,
    openInterjectionChannel,
    recordContextMessageEdit,
} = await import('../../src/reply/interjection/index.js');
const { getContextMessage } = await import('../../src/db/queries/context-queries.js');
const typeOnlyCheck = async () => {
    const chatId = -100999001;
    const makeChannel = async (
        firstMessageId: number,
        userMessageId: number,
        contextMessageIds: number[]
    ): Promise<InterjectionChannel> => {
        const numberOf = new Map<number, number>();
        const byId = new Map();
        const mutableContextIndex = new Map();
        const displayNumbering = new Map<number, number>();
        let num = 1;
        for (const id of contextMessageIds) {
            const row = await getContextMessage(chatId, id);
            if (row === null) throw new Error(`missing fixture message ${id}`);
            numberOf.set(id, num);
            byId.set(id, row);
            displayNumbering.set(num, id);
            mutableContextIndex.set(num, {
                number: num,
                messageId: id,
                fromBot: row.fromBotSelf,
                authorUserId: row.userId,
                authorName: row.userName,
                images: [],
                imageCount: 0,
            });
            num += 1;
        }
        return openInterjectionChannel({
            chatId,
            firstMessageId,
            userMessageId,
            rootId: contextMessageIds[0] ?? userMessageId,
            conversationRootIds: [contextMessageIds[0] ?? userMessageId],
            capabilities: {
                supportsImageInput: true,
                supportsMediaInput: true,
                supportsClientTools: true,
                supportsThinking: false,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
            },
            chatTitle: 'Test Group',
            signal: new AbortController().signal,
            includedMessageIds: new Set(contextMessageIds),
            contextNumbering: { numberOf, byId },
            mutableContextIndex,
            displayNumbering,
        });
    };

    const cases: Array<{ name: string; body: () => Promise<void> }> = [
        {
            name: 'computeMessageEditDiff formats short inline and multi-line line diffs, and ignores no-op',
            body: async () => {
                const baseMsg = {
                    chatId,
                    messageId: 101,
                    fromBotSelf: false,
                    userId: 42,
                    userName: 'Alice',
                    date: new Date(),
                    text: '帮我查一下上海明天的天气',
                    quoteText: null,
                    file: null,
                    fileMime: null,
                    fileUniqueId: null,
                    replyToId: null,
                    chatCommand: null,
                    modelParts: null,
                    mediaHint: null,
                    messageKind: null,
                    messageDetail: null,
                    forwardOrigin: null,
                    forwardFromId: null,
                    viaBot: null,
                    ocrText: null,
                    deletedAt: null,
                    mediaOmitted: false,
                };
                const noOp = computeMessageEditDiff(
                    {
                        text: baseMsg.text,
                        quoteText: null,
                        fileUniqueId: null,
                        mediaHint: null,
                        messageKind: null,
                        messageDetail: null,
                    },
                    baseMsg,
                    1
                );
                expect(noOp === null, 'identical snapshot yields null diff');

                const shortDiff = computeMessageEditDiff(
                    {
                        text: '帮我查一下上海明天的天气',
                        quoteText: null,
                        fileUniqueId: null,
                        mediaHint: null,
                        messageKind: null,
                        messageDetail: null,
                    },
                    { ...baseMsg, text: '帮我查一下东京后天的天气' },
                    1
                );
                expect(shortDiff !== null, 'short edit produces diff');
                expect(
                    shortDiff !== null &&
                        shortDiff.summaryText.includes('#1') &&
                        shortDiff.summaryText.includes('原内容：帮我查一下上海明天的天气') &&
                        shortDiff.summaryText.includes('新内容：帮我查一下东京后天的天气'),
                    `unexpected short diff: ${shortDiff?.summaryText}`
                );

                const multiOld = ['第一行不变', '第二行不变', '第三行旧内容', '第四行不变', '第五行不变'].join('\n');
                const multiNew = ['第一行不变', '第二行不变', '第三行新内容', '第四行不变', '第五行不变'].join('\n');
                const multiDiff = computeMessageEditDiff(
                    {
                        text: multiOld,
                        quoteText: null,
                        fileUniqueId: null,
                        mediaHint: null,
                        messageKind: null,
                        messageDetail: null,
                    },
                    { ...baseMsg, text: multiNew },
                    2
                );
                expect(
                    multiDiff !== null &&
                        multiDiff.summaryText.includes('- 第三行旧内容') &&
                        multiDiff.summaryText.includes('+ 第三行新内容') &&
                        !multiDiff.summaryText.includes('第一行不变'),
                    `expected compact line hunk diff, got:\n${multiDiff?.summaryText}`
                );
            },
        },
        {
            name: 'drains context edit diff, clears pendingEditWhileProcessing on commit, and tracks follow-up edits',
            body: async () => {
                clearInterjectionStoreForTests();
                await Message.create({
                    chatId,
                    messageId: 201,
                    fromBotSelf: false,
                    userId: 10,
                    userName: 'Alice',
                    date: new Date('2026-12-10T04:00:00Z'),
                    text: '预算 500 元',
                });
                await Message.create({
                    chatId,
                    messageId: 202,
                    fromBotSelf: false,
                    userId: 11,
                    userName: 'Bob',
                    date: new Date('2026-12-10T04:00:10Z'),
                    text: '推荐一家拉面店',
                    replyToId: 201,
                });

                const channel = await makeChannel(203, 202, [201, 202]);

                // Edit historical message #1 (201) AND trigger message #2 (202)
                await Message.update({ text: '预算 800 元' }, { where: { chatId, messageId: 201 } });
                await Message.update({ text: '推荐一家沾面店' }, { where: { chatId, messageId: 202 } });
                markPendingEditWhileProcessing(chatId, 202);

                const matched1 = recordContextMessageEdit(chatId, 201);
                const matched2 = recordContextMessageEdit(chatId, 202);
                expect(matched1 === 1 && matched2 === 1, 'both edits matched accepting channel');

                const drained = await drainInterjectionsForNextRound(channel, 2);
                expect(drained.length === 2, `expected 2 edit turns, got ${drained.length}`);
                const combined = JSON.stringify(drained);
                expect(
                    combined.includes('#1') &&
                        combined.includes('预算 500 元') &&
                        combined.includes('预算 800 元') &&
                        combined.includes('#2') &&
                        combined.includes('推荐一家沾面店'),
                    `expected both edit diffs in drained turns: ${combined}`
                );

                // Commit round -> updates snapshots and clears pendingEditWhileProcessing for trigger 202
                markClaimedInterjectionsInjected(channel);
                expect(
                    consumePendingEditWhileProcessing(chatId, 202) === false,
                    'pendingEditWhileProcessing cleared once trigger edit was delivered'
                );

                // Second edit to #1 diffs against the NEW snapshot (800 -> 1000), not 500
                await Message.update({ text: '预算 1000 元' }, { where: { chatId, messageId: 201 } });
                recordContextMessageEdit(chatId, 201);
                const drained2 = await drainInterjectionsForNextRound(channel, 3);
                expect(drained2.length === 1, 'second edit produces 1 diff turn');
                const serialized2 = JSON.stringify(drained2);
                expect(
                    serialized2.includes('预算 800 元') &&
                        serialized2.includes('预算 1000 元') &&
                        !serialized2.includes('预算 500 元'),
                    `expected incremental diff from 800 -> 1000, got: ${serialized2}`
                );

                // Edit trigger right before channel closes (missed last round) -> preserves retry flag
                markPendingEditWhileProcessing(chatId, 202);
                recordContextMessageEdit(chatId, 202);
                closeInterjectionChannel(channel);
                expect(
                    consumePendingEditWhileProcessing(chatId, 202) === true,
                    'undelivered trigger edit retains pendingEditWhileProcessing for retry button'
                );
            },
        },
        {
            name: 'attaches replacement media part and updates mutableContextIndex when edited message swaps photo',
            body: async () => {
                clearInterjectionStoreForTests();
                const oldPng = Buffer.from('old-image-bytes');
                const newPng = Buffer.from('new-image-bytes');
                await putCachedMedia({ fileUniqueId: 'uid-old-photo', data: oldPng, mime: 'image/png', kind: 'photo' });
                await putCachedMedia({ fileUniqueId: 'uid-new-photo', data: newPng, mime: 'image/png', kind: 'photo' });

                await Message.create({
                    chatId,
                    messageId: 301,
                    fromBotSelf: false,
                    userId: 10,
                    userName: 'Alice',
                    date: new Date('2026-12-10T04:05:00Z'),
                    text: '帮我看这张图',
                    fileMime: 'image/png',
                    fileUniqueId: 'uid-old-photo',
                    mediaHint: 'a photo',
                });

                const channel = await makeChannel(302, 301, [301]);
                await Message.update(
                    { fileUniqueId: 'uid-new-photo', mediaHint: 'an updated photo' },
                    { where: { chatId, messageId: 301 } }
                );
                recordContextMessageEdit(chatId, 301);

                const drained = await drainInterjectionsForNextRound(channel, 2);
                expect(drained.length === 1, `expected 1 edit turn, got ${drained.length}`);
                const parts = drained[0]?.content ?? [];
                const imagePart = parts.find((part) => part.type === 'image');
                expect(
                    imagePart !== undefined && imagePart.imageData === newPng.toString('base64'),
                    'replacement image bytes attached to edit interjection turn'
                );
                const updatedIndexEntry = channel.mutableContextIndex.get(1);
                expect(
                    updatedIndexEntry !== undefined && updatedIndexEntry.imageCount === 1,
                    'mutableContextIndex #1 updated with replacement image'
                );
                closeInterjectionChannel(channel);
            },
        },
    ];

    const results: CaseResult[] = [];
    for (const testCase of cases) {
        results.push(await runCase(testCase.name, testCase.body));
    }
    reportResults(results);
};

await typeOnlyCheck();
