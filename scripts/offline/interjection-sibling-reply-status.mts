/**
 * Offline tests for mid-reply sibling reply status sync in interjection drains:
 * - interrupted sibling bot reply manually resumed (`interrupted -> in_flight -> completed`)
 *   with staging/commit semantics on `markClaimedInterjectionsInjected`
 * - interrupted sibling reply that resumed and finished between two tool rounds (`interrupted -> completed`)
 * - in-flight sibling reply that fails without writing text (`in_flight -> interrupted`)
 * - previously completed reply retried (`completed -> in_flight -> completed`)
 * - context user message without a bot reply row becomes in-flight in another session
 */
import type { InterjectionChannel } from '../../src/reply/interjection/index.js';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

const { Message } = await setupOfflineDb();
const {
    registerBotReplyInFlight,
    registerReplyInFlight,
    unregisterBotReplyInFlight,
    unregisterReplyInFlight,
} = await import('../../src/state.js');
const {
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    drainInterjectionsForNextRound,
    markClaimedInterjectionsInjected,
    openInterjectionChannel,
} = await import('../../src/reply/interjection/index.js');
const { getContextMessage } = await import('../../src/db/queries/context-queries.js');

const runSuite = async () => {
    const chatId = -100999002;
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

    const textOf = (drained: readonly { content: readonly { type: string; text?: string }[] }[]): string =>
        drained
            .flatMap((msg) => msg.content)
            .filter((part) => part.type === 'text')
            .map((part) => part.text ?? '')
            .join('\n');

    const cases: Array<{ name: string; body: () => Promise<void> }> = [
        {
            name: 'interrupted sibling reply resumed then completed notifies active channel without duplicate user notice',
            body: async () => {
                clearInterjectionStoreForTests();
                const now = new Date();
                await Message.bulkCreate([
                    {
                        chatId,
                        messageId: 101,
                        fromBotSelf: false,
                        userId: 492496799,
                        userName: 'Alice',
                        date: now,
                        text: '找一下我前任做了什么',
                    },
                    {
                        chatId,
                        messageId: 102,
                        fromBotSelf: true,
                        userId: 999,
                        userName: 'K-ON',
                        replyToId: 101,
                        date: now,
                        text: '',
                    },
                    {
                        chatId,
                        messageId: 103,
                        fromBotSelf: false,
                        userId: 505132118,
                        userName: 'Bob',
                        date: now,
                        text: '不是水仙吗',
                    },
                ]);

                // Sibling reply #2 (102) is currently interrupted (empty text, not in-flight)
                const channel = await makeChannel(104, 103, [101, 102, 103]);

                // Steady state: no status change -> no noise
                const idleDrain = await drainInterjectionsForNextRound(channel, 2);
                expect(idleDrain.length === 0, `expected 0 messages when unchanged, got ${idleDrain.length}`);

                // User manually resumes #2 (102) answering #1 (101)
                registerReplyInFlight(chatId, 101);
                registerBotReplyInFlight(chatId, 102);

                const resumedDrain = await drainInterjectionsForNextRound(channel, 2);
                const resumedText = textOf(resumedDrain);
                expect(
                    resumedText.includes('之前中断的回复 #2（回复 #1）已由用户重新继续'),
                    `expected resumed notice for #2 (#1), got: ${resumedText}`
                );
                expect(
                    !resumedText.includes('上下文中的消息 #1 目前正由另一会话生成回复'),
                    `should not emit redundant user-level notice when bot reply #2 covers #1: ${resumedText}`
                );

                // Before markClaimedInterjectionsInjected (e.g. round failed before commit), status is re-emitted
                const retryDrain = await drainInterjectionsForNextRound(channel, 2);
                expect(retryDrain.length === 1, 'uncommitted status update should re-emit on retry');

                // Commit and verify idempotency while still in-flight
                markClaimedInterjectionsInjected(channel);
                const afterCommitDrain = await drainInterjectionsForNextRound(channel, 3);
                expect(afterCommitDrain.length === 0, 'committed in_flight status should not repeat');

                // #2 finishes and persists text
                await Message.update(
                    { text: '翻完群里归档，案子破得明明白白' },
                    { where: { chatId, messageId: 102 } }
                );
                unregisterBotReplyInFlight(chatId, 102);
                unregisterReplyInFlight(chatId, 101);

                const completedDrain = await drainInterjectionsForNextRound(channel, 4);
                const completedText = textOf(completedDrain);
                expect(
                    completedText.includes('上下文中的回复 #2（回复 #1）已由另一会话生成并发送完成'),
                    `expected completed notice for #2, got: ${completedText}`
                );
                markClaimedInterjectionsInjected(channel);

                const afterDoneDrain = await drainInterjectionsForNextRound(channel, 5);
                expect(afterDoneDrain.length === 0, 'completed status should not repeat');

                closeInterjectionChannel(channel);
            },
        },
        {
            name: 'interrupted sibling reply that resumed and finished between rounds directly notifies completed',
            body: async () => {
                clearInterjectionStoreForTests();
                const now = new Date();
                await Message.bulkCreate([
                    {
                        chatId,
                        messageId: 201,
                        fromBotSelf: false,
                        userId: 11,
                        userName: 'Alice',
                        date: now,
                        text: '查一下旧记录',
                    },
                    {
                        chatId,
                        messageId: 202,
                        fromBotSelf: true,
                        userId: 999,
                        userName: 'K-ON',
                        replyToId: 201,
                        date: now,
                        text: '',
                    },
                    {
                        chatId,
                        messageId: 203,
                        fromBotSelf: false,
                        userId: 22,
                        userName: 'Bob',
                        date: now,
                        text: '顺便问个问题',
                    },
                ]);

                const channel = await makeChannel(204, 203, [201, 202, 203]);
                await Message.update(
                    { text: '已经查好了' },
                    { where: { chatId, messageId: 202 } }
                );

                const drained = await drainInterjectionsForNextRound(channel, 2);
                const text = textOf(drained);
                expect(
                    text.includes('上下文中的回复 #2（回复 #1）已由另一会话生成并发送完成'),
                    `expected direct completed notice, got: ${text}`
                );
                closeInterjectionChannel(channel);
            },
        },
        {
            name: 'in-flight sibling reply that fails without text notifies interrupted',
            body: async () => {
                clearInterjectionStoreForTests();
                const now = new Date();
                await Message.bulkCreate([
                    {
                        chatId,
                        messageId: 301,
                        fromBotSelf: false,
                        userId: 11,
                        userName: 'Alice',
                        date: now,
                        text: '帮我查一下',
                    },
                    {
                        chatId,
                        messageId: 302,
                        fromBotSelf: true,
                        userId: 999,
                        userName: 'K-ON',
                        replyToId: 301,
                        date: now,
                        text: '',
                    },
                    {
                        chatId,
                        messageId: 303,
                        fromBotSelf: false,
                        userId: 22,
                        userName: 'Bob',
                        date: now,
                        text: '我也问一个',
                    },
                ]);

                registerReplyInFlight(chatId, 301);
                registerBotReplyInFlight(chatId, 302);
                const channel = await makeChannel(304, 303, [301, 302, 303]);

                // Still in-flight -> no notice
                expect((await drainInterjectionsForNextRound(channel, 2)).length === 0, 'no noise while still in-flight');

                // Sibling reply fails without writing text
                unregisterBotReplyInFlight(chatId, 302);
                unregisterReplyInFlight(chatId, 301);

                const drained = await drainInterjectionsForNextRound(channel, 3);
                const text = textOf(drained);
                expect(
                    text.includes('此前正在生成的回复 #2（回复 #1）已中断，尚未发出正文'),
                    `expected interrupted notice, got: ${text}`
                );
                closeInterjectionChannel(channel);
            },
        },
        {
            name: 'previously completed sibling reply retried notifies regenerating then completed',
            body: async () => {
                clearInterjectionStoreForTests();
                const now = new Date();
                await Message.bulkCreate([
                    {
                        chatId,
                        messageId: 401,
                        fromBotSelf: false,
                        userId: 11,
                        userName: 'Alice',
                        date: now,
                        text: '讲个笑话',
                    },
                    {
                        chatId,
                        messageId: 402,
                        fromBotSelf: true,
                        userId: 999,
                        userName: 'K-ON',
                        replyToId: 401,
                        date: now,
                        text: '旧的笑话内容',
                    },
                    {
                        chatId,
                        messageId: 403,
                        fromBotSelf: false,
                        userId: 22,
                        userName: 'Bob',
                        date: now,
                        text: '评价一下',
                    },
                ]);

                const channel = await makeChannel(404, 403, [401, 402, 403]);
                registerBotReplyInFlight(chatId, 402);

                const retryDrain = await drainInterjectionsForNextRound(channel, 2);
                expect(
                    textOf(retryDrain).includes('上下文中的回复 #2（回复 #1）正在由另一会话重新生成中'),
                    `expected regenerating notice, got: ${textOf(retryDrain)}`
                );
                markClaimedInterjectionsInjected(channel);

                unregisterBotReplyInFlight(chatId, 402);
                const doneDrain = await drainInterjectionsForNextRound(channel, 3);
                expect(
                    textOf(doneDrain).includes('上下文中的回复 #2（回复 #1）已由另一会话生成并发送完成'),
                    `expected completed notice after retry, got: ${textOf(doneDrain)}`
                );
                closeInterjectionChannel(channel);
            },
        },
        {
            name: 'context user message without bot reply row becoming in-flight notifies active channel once',
            body: async () => {
                clearInterjectionStoreForTests();
                const now = new Date();
                await Message.bulkCreate([
                    {
                        chatId,
                        messageId: 501,
                        fromBotSelf: false,
                        userId: 11,
                        userName: 'Alice',
                        date: now,
                        text: '帮我看看这个',
                    },
                    {
                        chatId,
                        messageId: 502,
                        fromBotSelf: false,
                        userId: 22,
                        userName: 'Bob',
                        date: now,
                        text: '还有另一个问题',
                    },
                ]);

                const channel = await makeChannel(503, 502, [501, 502]);
                registerReplyInFlight(chatId, 501);

                const drained = await drainInterjectionsForNextRound(channel, 2);
                const text = textOf(drained);
                expect(
                    text.includes('上下文中的消息 #1 目前正由另一会话生成回复，无需在本次回复中代为回答'),
                    `expected user-level in-flight notice, got: ${text}`
                );
                markClaimedInterjectionsInjected(channel);

                const repeat = await drainInterjectionsForNextRound(channel, 3);
                expect(repeat.length === 0, 'should not repeat user-level in-flight notice');

                unregisterReplyInFlight(chatId, 501);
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

await runSuite();
