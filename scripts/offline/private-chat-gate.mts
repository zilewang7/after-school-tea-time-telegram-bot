/**
 * Offline security regression cases for the W2 Fail-Closed allowlist and
 * private-chat gate (design §2.1 W2):
 *
 * - Fail-Closed when ALLOWED_CHAT_IDS is unset/empty: stranger groups and
 *   stranger private chats are blocked, OWNER_USER_ID private chat passes.
 * - Whitelisted groups pass; unknown groups are dropped before autoSave and
 *   reply handlers (zero DB writes, zero replies).
 * - Private chats: OWNER_USER_ID, explicitly listed positive user ids, and
 *   verified members of any whitelisted group pass (`getChatMember`, plus
 *   30-day `spokeWithinDays` fallback only on `unknown`); non-members and
 *   `throttled` (429) never fall back and are dropped before autoSave.
 * - Panel W2 parity (`resolveChatAccess` & `listAccessibleChats`): when only
 *   group ids are listed in ALLOWED_CHAT_IDS, a whitelisted group member sees
 *   their own DM (and gets a private chats row), a stranger gets `none` with
 *   no DB row created, and the owner can observe an existing member DM.
 *
 * Run: npx tsx scripts/offline/private-chat-gate.mts
 */
import { GrammyError, HttpError } from 'grammy';
import type { Update } from 'grammy/types';
import { createFakeBot, messageUpdate, userOf as tgUserOf } from './fake-telegram.mts';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';

const OWNER_ID = 4242;
const ALICE_ID = 5001;
const BOB_ID = 5002;
const LISTED_USER_ID = 5003;
const STRANGER_ID = 5099;

const GROUP_MAIN = -1001000000001;
const GROUP_FLAKY = -1001000000002;
const UNKNOWN_GROUP = -1001000000099;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.BOT_USER_ID = '9999';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
delete process.env.ALLOWED_CHAT_IDS;

const db = await setupOfflineDb();
const instance = await import('../../src/config/instance.js');
const gate = await import('../../src/services/private-chat-gate.js');
const { autoSave } = await import('../../src/ingest/auto-save.js');
const registry = await import('../../src/db/queries/panel-registry.js');
const { ChatMemberSeen } = await import('../../src/db/chatMemberSeenDTO.js');
const chatAccess = await import('../../src/panel/access/chat-access.js');
const { createMembershipChecker } = await import('../../src/panel/access/membership.js');

type MemberStatus = import('../../src/services/private-chat-gate.js').MemberStatus;
type MembershipLookup = import('../../src/services/private-chat-gate.js').MembershipLookup;
type PanelUser = import('../../src/panel/types.js').PanelUser;

const DAY_MS = 24 * 60 * 60 * 1000;

const userOf = (id: number, firstName: string, isOwner = false): PanelUser => ({
    id,
    firstName,
    lastName: null,
    username: null,
    isOwner,
});

const OWNER = userOf(OWNER_ID, 'Owner', true);
const ALICE = userOf(ALICE_ID, 'Alice');
const BOB = userOf(BOB_ID, 'Bob');
const STRANGER = userOf(STRANGER_ID, 'Stranger');

type FakeAnswer = { kind: 'status'; member: MemberStatus } | { kind: 'error'; error: unknown };
const answers = new Map<string, FakeAnswer>();
const calls = new Map<string, number>();
const keyOf = (chatId: number, userId: number): string => `${chatId}:${userId}`;

const grammyError = (code: number, description: string): GrammyError =>
    new GrammyError(
        `Call to 'getChatMember' failed! (${code}: ${description})`,
        { ok: false, error_code: code, description },
        'getChatMember',
        {}
    );

const answerStatus = (chatId: number, userId: number, member: MemberStatus): void => {
    answers.set(keyOf(chatId, userId), { kind: 'status', member });
};
const answerError = (chatId: number, userId: number, error: unknown): void => {
    answers.set(keyOf(chatId, userId), { kind: 'error', error });
};

const fakeLookup: MembershipLookup = (chatId, userId) => {
    const key = keyOf(chatId, userId);
    calls.set(key, (calls.get(key) ?? 0) + 1);
    const answer = answers.get(key) ?? { kind: 'error', error: grammyError(400, 'Bad Request: user not found') };
    if (answer.kind === 'status') return Promise.resolve(answer.member);
    return Promise.reject(answer.error);
};

