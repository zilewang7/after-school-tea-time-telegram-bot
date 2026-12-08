/**
 * Offline cases for Batch 2D Owner Ops Diagnostics Center & Decision 4A
 * emergency stop:
 * - Auth & Owner gate (401/403) across /api/ops/dependencies,
 *   /api/ops/config-summary, /api/ops/widget-probe, and
 *   /api/ops/active-replies/:chatId/:firstMessageId/stop
 * - Decision 4A stop reusing real bot-message-service stopResponse():
 *   active reply stopped + removed vs already-finished reply + param validation
 * - L2 ops-probe-service against stub HTTP servers (startStubServer()):
 *   reachable, degraded, unreachable, SearXNG HEAD fallback, unconfigured
 * - 30s cache hit, ?refresh=1 force re-probe, and 5s/30s per-user cooldown 429
 * - 5 AI platform readiness + Gemini Priority PayGo availability
 * - Storage watermarks (SQLite fs.stat, MediaBlobStore, workspace_files, media_cache)
 * - Strictly sanitized runtime config summary & probe error redaction (zero secrets)
 * - Upgraded /api/status ProcessStatus (memory rssMb/heapUsedMb)
 *
 * Run: npx tsx scripts/offline/panel-ops-diagnostics.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { contextOf, createFakeTelegram, endOpenReplies, messageUpdate } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';
import { signInitData, type InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '42424242:AAFakeOfflineTokenForOpsDiagnostics_999';
const OWNER_ID = 4242;
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };
const OWNER: InitDataUserInput = { id: OWNER_ID, first_name: 'Owner' };
const GROUP_CHAT_ID = -1001234567890;

// Canary secrets that MUST NEVER appear in any ops response
const CANARY_SECRETS = [
    'SK_CANARY_OPENAI_SECRET_VALUE_111',
    'AIza_CANARY_GEMINI_KEY_222',
    'SK_ANT_CANARY_CLAUDE_333',
    'XAI_CANARY_GROK_444',
    'SK_CANARY_DEEPSEEK_555',
    'CANARY_SHARE_SECRET_666',
    'CANARY_BASIC_USER:CANARY_BASIC_PASS_777',
    'CANARY_SMS_TOKEN_888',
] as const;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.BOT_USER_ID = '7777';
process.env.BOT_NAME = 'K-ON';
process.env.ALLOWED_CHAT_IDS = `${GROUP_CHAT_ID},5001`;
process.env.OPENAI_API_KEY = CANARY_SECRETS[0];
process.env.GEMINI_API_KEY = CANARY_SECRETS[1];
process.env.ANTHROPIC_API_KEY = CANARY_SECRETS[2];
process.env.GROK_API_KEY = CANARY_SECRETS[3];
process.env.DEEPSEEK_API_KEY = CANARY_SECRETS[4];
process.env.WEBAPP_SHARE_SECRET = CANARY_SECRETS[5];
process.env.OWNER_SMS_MCP_URL = `https://sms.internal/mcp?token=${CANARY_SECRETS[7]}`;
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.example.test';
process.env.HISTORY_CHAT_IDS = `${GROUP_CHAT_ID}`;
delete process.env.GEMINI_API_URL;
delete process.env.WIDGET_PROBE_CHAT_ID;

await setupOfflineDb();

const { createPanelApp } = await import('../../src/panel/app.js');
const { createOpsProbeService, sanitizeUrlHost, sanitizeUrlOrigin } = await import(
    '../../src/services/ops-probe-service.js'
);
const { listActiveSessions } = await import('../../src/services/bot-message-service.js');
const responseHandler = await import('../../src/reply/response-handler.js');
const { WorkspaceFile } = await import('../../src/db/workspaceFileDTO.js');
const { MediaCache } = await import('../../src/db/mediaCacheDTO.js');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type OpsDependenciesResponse = import('../../src/shared/contracts/ops/status.js').OpsDependenciesResponse;
type OpsConfigSummaryResponse = import('../../src/shared/contracts/ops/status.js').OpsConfigSummaryResponse;
type OpsWidgetProbeResponse = import('../../src/shared/contracts/ops/status.js').OpsWidgetProbeResponse;
type OpsStopActiveReplyResponse = import('../../src/shared/contracts/ops/status.js').OpsStopActiveReplyResponse;
type StatusResponse = import('../../src/shared/contracts/ops/status.js').StatusResponse;

const readJson = async <T,>(response: Response): Promise<T> => JSON.parse(await response.text());

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-ops-diag-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));

const STATIC_ROOT = join(scratch, 'dist');
mkdirSync(STATIC_ROOT, { recursive: true });
writeFileSync(join(STATIC_ROOT, 'index.html'), '<!doctype html><title>panel</title><div id="root"></div>');

// Fake SQLite + WAL + SHM files strictly for fs.stat() watermark tests (never opened as SQLite)
const FAKE_DB_FILE = join(scratch, 'watermark.sqlite');
writeFileSync(FAKE_DB_FILE, Buffer.alloc(4096, 1));
writeFileSync(`${FAKE_DB_FILE}-wal`, Buffer.alloc(1024, 2));
writeFileSync(`${FAKE_DB_FILE}-shm`, Buffer.alloc(512, 3));

// Fake MediaBlobStore files
const BLOB_DIR = join(scratch, 'blobs');
mkdirSync(join(BLOB_DIR, 'aa', 'bb'), { recursive: true });
writeFileSync(join(BLOB_DIR, 'aa', 'bb', 'blob1.bin'), Buffer.alloc(2500, 7));
writeFileSync(join(BLOB_DIR, 'aa', 'bb', 'blob2.bin'), Buffer.alloc(1500, 8));

const stub = await startStubServer();
const results: CaseResult[] = [];

const fakeLookup: MembershipLookup = async () => ({ status: 'member' });

let currentNowMs = Date.parse('2026-12-08T12:00:00.000Z');
const authDate = Math.floor(currentNowMs / 1000);
const initDataFor = (user: InitDataUserInput): string =>
    signInitData({ botToken: BOT_TOKEN, user, authDate });

const stubHits = {
    comfy: 0,
    luoxu: 0,
    searxngHealthz: 0,
    searxngRootHead: 0,
    tgs: 0,
    widgetRender: 0,
    gcs: 0,
    widgetProbeReadiness: 0,
    widgetProbeSend: 0,
};

let stubMode: 'all-ok' | 'degraded-and-down' = 'all-ok';

const resetStubCounts = (): void => {
    stubHits.comfy = 0;
    stubHits.luoxu = 0;
    stubHits.searxngHealthz = 0;
    stubHits.searxngRootHead = 0;
    stubHits.tgs = 0;
    stubHits.widgetRender = 0;
    stubHits.gcs = 0;
    stubHits.widgetProbeReadiness = 0;
    stubHits.widgetProbeSend = 0;
};

stub.handle((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0] ?? '/';
    if (pathname === '/comfy/health') {
        stubHits.comfy += 1;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        if (stubMode === 'all-ok') {
            response.end(JSON.stringify({ comfyui: 'available', queue: { running: 1, pending: 2 } }));
        } else {
            response.end(JSON.stringify({ comfyui: 'offline', queue: { running: 0, pending: 0 } }));
        }
        return;
    }
    if (pathname === '/luoxu/stats') {
        stubHits.luoxu += 1;
        if (stubMode === 'all-ok') {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(
                JSON.stringify({
                    groups: [
                        { group_id: 1, name: 'G1', messages: 10 },
                        { group_id: 2, name: 'G2', messages: 20 },
                        { group_id: 3, name: 'G3', messages: 30 },
                    ],
                })
            );
        } else {
            response.writeHead(502, { 'Content-Type': 'text/plain' });
            response.end('bad gateway');
        }
        return;
    }
    if (pathname === '/searxng/healthz') {
        stubHits.searxngHealthz += 1;
        if (stubMode === 'all-ok') {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('OK');
        } else {
            response.writeHead(404, { 'Content-Type': 'text/plain' });
            response.end('not found');
        }
        return;
    }
    if (pathname === '/searxng/' && request.method === 'HEAD') {
        stubHits.searxngRootHead += 1;
        response.writeHead(200);
        response.end();
        return;
    }
    if (pathname === '/tgs/health') {
        stubHits.tgs += 1;
        if (stubMode === 'all-ok') {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('ok');
        } else {
            response.writeHead(503, { 'Content-Type': 'text/plain' });
            response.end('unavailable');
        }
        return;
    }
    if (pathname === '/widget-render/healthz') {
        stubHits.widgetRender += 1;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        if (stubMode === 'all-ok') {
            response.end(JSON.stringify({ ok: true, chromium: 'ready', uptimeMs: 1234 }));
        } else {
            response.end(JSON.stringify({ ok: false, chromium: 'stopped', detail: 'chromium crashed' }));
        }
        return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain' });
    response.end('unexpected path');
});

const probeService = createOpsProbeService({
    now: () => currentNowMs,
    endpoints: () => ({
        comfyBaseUrl: `${stub.url}/comfy`,
        luoxuBaseUrl: `${stub.url}/luoxu`,
        searxngBaseUrl: `${stub.url}/searxng`,
        tgsConverterBaseUrl: `${stub.url}/tgs`,
        widgetRenderBaseUrl: `${stub.url}/widget-render`,
        gcsBucket: 'offline-test-bucket',
        gcsPrefix: 'media/',
    }),
    sqlitePath: () => FAKE_DB_FILE,
    mediaBlobDir: BLOB_DIR,
    probeGcs: async ({ prefix }) => {
        stubHits.gcs += 1;
        return stubMode === 'all-ok'
            ? { configured: true, ok: true, detail: `bucket ok (${prefix})`, prefix }
            : { configured: true, ok: false, detail: 'permission denied', prefix };
    },
    readWidgetReadiness: async () => {
        stubHits.widgetProbeReadiness += 1;
        return {
            apiRoot: `https://${CANARY_SECRETS[6]}@api.telegram.org/secret-path`,
            cloud: { available: true, detail: 'method answered: Bad Request' },
            local: { available: false, detail: 'method not found (404)' },
            renderer: { configured: true, ok: true, detail: 'chromium ready' },
            groupChats: 'unknown',
        };
    },
    probeWidgetChat: async (chatId) => {
        stubHits.widgetProbeSend += 1;
        return { ok: true, detail: `sent & deleted in ${chatId}` };
    },
});

const app = createPanelApp({
    botToken: BOT_TOKEN,
    membershipLookup: fakeLookup,
    staticRoot: STATIC_ROOT,
    startedAt: new Date('2026-12-08T10:00:00.000Z'),
    version: '2d-test-sha',
    now: () => currentNowMs,
    opsDeps: { probeService },
});

const call = async (
    path: string,
    user: InitDataUserInput | null,
    options: { readonly method?: 'GET' | 'POST'; readonly body?: string } = {}
): Promise<Response> => {
    const headers = new Headers();
    if (user !== null) headers.set('X-Init-Data', initDataFor(user));
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    return app.request(path, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
    });
};

try {
    // Seed workspace_files and media_cache rows for storage watermark assertions
    await WorkspaceFile.create({
        chatId: GROUP_CHAT_ID,
        conversationRootId: 10,
        path: 'notes/a.md',
        content: Buffer.from('hello world'),
        sizeBytes: 1234,
        summary: 'a',
        mimeType: 'text/markdown',
        lastUsedAt: new Date(currentNowMs),
    });
    await WorkspaceFile.create({
        chatId: GROUP_CHAT_ID,
        conversationRootId: 10,
        path: 'notes/b.ts',
        content: Buffer.from('export const x = 1;'),
        sizeBytes: 566,
        summary: 'b',
        mimeType: 'text/typescript',
        lastUsedAt: new Date(currentNowMs),
    });
    await MediaCache.create({
        fileUniqueId: 'ops-watermark-media-1',
        mime: 'image/jpeg',
        kind: 'photo',
        sizeBytes: 9876,
        data: null,
        fileUri: null,
        blobPath: 'aa/bb/blob1.bin',
        lastUsedAt: new Date(currentNowMs),
    });

    results.push(
        await runCase('auth & owner gate: unauthenticated 401 and non-owner 403 on all ops endpoints', async () => {
            const paths: readonly { readonly method: 'GET' | 'POST'; readonly path: string; readonly body?: string }[] = [
                { method: 'GET', path: '/api/ops/dependencies' },
                { method: 'GET', path: '/api/ops/config-summary' },
                { method: 'POST', path: '/api/ops/widget-probe', body: JSON.stringify({ mode: 'readiness' }) },
                { method: 'POST', path: `/api/ops/active-replies/${GROUP_CHAT_ID}/42/stop` },
                // Even invalid params must fail with 403 for non-owner before param parsing
                { method: 'POST', path: '/api/ops/active-replies/not-a-chat/bad/stop' },
            ];

            for (const entry of paths) {
                const unauth = await call(entry.path, null, { method: entry.method, body: entry.body });
                expect(unauth.status === 401, `${entry.method} ${entry.path} without auth -> 401 (got ${unauth.status})`);

                const nonOwner = await call(entry.path, ALICE, { method: entry.method, body: entry.body });
                expect(nonOwner.status === 403, `${entry.method} ${entry.path} as non-owner -> 403 (got ${nonOwner.status})`);
            }
        })
    );

    results.push(
        await runCase('GET /api/ops/dependencies probes all 6 deps, 5 platforms, watermarks, and caches for 30s', async () => {
            resetStubCounts();
            stubMode = 'all-ok';

            const firstRes = await call('/api/ops/dependencies', OWNER);
            expect(firstRes.status === 200, `owner GET /api/ops/dependencies -> 200 (got ${firstRes.status})`);
            const first = await readJson<OpsDependenciesResponse>(firstRes);

            expect(first.cached === false, 'first call is uncached');
            expect(first.dependencies.length === 6, `6 dependencies probed (got ${first.dependencies.length})`);
            for (const dep of first.dependencies) {
                expect(dep.status === 'ok', `${dep.key} status is ok (got ${dep.status}: ${dep.detail ?? ''})`);
                expect(dep.configured === true, `${dep.key} configured is true`);
                expect(typeof dep.latencyMs === 'number' && dep.latencyMs >= 0, `${dep.key} has non-negative latencyMs`);
            }

            const comfy = first.dependencies.find((dep) => dep.key === 'comfy');
            expect(comfy?.extra?.running === 1 && comfy?.extra?.pending === 2, 'comfy reports queue running=1 pending=2');
            const luoxu = first.dependencies.find((dep) => dep.key === 'luoxu');
            expect(luoxu?.extra?.indexedGroupsCount === 3, 'luoxu reports indexedGroupsCount=3');
            const gcs = first.dependencies.find((dep) => dep.key === 'gcs');
            expect(gcs?.extra?.prefix === 'media/', 'gcs reports prefix=media/');

            // All 5 AI platforms
            expect(first.platforms.length === 5, `5 AI platforms reported (got ${first.platforms.length})`);
            const gemini = first.platforms.find((p) => p.platform === 'gemini');
            expect(
                gemini?.configured === true && gemini.priorityPaygoAvailable === true && gemini.modelCount > 0,
                `gemini configured with priorityPaygoAvailable=true and modelCount>0 (${JSON.stringify(gemini)})`
            );

            // Storage watermarks match seeded files and DB rows
            expect(first.storage.sqliteBytes === 4096, `sqliteBytes=4096 (got ${String(first.storage.sqliteBytes)})`);
            expect(first.storage.sqliteWalBytes === 1024, `sqliteWalBytes=1024 (got ${String(first.storage.sqliteWalBytes)})`);
            expect(first.storage.sqliteShmBytes === 512, `sqliteShmBytes=512 (got ${String(first.storage.sqliteShmBytes)})`);
            expect(first.storage.mediaBlobFiles === 2, `mediaBlobFiles=2 (got ${String(first.storage.mediaBlobFiles)})`);
            expect(first.storage.mediaBlobBytes === 4000, `mediaBlobBytes=4000 (got ${String(first.storage.mediaBlobBytes)})`);
            expect(first.storage.workspaceFiles === 2, `workspaceFiles=2 (got ${first.storage.workspaceFiles})`);
            expect(first.storage.workspaceBytes === 1800, `workspaceBytes=1800 (got ${first.storage.workspaceBytes})`);
            expect(first.storage.mediaCacheRows >= 1, `mediaCacheRows>=1 (got ${first.storage.mediaCacheRows})`);
            expect((first.storage.mediaCacheBytes ?? 0) >= 9876, 'mediaCacheBytes includes seeded row');

            // Immediate second call hits 30s cache without hitting stub server again
            const hitsBeforeCache = stubHits.comfy;
            const secondRes = await call('/api/ops/dependencies', OWNER);
            const second = await readJson<OpsDependenciesResponse>(secondRes);
            expect(second.cached === true, 'second call returns cached=true');
            expect(stubHits.comfy === hitsBeforeCache, 'cached call made zero new stub HTTP calls');

            // ?refresh=1 forces live re-probe, then immediate repeat is throttled (429)
            stubMode = 'degraded-and-down';
            const refreshRes = await call('/api/ops/dependencies?refresh=1', OWNER);
            expect(refreshRes.status === 200, `first ?refresh=1 -> 200 (got ${refreshRes.status})`);
            const refreshed = await readJson<OpsDependenciesResponse>(refreshRes);
            expect(refreshed.cached === false, '?refresh=1 returns cached=false');
            expect(stubHits.comfy === hitsBeforeCache + 1, '?refresh=1 re-probed comfy');

            const comfyDeg = refreshed.dependencies.find((dep) => dep.key === 'comfy');
            const luoxuDown = refreshed.dependencies.find((dep) => dep.key === 'luoxu');
            const searxngFallback = refreshed.dependencies.find((dep) => dep.key === 'searxng');
            const tgsDown = refreshed.dependencies.find((dep) => dep.key === 'tgsConverter');
            const widgetDown = refreshed.dependencies.find((dep) => dep.key === 'widgetRender');
            const gcsDown = refreshed.dependencies.find((dep) => dep.key === 'gcs');

            expect(comfyDeg?.status === 'degraded', `comfy degraded when backend offline (got ${String(comfyDeg?.status)})`);
            expect(luoxuDown?.status === 'down', `luoxu down on 502 (got ${String(luoxuDown?.status)})`);
            expect(
                searxngFallback?.status === 'ok' && stubHits.searxngRootHead >= 1,
                `searxng fell back to HEAD / when /healthz returned 404 (status=${String(searxngFallback?.status)}, heads=${stubHits.searxngRootHead})`
            );
            expect(tgsDown?.status === 'down', `tgsConverter down on 503 (got ${String(tgsDown?.status)})`);
            expect(widgetDown?.status === 'down', `widgetRender down when ok=false (got ${String(widgetDown?.status)})`);
            expect(gcsDown?.status === 'down', `gcs down on probe error (got ${String(gcsDown?.status)})`);

            const throttled = await call('/api/ops/dependencies?refresh=1', OWNER);
            expect(throttled.status === 429, `immediate second ?refresh=1 -> 429 (got ${throttled.status})`);
            expect(throttled.headers.get('Retry-After') !== null, '429 includes Retry-After header');

            // Advancing clock past 5s clears cooldown
            currentNowMs += 6_000;
            const afterCooldown = await call('/api/ops/dependencies?refresh=1', OWNER);
            expect(afterCooldown.status === 200, `refresh after 6s cooldown -> 200 (got ${afterCooldown.status})`);
        })
    );

    results.push(
        await runCase('unconfigured dependencies report configured=false and status=disabled cleanly', async () => {
            const unconfiguredService = createOpsProbeService({
                now: () => currentNowMs,
                endpoints: () => ({
                    comfyBaseUrl: '',
                    luoxuBaseUrl: '',
                    searxngBaseUrl: '',
                    tgsConverterBaseUrl: '',
                    widgetRenderBaseUrl: '',
                    gcsBucket: '',
                    gcsPrefix: 'media/',
                }),
                sqlitePath: () => null,
                measureBlobs: async () => ({ files: null, bytes: null }),
            });
            const report = await unconfiguredService.getDependencies();
            expect(report.dependencies.length === 6, 'all 6 dependencies present when unconfigured');
            for (const dep of report.dependencies) {
                expect(
                    dep.configured === false && dep.status === 'disabled' && dep.latencyMs === null,
                    `${dep.key} disabled when unconfigured (got ${JSON.stringify(dep)})`
                );
            }
            expect(report.storage.sqliteBytes === null, 'sqliteBytes is null when db path unavailable');
        })
    );

    results.push(
        await runCase('sanitized runtime config summary & URL sanitizer never leak secrets', async () => {
            const configRes = await call('/api/ops/config-summary', OWNER);
            expect(configRes.status === 200, `GET /api/ops/config-summary -> 200 (got ${configRes.status})`);
            const config = await readJson<OpsConfigSummaryResponse>(configRes);

            expect(config.instance.allowedChatCount === 2, `allowedChatCount=2 (got ${config.instance.allowedChatCount})`);
            expect(config.features.historyChatCount === 1, `historyChatCount=1 (got ${config.features.historyChatCount})`);
            expect(config.quotas.workspaceMaxGlobalBytes > 0, 'quotas populated');

            const depsRes = await call('/api/ops/dependencies', OWNER);
            const combinedPayload = `${JSON.stringify(config)}\n${await depsRes.text()}`;
            for (const canary of CANARY_SECRETS) {
                expect(
                    !combinedPayload.includes(canary),
                    `ops payload does not leak canary secret (${canary.slice(0, 12)}...)`
                );
            }

            expect(
                sanitizeUrlHost('https://user:secretpass@relay.example.com:8443/v1?key=abc') === 'relay.example.com:8443',
                'sanitizeUrlHost strips credentials, path, and query'
            );
            expect(
                sanitizeUrlOrigin('https://user:secretpass@api.telegram.org/bot12345') === 'https://api.telegram.org',
                'sanitizeUrlOrigin strips credentials and path'
            );
        })
    );

    results.push(
        await runCase('POST /api/ops/widget-probe validates input, sanitizes apiRoot, and enforces 30s cooldown', async () => {
            // Bad mode -> 400
            const badMode = await call('/api/ops/widget-probe', OWNER, {
                method: 'POST',
                body: JSON.stringify({ mode: 'invalid' }),
            });
            expect(badMode.status === 400, `invalid mode -> 400 (got ${badMode.status})`);

            // mode=send without chatId and without WIDGET_PROBE_CHAT_ID -> 400
            const missingChat = await call('/api/ops/widget-probe', OWNER, {
                method: 'POST',
                body: JSON.stringify({ mode: 'send' }),
            });
            expect(missingChat.status === 400, `send without chatId -> 400 (got ${missingChat.status})`);

            // Default empty body -> readiness probe
            const readinessRes = await call('/api/ops/widget-probe', OWNER, { method: 'POST' });
            expect(readinessRes.status === 200, `readiness probe -> 200 (got ${readinessRes.status})`);
            const readiness = await readJson<OpsWidgetProbeResponse>(readinessRes);
            expect(readiness.mode === 'readiness', 'defaults to mode=readiness');
            expect(readiness.apiRoot === 'https://api.telegram.org', `sanitized apiRoot (got ${readiness.apiRoot})`);
            expect(!JSON.stringify(readiness).includes(CANARY_SECRETS[6]), 'widget probe never leaks credentials in apiRoot');
            expect(readiness.cloud.available === true && readiness.renderer.ok === true, 'readiness payload populated');

            // Immediate repeat within 30s -> 429
            const throttled = await call('/api/ops/widget-probe', OWNER, { method: 'POST' });
            expect(throttled.status === 429, `second widget probe within 30s -> 429 (got ${throttled.status})`);

            // Advance 31s -> mode=send with chatId succeeds
            currentNowMs += 31_000;
            const sendRes = await call('/api/ops/widget-probe', OWNER, {
                method: 'POST',
                body: JSON.stringify({ mode: 'send', chatId: GROUP_CHAT_ID }),
            });
            expect(sendRes.status === 200, `send probe after cooldown -> 200 (got ${sendRes.status})`);
            const sendBody = await readJson<OpsWidgetProbeResponse>(sendRes);
            expect(
                sendBody.mode === 'send' &&
                    sendBody.sendResult?.ok === true &&
                    sendBody.sendResult.chatId === GROUP_CHAT_ID,
                `sendResult populated (${JSON.stringify(sendBody.sendResult)})`
            );
        })
    );

    results.push(
        await runCase('Decision 4A: POST /api/ops/active-replies/:chatId/:firstMessageId/stop stops live session and handles missing', async () => {
            // Invalid params for owner -> 400
            const badChat = await call('/api/ops/active-replies/0/10/stop', OWNER, { method: 'POST' });
            expect(badChat.status === 400, `chatId=0 -> 400 (got ${badChat.status})`);
            const badMsg = await call(`/api/ops/active-replies/${GROUP_CHAT_ID}/0/stop`, OWNER, { method: 'POST' });
            expect(badMsg.status === 400, `firstMessageId=0 -> 400 (got ${badMsg.status})`);

            // Missing reply -> 200 { ok: true, stopped: false }
            const missingRes = await call(`/api/ops/active-replies/${GROUP_CHAT_ID}/999999/stop`, OWNER, {
                method: 'POST',
            });
            expect(missingRes.status === 200, `missing active reply -> 200 (got ${missingRes.status})`);
            const missingBody = await readJson<OpsStopActiveReplyResponse>(missingRes);
            expect(
                missingBody.ok === true && missingBody.stopped === false,
                `missing reply returns stopped=false (${JSON.stringify(missingBody)})`
            );

            // Start a real active reply session via createChatContext and stop it through the panel endpoint
            const fakeCtx = contextOf(
                messageUpdate({ chatId: GROUP_CHAT_ID, messageId: 100, userId: ALICE.id, text: 'hello' }),
                createFakeTelegram()
            );
            const chatContext = await responseHandler.createChatContext(fakeCtx, { model: 'gemini-4-neon' });
            expect(chatContext !== null, 'real ChatContext / BotMessageSession created');
            if (chatContext === null) return;
            const { session, typing } = chatContext;
            const targetMessageId = session.firstMessageId;

            try {
                expect(
                    listActiveSessions().some(
                        (item) => item.chatId === GROUP_CHAT_ID && item.firstMessageId === targetMessageId
                    ),
                    'session appears in listActiveSessions() before stop'
                );

                const stopRes = await call(`/api/ops/active-replies/${GROUP_CHAT_ID}/${targetMessageId}/stop`, OWNER, {
                    method: 'POST',
                });
                expect(stopRes.status === 200, `stop active reply -> 200 (got ${stopRes.status})`);
                const stopBody = await readJson<OpsStopActiveReplyResponse>(stopRes);
                expect(
                    stopBody.ok === true &&
                        stopBody.stopped === true &&
                        stopBody.chatId === GROUP_CHAT_ID &&
                        stopBody.firstMessageId === targetMessageId,
                    `stop active reply returns stopped=true (${JSON.stringify(stopBody)})`
                );
                expect(session.streamController.signal.aborted === true, 'active session streamController was aborted');
            } finally {
                typing.stop();
                await session.finalize({ wasStoppedByUser: true });
                endOpenReplies();
            }

            expect(
                !listActiveSessions().some(
                    (item) => item.chatId === GROUP_CHAT_ID && item.firstMessageId === targetMessageId
                ),
                'session removed from listActiveSessions() after finalize'
            );

            const secondStopRes = await call(
                `/api/ops/active-replies/${GROUP_CHAT_ID}/${targetMessageId}/stop`,
                OWNER,
                { method: 'POST' }
            );
            const secondStopBody = await readJson<OpsStopActiveReplyResponse>(secondStopRes);
            expect(secondStopBody.stopped === false, 'repeat stop after finish returns stopped=false');
        })
    );

    results.push(
        await runCase('GET /api/status exposes process memory usage and MCP tool metadata for owner only', async () => {
            const ownerStatusRes = await call('/api/status', OWNER);
            expect(ownerStatusRes.status === 200, `owner /api/status -> 200 (got ${ownerStatusRes.status})`);
            const ownerStatus = await readJson<StatusResponse>(ownerStatusRes);
            expect(
                typeof ownerStatus.process?.memory?.rssMb === 'number' &&
                    ownerStatus.process.memory.rssMb > 0 &&
                    typeof ownerStatus.process?.memory?.heapUsedMb === 'number' &&
                    ownerStatus.process.memory.heapUsedMb > 0,
                `owner /api/status includes positive process.memory (${JSON.stringify(ownerStatus.process?.memory)})`
            );

            const memberStatusRes = await call('/api/status', ALICE);
            const memberStatus = await readJson<StatusResponse>(memberStatusRes);
            expect(memberStatus.process === null, 'non-owner /api/status keeps process null');
        })
    );
} finally {
    endOpenReplies();
    await stub.close();
}

reportResults(results);
