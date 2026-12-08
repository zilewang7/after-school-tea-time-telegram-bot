/**
 * Offline cases for the jailbreak tree mode (design 2026-1128-0045): the `/jb`
 * command grammar and the session rows that scope a policy to one reply tree.
 *
 * Run: npx tsx scripts/offline/jailbreak-session.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { contextOf, createFakeTelegram, messageUpdate, quietly } from './fake-telegram.mts';

process.env.OWNER_USER_ID = '4242';
process.env.TZ = 'Asia/Shanghai';

await setupOfflineDb();
const { parseJbCommand, isJbCommandText } = await import('../../src/reply/commands/jb-command.js');
const { handleJbCommand } = await import('../../src/reply/chat-handler.js');
const {
    JAILBREAK_SESSION_TTL_MS,
    clearJailbreakSession,
    listJailbreakSessions,
    readJailbreakSession,
    registerJailbreakSession,
    sweepExpiredJailbreakSessions,
} = await import('../../src/services/jailbreak-session-service.js');
// The service is imported after the harness created the schema, so the table
// this file needs comes from the migration that ships with it
const { runSchemaMigrations } = await import('../../src/db/schema-migrations.js');
await runSchemaMigrations();

const dbIndex = await import('../../src/db/index.js');

const CHAT = -1002000000001;
const OTHER_CHAT = -1002000000002;

/** A session is only meaningful next to its root message; the sweep drops orphans */
const seedRoot = async (chatId: number, messageId: number): Promise<void> => {
    await dbIndex.saveMessage({
        chatId,
        messageId,
        userId: 4242,
        date: new Date(),
        userName: 'owner',
        message: `root ${messageId}`,
    });
};

const results: CaseResult[] = [];

results.push(
    await runCase('command grammar', async () => {
        expect(isJbCommandText('/jb hello'), 'plain command matches');
        expect(isJbCommandText('/jb@AfterSchoolTeatimeBot hello'), 'addressed command matches');
        expect(!isJbCommandText('/jbs hello'), 'a longer word is not the command');
        expect(!isJbCommandText('hello /jb'), 'a mention in the middle is not the command');

        expect(parseJbCommand('plain text') === null, 'non-command parses to null');
        expect(JSON.stringify(parseJbCommand('/jb')) === JSON.stringify({ kind: 'help' }), 'bare `/jb` asks for usage');
        expect(parseJbCommand('/jb off')?.kind === 'off', '`off` parses');
        expect(parseJbCommand('/jb list')?.kind === 'list', '`list` parses');

        const start = parseJbCommand('/jb policy:general model:gemini-4-argon write the scene please');
        expect(
            JSON.stringify(start) ===
                JSON.stringify({
                    kind: 'start',
                    prompt: 'write the scene please',
                    policyName: 'general',
                    model: 'gemini-4-argon',
                }),
            'options are stripped from the prompt'
        );

        const noOptions = parseJbCommand('/jb@AfterSchoolTeatimeBot a prompt');
        expect(
            JSON.stringify(noOptions) ===
                JSON.stringify({ kind: 'start', prompt: 'a prompt', policyName: null, model: null }),
            'the addressed form keeps the prompt'
        );

        const optionsOnly = parseJbCommand('/jb policy:general');
        expect(optionsOnly?.kind === 'help', 'options without a prompt ask for usage');
    })
);

results.push(
    await runCase('session lifecycle', async () => {
        await seedRoot(CHAT, 500);
        await seedRoot(CHAT, 501);
        await seedRoot(CHAT, 502);
        const created = await registerJailbreakSession({
            chatId: CHAT,
            rootMessageId: 500,
            profileId: 7,
            model: 'gemini-4-argon',
            createdBy: 4242,
        });
        expect(created.profileId === 7 && created.model === 'gemini-4-argon', 'the row keeps profile and model');
        expect(
            created.expiresAt.getTime() - Date.now() > JAILBREAK_SESSION_TTL_MS - 60_000,
            'the default TTL is applied'
        );

        const read = await readJailbreakSession(CHAT, 500);
        expect(read !== null && read.profileId === 7, 'the tree reads its policy back');

        // Refreshing the same tree replaces the policy instead of adding a second row
        await registerJailbreakSession({ chatId: CHAT, rootMessageId: 500, profileId: 9, createdBy: 4242 });
        const refreshed = await readJailbreakSession(CHAT, 500);
        expect(refreshed !== null && refreshed.profileId === 9 && refreshed.model === null, 'a second `/jb` replaces the row');

        // Expiry is decided on read, so a stale row never applies
        await registerJailbreakSession({ chatId: CHAT, rootMessageId: 501, profileId: 7, createdBy: 4242, ttlMs: -1000 });
        expect((await readJailbreakSession(CHAT, 501)) === null, 'an expired row is ignored');
        const swept = await sweepExpiredJailbreakSessions();
        expect(swept >= 1, 'the sweep removes expired rows');

        // Two trees of one chat stay independent, and chat id scopes the lookup
        await registerJailbreakSession({ chatId: CHAT, rootMessageId: 502, profileId: 7, createdBy: 4242 });
        const active = await listJailbreakSessions(CHAT);
        expect(active.length === 2, 'both active trees are listed');
        expect((await readJailbreakSession(OTHER_CHAT, 500)) === null, 'another chat never sees the row');

        expect(await clearJailbreakSession(CHAT, 500), 'clearing reports the removed row');
        expect((await readJailbreakSession(CHAT, 500)) === null, 'a cleared tree has no policy');
        expect(!(await clearJailbreakSession(CHAT, 500)), 'clearing twice reports nothing removed');

        // A row whose root message the 7-day cleanup removed is swept with it
        await registerJailbreakSession({ chatId: CHAT, rootMessageId: 999, profileId: 7, createdBy: 4242 });
        const sweptOrphan = await sweepExpiredJailbreakSessions();
        expect(sweptOrphan >= 1, 'the sweep counts the orphan it removed');
        expect((await readJailbreakSession(CHAT, 999)) === null, 'an orphaned session is gone');
    })
);