const totalCalls = (): number => [...calls.values()].reduce((sum, count) => sum + count, 0);

const resetFake = (): void => {
    answers.clear();
    calls.clear();
};

const spoke = async (chatId: number, userId: number, daysAgo: number): Promise<void> => {
    const seenAt = new Date(Date.now() - daysAgo * DAY_MS);
    await ChatMemberSeen.upsert({ chatId, userId, firstSeenAt: seenAt, lastSeenAt: seenAt, messageCount: 1 });
};

const makeChecker = () => createMembershipChecker({ lookup: fakeLookup });

// Seed groups and speaker history
await registry.upsertChatNow({ id: GROUP_MAIN, type: 'supergroup', title: 'Main Group' });
await registry.upsertChatNow({ id: GROUP_FLAKY, type: 'supergroup', title: 'Flaky Group' });
await registry.upsertChatNow({ id: UNKNOWN_GROUP, type: 'supergroup', title: 'Unknown Group' });
await spoke(GROUP_MAIN, ALICE_ID, 2);
await spoke(GROUP_FLAKY, BOB_ID, 5);
await spoke(GROUP_MAIN, STRANGER_ID, 1);

gate.setPrivateChatMembershipLookup(fakeLookup);

const setAllowlist = (ids: readonly number[] | null): void => {
    if (ids === null) delete process.env.ALLOWED_CHAT_IDS;
    else process.env.ALLOWED_CHAT_IDS = ids.join(',');
};

let privateUpdateId = 900_000;
const privateMessageUpdate = (userId: number, messageId: number, text: string): Update => ({
    update_id: (privateUpdateId += 1),
    message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private', first_name: `User${userId}` },
        from: tgUserOf(userId),
        text,
    },
});

const results: CaseResult[] = [];

results.push(
    await runCase('Fail-Closed when ALLOWED_CHAT_IDS is unset: owner DM allowed, stranger group & DM blocked', async () => {
        resetFake();
        setAllowlist(null);
        expect(!instance.isAllowlistConfigured(), 'allowlist is reported as unconfigured');
        expect(instance.getAllowedChatIds().length === 0, 'allowedChatIds is empty');
        expect(instance.getAllowedGroupIds().length === 0, 'allowedGroupIds is empty');
        expect(instance.isChatAllowed(OWNER_ID), 'owner DM passes static check');
        expect(!instance.isChatAllowed(GROUP_MAIN), 'group is blocked when unset');
        expect(!instance.isChatAllowed(STRANGER_ID), 'stranger DM is blocked when unset');
        expect(!instance.isChatAllowed(undefined), 'undefined chat is blocked');

        expect(await gate.shouldAllowIncomingChat(OWNER_ID, 'private'), 'owner DM passes incoming gate');
        expect(!(await gate.shouldAllowIncomingChat(GROUP_MAIN, 'supergroup')), 'group blocked at incoming gate');
        expect(!(await gate.shouldAllowIncomingChat(STRANGER_ID, 'private')), 'stranger DM blocked at incoming gate');
        expect(totalCalls() === 0, 'no Bot API call when no whitelisted groups exist');

        expect(
            (await chatAccess.resolveChatAccess(STRANGER, STRANGER_ID, makeChecker())) === 'none',
            'panel denies stranger DM when allowlist unset'
        );
        expect((await registry.findChat(STRANGER_ID)) === null, 'stranger gets no chats row');
        expect(
            (await chatAccess.resolveChatAccess(OWNER, OWNER_ID, makeChecker())) === 'member',
            'panel still allows owner DM when allowlist unset'
        );
    })
);

results.push(
    await runCase('whitelisted group passes; unknown group is dropped before autoSave and handlers', async () => {
        resetFake();
        setAllowlist([GROUP_MAIN, GROUP_FLAKY]);
        const { bot } = createFakeBot();
        const handled: number[] = [];
        bot.use(async (ctx, next) => {
            if (!(await gate.shouldAllowIncomingChat(ctx.chat?.id, ctx.chat?.type))) return;
            return next();
        });
        autoSave(bot);
        bot.on('message:text', (ctx) => {
            handled.push(ctx.chat.id);
        });

        const blockedMsgId = takeMessageId();
        await bot.handleUpdate(
            messageUpdate({
                chatId: UNKNOWN_GROUP,
                messageId: blockedMsgId,
                userId: ALICE_ID,
                text: 'should be ignored',
            })
        );
        expect(handled.length === 0, 'unknown group never reaches handler');
        expect(
            (await db.Message.findOne({ where: { chatId: UNKNOWN_GROUP, messageId: blockedMsgId } })) === null,
            'unknown group writes no telegram_messages row'
        );

        const allowedMsgId = takeMessageId();
        await bot.handleUpdate(
            messageUpdate({
                chatId: GROUP_MAIN,
                messageId: allowedMsgId,
                userId: ALICE_ID,
                text: 'hello group',
            })
        );
        expect(handled.length === 1 && handled[0] === GROUP_MAIN, 'whitelisted group reaches handler');
        expect(
            (await db.Message.findOne({ where: { chatId: GROUP_MAIN, messageId: allowedMsgId } })) !== null,
            'whitelisted group writes to telegram_messages'
        );
    })
);

