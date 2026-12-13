/**
 * Offline tests for persisting absorbed mid-reply interjection message IDs on
 * BotResponse versions and annotating historical assistant turns in later
 * contexts so chronological message-ID order never misleads the model; and for
 * a kept checkpoint taking those IDs from the session, so "继续" keeps the
 * newest batch (audit P2-27).
 */
import { Context } from 'grammy';
import type { ModelCapabilities } from '../../src/ai/types.js';
import type { ToolLoopCheckpoint } from '../../src/ai/tools/tool-loop-checkpoint.js';
import type { BotMessageSession } from '../../src/services/bot-message/session-store.js';
import type { CheckpointHolder } from '../../src/reply/resume/keep-checkpoint.js';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { createFakeTelegram } from './fake-telegram.mts';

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
const { createCheckpointRegistry } = await import('../../src/reply/resume/checkpoint-registry.js');
const { keepPreparedCheckpoint, prepareCheckpointKeep } = await import('../../src/reply/resume/keep-checkpoint.js');
const { captureResumeFacts, withDrainedContext } = await import('../../src/reply/resume/resume-facts.js');
const { createReplyToolState } = await import('../../src/reply/tools/index.js');

const CAPS: ModelCapabilities = {
    supportsImageInput: false,
    supportsMediaInput: false,
    supportsClientTools: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
};

// Records the anchors' 👌 reactions instead of calling Telegram
const TEST_API = createFakeTelegram().api;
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