results.push(
    await runCase('the window slides while the tree is in use', async () => {
        await seedRoot(CHAT, 600);
        await seedRoot(CHAT, 601);
        // Registered with a short window: the first read pushes it back out to a
        // full TTL, which is what keeps an active tree from expiring mid-story
        await registerJailbreakSession({
            chatId: CHAT,
            rootMessageId: 600,
            profileId: 7,
            createdBy: 4242,
            ttlMs: 60_000,
        });
        const before = await readJailbreakSession(CHAT, 600);
        expect(before !== null, 'the short-window tree is active');
        const refreshedAt = before?.expiresAt.getTime() ?? 0;
        expect(
            refreshedAt - Date.now() > JAILBREAK_SESSION_TTL_MS - 60_000,
            'reading a nearly expired tree pushes the expiry out'
        );

        // A tree with a full window is left alone: no write on every reply
        await registerJailbreakSession({ chatId: CHAT, rootMessageId: 601, profileId: 7, createdBy: 4242 });
        const full = await readJailbreakSession(CHAT, 601);
        expect(full !== null, 'the full-window tree is active');
        const original = full?.expiresAt.getTime() ?? 0;
        const again = await readJailbreakSession(CHAT, 601);
        expect(again?.expiresAt.getTime() === original, 'a fresh window is not rewritten');
    })
);

results.push(
    await runCase('/jb help, off, and list render accurately via entities and configured timezone', async () => {
        const uiChat = -1002000000099;
        const telegram = createFakeTelegram();

        // /jb help uses entities without legacy parse_mode
        const helpId = takeMessageId();
        await quietly(() =>
            handleJbCommand(
                contextOf(messageUpdate({ chatId: uiChat, messageId: helpId, userId: 4242, text: '/jb' }), telegram),
                { kind: 'help' }
            )
        );
        const helpCall = telegram.callsOf('sendMessage').at(-1);
        expect(helpCall?.payload.parse_mode === undefined, '/jb help sends without parse_mode');
        expect(
            Array.isArray(helpCall?.payload.entities) && helpCall.payload.entities.length > 0,
            '/jb help carries Telegram entities'
        );
        expect(
            typeof helpCall?.payload.text === 'string' && helpCall.payload.text.includes('破甲会话用法'),
            '/jb help shows usage title'
        );

        // /jb off when no active session uses accurate tree wording
        const offId = takeMessageId();
        await quietly(() =>
            handleJbCommand(
                contextOf(messageUpdate({ chatId: uiChat, messageId: offId, userId: 4242, text: '/jb off' }), telegram),
                { kind: 'off' }
            )
        );
        const offCall = telegram.callsOf('sendMessage').at(-1);
        expect(
            offCall?.payload.text === '当前会话树没有生效中的破甲策略。',
            `/jb off uses accurate tree wording (got ${String(offCall?.payload.text)})`
        );

        // /jb list renders with entities and configured time zone
        const rootId = takeMessageId();
        await seedRoot(uiChat, rootId);
        const session = await registerJailbreakSession({
            chatId: uiChat,
            rootMessageId: rootId,
            profileId: 12,
            model: 'gemini-4-argon',
            createdBy: 4242,
        });
        const expectedTime = new Date(session.expiresAt).toLocaleString('zh-CN', {
            hour12: false,
            timeZone: 'Asia/Shanghai',
        });
        const listId = takeMessageId();
        await quietly(() =>
            handleJbCommand(
                contextOf(messageUpdate({ chatId: uiChat, messageId: listId, userId: 4242, text: '/jb list' }), telegram),
                { kind: 'list' }
            )
        );
        const listCall = telegram.callsOf('sendMessage').at(-1);
        expect(listCall?.payload.parse_mode === undefined, '/jb list sends without parse_mode');
        const listText = typeof listCall?.payload.text === 'string' ? listCall.payload.text : '';
        expect(
            listText.includes(`#${rootId}`) &&
                listText.includes('gemini-4-argon') &&
                listText.includes(expectedTime),
            `/jb list formats session with configured timezone (got ${listText})`
        );
    })
);

reportResults(results);