results.push(
    await runCase('private chat gate: group member via getChatMember & 30d fallback; non-member & 429 denied', async () => {
        resetFake();
        setAllowlist([GROUP_MAIN, GROUP_FLAKY, LISTED_USER_ID]);

        // Explicitly listed positive user id passes without Bot API lookup
        expect(await gate.shouldAllowIncomingChat(LISTED_USER_ID, 'private'), 'explicitly listed user id passes');
        expect(totalCalls() === 0, 'listed positive user id needs no getChatMember call');

        // Member via live getChatMember
        answerStatus(GROUP_MAIN, ALICE_ID, { status: 'member' });
        expect(await gate.shouldAllowIncomingChat(ALICE_ID, 'private'), 'whitelisted group member DM passes');

        // Unknown (502 / network) falls back to 30-day spokeWithinDays
        resetFake();
        answerError(GROUP_MAIN, BOB_ID, grammyError(400, 'Bad Request: user not found'));
        answerError(GROUP_FLAKY, BOB_ID, grammyError(502, 'Bad Gateway'));
        expect(await gate.shouldAllowIncomingChat(BOB_ID, 'private'), '502 + spoke 5d ago falls back to allow');

        resetFake();
        answerError(GROUP_MAIN, BOB_ID, grammyError(400, 'Bad Request: user not found'));
        answerError(GROUP_FLAKY, BOB_ID, new HttpError('network', new Error('ECONNRESET')));
        expect(await gate.shouldAllowIncomingChat(BOB_ID, 'private'), 'network error + spoke 5d ago allows');

        // Stale speaker (>30 days) cannot use unknown fallback
        const STALE_USER_ID = 5088;
        await spoke(GROUP_FLAKY, STALE_USER_ID, 40);
        resetFake();
        answerError(GROUP_MAIN, STALE_USER_ID, grammyError(500, 'ISE'));
        answerError(GROUP_FLAKY, STALE_USER_ID, grammyError(500, 'ISE'));
        expect(!(await gate.shouldAllowIncomingChat(STALE_USER_ID, 'private')), 'stale speaker >30d denied on unknown');

        // Explicit non-member (`left`) NEVER falls back even though STRANGER spoke 1 day ago
        resetFake();
        answerStatus(GROUP_MAIN, STRANGER_ID, { status: 'left' });
        answerStatus(GROUP_FLAKY, STRANGER_ID, { status: 'kicked' });
        expect(!(await gate.shouldAllowIncomingChat(STRANGER_ID, 'private')), 'left/kicked denied despite recent speech');

        // Throttled (429) NEVER falls back even though STRANGER spoke 1 day ago
        resetFake();
        answerError(GROUP_MAIN, STRANGER_ID, grammyError(429, 'Too Many Requests: retry after 5'));
        answerError(GROUP_FLAKY, STRANGER_ID, grammyError(429, 'Too Many Requests: retry after 5'));
        expect(!(await gate.shouldAllowIncomingChat(STRANGER_ID, 'private')), '429 throttled denied without fallback');

        // End-to-end bot.use + autoSave drops blocked stranger DM with no DB write
        const { bot } = createFakeBot();
        const dmHandled: number[] = [];
        bot.use(async (ctx, next) => {
            if (!(await gate.shouldAllowIncomingChat(ctx.chat?.id, ctx.chat?.type))) return;
            return next();
        });
        autoSave(bot);
        bot.on('message:text', (ctx) => {
            dmHandled.push(ctx.chat.id);
        });

        const strangerMsgId = takeMessageId();
        await bot.handleUpdate(privateMessageUpdate(STRANGER_ID, strangerMsgId, 'hi stranger'));
        expect(dmHandled.length === 0, 'blocked stranger DM never reaches handler');
        expect(
            (await db.Message.findOne({ where: { chatId: STRANGER_ID, messageId: strangerMsgId } })) === null,
            'blocked stranger DM writes no DB row'
        );

        // Allowed member DM passes bot.use, writes to DB, and reaches handler
        answerStatus(GROUP_MAIN, ALICE_ID, { status: 'member' });
        const aliceMsgId = takeMessageId();
        await bot.handleUpdate(privateMessageUpdate(ALICE_ID, aliceMsgId, 'hi from member'));
        expect(dmHandled.length === 1 && dmHandled[0] === ALICE_ID, 'allowed member DM reaches handler');
        expect(
            (await db.Message.findOne({ where: { chatId: ALICE_ID, messageId: aliceMsgId } })) !== null,
            'allowed member DM writes to telegram_messages'
        );
    })
);

