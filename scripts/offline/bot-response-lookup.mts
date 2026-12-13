/**
 * Offline cases for findBotResponseByMessageId: which bot reply a bare message
 * id belongs to. Ingest asks it for every message that replies to anything, so
 * the cheap answers come before the scan of the chat's stored versions:
 *
 * - a reply to a stored user message answers null without scanning;
 * - the delivery ledger resolves a continuation or a picture without scanning;
 * - a reply delivered before the ledger existed is still found by the scan,
 *   and so is one whose ledger row points at a reply that is gone;
 * - without BOT_USER_ID a stored row cannot tell a user from the bot, so it
 *   never cuts the lookup short; neither does a row without a sender;
 * - another chat never matches.
 *
 * Run: pnpm test:offline bot-response-lookup
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';

const BOT_USER_ID = 7777;
const USER_ID = 603421700;
process.env.BOT_USER_ID = String(BOT_USER_ID);

const offlineDb = await setupOfflineDb();
const dbIndex = await import('../../src/db/index.js');
const { BotResponse, findBotResponseByMessageId } = dbIndex;
const { setReplyPart } = await import('../../src/db/queries/reply-part-queries.js');
type ResponseVersion = import('../../src/db/index.js').ResponseVersion;

let nextChatId = -1009933000000;
const nextChat = (): number => (nextChatId -= 1);

const seedResponse = async (input: {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly messageIds: readonly number[];
    readonly text?: string;
}): Promise<void> => {
    const version: ResponseVersion = {
        versionId: 1,
        createdAt: new Date().toISOString(),
        messageIds: [...input.messageIds],
        currentMessageId: input.messageIds.at(-1) ?? input.firstMessageId,
        text: input.text ?? '回复',
        wasStoppedByUser: false,
    };
    await BotResponse.create({
        messageId: input.firstMessageId,
        chatId: input.chatId,
        userMessageId: takeMessageId(),
        currentVersionIndex: 0,
        versions: JSON.stringify([version]),
        buttonState: dbIndex.ButtonState.NONE,
        metadata: JSON.stringify({ model: 'offline', hasImage: false }),
    });
};

const seedStoredMessage = async (chatId: number, messageId: number, userId: number): Promise<void> => {
    await offlineDb.saveMessage({ chatId, messageId, userId, date: new Date(), message: '一条消息' });
};

/**
 * One lookup, counting the scans of the chat's stored versions (the only
 * BotResponse.findAll it makes). findAll is inherited from Model: the counting
 * stand-in is an own property of BotResponse, deleted again afterwards.
 */
const lookUpCountingScans = async (chatId: number, messageId: number) => {
    const originalFindAll = BotResponse.findAll;
    let scans = 0;
    Object.defineProperty(BotResponse, 'findAll', {
        configurable: true,
        writable: true,
        value: function findAllCounted(this: unknown, ...args: unknown[]): unknown {
            scans += 1;
            return Reflect.apply(originalFindAll, this, args);
        },
    });
    try {
        const found = await findBotResponseByMessageId(chatId, messageId);
        return { found, scans };
    } finally {
        Reflect.deleteProperty(BotResponse, 'findAll');
    }
};