results.push(
    await runCase('drain → markInjected → fail → resume → finalize keeps #X', async () => {
        clearInterjectionStoreForTests();
        const chatId = -100999704;
        const seed = async (messageId: number, userId: number, text: string, replyToId: number | null) =>
            Message.create({
                chatId,
                messageId,
                fromBotSelf: false,
                userId,
                userName: userId === 1001 ? 'Alice' : 'Bob',
                date: new Date(1_800_000_000_000 + messageId * 1000),
                text,
                replyToId,
            });
        await seed(400, 1001, 'first question', null);
        await seed(402, 1001, 'first interjection', 401);
        await seed(403, 1002, 'second interjection', 401);
        const row400 = await getContextMessage(chatId, 400);
        if (row400 === null) throw new Error('missing fixture 400');

        const session: BotMessageSession = {
            chatId,
            userMessageId: 400,
            firstMessageId: 401,
            commandType: 'chat',
            model: 'gemini-4-hydrogen',
            messageIds: [401],
            currentMessageId: 401,
            textBuffer: 'partial reply',
            thinkingBuffer: '',
            producedImages: [],
            deliveredImages: [],
            groundingData: [],
            streamController: createStreamController(),
            metrics: createReplyMetricsDraft({ model: 'gemini-4-hydrogen', commandType: 'chat', triggerUserId: 1001 }),
            api: TEST_API,
            statusLine: null,
            isRetry: false,
            isFinalized: false,
            versionCount: 0,
            finalize: async () => undefined,
            handleError: async () => undefined,
            stop: async () => undefined,
        };
        const mutableContextIndex = new Map([
            [1, { number: 1, messageId: 400, fromBot: false, authorUserId: 1001, authorName: 'Alice', images: [], imageCount: 0 }],
        ]);
        const displayNumbering = new Map([[1, 400]]);
        const holder: CheckpointHolder = {
            session,
            resumeFacts: captureResumeFacts({
                model: 'gemini-4-hydrogen',
                systemPrompt: '系统提示词',
                tools: {
                    definitions: [],
                    execute: async () => ({ content: '', isError: false, images: [], record: null }),
                    statusOf: () => ({ text: '', chatAction: 'typing' }),
                },
                toolState: createReplyToolState({ chatId, conversationRootIds: [400] }),
                contextIndex: mutableContextIndex,
                conversationRootIds: [400],
                promptAddendum: null,
                promptAddendumCustom: null,
                promptTemplateIds: null,
                promptTemplatesAuto: false,
                builtAt: Date.now(),
            }),
        };

        const channel = openInterjectionChannel({
            chatId,
            firstMessageId: 401,
            userMessageId: 400,
            rootId: 400,
            conversationRootIds: [400],
            capabilities: CAPS,
            chatTitle: 'Test Group',
            signal: new AbortController().signal,
            includedMessageIds: new Set([400]),
            contextNumbering: { numberOf: new Map([[400, 1]]), byId: new Map([[400, row400]]) },
            mutableContextIndex,
            displayNumbering,
            // Wired as execute-reply-turn wires them
            onInjectedCommitted: (ids) => {
                session.interjectionMessageIds = [...ids];
            },
            onResumeFactsSync: () => {
                if (holder.resumeFacts === undefined) return;
                holder.resumeFacts = withDrainedContext(holder.resumeFacts, displayNumbering, mutableContextIndex);
            },
        });
        const hook = createInterjectionHook(channel);
        const enqueue = (messageId: number, userId: number) =>
            tryEnqueueInterjection(channel, {
                anchorCtx: fakeCtx(chatId, messageId, userId),
                anchorMessageId: messageId,
                earlierMessageIds: [],
                senderUserId: userId,
                allowStandaloneFallback: true,
                startNoticeSend: async () => null,
            });

        try {
            expect(enqueue(402, 1001).accepted === true, '402 enqueued');
            expect((await hook.drainForNextRound(2)).length > 0, 'round 2 drains 402');
            hook.markInjected?.();
            expect(enqueue(403, 1002).accepted === true, '403 enqueued');
            expect((await hook.drainForNextRound(3)).length > 0, 'round 3 drains 403');
            // The drain synced the facts before round 3 committed: they hold no id copy
            expect(
                holder.resumeFacts?.context.interjectionMessageIds === undefined,
                'the drain-time sync copies no interjection ids'
            );
            expect(
                holder.resumeFacts?.context.contextMessageIds.includes(403) === true,
                'the drain-time sync still follows the grown context'
            );
            hook.markInjected?.();
            expect(
                JSON.stringify(session.interjectionMessageIds) === JSON.stringify([402, 403]),
                `the session holds both batches, got ${JSON.stringify(session.interjectionMessageIds)}`
            );
        } finally {
            closeInterjectionChannel(channel);
        }

        // A copy written at drain time trails by one batch, as builds before
        // this fix stored it: the kept entry must not trust it
        const facts = holder.resumeFacts;
        if (facts === undefined) throw new Error('resume facts were dropped');
        holder.resumeFacts = { ...facts, context: { ...facts.context, interjectionMessageIds: [402] } };
        const loop: ToolLoopCheckpoint = {
            platform: 'gemini',
            completedRounds: 3,
            toolUsage: [{ name: 'history', count: 1 }],
            journal: [{ type: 'text', content: '先查一下。' }],
            state: { nextRound: 4 },
        };
        holder.lastCheckpoint = loop;

        const registry = createCheckpointRegistry();
        const prepared = prepareCheckpointKeep(holder, registry);
        expect(
            JSON.stringify(prepared?.checkpoint.context.interjectionMessageIds) === JSON.stringify([402, 403]),
            `the kept entry takes the session ids, got ${JSON.stringify(prepared?.checkpoint.context.interjectionMessageIds)}`
        );
        keepPreparedCheckpoint(prepared, registry);
        const entry = registry.peek(chatId, 401);
        expect(entry !== undefined, 'the entry is kept');
        if (entry === undefined) return;

        // "继续": the new attempt's session is seeded from the entry (resume-reply)
        const resumedSession: BotMessageSession = {
            ...session,
            versionCount: 1,
            textBuffer: 'resumed reply',
            interjectionMessageIds: [...(entry.context.interjectionMessageIds ?? [])],
        };
        const finalized = buildResponseVersion(resumedSession, deliveredReplyPicturesOf([]));
        expect(
            JSON.stringify(finalized.version.interjectionMessageIds) === JSON.stringify([402, 403]),
            `the resumed version persists #X of both batches, got ${JSON.stringify(finalized.version.interjectionMessageIds)}`
        );

        // A resumed attempt that fails before seeding its session keeps the entry's ids
        const unseeded = prepareCheckpointKeep(
            {
                session: { ...session, interjectionMessageIds: undefined },
                resumeFacts: { toolState: entry.toolState, context: entry.context, request: entry.request },
                lastCheckpoint: loop,
            },
            registry
        );
        expect(
            JSON.stringify(unseeded?.checkpoint.context.interjectionMessageIds) === JSON.stringify([402, 403]),
            `an unseeded session falls back to the resumed entry, got ${JSON.stringify(unseeded?.checkpoint.context.interjectionMessageIds)}`
        );
        const none = prepareCheckpointKeep(
            {
                session: { ...session, interjectionMessageIds: [] },
                resumeFacts: { ...facts, context: { ...facts.context, interjectionMessageIds: undefined } },
                lastCheckpoint: loop,
            },
            registry
        );
        expect(
            none !== null && !('interjectionMessageIds' in none.checkpoint.context),
            'no ids anywhere: the field is left out'
        );
        registry.drop(chatId, 401);
    })
);

reportResults(results);