results.push(
    await runCase('panel W2 parity: group-only ALLOWED_CHAT_IDS lets group members open own DM, blocks strangers, lets owner observe', async () => {
        resetFake();
        // ONLY group IDs in ALLOWED_CHAT_IDS (no positive user IDs listed)
        setAllowlist([GROUP_MAIN, GROUP_FLAKY]);

        answerStatus(GROUP_MAIN, ALICE_ID, { status: 'member' });
        const aliceResolver = chatAccess.createChatAccessResolver(ALICE, makeChecker());
        const aliceChats = await chatAccess.listAccessibleChats(aliceResolver);
        const aliceIds = aliceChats.map((entry) => entry.chat.chatId);
        expect(aliceIds.includes(ALICE_ID), 'whitelisted group member sees own DM even when not listed in ALLOWED_CHAT_IDS');
        expect(aliceIds.includes(GROUP_MAIN), 'and sees her whitelisted group');
        expect((await registry.findChat(ALICE_ID)) !== null, 'her private chats row was created');

        // Fallback on 502 for Bob (spoke 5d ago in GROUP_FLAKY)
        resetFake();
        answerError(GROUP_MAIN, BOB_ID, grammyError(400, 'Bad Request: user not found'));
        answerError(GROUP_FLAKY, BOB_ID, grammyError(502, 'Bad Gateway'));
        expect(
            (await chatAccess.resolveChatAccess(BOB, BOB_ID, makeChecker())) === 'member',
            'member with recent speech gets own DM on 502 unknown'
        );

        // Stranger (left / not member): denied, empty list, no DB row created
        resetFake();
        answerStatus(GROUP_MAIN, STRANGER_ID, { status: 'left' });
        answerStatus(GROUP_FLAKY, STRANGER_ID, { status: 'left' });
        const strangerResolver = chatAccess.createChatAccessResolver(STRANGER, makeChecker());
        const strangerChats = await chatAccess.listAccessibleChats(strangerResolver);
        expect(strangerChats.length === 0, 'stranger sees no chats');
        expect((await registry.findChat(STRANGER_ID)) === null, 'stranger creates no private chats row');

        // Throttled user (429): no fallback for own DM
        const THROTTLED_ID = 5077;
        await spoke(GROUP_MAIN, THROTTLED_ID, 1);
        resetFake();
        answerError(GROUP_MAIN, THROTTLED_ID, grammyError(429, 'Too Many Requests'));
        answerError(GROUP_FLAKY, THROTTLED_ID, grammyError(429, 'Too Many Requests'));
        expect(
            (await chatAccess.resolveChatAccess(userOf(THROTTLED_ID, 'Throttled'), THROTTLED_ID, makeChecker())) === 'none',
            'throttled user does not fall back for own DM'
        );
        expect((await registry.findChat(THROTTLED_ID)) === null, 'throttled user creates no private chats row');

        // Owner observes Alice's existing DM; non-owner Alice gets none for Bob's DM
        resetFake();
        expect(
            (await chatAccess.resolveChatAccess(OWNER, ALICE_ID, makeChecker())) === 'observer',
            'owner observes existing member DM even when not listed in ALLOWED_CHAT_IDS'
        );
        expect(
            (await chatAccess.resolveChatAccess(ALICE, BOB_ID, makeChecker())) === 'none',
            'non-owner cannot see another member DM'
        );
    })
);

gate.setPrivateChatMembershipLookup(null);
reportResults(results);
