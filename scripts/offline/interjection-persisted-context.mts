/**
 * Offline tests for persisting absorbed mid-reply interjection message IDs on
 * BotResponse versions and annotating historical assistant turns in later
 * contexts so chronological message-ID order never misleads the model.
 */
import { Api, Context } from 'grammy';
import type { ModelCapabilities } from '../../src/ai/types.js';
import type { BotMessageSession } from '../../src/services/bot-message/session-store.js';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

const { Message } = await setupOfflineDb();
const { BotResponse, ButtonState } = await import('../../src/db/index.js');
const { getContextMessage, loadAbsorbedInterjectionIds } = await import(
    '../../src/db/queries/context-queries.js'
);
const {
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    createInterjectionHook,
    openInterjectionChannel,
    tryEnqueueInterjection,
    tryPromoteInterjectionToStandalone,
} = await import('../../src/reply/interjection/index.js');
const { buildResponseVersion, deliveredReplyPicturesOf } = await import(
    '../../src/services/bot-message/version-store.js'
);
const { buildContext, renderAbsorbedInterjectionsNote } = await import(
    '../../src/reply/context-builder.js'
);
const { createStreamController } = await import('../../src/services/bot-message/session-store.js');
const { createReplyMetricsDraft } = await import('../../src/services/reply-metrics-draft.js');

const CAPS: ModelCapabilities = {
    supportsImageInput: false,
    supportsMediaInput: false,
    supportsClientTools: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
};

const TEST_API = new Api('0:test-token');
const TEST_BOT_ME = {
    id: 9999,
    is_bot: true as const,
    first_name: 'K-ON',
    username: 'AfterSchoolTeatimeBot',
    can_join_groups: true,
    can_read_all_group_messages: true,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
};

const fakeCtx = (chatId: number, messageId: number, userId = 1001): Context =>
    new Context(
        {
            update_id: messageId,
            message: {
                message_id: messageId,
                date: Math.floor(Date.now() / 1000),
                chat: { id: chatId, type: 'supergroup', title: 'Test Group' },
                from: { id: userId, is_bot: false, first_name: 'Alice' },
                text: 'hi',
            },
        },
        TEST_API,
        TEST_BOT_ME
    );

const results: CaseResult[] = [];

