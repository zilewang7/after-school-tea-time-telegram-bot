/**
 * Offline cases for the batched reads of a context build (audit P2-33):
 *
 * - the reply-tree walk reads each level's rows in one query, keeping the
 *   BotResponse fallback for a reply that has no message row and skipping a
 *   lost `/chat` target, in message-id order;
 * - a context build reads album items once for the whole context and no
 *   longer re-reads every message row to resolve its attachments;
 * - the number of message-row queries does not grow with the number of
 *   messages, while the output (order, album order, legacy BLOB fallback, the
 *   bot reply text) stays what the per-message path produced.
 *
 * Run: npx tsx scripts/offline/context-batch-queries.mts
 */
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import type { ModelCapabilities, UnifiedMessage } from '../../src/ai/types.js';

delete process.env.LUOXU_PREVIEW_URL;
delete process.env.LUOXU_URL;
process.env.MODEL_IMAGE_DERIVATIVES = '0';

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { BotResponse, ButtonState } = await import('../../src/db/index.js');
const { saveMessageLinks } = await import('../../src/db/queries/context-queries.js');
const { getRepliesHistory } = await import('../../src/services/context-history-service.js');
const { buildContext } = await import('../../src/reply/context-builder.js');

const VISION: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
};

/** Distinct bytes per picture, so order and dedupe can be read off the parts */
const pictureBytes = (tag: string): Buffer => Buffer.from(`offline-batch-picture-${tag}`);

interface SeedOptions {
    readonly text?: string | null;
    readonly replyToId?: number | null;
    readonly file?: Buffer | null;
    readonly fileUniqueId?: string | null;
    readonly mediaHint?: string | null;
}