const withoutBotUserId = async <T,>(body: () => Promise<T>): Promise<T> => {
    delete process.env.BOT_USER_ID;
    try {
        return await body();
    } finally {
        process.env.BOT_USER_ID = String(BOT_USER_ID);
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('a reply to a stored user message answers null without scanning', async () => {
        const chatId = nextChat();
        const userMessageId = takeMessageId();
        await seedStoredMessage(chatId, userMessageId, USER_ID);
        // A reply whose text mentions the id: the scan's prefilter would load it
        await seedResponse({ chatId, firstMessageId: takeMessageId(), messageIds: [], text: `回复了 ${userMessageId}` });

        const lookup = await lookUpCountingScans(chatId, userMessageId);
        expect(lookup.found === null, 'no reply owns a user message');
        expect(lookup.scans === 0, `no scan of the chat (got ${lookup.scans})`);
        expect(BotResponse.findAll === Reflect.get(Object.getPrototypeOf(BotResponse), 'findAll'), 'findAll is the inherited one again');
    })
);

results.push(
    await runCase('the ledger resolves a continuation and a picture without scanning', async () => {
        const chatId = nextChat();
        const first = takeMessageId();
        const continuation = takeMessageId();
        const picture = takeMessageId();
        // The stored version does not list them yet (a reply still streaming)
        await seedResponse({ chatId, firstMessageId: first, messageIds: [first] });
        await setReplyPart({ chatId, canonicalMessageId: first, messageId: continuation, part: 'body', partIndex: 2 });
        await setReplyPart({ chatId, canonicalMessageId: first, messageId: picture, part: 'picture', partIndex: 1 });

        for (const messageId of [continuation, picture]) {
            const lookup = await lookUpCountingScans(chatId, messageId);
            expect(lookup.found?.messageId === first, `${messageId} resolves to its reply`);
            expect(lookup.scans === 0, `without a scan (got ${lookup.scans})`);
        }
    })
);

results.push(
    await runCase('a reply delivered before the ledger existed is still found by the scan', async () => {
        const chatId = nextChat();
        const first = takeMessageId();
        const continuation = takeMessageId();
        // No ledger row and no stored message row for the continuation
        await seedResponse({ chatId, firstMessageId: first, messageIds: [first, continuation] });
        await seedResponse({ chatId, firstMessageId: takeMessageId(), messageIds: [], text: `提到 ${continuation} 的诱饵` });

        const lookup = await lookUpCountingScans(chatId, continuation);
        expect(lookup.found?.messageId === first, 'the parsed versions find the reply, not the decoy');
        expect(lookup.scans === 1, `through one scan (got ${lookup.scans})`);
    })
);

results.push(
    await runCase('a ledger row whose reply is gone falls back to the scan', async () => {
        const chatId = nextChat();
        const goneReply = takeMessageId();
        const orphan = takeMessageId();
        await setReplyPart({ chatId, canonicalMessageId: goneReply, messageId: orphan, part: 'body', partIndex: 2 });
        const missing = await lookUpCountingScans(chatId, orphan);
        expect(missing.found === null && missing.scans === 1, `nothing found, after one scan (got ${missing.scans})`);

        // A stored version that still lists the id is found that way
        const listedBy = takeMessageId();
        await seedResponse({ chatId, firstMessageId: listedBy, messageIds: [listedBy, orphan] });
        const listed = await lookUpCountingScans(chatId, orphan);
        expect(listed.found?.messageId === listedBy, 'the scan finds the reply that lists it');
    })
);

results.push(
    await runCase('another chat never matches', async () => {
        const chatId = nextChat();
        const otherChatId = nextChat();
        const first = takeMessageId();
        const continuation = takeMessageId();
        await seedResponse({ chatId, firstMessageId: first, messageIds: [first, continuation] });
        await setReplyPart({ chatId, canonicalMessageId: first, messageId: continuation, part: 'body', partIndex: 2 });

        expect((await findBotResponseByMessageId(otherChatId, continuation)) === null, 'not through the ledger');
        expect((await findBotResponseByMessageId(otherChatId, first)) === null, 'not through the direct lookup');
        expect((await findBotResponseByMessageId(chatId, continuation))?.messageId === first, 'the own chat still resolves');
    })
);

results.push(
    await runCase('a stored row that cannot be told apart from the bot never cuts the lookup short', async () => {
        const chatId = nextChat();
        const first = takeMessageId();
        const continuation = takeMessageId();
        await seedResponse({ chatId, firstMessageId: first, messageIds: [first, continuation] });

        // The bot's own message, stored while BOT_USER_ID was unset: fromBotSelf
        // reads false, so without the id the row proves nothing
        await withoutBotUserId(() => seedStoredMessage(chatId, continuation, BOT_USER_ID));
        const unset = await withoutBotUserId(() => lookUpCountingScans(chatId, continuation));
        expect(unset.found?.messageId === first && unset.scans === 1, `found by the scan without BOT_USER_ID (scans ${unset.scans})`);

        // With BOT_USER_ID set, that row's sender is the bot: not a user message
        const set = await lookUpCountingScans(chatId, continuation);
        expect(set.found?.messageId === first && set.scans === 1, `found by the scan with BOT_USER_ID (scans ${set.scans})`);

        // A user's row without BOT_USER_ID: no shortcut, the scan answers
        const userMessageId = takeMessageId();
        await seedStoredMessage(chatId, userMessageId, USER_ID);
        const userUnset = await withoutBotUserId(() => lookUpCountingScans(chatId, userMessageId));
        expect(userUnset.found === null && userUnset.scans === 1, `a user row without BOT_USER_ID is scanned (scans ${userUnset.scans})`);
    })
);

results.push(
    await runCase('a stored row without a sender falls back to the scan', async () => {
        const chatId = nextChat();
        const anonymous = takeMessageId();
        // An anonymous sender: saveMessage stores a NaN id as null
        await seedStoredMessage(chatId, anonymous, Number.NaN);
        const stored = await offlineDb.Message.findOne({ where: { chatId, messageId: anonymous }, attributes: ['userId'] });
        expect(stored !== null && stored.userId === null, 'the row has no sender');
        const lookup = await lookUpCountingScans(chatId, anonymous);
        expect(lookup.found === null && lookup.scans === 1, `null, after one scan (got ${lookup.scans})`);
    })
);

reportResults(results);