results.push(
    await runCase('interjection-store tracks only committed non-delegated injected IDs', async () => {
        clearInterjectionStoreForTests();
        const chatId = -100999701;
        await Message.create({
            chatId,
            messageId: 100,
            fromBotSelf: false,
            userId: 1001,
            userName: 'Alice',
            date: new Date('2026-12-10T12:00:00Z'),
            text: 'initial question',
            replyToId: null,
        });
        await Message.create({
            chatId,
            messageId: 102,
            fromBotSelf: false,
            userId: 1001,
            userName: 'Alice',
            date: new Date('2026-12-10T12:00:10Z'),
            text: 'remember spoiler tags',
            replyToId: 101,
        });
        await Message.create({
            chatId,
            messageId: 103,
            fromBotSelf: false,
            userId: 1002,
            userName: 'Bob',
            date: new Date('2026-12-10T12:00:15Z'),
            text: '@bot separate question',
            replyToId: 101,
        });

        const row100 = await getContextMessage(chatId, 100);
        if (row100 === null) throw new Error('missing fixture 100');

        const committedSnapshots: number[][] = [];
        const channel = openInterjectionChannel({
            chatId,
            firstMessageId: 101,
            userMessageId: 100,
            rootId: 100,
            conversationRootIds: [100],
            capabilities: CAPS,
            chatTitle: 'Test Group',
            signal: new AbortController().signal,
            includedMessageIds: new Set([100]),
            contextNumbering: { numberOf: new Map([[100, 1]]), byId: new Map([[100, row100]]) },
            mutableContextIndex: new Map([
                [1, { number: 1, messageId: 100, fromBot: false, authorUserId: 1001, authorName: 'Alice', images: [], imageCount: 0 }],
            ]),
            displayNumbering: new Map([[1, 100]]),
            onInjectedCommitted: (ids) => {
                committedSnapshots.push([...ids]);
            },
        });

        const enq102 = tryEnqueueInterjection(channel, {
            anchorCtx: fakeCtx(chatId, 102, 1001),
            anchorMessageId: 102,
            earlierMessageIds: [],
            senderUserId: 1001,
            allowStandaloneFallback: true,
            startNoticeSend: async () => null,
        });
        expect(enq102.accepted === true, '102 should enqueue');

        const enq103 = tryEnqueueInterjection(channel, {
            anchorCtx: fakeCtx(chatId, 103, 1002),
            anchorMessageId: 103,
            earlierMessageIds: [],
            senderUserId: 1002,
            allowStandaloneFallback: true,
            startNoticeSend: async () => null,
        });
        expect(enq103.accepted === true, '103 should enqueue');
        if (enq103.accepted && !enq103.alreadyIncluded) {
            const promoted = tryPromoteInterjectionToStandalone(enq103.entry.id, 1002, true, false);
            expect(promoted.kind === 'promoted', '103 promoted standalone');
        }

        const hook = createInterjectionHook(channel);
        const drained = await hook.drainForNextRound(2);
        expect(drained.length > 0, 'drain should produce turns');
        expect(channel.injectedMessageIds.size === 0, 'empty before markInjected');
        expect(committedSnapshots.length === 0, 'callback not fired before commit');

        hook.markInjected?.();
        expect(
            JSON.stringify([...channel.injectedMessageIds]) === JSON.stringify([102]),
            `only 102 recorded as injected, got ${JSON.stringify([...channel.injectedMessageIds])}`
        );
        expect(
            JSON.stringify(committedSnapshots) === JSON.stringify([[102]]),
            `callback fired with [102], got ${JSON.stringify(committedSnapshots)}`
        );

        closeInterjectionChannel(channel);
    })
);

results.push(
    await runCase('buildResponseVersion persists interjectionMessageIds and loadAbsorbedInterjectionIds follows currentVersionIndex', async () => {
        const chatId = -100999702;
        const baseSession: BotMessageSession = {
            chatId,
            userMessageId: 200,
            firstMessageId: 201,
            commandType: 'chat',
            model: 'gemini-4-hydrogen',
            messageIds: [201],
            currentMessageId: 201,
            textBuffer: 'reply v1',
            thinkingBuffer: '',
            producedImages: [],
            deliveredImages: [],
            groundingData: [],
            streamController: createStreamController(),
            metrics: createReplyMetricsDraft({
                model: 'gemini-4-hydrogen',
                commandType: 'chat',
                triggerUserId: 1001,
            }),
            api: TEST_API,
            statusLine: null,
            isRetry: false,
            isFinalized: false,
            versionCount: 0,
            finalize: async () => undefined,
            handleError: async () => undefined,
            stop: async () => undefined,
            interjectionMessageIds: [205, 202, 205],
        };

        const builtV1 = buildResponseVersion(baseSession, deliveredReplyPicturesOf([]));
        expect(
            JSON.stringify(builtV1.version.interjectionMessageIds) === JSON.stringify([202, 205]),
            `sorted & deduped on v1, got ${JSON.stringify(builtV1.version.interjectionMessageIds)}`
        );

        const builtV2 = buildResponseVersion(
            { ...baseSession, versionCount: 1, textBuffer: 'reply v2', interjectionMessageIds: [] },
            deliveredReplyPicturesOf([])
        );
        expect(builtV2.version.interjectionMessageIds === undefined, 'omitted when empty');

        const record = await BotResponse.create({
            chatId,
            messageId: 201,
            userMessageId: 200,
            currentVersionIndex: 0,
            versions: JSON.stringify([builtV1.version, builtV2.version]),
            buttonState: ButtonState.HAS_VERSIONS,
            metadata: JSON.stringify({ model: 'gemini-4-hydrogen', hasImage: false }),
        });

        const mapV1 = await loadAbsorbedInterjectionIds(chatId, [201]);
        expect(
            JSON.stringify(mapV1.get(201)) === JSON.stringify([202, 205]),
            `reads v1 interjection IDs, got ${JSON.stringify(mapV1.get(201))}`
        );

        record.currentVersionIndex = 1;
        await record.save();
        const mapV2 = await loadAbsorbedInterjectionIds(chatId, [201]);
        expect(!mapV2.has(201), 'v2 has no interjections');
    })
);

