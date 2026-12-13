/**
 * Offline cases for format legends on mid-reply interjections (audit P2-21):
 *
 * - BuiltContext.legendKeys names the entries the initial runtime block
 *   carries (empty when PROMPT_FORMAT_LEGEND=0);
 * - an interjection channel starts from those keys, and each drain appends
 *   only the entries its markers add (service, in-flight, media-dedupe, …),
 *   once per reply;
 * - buildInterjectionUserTurns reports media-dedupe and in-flight keys, and
 *   none when the legends are off.
 *
 * Run: npx tsx scripts/offline/interjection-format-legend.mts
 */
import { Context } from 'grammy';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeTelegram } from './fake-telegram.mts';
import type { ModelCapabilities, UnifiedMessage } from '../../src/ai/types.js';

process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.MODEL_IMAGE_DERIVATIVES = '0';
process.env.SHARE_CONTEXT_EXPAND = '';
delete process.env.LUOXU_PREVIEW_URL;
delete process.env.PROMPT_FORMAT_LEGEND;

const { Message, putCachedMedia } = await setupOfflineDb();
const { buildContext, buildInterjectionUserTurns } = await import('../../src/reply/context-builder.js');
const { getContextMessage } = await import('../../src/db/queries/context-queries.js');
const {
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    createInterjectionHook,
    openInterjectionChannel,
    tryEnqueueInterjection,
    tryPromoteInterjectionToStandalone,
} = await import('../../src/reply/interjection/index.js');
const { FORMAT_LEGEND_ENTRIES, FORMAT_LEGEND_TITLE } = await import('../../src/ai/system-prompt/format-legend.js');

const MODEL = 'gemini-4-argon';
const CAPS: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
    supportsClientTools: true,
};

