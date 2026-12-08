/**
 * Offline cases for Luoxu History Archive Panel API (`src/panel/routes/history.ts`):
 * - Uses real `createHistoryService()` talking to `startStubServer()` (no fixed ports).
 * - Happy paths: stats, search (safe highlight segments + XSS neutralization + OCR filter + pagination),
 *   senders autocomplete dedup, around context expansion (chronological order + OCR excerpt + telegramUrl),
 *   message images manifest, Owner `includeDeleted=1`, Owner read-only SQL (`chat` & `all`).
 * - STRICT Decision 3A enforcement:
 *   - Non-Owner passing `?includeDeleted=1` or `?includeDeleted=true` gets `includeDeleted: false`,
 *     deleted hits excluded, and `deletedAt` completely stripped from every hit object.
 *   - Non-Owner `around` cannot inspect deleted anchor (404) or deleted neighbors.
 *   - Non-Owner `POST /history/sql` gets 403 `forbidden`.
 * - Gate & security failure paths: observer (even observing Owner) gets 403 on every endpoint,
 *   chat outside `HISTORY_CHAT_IDS` gets 403 `feature_disabled`, `toolOverrides.history=false` gets 403,
 *   `toolOverrides.history=true` enables unlisted chat, private chat gets 403, upstream 400/404/500 mapping,
 *   independent read & SQL sub-rate-limits (429).
 *
 * Run: npx tsx scripts/offline/panel-history.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { startStubServer } from './support/stub-server.mts';
import type { InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForHistoryTests_0123';
const OWNER_ID = 4242;
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };
const BOB: InitDataUserInput = { id: 5002, first_name: 'Bob' };
const OWNER: InitDataUserInput = { id: OWNER_ID, first_name: 'Owner' };

const ALLOWED_GROUP = -1001000001234;
const ALLOWED_CHANNEL = 1000001234;
const UNLISTED_GROUP = -1001000005678;
const UNLISTED_CHANNEL = 1000005678;
const PRIVATE_CHAT = ALICE.id;

let stubMode: 'normal' | 'bad-query' | 'not-indexed' | 'server-error' = 'normal';
let lastSqlPayload: Record<string, unknown> | null = null;

const stub = await startStubServer();

const readRequestBody = async (req: import('node:http').IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
};

const sendJson = (
    res: import('node:http').ServerResponse,
    data: unknown,
    status = 200
): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
};

stub.handle((req, res) => {
    void (async () => {
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        const path = parsed.pathname;

        if (stubMode === 'server-error') {
            sendJson(res, { detail: 'postgres overloaded' }, 500);
            return;
        }
        if (stubMode === 'bad-query') {
            sendJson(res, { detail: 'syntax error near ()' }, 400);
            return;
        }
        if (stubMode === 'not-indexed') {
            sendJson(res, { detail: 'group not indexed' }, 404);
            return;
        }

        if (path === '/luoxu/stats') {
            const g = Number(parsed.searchParams.get('g'));
            if (g === ALLOWED_CHANNEL || g === UNLISTED_CHANNEL) {
                sendJson(res, {
                    groups: [
                        {
                            group_id: g,
                            name: g === ALLOWED_CHANNEL ? '主归档群' : '覆写启用群',
                            messages: 12345,
                            first_t: 1700000000,
                            last_t: 1765000000,
                        },
                    ],
                });
                return;
            }
            sendJson(res, { groups: [] });
            return;
        }

        if (path === '/luoxu/names') {
            sendJson(res, {
                names: [
                    [5001, 'Alice'],
                    [5001, 'Alice (old)'],
                    [5003, 'Alice Chen'],
                ],
            });
            return;
        }

        if (path === '/luoxu/search') {
            const g = Number(parsed.searchParams.get('g'));
            const idsParam = parsed.searchParams.get('ids');
            const endParam = parsed.searchParams.get('end');
            const startParam = parsed.searchParams.get('start');

            const catalog = [
                {
                    group_id: g,
                    id: 300,
                    t: 1765000300,
                    from_id: 5001,
                    from_name: 'Alice',
                    html: '后来讨论 <span class="keyword">Docker</span> &amp; &lt;script&gt;alert(1)&lt;/script&gt; 部署',
                    edited: 1765000310,
                    deleted: null,
                },
                {
                    group_id: g,
                    id: 299,
                    t: 1765000250,
                    from_id: 5003,
                    from_name: 'Charlie',
                    html: '[image]\n报错日志 <span class="keyword">Docker</span> OOM\n截图如下',
                    edited: null,
                    deleted: null,
                },
                {
                    group_id: g,
                    id: 298,
                    t: 1765000200,
                    from_id: 5002,
                    from_name: 'Bob',
                    html: '已删除的秘密 <span class="keyword">Docker</span> 密码',
                    edited: null,
                    deleted: 1765000220,
                },
                {
                    group_id: g,
                    id: 295,
                    t: 1765000100,
                    from_id: 5001,
                    from_name: 'Alice',
                    html: '前一条上下文消息',
                    edited: null,
                    deleted: null,
                },
                {
                    group_id: g,
                    id: 305,
                    t: 1765000400,
                    from_id: 5003,
                    from_name: 'Charlie',
                    html: '后一条上下文消息',
                    edited: null,
                    deleted: null,
                },
            ];

            let filtered = catalog;
            if (idsParam !== null) {
                const wanted = new Set(idsParam.split(',').map((item) => Number(item)));
                filtered = catalog.filter((item) => wanted.has(item.id));
            } else {
                if (startParam !== null) {
                    const start = Number(startParam);
                    filtered = filtered.filter((item) => item.t >= start);
                }
                if (endParam !== null) {
                    const end = Number(endParam);
                    filtered = filtered.filter((item) => item.t < end);
                }
            }

            sendJson(res, {
                groupinfo: { [String(g)]: [g, '主归档群'] },
                has_more: idsParam === null && endParam === null,
                messages: filtered,
            });
            return;
        }

        if (path === '/luoxu/messages') {
            const idsParam = parsed.searchParams.get('ids') ?? '';
            const wanted = new Set(idsParam.split(',').map((item) => Number(item)));
            // Note: 298 is deleted so absent from Telegram /messages
            const rawCatalog = [
                {
                    id: 295,
                    sender_id: 5001,
                    sender_name: 'Alice',
                    sender_is_bot: false,
                    text: '前一条上下文消息',
                    entities: [],
                    reply_to: null,
                    media: null,
                    forward: null,
                    images: 0,
                    date: 1765000100,
                },
                {
                    id: 299,
                    sender_id: 5003,
                    sender_name: 'Charlie',
                    sender_is_bot: false,
                    text: '截图如下',
                    entities: [],
                    reply_to: 295,
                    media: {
                        type: 'photo',
                        mime: 'image/jpeg',
                        size: 40960,
                        duration: null,
                        sticker_emoji: null,
                        file_name: null,
                        voice: false,
                    },
                    forward: null,
                    images: 1,
                    date: 1765000250,
                },
                {
                    id: 300,
                    sender_id: 5001,
                    sender_name: 'Alice',
                    sender_is_bot: false,
                    text: '后来讨论 Docker & <script>alert(1)</script> 部署',
                    entities: [],
                    reply_to: 299,
                    media: null,
                    forward: null,
                    images: 0,
                    date: 1765000300,
                },
                {
                    id: 305,
                    sender_id: 5003,
                    sender_name: 'Charlie',
                    sender_is_bot: true,
                    text: '后一条上下文消息',
                    entities: [],
                    reply_to: 300,
                    media: null,
                    forward: null,
                    images: 0,
                    date: 1765000400,
                },
            ];
            sendJson(res, {
                messages: rawCatalog.filter((msg) => wanted.has(msg.id)),
            });
            return;
        }

        if (path === '/luoxu/message-images') {
            sendJson(res, {
                images: [
                    {
                        which: 'media',
                        source: 'media',
                        kind: 'photo',
                        mime: 'image/jpeg',
                        size: 40960,
                        width: 1280,
                        height: 720,
                        duration: null,
                        file_name: null,
                    },
                ],
                media: {
                    type: 'photo',
                    mime: 'image/jpeg',
                    size: 40960,
                    duration: null,
                    sticker_emoji: null,
                    file_name: null,
                    voice: false,
                },
            });
            return;
        }

        if (path === '/luoxu/query' && req.method === 'POST') {
            const rawBody = await readRequestBody(req);
            const payload: Record<string, unknown> = JSON.parse(rawBody);
            lastSqlPayload = payload;
            sendJson(res, {
                columns: ['id', 'from_name', 'scope_echo'],
                rows: [[300, 'Alice', payload.scope]],
                truncated: false,
                elapsed_ms: 12,
            });
            return;
        }

        sendJson(res, { detail: 'unknown stub path' }, 404);
    })();
});

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.WIDGET_RENDER_URL = '';
process.env.WEBAPP_SHARE_SECRET = 'offline-history-secret';
process.env.BOT_USER_ID = '9999';
process.env.ALLOWED_CHAT_IDS = `${ALLOWED_GROUP},${UNLISTED_GROUP}`;
process.env.HISTORY_TOOLS = '1';
process.env.HISTORY_CHAT_IDS = String(ALLOWED_GROUP);
process.env.LUOXU_PREVIEW_URL = `${stub.url}/luoxu`;
process.env.LUOXU_CACHE_ENABLED = '0';

await setupOfflineDb();
const registry = await import('../../src/db/queries/panel-registry.js');
const chatSettingsService = await import('../../src/services/chat-settings-service.js');
const { createHistoryService } = await import('../../src/services/luoxu-history-service.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { signInitData } = await import('../lib/init-data.mts');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type HistoryStatsResponse = import('../../src/shared/contracts/chat/history.js').HistoryStatsResponse;
type HistorySearchResponse = import('../../src/shared/contracts/chat/history.js').HistorySearchResponse;
type HistoryAroundResponse = import('../../src/shared/contracts/chat/history.js').HistoryAroundResponse;
type HistorySendersResponse = import('../../src/shared/contracts/chat/history.js').HistorySendersResponse;
type HistoryMessageImagesResponse =
    import('../../src/shared/contracts/chat/history.js').HistoryMessageImagesResponse;
type HistorySqlResponse = import('../../src/shared/contracts/chat/history.js').HistorySqlResponse;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-panel-history-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
const STATIC_ROOT = join(scratch, 'dist');
mkdirSync(join(STATIC_ROOT, 'assets'), { recursive: true });
writeFileSync(join(STATIC_ROOT, 'index.html'), '<!doctype html><title>panel</title>');

const memberships = new Map<string, 'member' | 'left'>([
    [`${ALLOWED_GROUP}:${ALICE.id}`, 'member'],
    [`${ALLOWED_GROUP}:${BOB.id}`, 'left'],
    [`${ALLOWED_GROUP}:${OWNER.id}`, 'member'],
    [`${UNLISTED_GROUP}:${ALICE.id}`, 'member'],
    // Owner is observer (left) on UNLISTED_GROUP initially
    [`${UNLISTED_GROUP}:${OWNER.id}`, 'left'],
]);

const fakeLookup: MembershipLookup = async (chatId, userId) => {
    const answer = memberships.get(`${chatId}:${userId}`);
    return answer === 'member' ? { status: 'member' } : { status: 'left' };
};

let clockMs = Date.now();
const historyService = createHistoryService({ baseUrl: `${stub.url}/luoxu` });

const makeApp = (options: {
    historyRateLimit?: { limit: number; windowMs: number };
    historySqlRateLimit?: { limit: number; windowMs: number };
} = {}) =>
    createPanelApp({
        botToken: BOT_TOKEN,
        membershipLookup: fakeLookup,
        staticRoot: STATIC_ROOT,
        startedAt: new Date('2026-12-08T00:00:00.000Z'),
        version: 'hist123',
        now: () => clockMs,
        rateLimit: { limit: 200, windowMs: 60_000 },
        historyService,
        ...(options.historyRateLimit !== undefined ? { historyRateLimit: options.historyRateLimit } : {}),
        ...(options.historySqlRateLimit !== undefined
            ? { historySqlRateLimit: options.historySqlRateLimit }
            : {}),
    });

const app = makeApp();
await registry.upsertChatNow({ id: ALLOWED_GROUP, type: 'supergroup', title: '主归档群' });
await registry.upsertChatNow({ id: UNLISTED_GROUP, type: 'supergroup', title: '未白名单群' });
await registry.upsertChatNow({ id: PRIVATE_CHAT, type: 'private', title: 'Alice' });

const initDataFor = (user: InitDataUserInput): string =>
    signInitData({ botToken: BOT_TOKEN, user, authDate: Math.floor(clockMs / 1000) });

async function callApi<T = unknown>(
    path: string,
    options: {
        method?: string;
        body?: unknown;
        user?: InitDataUserInput | null;
        appInstance?: ReturnType<typeof makeApp>;
    } = {}
): Promise<{ status: number; body: T }> {
    const headers: Record<string, string> = {};
    if (options.user !== null) {
        headers['X-Init-Data'] = initDataFor(options.user ?? ALICE);
    }
    if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await (options.appInstance ?? app).request(path, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const body: T = JSON.parse(await response.text());
    return { status: response.status, body };
}

const results: CaseResult[] = [];

results.push(
    await runCase('GET /history/stats returns archive coverage and role capabilities', async () => {
        const memberRes = await callApi<HistoryStatsResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/stats`,
            { user: ALICE }
        );
        expect(memberRes.status === 200, `member stats 200, got ${memberRes.status}`);
        expect(memberRes.body.indexed === true && memberRes.body.messages === 12345, 'indexed count matches');
        expect(memberRes.body.canIncludeDeleted === false, 'member cannot includeDeleted');
        expect(memberRes.body.canRunSql === false, 'member cannot run SQL');

        const ownerRes = await callApi<HistoryStatsResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/stats`,
            { user: OWNER }
        );
        expect(ownerRes.status === 200, `owner stats 200, got ${ownerRes.status}`);
        expect(ownerRes.body.canIncludeDeleted === true, 'owner can includeDeleted');
        expect(ownerRes.body.canRunSql === true, 'owner can run SQL');
    })
);

results.push(
    await runCase('Decision 3A: non-Owner includeDeleted=true is forced false and deletedAt is stripped', async () => {
        const res = await callApi<HistorySearchResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=Docker&includeDeleted=1`,
            { user: ALICE }
        );
        expect(res.status === 200, `search 200, got ${res.status}`);
        expect(res.body.includeDeleted === false, 'non-Owner includeDeleted forced false');
        expect(res.body.hits.every((hit) => hit.messageId !== 298), 'deleted hit #298 excluded');
        for (const hit of res.body.hits) {
            expect(!('deletedAt' in hit), `deletedAt key strictly stripped from hit #${hit.messageId}`);
        }

        const hit300 = res.body.hits.find((hit) => hit.messageId === 300);
        expect(hit300 !== undefined, 'hit #300 present');
        expect(
            hit300?.segments.some((seg) => seg.highlight && seg.text === 'Docker') === true,
            'keyword highlight segment parsed'
        );
        expect(
            hit300?.segments.some((seg) => !seg.highlight && seg.text.includes('<script>alert(1)</script>')) === true,
            'HTML entities decoded safely into plain text segment'
        );
        expect(hit300?.telegramUrl === `https://t.me/c/${ALLOWED_CHANNEL}/300`, 'telegramUrl built');

        // Also test ?includeDeleted=true spelling
        const resTrue = await callApi<HistorySearchResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=Docker&includeDeleted=true`,
            { user: ALICE }
        );
        expect(resTrue.body.includeDeleted === false, 'includeDeleted=true also forced false');
        expect(resTrue.body.hits.every((hit) => !('deletedAt' in hit)), 'deletedAt stripped');
    })
);

results.push(
    await runCase('GET /history/search?ocrOnly=1 filters to OCR hits and senders deduplicates uids', async () => {
        const ocrRes = await callApi<HistorySearchResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=Docker&ocrOnly=1`,
            { user: ALICE }
        );
        expect(ocrRes.status === 200, `ocrOnly 200, got ${ocrRes.status}`);
        expect(ocrRes.body.hits.length === 1 && ocrRes.body.hits[0]?.messageId === 299, 'only OCR hit #299 returned');
        expect(ocrRes.body.hits[0]?.hasOcr === true, 'hasOcr is true');

        const sendersRes = await callApi<HistorySendersResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/senders?q=Alice`,
            { user: ALICE }
        );
        expect(sendersRes.status === 200, `senders 200, got ${sendersRes.status}`);
        expect(sendersRes.body.senders.length === 2, 'duplicate uid 5001 deduplicated');
        expect(sendersRes.body.senders[0]?.uid === 5001 && sendersRes.body.senders[1]?.uid === 5003, 'sender uids match');
    })
);

results.push(
    await runCase('Owner can enable includeDeleted=1 and run read-only SQL (chat & all); non-Owner SQL is 403', async () => {
        const ownerDeleted = await callApi<HistorySearchResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=Docker&includeDeleted=1`,
            { user: OWNER }
        );
        expect(ownerDeleted.status === 200, `owner search 200, got ${ownerDeleted.status}`);
        expect(ownerDeleted.body.includeDeleted === true, 'owner includeDeleted = true');
        const deletedHit = ownerDeleted.body.hits.find((hit) => hit.messageId === 298);
        expect(deletedHit !== undefined && typeof deletedHit.deletedAt === 'string', 'owner sees deleted hit #298 with deletedAt');

        const memberSql = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/sql`,
            { method: 'POST', body: { sql: 'SELECT 1' }, user: ALICE }
        );
        expect(memberSql.status === 403 && memberSql.body.error.code === 'forbidden', 'non-Owner SQL -> 403 forbidden');

        const ownerChatSql = await callApi<HistorySqlResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/sql`,
            { method: 'POST', body: { sql: 'SELECT id FROM messages LIMIT 1', scope: 'chat', limit: 20 }, user: OWNER }
        );
        expect(ownerChatSql.status === 200, `owner chat SQL 200, got ${ownerChatSql.status}`);
        expect(ownerChatSql.body.columns.join(',') === 'id,from_name,scope_echo', 'SQL columns returned');
        expect(lastSqlPayload?.g === ALLOWED_CHANNEL && lastSqlPayload?.scope === 'chat', 'chat scope passed channel id');

        const ownerAllSql = await callApi<HistorySqlResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/sql`,
            { method: 'POST', body: { sql: 'SELECT id FROM messages LIMIT 1', scope: 'all', limit: 10 }, user: OWNER }
        );
        expect(ownerAllSql.status === 200, `owner all SQL 200, got ${ownerAllSql.status}`);
        expect(lastSqlPayload?.scope === 'all' && !('g' in (lastSqlPayload ?? {})), 'all scope omits channel id');
    })
);

results.push(
    await runCase('GET /history/around expands chronological context, extracts OCR, and enforces Decision 3A', async () => {
        const memberAround = await callApi<HistoryAroundResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/around?messageId=299&before=5&after=5&includeDeleted=1`,
            { user: ALICE }
        );
        expect(memberAround.status === 200, `around 200, got ${memberAround.status}`);
        expect(memberAround.body.anchorMessageId === 299, 'anchor is #299');
        const ids = memberAround.body.messages.map((msg) => msg.messageId);
        expect(ids.join(',') === '295,299,300,305', `chronological without deleted #298, got ${ids.join(',')}`);
        const msg299 = memberAround.body.messages.find((msg) => msg.messageId === 299);
        expect(msg299?.ocrExcerpt?.includes('报错日志') === true, `expected OCR excerpt, got ${msg299?.ocrExcerpt}`);
        expect(msg299?.media?.type === 'photo', 'photo media metadata preserved');
        expect(msg299?.telegramUrl === `https://t.me/c/${ALLOWED_CHANNEL}/299`, 'telegramUrl on around msg');

        // Non-Owner cannot expand around a deleted anchor message
        const memberDeletedAnchor = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/around?messageId=298&includeDeleted=1`,
            { user: ALICE }
        );
        expect(
            memberDeletedAnchor.status === 404 && memberDeletedAnchor.body.error.code === 'not_found',
            'non-Owner around on deleted message -> 404'
        );

        // Owner with includeDeleted=1 sees deleted neighbor #298 marked deleted=true
        const ownerAround = await callApi<HistoryAroundResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/around?messageId=299&before=5&after=5&includeDeleted=1`,
            { user: OWNER }
        );
        expect(ownerAround.status === 200, `owner around 200, got ${ownerAround.status}`);
        const msg298 = ownerAround.body.messages.find((msg) => msg.messageId === 298);
        expect(msg298 !== undefined && msg298.deleted === true, 'owner sees deleted neighbor #298 with deleted=true');

        // Images manifest endpoint does not expose internal Luoxu URL
        const imagesRes = await callApi<HistoryMessageImagesResponse>(
            `/api/chats/${ALLOWED_GROUP}/history/messages/299/images`,
            { user: ALICE }
        );
        expect(imagesRes.status === 200, `images 200, got ${imagesRes.status}`);
        expect(imagesRes.body.images.length === 1 && imagesRes.body.images[0]?.which === 'media', 'image manifest returned');
        expect(!JSON.stringify(imagesRes.body).includes(stub.url), 'internal LUOXU_PREVIEW_URL never leaked');
    })
);

results.push(
    await runCase('observer, non-member, private chat, and HISTORY_CHAT_IDS/toolOverride gates enforce 403', async () => {
        // Non-member BOB
        const bobRes = await callApi(`/api/chats/${ALLOWED_GROUP}/history/stats`, { user: BOB });
        expect(bobRes.status === 403, `non-member gets 403, got ${bobRes.status}`);

        // Observing Owner on UNLISTED_GROUP (even if tool override enabled!)
        await chatSettingsService.updateChatSettings({
            chatId: UNLISTED_GROUP,
            patch: { toolOverrides: { history: true } },
            actor: { userId: OWNER_ID, isOwner: true },
        });
        for (const path of [
            `/api/chats/${UNLISTED_GROUP}/history/stats`,
            `/api/chats/${UNLISTED_GROUP}/history/search?q=test`,
            `/api/chats/${UNLISTED_GROUP}/history/around?messageId=299`,
            `/api/chats/${UNLISTED_GROUP}/history/senders?q=Alice`,
            `/api/chats/${UNLISTED_GROUP}/history/messages/299/images`,
        ]) {
            const obs = await callApi(path, { user: OWNER });
            expect(obs.status === 403, `observer blocked on ${path}, got ${obs.status}`);
        }
        const obsSql = await callApi(`/api/chats/${UNLISTED_GROUP}/history/sql`, {
            method: 'POST',
            body: { sql: 'SELECT 1' },
            user: OWNER,
        });
        expect(obsSql.status === 403, `observer blocked on /sql, got ${obsSql.status}`);

        // Member ALICE on UNLISTED_GROUP with override=true -> allowed!
        const overrideOn = await callApi<HistoryStatsResponse>(
            `/api/chats/${UNLISTED_GROUP}/history/stats`,
            { user: ALICE }
        );
        expect(overrideOn.status === 200, `toolOverrides.history=true enables unlisted group, got ${overrideOn.status}`);

        // Reset override on UNLISTED_GROUP -> denied (not in HISTORY_CHAT_IDS)
        await chatSettingsService.updateChatSettings({
            chatId: UNLISTED_GROUP,
            patch: { toolOverrides: null },
            actor: { userId: OWNER_ID, isOwner: true },
        });
        const unlistedDenied = await callApi<{ error: { code: string; detailCode?: string } }>(
            `/api/chats/${UNLISTED_GROUP}/history/stats`,
            { user: ALICE }
        );
        expect(
            unlistedDenied.status === 403 && unlistedDenied.body.error.detailCode === 'feature_disabled',
            'unlisted group without override -> 403 feature_disabled'
        );

        // Explicitly disable ALLOWED_GROUP via toolOverrides.history=false -> denied!
        await chatSettingsService.updateChatSettings({
            chatId: ALLOWED_GROUP,
            patch: { toolOverrides: { history: false } },
            actor: { userId: OWNER_ID, isOwner: true },
        });
        const overrideOff = await callApi<{ error: { code: string; detailCode?: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=Docker`,
            { user: ALICE }
        );
        expect(
            overrideOff.status === 403 && overrideOff.body.error.detailCode === 'feature_disabled',
            'toolOverrides.history=false blocks whitelisted group'
        );
        await chatSettingsService.updateChatSettings({
            chatId: ALLOWED_GROUP,
            patch: { toolOverrides: null },
            actor: { userId: OWNER_ID, isOwner: true },
        });

        // Private chat has no luoxu channel id -> 403
        const dmDenied = await callApi(`/api/chats/${PRIVATE_CHAT}/history/stats`, { user: ALICE });
        expect(dmDenied.status === 403, `private chat history stats -> 403, got ${dmDenied.status}`);
    })
);

results.push(
    await runCase('upstream errors, parameter validation, and independent sub-rate-limits map cleanly', async () => {
        // Validation errors
        const badRange = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/search?start=2000&end=1000`,
            { user: ALICE }
        );
        expect(badRange.status === 400 && badRange.body.error.code === 'invalid', 'start > end -> 400');

        const emptySender = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/senders?q=`,
            { user: ALICE }
        );
        expect(emptySender.status === 400 && emptySender.body.error.code === 'invalid', 'empty senders q -> 400');

        const oversizedSql = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/sql`,
            { method: 'POST', body: { sql: 'A'.repeat(4001) }, user: OWNER }
        );
        expect(oversizedSql.status === 400 && oversizedSql.body.error.code === 'invalid', 'oversized SQL -> 400');

        // Upstream error mappings
        stubMode = 'bad-query';
        const up400 = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=()`,
            { user: ALICE }
        );
        expect(up400.status === 400 && up400.body.error.code === 'invalid', 'upstream 400 -> 400 invalid');

        stubMode = 'not-indexed';
        const up404 = await callApi<{ error: { code: string; detailCode?: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=hi`,
            { user: ALICE }
        );
        expect(
            up404.status === 404 && up404.body.error.detailCode === 'feature_disabled',
            'upstream 404 -> 404 not_found feature_disabled'
        );

        stubMode = 'server-error';
        const up503 = await callApi<{ error: { code: string; detailCode?: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/search?q=hi`,
            { user: ALICE }
        );
        expect(
            up503.status === 503 && up503.body.error.detailCode === 'upstream_unavailable',
            'upstream 500 -> 503 upstream_unavailable'
        );
        stubMode = 'normal';

        // Independent sub-rate-limits
        const tightApp = makeApp({
            historyRateLimit: { limit: 2, windowMs: 60_000 },
            historySqlRateLimit: { limit: 1, windowMs: 60_000 },
        });
        expect((await callApi(`/api/chats/${ALLOWED_GROUP}/history/stats`, { appInstance: tightApp })).status === 200, 'read #1');
        expect((await callApi(`/api/chats/${ALLOWED_GROUP}/history/stats`, { appInstance: tightApp })).status === 200, 'read #2');
        const readLimited = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/stats`,
            { appInstance: tightApp }
        );
        expect(readLimited.status === 429 && readLimited.body.error.code === 'rate_limited', 'read #3 -> 429');

        expect(
            (
                await callApi(`/api/chats/${ALLOWED_GROUP}/history/sql`, {
                    method: 'POST',
                    body: { sql: 'SELECT 1' },
                    user: OWNER,
                    appInstance: tightApp,
                })
            ).status === 200,
            'sql #1 ok'
        );
        const sqlLimited = await callApi<{ error: { code: string } }>(
            `/api/chats/${ALLOWED_GROUP}/history/sql`,
            {
                method: 'POST',
                body: { sql: 'SELECT 1' },
                user: OWNER,
                appInstance: tightApp,
            }
        );
        expect(sqlLimited.status === 429 && sqlLimited.body.error.code === 'rate_limited', 'sql #2 -> 429');
    })
);

await stub.close();
reportResults(results);