const seedRow = async (chatId: number, messageId: number, options: SeedOptions): Promise<void> => {
    await Message.create({
        chatId,
        messageId,
        fromBotSelf: false,
        userId: 42,
        date: new Date(1_800_000_000_000 + messageId * 1000),
        userName: 'tester',
        text: options.text === undefined ? `message ${messageId}` : options.text,
        quoteText: null,
        file: options.file ?? null,
        fileMime: options.file || options.fileUniqueId ? 'image/png' : null,
        fileUniqueId: options.fileUniqueId ?? null,
        replyToId: options.replyToId ?? null,
        chatCommand: null,
        modelParts: null,
        mediaHint: options.mediaHint ?? null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
};

/** A cached picture plus the row that carries it */
const seedPictureRow = async (chatId: number, messageId: number, options: SeedOptions): Promise<Buffer> => {
    const bytes = pictureBytes(`${chatId}-${messageId}`);
    const fileUniqueId = `batch-${chatId}-${messageId}`;
    await putCachedMedia({ fileUniqueId, data: bytes, sizeBytes: bytes.length, mime: 'image/png', kind: 'photo' });
    await seedRow(chatId, messageId, { ...options, fileUniqueId, mediaHint: 'a picture' });
    return bytes;
};

interface SeededTree {
    readonly chatId: number;
    readonly rootId: number;
    readonly triggerId: number;
    readonly albumId: number;
    readonly albumBytes: readonly Buffer[];
    readonly legacyId: number;
    readonly legacyBytes: Buffer;
    readonly botOnlyId: number;
    readonly lostId: number;
    readonly plainChildIds: readonly number[];
}

/**
 * root ← N plain picture replies, an album (parent + 3 items stored out of
 * order + 1 item whose cache entry is gone), a legacy row whose cache entry is
 * gone (BLOB fallback), a message
 * whose `/chat` link points at a bot reply that only BotResponse holds and at
 * a lost id; the trigger answers the last plain reply.
 */
const seedTree = async (chatId: number, plainChildren: number): Promise<SeededTree> => {
    const rootId = takeMessageId();
    await seedPictureRow(chatId, rootId, { text: 'root' });

    const plainChildIds: number[] = [];
    for (let index = 0; index < plainChildren; index += 1) {
        const childId = takeMessageId();
        await seedPictureRow(chatId, childId, { replyToId: rootId });
        plainChildIds.push(childId);
    }

    const albumId = takeMessageId();
    const albumItemIds = [takeMessageId(), takeMessageId(), takeMessageId()];
    const albumBytes = [await seedPictureRow(chatId, albumId, { text: 'album caption', replyToId: rootId })];
    for (const itemId of albumItemIds) albumBytes.push(pictureBytes(`${chatId}-${itemId}`));
    // Album updates may arrive out of order
    for (const itemId of [albumItemIds[2], albumItemIds[0], albumItemIds[1]]) {
        if (itemId === undefined) continue;
        await seedPictureRow(chatId, itemId, { text: `sub image of [${albumId}]`, replyToId: albumId });
    }
    // An album item whose cache entry is gone: the batch read must keep its BLOB fallback
    const evictedItemId = takeMessageId();
    const evictedItemBytes = pictureBytes(`${chatId}-${evictedItemId}-legacy-item`);
    await seedRow(chatId, evictedItemId, {
        text: `sub image of [${albumId}]`,
        replyToId: albumId,
        file: evictedItemBytes,
        fileUniqueId: `batch-evicted-item-${chatId}-${evictedItemId}`,
        mediaHint: 'a picture',
    });
    albumBytes.push(evictedItemBytes);

    const legacyId = takeMessageId();
    const legacyBytes = pictureBytes(`${chatId}-${legacyId}-legacy`);
    await seedRow(chatId, legacyId, {
        replyToId: rootId,
        file: legacyBytes,
        fileUniqueId: `batch-evicted-${chatId}-${legacyId}`,
        mediaHint: 'a picture',
    });

    const linkSourceId = takeMessageId();
    await seedRow(chatId, linkSourceId, { text: '把那条也拉进来', replyToId: rootId });
    const botOnlyId = takeMessageId();
    const lostId = takeMessageId();
    await BotResponse.create({
        chatId,
        messageId: botOnlyId,
        userMessageId: rootId,
        currentVersionIndex: 0,
        versions: JSON.stringify([
            {
                versionId: 1,
                createdAt: new Date(1_800_000_000_000).toISOString(),
                model: 'gemini-3.8-flash',
                messageIds: [botOnlyId],
                currentMessageId: botOnlyId,
                text: '只存在于 BotResponse 的回复',
                wasStoppedByUser: false,
            },
        ]),
        buttonState: ButtonState.HAS_VERSIONS,
        metadata: JSON.stringify({ model: 'gemini-3.8-flash', hasImage: false }),
    });
    await saveMessageLinks(chatId, linkSourceId, [botOnlyId, lostId]);

    const lastPlain = plainChildIds.at(-1) ?? rootId;
    const triggerId = takeMessageId();
    await seedRow(chatId, triggerId, { text: 'trigger', replyToId: lastPlain });

    return { chatId, rootId, triggerId, albumId, albumBytes, legacyId, legacyBytes, botOnlyId, lostId, plainChildIds };
};

/** Count calls of some statics of a model class; restore() puts them back */
const countStaticCalls = (target: object, names: readonly string[]): { readonly count: () => number; readonly restore: () => void } => {
    let calls = 0;
    const restorers: Array<() => void> = [];
    for (const name of names) {
        const original: unknown = Reflect.get(target, name);
        if (typeof original !== 'function') throw new Error(`${name} is not a method`);
        const ownBefore = Object.hasOwn(target, name);
        Reflect.set(target, name, function (this: unknown, ...args: unknown[]): unknown {
            calls += 1;
            return Reflect.apply(original, this, args);
        });
        restorers.push(() => {
            if (ownBefore) Reflect.set(target, name, original);
            else Reflect.deleteProperty(target, name);
        });
    }
    return { count: () => calls, restore: () => restorers.forEach((restore) => restore()) };
};

/** Message-row and BotResponse queries made while `body` runs */
const countRowQueries = async <T,>(body: () => Promise<T>): Promise<{ readonly result: T; readonly messageQueries: number; readonly botQueries: number }> => {
    const messageCounter = countStaticCalls(Message, ['findAll', 'findOne']);
    const botCounter = countStaticCalls(BotResponse, ['findAll', 'findOne']);
    try {
        const result = await body();
        return { result, messageQueries: messageCounter.count(), botQueries: botCounter.count() };
    } finally {
        messageCounter.restore();
        botCounter.restore();
    }
};

const triggerRowOf = async (tree: SeededTree) => {
    const row = await Message.findOne({ where: { chatId: tree.chatId, messageId: tree.triggerId } });
    if (row === null) throw new Error('seeded trigger not found');
    return row;
};

const imagesOfTurn = (messages: readonly UnifiedMessage[], marker: string): string[] => {
    const turn = messages.find((message) =>
        message.content.some((part) => part.type === 'text' && (part.text ?? '').includes(marker))
    );
    return (turn?.content ?? []).flatMap((part) => (part.type === 'image' && part.imageData ? [part.imageData] : []));
};

const results: CaseResult[] = [];

const smallTree = await seedTree(-1007100000001, 3);
const largeTree = await seedTree(-1007100000002, 12);

results.push(
    await runCase('the tree walk reads each level in one query, keeps the BotResponse fallback and the order', async () => {
        const small = await countRowQueries(() =>
            getRepliesHistory(smallTree.chatId, smallTree.triggerId, { recover: false })
        );
        const large = await countRowQueries(() =>
            getRepliesHistory(largeTree.chatId, largeTree.triggerId, { recover: false })
        );
        expect(
            small.messageQueries === large.messageQueries,
            `message-row queries do not grow with the tree (3 children: ${small.messageQueries}, 12 children: ${large.messageQueries})`
        );

        const ids = large.result.map((message) => message.messageId);
        expect(
            JSON.stringify(ids) === JSON.stringify([...ids].sort((left, right) => left - right)),
            'the history is in message-id order'
        );
        expect(ids.includes(largeTree.botOnlyId), 'the reply only BotResponse holds is in the history');
        const botReply = large.result.find((message) => message.messageId === largeTree.botOnlyId);
        expect(botReply?.fromBotSelf === true, 'and it reads as our own reply');
        expect(botReply?.text === '只存在于 BotResponse 的回复', `with its text (got ${botReply?.text})`);
        expect(!ids.includes(largeTree.lostId), 'a lost /chat target is skipped');
        expect(
            largeTree.plainChildIds.every((childId) => ids.includes(childId)),
            'every plain reply is collected'
        );
        expect(ids.includes(largeTree.albumId) && ids.length === largeTree.plainChildIds.length + 6, `album items stay folded (got ${ids.length} messages)`);
        const legacy = large.result.find((message) => message.messageId === largeTree.legacyId);
        expect(
            legacy?.file !== null && legacy?.file?.equals(largeTree.legacyBytes) === true,
            'a level row is read whole: the legacy BLOB beside a fileUniqueId is kept'
        );
    })
);

results.push(
    await runCase('a context build reads album items once and does not re-read rows per message', async () => {
        const small = await countRowQueries(async () =>
            buildContext(await triggerRowOf(smallTree), { capabilities: VISION, model: 'gemini-3.8-flash', dryRun: true })
        );
        const large = await countRowQueries(async () =>
            buildContext(await triggerRowOf(largeTree), { capabilities: VISION, model: 'gemini-3.8-flash', dryRun: true })
        );
        expect(
            small.messageQueries === large.messageQueries,
            `message-row queries do not grow with the context (small: ${small.messageQueries}, large: ${large.messageQueries})`
        );
        expect(
            small.botQueries === large.botQueries,
            `BotResponse queries do not grow either (small: ${small.botQueries}, large: ${large.botQueries})`
        );

        const { messages, contextIndex } = large.result;
        const album = imagesOfTurn(messages, 'album caption');
        expect(
            JSON.stringify(album) === JSON.stringify(largeTree.albumBytes.map((bytes) => bytes.toString('base64'))),
            `the album keeps its parent first, its items in message-id order and an evicted item's BLOB (got ${album.length} pictures)`
        );
        const legacyEntry = [...contextIndex.values()].find((entry) => entry.messageId === largeTree.legacyId);
        expect(
            legacyEntry?.images[0]?.part.imageData === largeTree.legacyBytes.toString('base64'),
            'a row whose cache entry is gone falls back to its BLOB'
        );
        const allText = messages
            .flatMap((message) => message.content)
            .map((part) => part.text ?? '')
            .join('\n');
        expect(allText.includes('只存在于 BotResponse 的回复'), 'the BotResponse-only reply is replayed');
        const plainEntries = [...contextIndex.values()].filter((entry) => largeTree.plainChildIds.includes(entry.messageId));
        expect(
            plainEntries.length === largeTree.plainChildIds.length && plainEntries.every((entry) => entry.imageCount === 1),
            'every plain reply carries its one picture'
        );
    })
);

reportResults(results);
