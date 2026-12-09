/**
 * Offline cases for the panel's static hosting (`src/panel/static.ts`): one
 * built front end (webapp/dist), history routes, immutable assets, path
 * traversal, the unbuilt 503 page, and the retired dual-build switches
 * (`?ui=`, the `kob_ui` cookie, `/assets-v2/`) having no effect any more.
 *
 * Run: npx tsx scripts/offline/panel-static.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { GrammyError } from 'grammy';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForPanelStatic_0001';
process.env.BOT_USER_ID = '9999';
process.env.OWNER_USER_ID = '4242';
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.WIDGET_RENDER_URL = '';

await setupOfflineDb();

const { INDEX_CONTENT_SECURITY_POLICY, registerStaticRoutes } = await import('../../src/panel/static.js');
const { createPanelApp } = await import('../../src/panel/app.js');

type PanelEnv = import('../../src/panel/context.js').PanelEnv;
type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-panel-static-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));

// Secret file placed above the static root to verify path traversal never escapes
writeFileSync(join(scratch, 'secret.txt'), 'top-secret-outside-dist');

const INDEX_HTML = '<!doctype html><html><body><div id="root">panel</div></body></html>';
const ASSET_JS = 'console.log("chunk");';
const NESTED_CSS = '.shell { color: var(--kob-text); }';
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

const BUILT_ROOT = join(scratch, 'dist');
mkdirSync(join(BUILT_ROOT, 'assets', 'nested'), { recursive: true });
writeFileSync(join(BUILT_ROOT, 'index.html'), INDEX_HTML);
writeFileSync(join(BUILT_ROOT, 'favicon.svg'), FAVICON_SVG);
writeFileSync(join(BUILT_ROOT, 'assets', 'app.js'), ASSET_JS);
writeFileSync(join(BUILT_ROOT, 'assets', 'nested', 'theme.css'), NESTED_CSS);

const UNBUILT_ROOT = join(scratch, 'dist-missing');

const createStaticApp = (staticRoot: string): Hono<PanelEnv> => {
    const app = new Hono<PanelEnv>();
    registerStaticRoutes(app, staticRoot);
    return app;
};

const builtApp = createStaticApp(BUILT_ROOT);
const unbuiltApp = createStaticApp(UNBUILT_ROOT);

const unusedLookup: MembershipLookup = async () => {
    throw new GrammyError('(400: user not found)', { ok: false, error_code: 400, description: 'user not found' }, 'getChatMember', {});
};

const fullPanelApp = createPanelApp({
    botToken: BOT_TOKEN,
    membershipLookup: unusedLookup,
    staticRoot: BUILT_ROOT,
    startedAt: new Date('2026-12-08T00:00:00.000Z'),
    version: 'test123',
});

const expectSpaHtml = async (response: Response, label: string): Promise<void> => {
    const body = await response.text();
    expect(response.status === 200, `${label}: status 200 (got ${response.status})`);
    expect(body === INDEX_HTML, `${label}: serves index.html`);
    expect(response.headers.get('Cache-Control') === 'no-cache', `${label}: Cache-Control no-cache`);
    expect(
        response.headers.get('Content-Security-Policy') === INDEX_CONTENT_SECURITY_POLICY,
        `${label}: CSP matches INDEX_CONTENT_SECURITY_POLICY`
    );
    expect(response.headers.get('Content-Type') === 'text/html; charset=utf-8', `${label}: text/html`);
    expect(response.headers.get('Set-Cookie') === null, `${label}: sets no cookie`);
    expect(response.headers.get('X-Panel-UI') === null, `${label}: no UI variant header`);
};

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'history routes and / serve the one index.html with CSP and no-cache',
        body: async () => {
            for (const path of ['/', '/index.html', '/c/-1001', '/c/-1001/conv/42', '/login?code=ABCD2345', '/ops/status']) {
                await expectSpaHtml(await builtApp.request(`https://miniapp.test${path}`), path);
            }
        },
    },
    {
        name: 'the retired ?ui= switch and kob_ui cookie no longer change anything',
        body: async () => {
            for (const path of ['/?ui=v1', '/?ui=v2', '/c/-1001/settings?tab=tools&ui=v1']) {
                await expectSpaHtml(await builtApp.request(`https://miniapp.test${path}`), path);
            }
            for (const cookie of ['kob_ui=v1', 'kob_ui=v2', 'session=abc; kob_ui=v1; theme=dark']) {
                await expectSpaHtml(
                    await builtApp.request('https://miniapp.test/c/1', { headers: { Cookie: cookie } }),
                    `cookie ${cookie}`
                );
            }
        },
    },
    {
        name: '/assets/* serves immutable assets, 404s on miss, and blocks traversal',
        body: async () => {
            const hit = await builtApp.request('http://localhost/assets/app.js');
            expect(hit.status === 200 && (await hit.text()) === ASSET_JS, 'asset body');
            expect(hit.headers.get('Cache-Control') === IMMUTABLE_CACHE, 'asset immutable cache');
            expect(hit.headers.get('Content-Type') === 'text/javascript; charset=utf-8', 'asset JS MIME');
            expect(hit.headers.get('Content-Security-Policy') === null, 'no CSP on assets');

            const nested = await builtApp.request('http://localhost/assets/nested/theme.css');
            expect(nested.status === 200 && (await nested.text()) === NESTED_CSS, 'nested CSS served');
            expect(nested.headers.get('Content-Type') === 'text/css; charset=utf-8', 'nested CSS MIME');

            const miss = await builtApp.request('http://localhost/assets/missing.js');
            const missBody = await miss.text();
            expect(miss.status === 404, 'missing asset is 404');
            expect(miss.headers.get('Content-Type')?.startsWith('text/plain') === true, '404 is plain text');
            expect(missBody === 'Not Found' && !missBody.includes('<html'), 'missing asset never falls back to HTML');

            const directory = await builtApp.request('http://localhost/assets/nested');
            expect(directory.status === 404, 'a directory under /assets/* is 404');

            for (const badPath of [
                '/assets/..%2f..%2fsecret.txt',
                '/assets/..%2findex.html',
                '/assets/%E0%A4%A',
                '/assets/app.js%00.txt',
            ]) {
                const blocked = await builtApp.request(`http://localhost${badPath}`);
                const blockedBody = await blocked.text();
                expect(blocked.status === 404, `${badPath} blocked with 404 (got ${blocked.status})`);
                expect(!blockedBody.includes('top-secret') && !blockedBody.includes('panel'), `${badPath} leaks nothing`);
            }
            const dotSegment = await builtApp.request('http://localhost/assets/%2e%2e/%2e%2e/secret.txt');
            expect(!(await dotSegment.text()).includes('top-secret'), 'dot-segment escape leaks nothing');
        },
    },
    {
        name: 'a chunk of an earlier build (old /assets-v2/ path included) is a plain 404, never HTML',
        body: async () => {
            for (const path of ['/assets-v2/app-v2.js', '/assets-v2/nested/theme.css', '/old-chunk.js', '/missing.css']) {
                const response = await builtApp.request(`http://localhost${path}`);
                const body = await response.text();
                expect(response.status === 404, `${path} is 404 (got ${response.status})`);
                expect(body === 'Not Found', `${path} gets no HTML`);
            }
        },
    },
    {
        name: 'public files are served, traversal outside the root is blocked, writes are 405',
        body: async () => {
            const favicon = await builtApp.request('http://localhost/favicon.svg');
            expect(favicon.status === 200 && (await favicon.text()) === FAVICON_SVG, 'public file served');
            expect(favicon.headers.get('Cache-Control') === 'no-cache', 'public file no-cache');
            expect(favicon.headers.get('Content-Type') === 'image/svg+xml', 'public file MIME');

            const traversal = await builtApp.request('http://localhost/..%2fsecret.txt');
            expect(!(await traversal.text()).includes('top-secret'), 'top-level traversal leaks nothing');

            for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
                const write = await builtApp.request('http://localhost/c/1', { method });
                expect(write.status === 405 && write.headers.get('Allow') === 'GET, HEAD', `${method} is 405`);
            }
        },
    },
    {
        name: 'an unbuilt front end answers 503 for pages and assets',
        body: async () => {
            for (const path of ['/', '/c/1', '/assets/app.js']) {
                const unbuilt = await unbuiltApp.request(`https://miniapp.test${path}`);
                expect(unbuilt.status === 503, `unbuilt ${path} returns 503 (got ${unbuilt.status})`);
                expect(unbuilt.headers.get('Cache-Control') === 'no-store', `unbuilt ${path} is no-store`);
                expect((await unbuilt.text()).includes('面板前端未构建'), `unbuilt ${path} shows notice`);
            }
        },
    },
    {
        name: 'the full panel app keeps /api/* and /robots.txt ahead of the SPA',
        body: async () => {
            const health = await fullPanelApp.request('https://miniapp.test/api/health?ui=v2');
            expect(health.status === 200, '/api/health answers');
            expect(health.headers.get('Set-Cookie') === null, '/api/health sets no cookie');

            const robots = await fullPanelApp.request('https://miniapp.test/robots.txt');
            expect(robots.status === 200 && (await robots.text()).includes('User-agent: *'), '/robots.txt intact');

            const page = await fullPanelApp.request('https://miniapp.test/c/-1001');
            await expectSpaHtml(page, 'full panel app');
            expect(page.headers.get('X-Content-Type-Options') === 'nosniff', 'securityHeaders still applied');
            expect(page.headers.get('X-Frame-Options') === null, 'still embeddable in Telegram Web iframe');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) results.push(await runCase(testCase.name, testCase.body));
reportResults(results);