const telegram = createFakeTelegram();
const BOT_ME = {
    id: 7777,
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

const anchorCtx = (chatId: number, messageId: number, userId: number): Context =>
    new Context(
        {
            update_id: messageId,
            message: {
                message_id: messageId,
                date: Math.floor(Date.now() / 1000),
                chat: { id: chatId, type: 'supergroup', title: '测试群' },
                from: { id: userId, is_bot: false, first_name: 'Alice' },
                text: 'hi',
            },
        },
        telegram.api,
        BOT_ME
    );

interface SeedOptions {
    readonly userId?: number;
    readonly userName?: string;
    readonly text?: string | null;
    readonly replyToId?: number | null;
    readonly messageKind?: string | null;
    readonly messageDetail?: string | null;
    readonly fileUniqueId?: string | null;
}

const seedMessage = async (chatId: number, options: SeedOptions): Promise<number> => {
    const messageId = takeMessageId();
    await Message.create({
        chatId,
        messageId,
        fromBotSelf: false,
        userId: options.userId ?? 1001,
        date: new Date(1_800_000_000_000 + messageId * 1000),
        userName: options.userName ?? 'Alice',
        text: options.text === undefined ? null : options.text,
        quoteText: null,
        file: null,
        fileMime: options.fileUniqueId ? 'image/jpeg' : null,
        fileUniqueId: options.fileUniqueId ?? null,
        replyToId: options.replyToId ?? null,
        chatCommand: null,
        modelParts: null,
        mediaHint: options.fileUniqueId ? 'a picture' : null,
        messageKind: options.messageKind ?? null,
        messageDetail: options.messageDetail ?? null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
        deletedAt: null,
    });
    return messageId;
};

const textOf = (messages: readonly UnifiedMessage[]): string =>
    messages
        .flatMap((message) => message.content)
        .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
        .join('\n');

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const contextMessageOf = async (chatId: number, messageId: number) => {
    const row = await getContextMessage(chatId, messageId);
    if (row === null) throw new Error(`missing seeded message ${messageId}`);
    return row;
};

const results: CaseResult[] = [];

results.push(
    await runCase('a drain announces only the legend entries this reply has not been given', async () => {
        clearInterjectionStoreForTests();
        const chatId = -1007200000001;
        const serviceId = await seedMessage(chatId, { messageKind: 'service', messageDetail: 'Alice pinned a message' });
        const triggerId = await seedMessage(chatId, { text: '怎么置顶了', replyToId: serviceId });
        const triggerRow = await Message.findOne({ where: { chatId, messageId: triggerId } });
        if (triggerRow === null) throw new Error('missing trigger');
        const built = await buildContext(triggerRow, { model: MODEL, capabilities: CAPS });
        expect(
            JSON.stringify(built.legendKeys) === JSON.stringify(['service']),
            `BuiltContext.legendKeys names the service legend (got ${JSON.stringify(built.legendKeys)})`
        );
        expect(built.legendChars > 0, 'and the runtime block carries it');

        const firstMessageId = takeMessageId();
        const channel = openInterjectionChannel({
            chatId,
            firstMessageId,
            userMessageId: triggerId,
            rootId: serviceId,
            conversationRootIds: built.conversationRootIds,
            capabilities: CAPS,
            chatTitle: '测试群',
            signal: new AbortController().signal,
            includedMessageIds: built.includedMessageIds,
            initialLegendKeys: built.legendKeys,
            contextNumbering: built.contextNumbering,
            mutableContextIndex: built.mutableContextIndex,
            displayNumbering: new Map(),
        });
        const hook = createInterjectionHook(channel);
        const enqueue = (messageId: number, userId: number) =>
            tryEnqueueInterjection(channel, {
                anchorCtx: anchorCtx(chatId, messageId, userId),
                anchorMessageId: messageId,
                earlierMessageIds: [],
                senderUserId: userId,
                allowStandaloneFallback: true,
                startNoticeSend: async () => null,
            });

        try {
            // A second service event: its legend is already in the runtime block
            const secondService = await seedMessage(chatId, {
                messageKind: 'service',
                messageDetail: 'Bob pinned a message',
                replyToId: firstMessageId,
            });
            expect(enqueue(secondService, 1001).accepted, 'the service interjection is accepted');
            const serviceDrain = textOf(await hook.drainForNextRound(2));
            hook.markInjected?.();
            expect(serviceDrain.includes('[service: Bob pinned a message]'), 'the drained service event is rendered');
            expect(!serviceDrain.includes(FORMAT_LEGEND_TITLE), 'no legend is repeated for a known marker');

            // Another session answers this one: the in-flight legend is new
            const delegated = await seedMessage(chatId, {
                userId: 1002,
                userName: 'Bob',
                text: '@bot 另一个问题',
                replyToId: firstMessageId,
            });
            const delegatedEntry = enqueue(delegated, 1002);
            if (delegatedEntry.accepted && !delegatedEntry.alreadyIncluded) {
                tryPromoteInterjectionToStandalone(delegatedEntry.entry.id, 1002, true, false);
            }
            const delegatedDrain = textOf(await hook.drainForNextRound(3));
            hook.markInjected?.();
            expect(occurrences(delegatedDrain, FORMAT_LEGEND_TITLE) === 1, 'one legend block is appended');
            expect(delegatedDrain.includes(FORMAT_LEGEND_ENTRIES['in-flight']), 'it explains the in-flight note');
            expect(!delegatedDrain.includes(FORMAT_LEGEND_ENTRIES.service), 'the service entry is not repeated');
            expect(channel.announcedLegendKeys.has('in-flight'), 'the channel remembers the announced entry');

            // The same kind of marker again: nothing more to announce
            const secondDelegated = await seedMessage(chatId, {
                userId: 1003,
                userName: 'Carol',
                text: '@bot 再一个问题',
                replyToId: firstMessageId,
            });
            const secondEntry = enqueue(secondDelegated, 1003);
            if (secondEntry.accepted && !secondEntry.alreadyIncluded) {
                tryPromoteInterjectionToStandalone(secondEntry.entry.id, 1003, true, false);
            }
            const repeatDrain = textOf(await hook.drainForNextRound(4));
            hook.markInjected?.();
            expect(repeatDrain.includes('another session is already replying'), 'the in-flight note is rendered again');
            expect(!repeatDrain.includes(FORMAT_LEGEND_TITLE), 'but its legend is not repeated');
        } finally {
            closeInterjectionChannel(channel);
        }
    })
);

results.push(
    await runCase('interjection turns report media-dedupe and in-flight keys', async () => {
        const chatId = -1007200000002;
        const sameBytes = Buffer.from('interjection-legend-duplicate-picture');
        const firstKey = `itj-legend-dup-${takeMessageId()}`;
        const secondKey = `itj-legend-dup-${takeMessageId()}`;
        await putCachedMedia({ fileUniqueId: firstKey, data: sameBytes, sizeBytes: sameBytes.length, mime: 'image/jpeg', kind: 'photo' });
        await putCachedMedia({ fileUniqueId: secondKey, data: sameBytes, sizeBytes: sameBytes.length, mime: 'image/jpeg', kind: 'photo' });
        const first = await seedMessage(chatId, { text: '第一张', fileUniqueId: firstKey });
        const second = await seedMessage(chatId, { text: '又发一次', fileUniqueId: secondKey, replyToId: first });

        const built = await buildInterjectionUserTurns({
            chatId,
            messages: [await contextMessageOf(chatId, first), await contextMessageOf(chatId, second)],
            numbering: { numberOf: new Map(), byId: new Map() },
            exclusions: new Set(),
            capabilities: CAPS,
            chatTitle: '测试群',
            introText: '[system] 插话：\n',
            answeredElsewhereIds: new Set([second]),
        });
        expect(built.legendKeys.includes('media-dedupe'), `duplicate media yields media-dedupe (got ${JSON.stringify(built.legendKeys)})`);
        expect(built.legendKeys.includes('in-flight'), 'a message answered elsewhere yields in-flight');
        expect(
            JSON.stringify(built.legendKeys) === JSON.stringify(['in-flight', 'media-dedupe']),
            'keys come in legend order'
        );
        const empty = await buildInterjectionUserTurns({
            chatId,
            messages: [],
            numbering: { numberOf: new Map(), byId: new Map() },
            exclusions: new Set(),
            capabilities: CAPS,
            chatTitle: null,
            introText: '',
        });
        expect(empty.legendKeys.length === 0, 'no messages, no keys');
    })
);

results.push(
    await runCase('PROMPT_FORMAT_LEGEND=0: no keys from either builder, no legend on a drain', async () => {
        clearInterjectionStoreForTests();
        const chatId = -1007200000003;
        const serviceId = await seedMessage(chatId, { messageKind: 'service', messageDetail: 'Alice changed the title' });
        const triggerId = await seedMessage(chatId, { text: '改名了', replyToId: serviceId });
        process.env.PROMPT_FORMAT_LEGEND = '0';
        try {
            const triggerRow = await Message.findOne({ where: { chatId, messageId: triggerId } });
            if (triggerRow === null) throw new Error('missing trigger');
            const built = await buildContext(triggerRow, { model: MODEL, capabilities: CAPS });
            expect(built.legendKeys.length === 0, `no keys when the legends are off (got ${JSON.stringify(built.legendKeys)})`);

            const firstMessageId = takeMessageId();
            const channel = openInterjectionChannel({
                chatId,
                firstMessageId,
                userMessageId: triggerId,
                rootId: serviceId,
                conversationRootIds: built.conversationRootIds,
                capabilities: CAPS,
                chatTitle: '测试群',
                signal: new AbortController().signal,
                includedMessageIds: built.includedMessageIds,
                initialLegendKeys: built.legendKeys,
                contextNumbering: built.contextNumbering,
                mutableContextIndex: built.mutableContextIndex,
                displayNumbering: new Map(),
            });
            try {
                const delegated = await seedMessage(chatId, {
                    userId: 1002,
                    userName: 'Bob',
                    text: '@bot 问个别的',
                    replyToId: firstMessageId,
                });
                const entry = tryEnqueueInterjection(channel, {
                    anchorCtx: anchorCtx(chatId, delegated, 1002),
                    anchorMessageId: delegated,
                    earlierMessageIds: [],
                    senderUserId: 1002,
                    allowStandaloneFallback: true,
                    startNoticeSend: async () => null,
                });
                if (entry.accepted && !entry.alreadyIncluded) {
                    tryPromoteInterjectionToStandalone(entry.entry.id, 1002, true, false);
                }
                const hook = createInterjectionHook(channel);
                const drained = textOf(await hook.drainForNextRound(2));
                hook.markInjected?.();
                expect(drained.includes('another session is already replying'), 'the in-flight note is rendered');
                expect(!drained.includes(FORMAT_LEGEND_TITLE), 'no legend block when the legends are off');
                expect(channel.announcedLegendKeys.size === 0, 'nothing is recorded as announced');
            } finally {
                closeInterjectionChannel(channel);
            }
        } finally {
            delete process.env.PROMPT_FORMAT_LEGEND;
        }
    })
);

reportResults(results);
