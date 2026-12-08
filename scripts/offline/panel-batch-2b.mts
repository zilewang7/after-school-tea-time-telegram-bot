/**
 * Offline backend regression tests for Batch 2B:
 * 1. Share Links Management Center (`GET /api/shares/list`, `POST /api/shares/batch-revoke`,
 *    scope/observer/member/owner authorization boundaries, pagination, summary, SHARE_ENABLED=0).
 * 2. Multi-device Web Sessions (`GET /api/auth/sessions`, `DELETE /api/auth/sessions/:sessionId`,
 *    `DELETE /api/auth/sessions/others`, current-session marking, cross-user isolation,
 *    legacy sessionId backfill, and non-blocking DM new-device login notification).
 * 3. Read-only Reference Catalog (`GET /api/catalog/reference` skills + 72 stickers + ownerOnly filter).
 *
 * Run: npx tsx scripts/offline/panel-batch-2b.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api } from 'grammy';
import { createFakeTelegram } from './fake-telegram.mts';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import type { InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenBatch2BTests_0123';
const OWNER_ID = 4242;
const ALICE: InitDataUserInput = { id: 6001, first_name: 'Alice', last_name: 'A' };
const BOB: InitDataUserInput = { id: 6002, first_name: 'Bob', username: 'bob_dev' };
const CAROL: InitDataUserInput = { id: 6003, first_name: 'Carol' };
const OWNER: InitDataUserInput = { id: OWNER_ID, first_name: 'Owner' };
const GROUP_A = -1002000000001;
const GROUP_B = -1002000000002;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.WEBAPP_BOT_SHORT_NAME = 'panel';
process.env.WIDGET_RENDER_URL = '';
process.env.WEBAPP_SHARE_SECRET = 'offline-batch2b-secret';
process.env.BOT_USER_ID = '9999';
process.env.SHARE_ENABLED = '1';
process.env.WEB_LOGIN = '1';
process.env.ALLOWED_CHAT_IDS = `${GROUP_A},${GROUP_B}`;

await setupOfflineDb();
const { QueryTypes } = await import('@sequelize/core');
const { sequelize } = await import('../../src/db/config.js');
const db = await import('../../src/db/index.js');
const registry = await import('../../src/db/queries/panel-registry.js');
const userQueries = await import('../../src/db/queries/user-queries.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { createWebAuthRuntime } = await import('../../src/panel/auth/web-auth-runtime.js');
const { hashWebSessionToken, maskIpHint, summarizeUserAgent } = await import('../../src/panel/auth/web-session.js');
const { buildNewDeviceLoginNotice } = await import('../../src/panel/routes/web-auth.js');
const { ensureSystemReplyShare } = await import('../../src/panel/share/share-link-service.js');
const { recordShareView } = await import('../../src/db/queries/share-links.js');
const { resetSkillRegistryCache } = await import('../../src/reply/skills/skill-registry.js');
const { signInitData } = await import('../lib/init-data.mts');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type PanelApp = ReturnType<typeof createPanelApp>;
type ResponseVersion = import('../../src/db/index.js').ResponseVersion;
type ShareBatchRevokeResponse = import('../../src/shared/contracts/chat/shares.js').ShareBatchRevokeResponse;
type ShareListResponse = import('../../src/shared/contracts/chat/shares.js').ShareListResponse;
type ShareResponse = import('../../src/shared/contracts/chat/shares.js').ShareResponse;
type WebLoginResponse = import('../../src/shared/contracts/core/common.js').WebLoginResponse;
type WebSessionListResponse = import('../../src/shared/contracts/core/auth-sessions.js').WebSessionListResponse;
type WebSessionRevokeResponse = import('../../src/shared/contracts/core/auth-sessions.js').WebSessionRevokeResponse;
type WebSessionRevokeOthersResponse = import('../../src/shared/contracts/core/auth-sessions.js').WebSessionRevokeOthersResponse;
type CatalogReferenceResponse = import('../../src/shared/contracts/core/reference-catalog.js').CatalogReferenceResponse;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-batch-2b-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
const STATIC_ROOT = join(scratch, 'dist');
mkdirSync(join(STATIC_ROOT, 'assets'), { recursive: true });
writeFileSync(join(STATIC_ROOT, 'index.html'), '<!doctype html><title>panel</title>');

const memberships = new Map<string, 'member' | 'left'>([
    [`${GROUP_A}:${ALICE.id}`, 'member'],
    [`${GROUP_A}:${BOB.id}`, 'member'],
    [`${GROUP_A}:${CAROL.id}`, 'left'],
    [`${GROUP_A}:${OWNER.id}`, 'left'], // Owner is observer in GROUP_A
    [`${GROUP_B}:${ALICE.id}`, 'member'],
    [`${GROUP_B}:${BOB.id}`, 'left'],
    [`${GROUP_B}:${OWNER.id}`, 'member'],
]);

const fakeLookup: MembershipLookup = async (chatId, userId) => {
    const answer = memberships.get(`${chatId}:${userId}`);
    return answer === 'member' ? { status: 'member' } : { status: 'left' };
};

let shouldFailDm = false;
const fakeTelegram = createFakeTelegram({
    refuse: (call) =>
        call.method === 'sendMessage' && shouldFailDm
            ? { error_code: 403, description: 'Forbidden: bot was blocked by the user' }
            : null,
});

let clockMs = Date.parse('2026-12-08T10:00:00.000Z');
const webAuth = createWebAuthRuntime(() => clockMs);
const makeApp = (options: { readonly shareEnabled?: boolean; readonly botApi?: Api } = {}): PanelApp =>
    createPanelApp({
        botToken: BOT_TOKEN,
        membershipLookup: fakeLookup,
        staticRoot: STATIC_ROOT,
        startedAt: new Date('2026-12-08T00:00:00.000Z'),
        version: 'batch2b',
        now: () => clockMs,
        shareEnabled: options.shareEnabled ?? true,
        webAuth,
        ...(options.botApi === undefined ? {} : { botApi: options.botApi }),
    });

const app = makeApp({ botApi: fakeTelegram.api });
const shareDisabledApp = makeApp({ shareEnabled: false });

await registry.upsertChatNow({ id: GROUP_A, type: 'supergroup', title: '群聊 A' });
await registry.upsertChatNow({ id: GROUP_B, type: 'supergroup', title: '群聊 B' });
await userQueries.upsertTelegramUser({ userId: ALICE.id, firstName: 'Alice', lastName: 'A', isBot: false });
await userQueries.upsertTelegramUser({ userId: BOB.id, firstName: 'Bob', username: 'bob_dev', isBot: false });
await userQueries.upsertTelegramUser({ userId: OWNER.id, firstName: 'Owner', isBot: false });

const versionOf = (versionId: number): ResponseVersion => ({
    versionId,
    createdAt: '2026-12-08T09:00:00.000Z',
    messageIds: [900 + versionId],
    currentMessageId: 900 + versionId,
    text: `回复正文 v${versionId}`,
    wasStoppedByUser: false,
});

let nextMsgId = 8000;
const takeMsgId = (): number => (nextMsgId += 1);

const makeReply = async (chatId: number, messageId: number): Promise<void> => {
    const response = await db.createBotResponse(chatId, messageId, messageId - 1, {
        model: 'offline-model',
        hasImage: false,
    });
    response.setVersions([versionOf(1)]);
    response.currentVersionIndex = 0;
    await response.save();
};

const makeConversationRoot = async (chatId: number, rootId: number, userId: number, text: string): Promise<void> => {
    await db.saveMessage({
        chatId,
        messageId: rootId,
        userId,
        date: new Date('2026-12-08T09:00:00.000Z'),
        userName: userId === ALICE.id ? 'Alice' : 'Bob',
        message: text,
    });
};

const initDataFor = (user: InitDataUserInput): string =>
    signInitData({ botToken: BOT_TOKEN, user, authDate: Math.floor(clockMs / 1000) });

const callApi = async (
    target: PanelApp,
    path: string,
    options: { readonly method?: string; readonly body?: unknown; readonly user?: InitDataUserInput } = {}
): Promise<Response> => {
    const headers = new Headers({ 'X-Init-Data': initDataFor(options.user ?? ALICE) });
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return target.request(path, {
        method: options.method ?? 'GET',
        headers,
        ...(body === undefined ? {} : { body }),
    });
};

const jsonOf = async <T,>(response: Response): Promise<T> => {
    const parsed: T = JSON.parse(await response.text());
    return parsed;
};

const cookieOf = (response: Response): string => {
    const header = response.headers.get('set-cookie') ?? '';
    return header.split(';')[0]?.trim() ?? '';
};

const waitImmediate = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const results: CaseResult[] = [];

// Seed shared links used across Share Center cases
const aliceReplyA = takeMsgId();
await makeReply(GROUP_A, aliceReplyA);
const aliceConvA = takeMsgId();
await makeConversationRoot(GROUP_A, aliceConvA, ALICE.id, 'Alice 的对话');
const bobReplyA = takeMsgId();
await makeReply(GROUP_A, bobReplyA);
const sysReplyA = takeMsgId();
await makeReply(GROUP_A, sysReplyA);
const aliceReplyB = takeMsgId();
await makeReply(GROUP_B, aliceReplyB);

const createShareToken = async (body: Record<string, unknown>, user: InitDataUserInput): Promise<string> => {
    const res = await callApi(app, '/api/shares', { method: 'POST', body, user });
    if (res.status !== 200) throw new Error(`failed to seed share: ${res.status}`);
    const parsed = await jsonOf<ShareResponse>(res);
    return parsed.share.token;
};

const tokenAliceReplyA = await createShareToken({ kind: 'reply', chatId: GROUP_A, firstMessageId: aliceReplyA }, ALICE);
const tokenAliceConvA = await createShareToken({ kind: 'conversation', chatId: GROUP_A, rootId: aliceConvA }, ALICE);
const tokenBobReplyA = await createShareToken({ kind: 'reply', chatId: GROUP_A, firstMessageId: bobReplyA }, BOB);
const tokenAliceReplyB = await createShareToken({ kind: 'reply', chatId: GROUP_B, firstMessageId: aliceReplyB }, ALICE);
const systemShare = await ensureSystemReplyShare({ chatId: GROUP_A, firstMessageId: sysReplyA, versionId: 1 });
if (systemShare === null) throw new Error('failed to seed system share');
const tokenSysReplyA = systemShare.token;

// Record views on two links so viewCount and lastViewedAt are populated
await recordShareView(tokenAliceReplyA, new Date('2026-12-08T09:30:00.000Z'), 1000);
await recordShareView(tokenAliceReplyA, new Date('2026-12-08T09:45:00.000Z'), 1000);
await recordShareView(tokenBobReplyA, new Date('2026-12-08T09:50:00.000Z'), 1000);

results.push(
    await runCase('GET /api/shares/list enforces scope=mine, scope=chat (member vs observer vs non-member), and scope=all (owner-only)', async () => {
        // 1. scope=mine returns only Alice's 3 shares with hydrated fields & summary
        const mineRes = await callApi(app, '/api/shares/list?scope=mine', { user: ALICE });
        expect(mineRes.status === 200, `scope=mine -> 200 (got ${mineRes.status})`);
        const mineBody = await jsonOf<ShareListResponse>(mineRes);
        const mineTokens = mineBody.shares.map((item) => item.token);
        expect(mineBody.shares.length === 3, `Alice owns 3 shares (got ${mineBody.shares.length})`);
        expect(
            mineTokens.includes(tokenAliceReplyA) &&
                mineTokens.includes(tokenAliceConvA) &&
                mineTokens.includes(tokenAliceReplyB) &&
                !mineTokens.includes(tokenBobReplyA),
            'scope=mine excludes other users'
        );
        const firstAlice = mineBody.shares.find((item) => item.token === tokenAliceReplyA);
        expect(firstAlice?.viewCount === 2, `viewCount hydrated (got ${String(firstAlice?.viewCount)})`);
        expect(
            firstAlice?.lastViewedAt === '2026-12-08T09:45:00.000Z',
            `lastViewedAt hydrated (got ${String(firstAlice?.lastViewedAt)})`
        );
        expect(firstAlice?.source === 'user', 'source hydrated');
        expect(firstAlice?.chatTitle === '群聊 A', 'chatTitle hydrated');
        expect(firstAlice?.createdByName === 'Alice A', `createdByName hydrated (got ${String(firstAlice?.createdByName)})`);
        expect(!('previewImageBase64' in (firstAlice ?? {})), 'previewImageBase64 omitted from list rows');
        expect(mineBody.summary.activeCount === 3 && mineBody.summary.totalViews === 2, 'mine summary accurate');

        // 2. scope=chat as member sees all GROUP_A shares, canRevoke only own
        const chatMemberRes = await callApi(app, `/api/shares/list?scope=chat&chatId=${GROUP_A}`, { user: ALICE });
        expect(chatMemberRes.status === 200, 'scope=chat member -> 200');
        const chatMemberBody = await jsonOf<ShareListResponse>(chatMemberRes);
        expect(chatMemberBody.shares.length === 4, `GROUP_A has 4 shares (got ${chatMemberBody.shares.length})`);
        const bobRowForAlice = chatMemberBody.shares.find((item) => item.token === tokenBobReplyA);
        const sysRowForAlice = chatMemberBody.shares.find((item) => item.token === tokenSysReplyA);
        const ownRowForAlice = chatMemberBody.shares.find((item) => item.token === tokenAliceReplyA);
        expect(ownRowForAlice?.canRevoke === true, 'member canRevoke own share');
        expect(bobRowForAlice?.canRevoke === false, 'member cannot revoke Bob share');
        expect(sysRowForAlice?.canRevoke === false && sysRowForAlice?.createdByName === '系统', 'member cannot revoke system share');

        // 3. scope=chat as non-member (Carol) -> 403 forbidden
        const nonMemberRes = await callApi(app, `/api/shares/list?scope=chat&chatId=${GROUP_A}`, { user: CAROL });
        expect(nonMemberRes.status === 403, `non-member scope=chat -> 403 (got ${nonMemberRes.status})`);

        // 4. scope=chat as observer (Owner in GROUP_A) filters out conversation shares & blocks explicit kind=conversation
        const observerRes = await callApi(app, `/api/shares/list?scope=chat&chatId=${GROUP_A}`, { user: OWNER });
        expect(observerRes.status === 200, 'observer scope=chat -> 200');
        const observerBody = await jsonOf<ShareListResponse>(observerRes);
        expect(
            observerBody.shares.every((item) => item.kind === 'reply') && observerBody.shares.length === 3,
            `observer only sees reply shares (got ${observerBody.shares.length})`
        );
        expect(observerBody.summary.activeCount === 3, 'observer summary excludes conversation shares');
        const observerConvRes = await callApi(
            app,
            `/api/shares/list?scope=chat&chatId=${GROUP_A}&kind=conversation`,
            { user: OWNER }
        );
        expect(observerConvRes.status === 403, 'observer explicit kind=conversation -> 403');

        // 5. scope=all non-owner -> 403, owner -> 200 with cursor pagination (`before` & `beforeId`)
        const allNonOwner = await callApi(app, '/api/shares/list?scope=all', { user: ALICE });
        expect(allNonOwner.status === 403, 'non-owner scope=all -> 403');

        const page1Res = await callApi(app, '/api/shares/list?scope=all&limit=2', { user: OWNER });
        expect(page1Res.status === 200, 'owner scope=all -> 200');
        const page1 = await jsonOf<ShareListResponse>(page1Res);
        expect(page1.shares.length === 2, 'limit=2 returns 2 rows');
        expect(page1.nextBeforeId !== null, 'nextBeforeId present for next page');

        const page2Res = await callApi(
            app,
            `/api/shares/list?scope=all&limit=2&before=${String(page1.nextBeforeId)}`,
            { user: OWNER }
        );
        expect(page2Res.status === 200, 'before= cursor alias accepted');
        const page2 = await jsonOf<ShareListResponse>(page2Res);
        expect(page2.shares.length === 2, 'second page returns next 2 rows');
        expect(
            page1.nextBeforeId !== null && page2.shares.every((item) => item.id < page1.nextBeforeId!),
            'cursor pagination strictly descends by id'
        );

        // 6. Invalid scope/status/missing chatId -> 400
        expect((await callApi(app, '/api/shares/list?scope=invalid', { user: ALICE })).status === 400, 'invalid scope -> 400');
        expect((await callApi(app, '/api/shares/list?scope=chat', { user: ALICE })).status === 400, 'scope=chat without chatId -> 400');
        expect((await callApi(app, '/api/shares/list?scope=mine&status=nope', { user: ALICE })).status === 400, 'invalid status -> 400');
    })
);

results.push(
    await runCase('POST /api/shares/batch-revoke enforces strict per-token auth and handles partial/failure states', async () => {
        // First revoke Alice's GROUP_B reply via single revoke so we can test alreadyRevoked
        const singleRevoke = await callApi(app, `/api/shares/${tokenAliceReplyB}/revoke`, {
            method: 'POST',
            user: ALICE,
        });
        expect(singleRevoke.status === 200, 'single revoke own share succeeds');

        // Member cannot single-revoke system share
        const sysSingleFail = await callApi(app, `/api/shares/${tokenSysReplyA}/revoke`, {
            method: 'POST',
            user: ALICE,
        });
        expect(sysSingleFail.status === 403, 'member cannot revoke system share');

        // Alice batch revokes: own active + own alreadyRevoked + Bob's + system + unknown
        const batchRes = await callApi(app, '/api/shares/batch-revoke', {
            method: 'POST',
            user: ALICE,
            body: {
                tokens: [
                    tokenAliceReplyA,
                    tokenAliceReplyB,
                    tokenBobReplyA,
                    tokenSysReplyA,
                    'NonExistentToken_12345678',
                    'bad!',
                ],
            },
        });
        expect(batchRes.status === 200, `batch revoke -> 200 (got ${batchRes.status})`);
        const batch = await jsonOf<ShareBatchRevokeResponse>(batchRes);
        expect(
            JSON.stringify(batch.revoked) === JSON.stringify([tokenAliceReplyA]),
            `only Alice active token revoked (got ${JSON.stringify(batch.revoked)})`
        );
        expect(
            JSON.stringify(batch.alreadyRevoked) === JSON.stringify([tokenAliceReplyB]),
            `already revoked reported (got ${JSON.stringify(batch.alreadyRevoked)})`
        );
        expect(
            JSON.stringify(batch.forbidden) === JSON.stringify([tokenBobReplyA, tokenSysReplyA]),
            `foreign & system tokens reported forbidden (got ${JSON.stringify(batch.forbidden)})`
        );
        expect(
            JSON.stringify(batch.notFound) === JSON.stringify(['NonExistentToken_12345678', 'bad!']),
            `unknown/malformed tokens reported notFound (got ${JSON.stringify(batch.notFound)})`
        );

        // Owner batch-revokes Bob's share + system share
        const ownerBatchRes = await callApi(app, '/api/shares/batch-revoke', {
            method: 'POST',
            user: OWNER,
            body: { tokens: [tokenBobReplyA, tokenSysReplyA] },
        });
        expect(ownerBatchRes.status === 200, 'owner batch revoke -> 200');
        const ownerBatch = await jsonOf<ShareBatchRevokeResponse>(ownerBatchRes);
        expect(
            JSON.stringify(ownerBatch.revoked) === JSON.stringify([tokenBobReplyA, tokenSysReplyA]),
            'owner revoked both Bob and system shares'
        );

        // Validation failure paths
        expect(
            (await callApi(app, '/api/shares/batch-revoke', { method: 'POST', user: ALICE, body: { tokens: [] } })).status === 400,
            'empty tokens -> 400'
        );
        expect(
            (await callApi(app, '/api/shares/batch-revoke', {
                method: 'POST',
                user: ALICE,
                body: { tokens: Array.from({ length: 51 }, (_, i) => `token_${String(i).padStart(18, '0')}`) },
            })).status === 400,
            '>50 tokens -> 400'
        );
        expect(
            (await callApi(app, '/api/shares/batch-revoke', {
                method: 'POST',
                user: ALICE,
                body: { tokens: [tokenAliceConvA], extra: true },
            })).status === 400,
            'extra body key -> 400'
        );

        // SHARE_ENABLED=0 turns off new endpoints too
        expect(
            (await callApi(shareDisabledApp, '/api/shares/list?scope=mine', { user: ALICE })).status === 404,
            'SHARE_ENABLED=0 disables /api/shares/list'
        );
        expect(
            (await callApi(shareDisabledApp, '/api/shares/batch-revoke', {
                method: 'POST',
                user: ALICE,
                body: { tokens: [tokenAliceConvA] },
            })).status === 404,
            'SHARE_ENABLED=0 disables /api/shares/batch-revoke'
        );
    })
);

results.push(
    await runCase('Web sessions list, current marking, remote revoke, cross-user isolation, and DM login notice', async () => {
        expect(
            summarizeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36') ===
                'Chrome 131 · macOS',
            'summarizes Chrome on macOS'
        );
        expect(
            summarizeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1') ===
                'Safari 18 · iOS',
            'summarizes Safari on iOS'
        );
        expect(maskIpHint('203.0.113.42') === '203.0.*.*', 'masks IPv4');
        expect(maskIpHint('::ffff:198.51.100.7') === '198.51.*.*', 'masks IPv4-mapped IPv6');
        expect(maskIpHint('2001:db8:85a3::8a2e') === '2001:db8::*', 'masks IPv6');

        fakeTelegram.reset();

        // Login Device A & Device B for Alice
        const issuedA = webAuth.codes.issue(ALICE.id);
        if (!issuedA.ok) throw new Error('issue A failed');
        const loginA = await app.request('/api/auth/code', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
                'x-forwarded-for': '203.0.113.42',
            },
            body: JSON.stringify({ code: issuedA.code }),
        });
        expect(loginA.status === 200, 'Device A login -> 200');
        const bodyA = await jsonOf<WebLoginResponse>(loginA);
        const sessionIdA = bodyA.sessionId ?? '';
        const cookieA = cookieOf(loginA);
        expect(sessionIdA.length >= 16, 'login returns opaque sessionId');

        await waitImmediate();
        const dmCalls = fakeTelegram.callsOf('sendMessage');
        expect(dmCalls.length === 1, `DM notification sent asynchronously (got ${dmCalls.length})`);
        const dmPayload = dmCalls[0]?.payload;
        expect(dmPayload?.chat_id === ALICE.id, 'DM strictly sent to userId private chat');
        const dmText = typeof dmPayload?.text === 'string' ? dmPayload.text : '';
        expect(
            dmText.includes('新设备登录') &&
                dmText.includes('Chrome 131 · macOS') &&
                dmText.includes('203.0.*.*'),
            'DM text contains security summary, device label, and masked IP'
        );
        const dmMarkup = JSON.stringify(dmPayload?.reply_markup ?? {});
        expect(
            dmMarkup.includes('https://miniapp.test/account/sessions'),
            `DM inline webApp button points to /account/sessions (got ${dmMarkup})`
        );

        // Verify fallback builder points to startapp=sessions when publicUrl is non-HTTPS
        const fallbackNotice = buildNewDeviceLoginNotice({
            deviceLabel: 'Firefox 130 · Linux',
            ipHint: '10.0.*.*',
            loggedInAtIso: '2026-12-08T10:00:00.000Z',
            publicUrl: 'http://localhost:3000',
            directLink: 'https://t.me/k_on_test_bot/panel?startapp=sessions',
        });
        expect(
            JSON.stringify(fallbackNotice.replyMarkup ?? {}).includes('startapp=sessions'),
            'non-HTTPS fallback button points to startapp=sessions'
        );

        // Device B login even if DM fails -> non-blocking & still 200
        clockMs += 35_000;
        shouldFailDm = true;
        const issuedB = webAuth.codes.issue(ALICE.id);
        if (!issuedB.ok) throw new Error('issue B failed');
        const loginB = await app.request('/api/auth/code', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Safari/604.1',
                'x-forwarded-for': '2001:db8:85a3::8a2e',
            },
            body: JSON.stringify({ code: issuedB.code }),
        });
        expect(loginB.status === 200, 'DM failure never blocks POST /api/auth/code');
        const bodyB = await jsonOf<WebLoginResponse>(loginB);
        const sessionIdB = bodyB.sessionId ?? '';
        const cookieB = cookieOf(loginB);
        await waitImmediate();
        shouldFailDm = false;

        // Seed a legacy row with sessionId = NULL to verify lazy backfill
        const legacyToken = 'legacy-session-token-for-alice-only';
        const legacyHash = hashWebSessionToken(legacyToken);
        await sequelize.query(
            `INSERT INTO panel_web_sessions (tokenHash, sessionId, userId, userAgentSummary, ipHint, createdAt, lastSeenAt, expiresAt)
             VALUES (:tokenHash, NULL, :userId, NULL, NULL, :now, :now, :exp)`,
            {
                replacements: {
                    tokenHash: legacyHash,
                    userId: ALICE.id,
                    now: new Date(clockMs - 10_000).toISOString(),
                    exp: new Date(clockMs + 3600_000).toISOString(),
                },
                type: QueryTypes.INSERT,
            }
        );

        // List sessions as Device A -> marks A current, B & legacy not current, never leaks tokenHash
        const listAsA = await app.request('/api/auth/sessions', { headers: { cookie: cookieA } });
        expect(listAsA.status === 200, 'GET /api/auth/sessions -> 200');
        const listBody = await jsonOf<WebSessionListResponse>(listAsA);
        expect(listBody.sessions.length === 3, `Alice has 3 active sessions (got ${listBody.sessions.length})`);
        const rowA = listBody.sessions.find((item) => item.sessionId === sessionIdA);
        const rowB = listBody.sessions.find((item) => item.sessionId === sessionIdB);
        const rowLegacy = listBody.sessions.find((item) => item.sessionId !== sessionIdA && item.sessionId !== sessionIdB);
        expect(rowA?.isCurrent === true && rowA?.deviceLabel === 'Chrome 131 · macOS', 'Device A marked current');
        expect(rowB?.isCurrent === false && rowB?.ipHint === '2001:db8::*', 'Device B marked non-current');
        expect(
            rowLegacy !== undefined &&
                rowLegacy.sessionId !== legacyHash &&
                rowLegacy.deviceLabel === '未知浏览器',
            'legacy session lazily backfilled without exposing tokenHash'
        );
        expect(!JSON.stringify(listBody).includes(legacyHash), 'tokenHash never appears in response');

        // Telegram initData request lists same sessions with isCurrent=false everywhere
        const listAsTg = await callApi(app, '/api/auth/sessions', { user: ALICE });
        const tgSessions = (await jsonOf<WebSessionListResponse>(listAsTg)).sessions;
        expect(tgSessions.every((item) => item.isCurrent === false), 'Telegram auth marks no web session current');

        // Cross-user revoke blocked (Bob cannot revoke Alice's session)
        const crossUserRevoke = await callApi(app, `/api/auth/sessions/${sessionIdB}`, {
            method: 'DELETE',
            user: BOB,
        });
        expect(crossUserRevoke.status === 404, `Bob revoking Alice session -> 404 (got ${crossUserRevoke.status})`);
        expect((await app.request('/api/me', { headers: { cookie: cookieB } })).status === 200, 'Alice Device B still valid');

        // Cross-origin cookie DELETE refused (403)
        const crossOriginDelete = await app.request(`/api/auth/sessions/${sessionIdB}`, {
            method: 'DELETE',
            headers: { cookie: cookieA, origin: 'https://evil.example', host: 'miniapp.test' },
        });
        expect(crossOriginDelete.status === 403, 'cross-origin cookie DELETE -> 403');

        // Invalid sessionId -> 400
        const badSid = await callApi(app, '/api/auth/sessions/bad!id', { method: 'DELETE', user: ALICE });
        expect(badSid.status === 400, 'malformed sessionId -> 400');

        // Device A remotely revokes Device B
        const revokeB = await app.request(`/api/auth/sessions/${sessionIdB}`, {
            method: 'DELETE',
            headers: { cookie: cookieA, origin: 'https://miniapp.test', host: 'miniapp.test' },
        });
        expect(revokeB.status === 200, 'Device A revokes Device B -> 200');
        const revokeBBody = await jsonOf<WebSessionRevokeResponse>(revokeB);
        expect(revokeBBody.revoked === true && revokeBBody.revokedCurrent === false, 'revokedCurrent=false');
        expect((await app.request('/api/me', { headers: { cookie: cookieB } })).status === 401, 'Device B immediately gets 401');
        expect((await app.request('/api/me', { headers: { cookie: cookieA } })).status === 200, 'Device A remains authenticated');

        // Device A revokes all other sessions (legacy row)
        const revokeOthers = await app.request('/api/auth/sessions/others', {
            method: 'DELETE',
            headers: { cookie: cookieA, origin: 'https://miniapp.test', host: 'miniapp.test' },
        });
        expect(revokeOthers.status === 200, 'DELETE /api/auth/sessions/others -> 200');
        expect((await jsonOf<WebSessionRevokeOthersResponse>(revokeOthers)).revokedCount === 1, 'revoked 1 other session (legacy row)');
        expect((await app.request('/api/me', { headers: { cookie: cookieA } })).status === 200, 'Device A still valid after revokeOthers');

        // Device A revokes itself -> revokedCurrent=true and clears cookie
        const revokeSelf = await app.request(`/api/auth/sessions/${sessionIdA}`, {
            method: 'DELETE',
            headers: { cookie: cookieA, origin: 'https://miniapp.test', host: 'miniapp.test' },
        });
        expect(revokeSelf.status === 200, 'revoking current session -> 200');
        const selfBody = await jsonOf<WebSessionRevokeResponse>(revokeSelf);
        expect(selfBody.revoked === true && selfBody.revokedCurrent === true, 'revokedCurrent=true');
        expect((revokeSelf.headers.get('set-cookie') ?? '').includes('Max-Age=0'), 'clears kob_web cookie');
        expect((await app.request('/api/me', { headers: { cookie: cookieA } })).status === 401, 'Device A now 401');
    })
);

results.push(
    await runCase('GET /api/catalog/reference requires auth, aggregates skills & 72 stickers, and filters ownerOnly skills', async () => {
        const unauth = await app.request('/api/catalog/reference');
        expect(unauth.status === 401, 'unauthenticated /api/catalog/reference -> 401');

        const res = await callApi(app, '/api/catalog/reference', { user: ALICE });
        expect(res.status === 200, 'authenticated /api/catalog/reference -> 200');
        const body = await jsonOf<CatalogReferenceResponse>(res);
        expect(body.skills.length === 7, `returns 7 repo skills (got ${body.skills.length})`);
        expect(
            body.skills.some((item) => item.name === 'notepad-usage') &&
                body.skills.some((item) => item.name === 'history-sql') &&
                body.skills.every((item) => typeof item.bodyPreview === 'string' && Array.isArray(item.triggers)),
            'skills include metadata, triggers, and bodyPreview'
        );
        expect(body.stickers.length === 72, `returns 72 stickers (got ${body.stickers.length})`);
        expect(body.stickerPackName === 'ColorfulHachimi', 'stickerPackName reported');
        expect(
            body.stickers[0]?.packIndex === 1 && body.stickers[0]?.label === '眯眼猫嘴' && body.stickers[71]?.packIndex === 72,
            'sticker catalog preserves pack order and labels'
        );

        // Verify ownerOnly skill filtering with a temporary skills dir
        const customSkillsDir = join(scratch, 'custom-skills');
        mkdirSync(join(customSkillsDir, 'public-skill'), { recursive: true });
        mkdirSync(join(customSkillsDir, 'owner-secret-skill'), { recursive: true });
        writeFileSync(
            join(customSkillsDir, 'public-skill', 'SKILL.md'),
            '---\nname: public-skill\ndescription: Public skill\nmetadata:\n  bot.owner-only: "false"\n---\n# Public\nHello\n'
        );
        writeFileSync(
            join(customSkillsDir, 'owner-secret-skill', 'SKILL.md'),
            '---\nname: owner-secret-skill\ndescription: Owner only skill\nmetadata:\n  bot.owner-only: "true"\n---\n# Secret\nOwner only\n'
        );
        const previousSkillsDir = process.env.SKILLS_DIR;
        process.env.SKILLS_DIR = customSkillsDir;
        resetSkillRegistryCache();
        try {
            const memberRes = await jsonOf<CatalogReferenceResponse>(await callApi(app, '/api/catalog/reference', { user: ALICE }));
            const memberNames = memberRes.skills.map((item) => item.name);
            expect(
                memberNames.includes('public-skill') && !memberNames.includes('owner-secret-skill'),
                `member cannot see ownerOnly skill (got ${memberNames.join(',')})`
            );
            const ownerRes = await jsonOf<CatalogReferenceResponse>(await callApi(app, '/api/catalog/reference', { user: OWNER }));
            const ownerNames = ownerRes.skills.map((item) => item.name);
            expect(
                ownerNames.includes('public-skill') && ownerNames.includes('owner-secret-skill'),
                `owner sees both public and ownerOnly skills (got ${ownerNames.join(',')})`
            );
        } finally {
            if (previousSkillsDir === undefined) delete process.env.SKILLS_DIR;
            else process.env.SKILLS_DIR = previousSkillsDir;
            resetSkillRegistryCache();
        }
    })
);

reportResults(results);