results.push(
    await runCase('buildContext annotates historical assistant turn with absorbed subsequent interjection #N', async () => {
        const chatId = -100999703;
        await Message.create({
            chatId,
            messageId: 300,
            fromBotSelf: false,
            userId: 1001,
            userName: '黑猫',
            date: new Date('2026-12-10T12:11:11Z'),
            text: '你知道当初雷老板那句||还有大家||是以什么样的觉悟说出来的吗',
            replyToId: null,
        });
        await Message.create({
            chatId,
            messageId: 301,
            fromBotSelf: true,
            userId: 9999,
            userName: 'K-ON',
            date: new Date('2026-12-10T12:25:28Z'),
            text: '收到，黑幕绝对焊死 🔒',
            replyToId: 300,
        });
        await Message.create({
            chatId,
            messageId: 302,
            fromBotSelf: false,
            userId: 1001,
            userName: '黑猫',
            date: new Date('2026-12-10T12:13:02Z'),
            text: '黑幕记得加好，小心剧透给群友',
            replyToId: 301,
        });
        const msg303 = await Message.create({
            chatId,
            messageId: 303,
            fromBotSelf: false,
            userId: 1001,
            userName: '黑猫',
            date: new Date('2026-12-10T12:26:00Z'),
            text: '那异度3呢',
            replyToId: 301,
        });

        await BotResponse.create({
            chatId,
            messageId: 301,
            userMessageId: 300,
            currentVersionIndex: 0,
            versions: JSON.stringify([
                {
                    versionId: 1,
                    createdAt: '2026-12-10T12:25:28Z',
                    model: 'gemini-4-hydrogen',
                    messageIds: [301],
                    currentMessageId: 301,
                    text: '收到，黑幕绝对焊死 🔒',
                    wasStoppedByUser: false,
                    interjectionMessageIds: [302],
                },
            ]),
            buttonState: ButtonState.NONE,
            metadata: JSON.stringify({ model: 'gemini-4-hydrogen', hasImage: false }),
        });

        const built = await buildContext(msg303, {
            capabilities: CAPS,
            dryRun: true,
        });

        const assistantTurn = built.messages.find((msg) => msg.role === 'assistant');
        expect(assistantTurn !== undefined, 'assistant turn present');
        const assistantText = (assistantTurn?.content ?? [])
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .join('\n');

        expect(
            assistantText.includes(
                '[#2]\n[system] 生成这条回复期间已收到后续插话 #3（虽按消息顺序排在后面，但生成这条回复时已看到）。\n收到，黑幕绝对焊死 🔒'
            ),
            `unexpected assistant text: ${assistantText}`
        );

        const mixedNote = renderAbsorbedInterjectionsNote(
            [10, 30],
            { numberOf: new Map([[10, 1], [20, 2], [30, 3]]), byId: new Map() },
            2
        );
        expect(
            mixedNote === '[system] 生成这条回复期间已收到插话 #1、#3（生成这条回复时已看到）。\n',
            `mixed earlier+later omits 后续, got ${mixedNote}`
        );

        const absentNote = renderAbsorbedInterjectionsNote(
            [999],
            { numberOf: new Map([[10, 1]]), byId: new Map() },
            1
        );
        expect(absentNote === '', `absent ID produces empty string, got ${absentNote}`);
    })
);

reportResults(results);
