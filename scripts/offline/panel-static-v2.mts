/**
 * Offline cases for dual-version Mini App static hosting & rollout switching
 * (`src/panel/static.ts` and `PANEL_UI_DEFAULT` in `src/config/runtime.ts`).
 *
 * Run: npx tsx scripts/offline/panel-static-v2.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { GrammyError } from 'grammy';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForStaticV2Tests_01';
process.env.BOT_USER_ID = '9999';
process.env.OWNER_USER_ID = '4242';
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.WIDGET_RENDER_URL = '';

await setupOfflineDb();

const { getPanelUiDefault } = await import('../../src/config/runtime.js');
const {
    INDEX_CONTENT_SECURITY_POLICY,
    PANEL_UI_COOKIE,
    PANEL_UI_HEADER,
    registerStaticRoutes,
} = await import('../../src/panel/static.js');
const { createPanelApp } = await import('../../src/panel/app.js');

type PanelEnv = import('../../src/panel/context.js').PanelEnv;
type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-panel-static-v2-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));

// Secret file placed above static roots to verify path traversal never escapes
writeFileSync(join(scratch, 'secret.txt'), 'top-secret-outside-dist');

const V1_INDEX_HTML = '<!doctype html><html><body><div id="root">panel-v1</div></body></html>';
const V2_INDEX_HTML = '<!doctype html><html><body><div id="root">panel-v2</div></body></html>';
const V1_ASSET_JS = 'console.log("v1-chunk");';
const V2_ASSET_JS = 'console.log("v2-chunk");';
const V2_NESTED_CSS = '.v2-shell { color: var(--kob-text); }';
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';

// Dual-version dist: both v1 and v2 present
const DUAL_ROOT = join(scratch, 'dist-dual');
mkdirSync(join(DUAL_ROOT, 'assets'), { recursive: true });
mkdirSync(join(DUAL_ROOT, 'v2', 'assets-v2', 'nested'), { recursive: true });
writeFileSync(join(DUAL_ROOT, 'index.html'), V1_INDEX_HTML);
writeFileSync(join(DUAL_ROOT, 'favicon.svg'), FAVICON_SVG);
writeFileSync(join(DUAL_ROOT, 'assets', 'app-v1.js'), V1_ASSET_JS);
writeFileSync(join(DUAL_ROOT, 'v2', 'index.html'), V2_INDEX_HTML);
writeFileSync(join(DUAL_ROOT, 'v2', 'assets-v2', 'app-v2.js'), V2_ASSET_JS);
writeFileSync(join(DUAL_ROOT, 'v2', 'assets-v2', 'nested', 'theme.css'), V2_NESTED_CSS);

// V1-only dist: v2/index.html is absent
const V1_ONLY_ROOT = join(scratch, 'dist-v1-only');
mkdirSync(join(V1_ONLY_ROOT, 'assets'), { recursive: true });
writeFileSync(join(V1_ONLY_ROOT, 'index.html'), V1_INDEX_HTML);
writeFileSync(join(V1_ONLY_ROOT, 'assets', 'app-v1.js'), V1_ASSET_JS);

// Unbuilt dist: no index.html at all
const UNBUILT_ROOT = join(scratch, 'dist-missing');

const createStaticApp = (staticRoot: string): Hono<PanelEnv> => {
    const app = new Hono<PanelEnv>();
    registerStaticRoutes(app, staticRoot);
    return app;
};

const dualApp = createStaticApp(DUAL_ROOT);
const v1OnlyApp = createStaticApp(V1_ONLY_ROOT);
const unbuiltApp = createStaticApp(UNBUILT_ROOT);

const unusedLookup: MembershipLookup = async () => {
    throw new GrammyError('(400: user not found)', { ok: false, error_code: 400, description: 'user not found' }, 'getChatMember', {});
};

const fullPanelApp = createPanelApp({
    botToken: BOT_TOKEN,
    membershipLookup: unusedLookup,
    staticRoot: DUAL_ROOT,
    startedAt: new Date('2026-12-08T00:00:00.000Z'),
    version: 'test123',
});

const withPanelUiDefault = async (value: string | undefined, fn: () => Promise<void>): Promise<void> => {
    const previous = process.env.PANEL_UI_DEFAULT;
    if (value === undefined) delete process.env.PANEL_UI_DEFAULT;
    else process.env.PANEL_UI_DEFAULT = value;
    try {
        await fn();
    } finally {
        if (previous === undefined) delete process.env.PANEL_UI_DEFAULT;
        else process.env.PANEL_UI_DEFAULT = previous;
    }
};

const expectSpaHtml = async (
    response: Response,
    expectedVariant: 'v1' | 'v2',
    expectedBody: string,
    label: string
): Promise<void> => {
    const body = await response.text();
    expect(response.status === 200, `${label}: status 200 (got ${response.status})`);
    expect(body === expectedBody, `${label}: expected ${expectedVariant} HTML`);
    expect(
        response.headers.get(PANEL_UI_HEADER) === expectedVariant,
        `${label}: ${PANEL_UI_HEADER}=${expectedVariant} (got ${String(response.headers.get(PANEL_UI_HEADER))})`
    );
    expect(response.headers.get('Cache-Control') === 'no-cache', `${label}: Cache-Control no-cache`);
    expect(
        response.headers.get('Content-Security-Policy') === INDEX_CONTENT_SECURITY_POLICY,
        `${label}: CSP matches INDEX_CONTENT_SECURITY_POLICY`
    );
    expect(
        response.headers.get('Content-Type') === 'text/html; charset=utf-8',
        `${label}: Content-Type text/html; charset=utf-8`
    );
};

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'getPanelUiDefault reads PANEL_UI_DEFAULT lazily and falls back to v1 on unset or invalid values',
        body: async () => {
            await withPanelUiDefault(undefined, async () => {
                expect(getPanelUiDefault() === 'v1', 'unset defaults to v1');
            });
            await withPanelUiDefault('v1', async () => {
                expect(getPanelUiDefault() === 'v1', 'v1 returns v1');
            });
            await withPanelUiDefault('v2', async () => {
                expect(getPanelUiDefault() === 'v2', 'v2 returns v2');
            });
            await withPanelUiDefault('  v2  ', async () => {
                expect(getPanelUiDefault() === 'v2', 'whitespace-padded v2 trims to v2');
            });
            for (const invalid of ['', '   ', 'v3', 'V2', 'beta', '2']) {
                await withPanelUiDefault(invalid, async () => {
                    expect(getPanelUiDefault() === 'v1', `invalid value ${JSON.stringify(invalid)} falls back to v1`);
                });
            }
        },
    },
    {
        name: '/assets/* serves immutable v1 assets, returns plain-text 404 on miss, and blocks traversal',
        body: async () => {
            const hit = await dualApp.request('http://localhost/assets/app-v1.js');
            expect(hit.status === 200 && (await hit.text()) === V1_ASSET_JS, 'v1 asset body');
            expect(hit.headers.get('Cache-Control') === IMMUTABLE_CACHE, 'v1 asset immutable cache');
            expect(hit.headers.get('Content-Type') === 'text/javascript; charset=utf-8', 'v1 asset JS MIME');
            expect(hit.headers.get('Content-Security-Policy') === null, 'no CSP on v1 assets');
            expect(hit.headers.get(PANEL_UI_HEADER) === null, 'no X-Panel-UI on v1 assets');

            const assetWithUiQuery = await dualApp.request('http://localhost/assets/app-v1.js?ui=v2');
            expect(assetWithUiQuery.status === 200, '?ui=v2 does not redirect on /assets/*');
            expect(assetWithUiQuery.headers.get('Set-Cookie') === null, '?ui=v2 sets no cookie on /assets/*');

            const miss = await dualApp.request('http://localhost/assets/missing.js');
            const missBody = await miss.text();
            expect(miss.status === 404, 'missing v1 asset is 404');
            expect(miss.headers.get('Content-Type')?.startsWith('text/plain') === true, '404 is plain text');
            expect(missBody === 'Not Found' && !missBody.includes('<html'), 'missing v1 asset never falls back to HTML');

            for (const badPath of [
                '/assets/..%2f..%2fsecret.txt',
                '/assets/..%2findex.html',
                '/assets/..%2fv2%2findex.html',
                '/assets/%E0%A4%A',
                '/assets/app-v1.js%00.txt',
            ]) {
                const blocked = await dualApp.request(`http://localhost${badPath}`);
                const blockedBody = await blocked.text();
                expect(blocked.status === 404, `${badPath} blocked with 404 (got ${blocked.status})`);
                expect(!blockedBody.includes('top-secret') && !blockedBody.includes('panel-v'), `${badPath} leaks nothing`);
            }
            const dotSegment = await dualApp.request('http://localhost/assets/%2e%2e/%2e%2e/secret.txt');
            expect(!(await dotSegment.text()).includes('top-secret'), 'dot-segment escape leaks nothing');
        },
    },
    {
        name: '/assets-v2/* serves immutable v2 assets from v2/assets-v2/, 404s on miss, and blocks traversal',
        body: async () => {
            const hitJs = await dualApp.request('http://localhost/assets-v2/app-v2.js');
            expect(hitJs.status === 200 && (await hitJs.text()) === V2_ASSET_JS, 'v2 JS asset body');
            expect(hitJs.headers.get('Cache-Control') === IMMUTABLE_CACHE, 'v2 JS immutable cache');
            expect(hitJs.headers.get('Content-Type') === 'text/javascript; charset=utf-8', 'v2 JS MIME');
            expect(hitJs.headers.get('Content-Security-Policy') === null, 'no CSP on v2 assets');
            expect(hitJs.headers.get(PANEL_UI_HEADER) === null, 'no X-Panel-UI on v2 assets');

            const hitNestedCss = await dualApp.request('http://localhost/assets-v2/nested/theme.css');
            expect(hitNestedCss.status === 200 && (await hitNestedCss.text()) === V2_NESTED_CSS, 'nested v2 CSS served');
            expect(hitNestedCss.headers.get('Cache-Control') === IMMUTABLE_CACHE, 'nested v2 CSS immutable');
            expect(hitNestedCss.headers.get('Content-Type') === 'text/css; charset=utf-8', 'nested v2 CSS MIME');

            const assetWithUiQuery = await dualApp.request('http://localhost/assets-v2/app-v2.js?ui=v1');
            expect(assetWithUiQuery.status === 200, '?ui=v1 does not redirect on /assets-v2/*');
            expect(assetWithUiQuery.headers.get('Set-Cookie') === null, '?ui=v1 sets no cookie on /assets-v2/*');

            const miss = await dualApp.request('http://localhost/assets-v2/missing.js');
            const missBody = await miss.text();
            expect(miss.status === 404, 'missing v2 asset is 404');
            expect(miss.headers.get('Content-Type')?.startsWith('text/plain') === true, 'v2 404 is plain text');
            expect(missBody === 'Not Found' && !missBody.includes('<html'), 'missing v2 asset never falls back to HTML');

            // Directories inside assets-v2 must 404 too
            const dirReq = await dualApp.request('http://localhost/assets-v2/nested');
            expect(dirReq.status === 404, 'directory under /assets-v2/* returns 404');

            // Traversal attempts targeting v2/index.html, dist/index.html, and outside secret.txt
            for (const badPath of [
                '/assets-v2/..%2findex.html',
                '/assets-v2/..%2f..%2findex.html',
                '/assets-v2/..%2f..%2fassets%2fapp-v1.js',
                '/assets-v2/..%2f..%2f..%2fsecret.txt',
                '/assets-v2/%E0%A4%A',
                '/assets-v2/app-v2.js%00.txt',
            ]) {
                const blocked = await dualApp.request(`http://localhost${badPath}`);
                const blockedBody = await blocked.text();
                expect(blocked.status === 404, `${badPath} blocked with 404 (got ${blocked.status})`);
                expect(
                    !blockedBody.includes('top-secret') &&
                        !blockedBody.includes('panel-v1') &&
                        !blockedBody.includes('panel-v2') &&
                        !blockedBody.includes('v1-chunk'),
                    `${badPath} leaks nothing`
                );
            }
            const dotSegment = await dualApp.request('http://localhost/assets-v2/%2e%2e/%2e%2e/secret.txt');
            expect(!(await dotSegment.text()).includes('top-secret'), 'v2 dot-segment escape leaks nothing');

            const postAsset = await dualApp.request('http://localhost/assets-v2/app-v2.js', { method: 'POST' });
            expect(postAsset.status === 405 && postAsset.headers.get('Allow') === 'GET, HEAD', 'POST /assets-v2/* is 405');
        },
    },
    {
        name: '?ui=v2 and ?ui=v1 set CHIPS cookie over HTTPS, Lax cookie over HTTP, and 302-strip ui param',
        body: async () => {
            // 1. HTTPS via URL protocol, preserving other query params
            const httpsUrlSwitch = await dualApp.request(
                'https://miniapp.test/c/-1001/settings?tab=tools&ui=v2&filter=active'
            );
            expect(httpsUrlSwitch.status === 302, 'https ?ui=v2 returns 302');
            expect(
                httpsUrlSwitch.headers.get('Location') === '/c/-1001/settings?tab=tools&filter=active',
                `preserves other query params (got ${String(httpsUrlSwitch.headers.get('Location'))})`
            );
            expect(
                httpsUrlSwitch.headers.get('Set-Cookie') ===
                    `${PANEL_UI_COOKIE}=v2; Path=/; Max-Age=2592000; Secure; SameSite=None; Partitioned`,
                `HTTPS URL sets CHIPS cookie (got ${String(httpsUrlSwitch.headers.get('Set-Cookie'))})`
            );
            expect(httpsUrlSwitch.headers.get('Cache-Control') === 'no-store', 'redirect is no-store');

            // 2. HTTPS via x-forwarded-proto header behind reverse proxy
            const forwardedHttps = await dualApp.request('http://localhost/tools?ui=v1', {
                headers: { 'x-forwarded-proto': 'https' },
            });
            expect(forwardedHttps.status === 302, 'x-forwarded-proto https returns 302');
            expect(forwardedHttps.headers.get('Location') === '/tools', 'strips sole ui param cleanly');
            expect(
                forwardedHttps.headers.get('Set-Cookie') ===
                    `${PANEL_UI_COOKIE}=v1; Path=/; Max-Age=2592000; Secure; SameSite=None; Partitioned`,
                `x-forwarded-proto https sets CHIPS cookie (got ${String(forwardedHttps.headers.get('Set-Cookie'))})`
            );

            // 3. Multi-hop x-forwarded-proto with mixed case
            const forwardedChain = await dualApp.request('http://localhost/?ui=v2', {
                headers: { 'x-forwarded-proto': 'HTTPS, http' },
            });
            expect(forwardedChain.status === 302 && forwardedChain.headers.get('Location') === '/', 'root path redirect');
            expect(
                forwardedChain.headers.get('Set-Cookie') ===
                    `${PANEL_UI_COOKIE}=v2; Path=/; Max-Age=2592000; Secure; SameSite=None; Partitioned`,
                'comma-separated HTTPS x-forwarded-proto sets CHIPS cookie'
            );

            // 4. Local non-HTTPS HTTP debugging -> Lax cookie without Secure/Partitioned
            const httpLocal = await dualApp.request('http://localhost/login?next=%2Fc%2F1&ui=v2');
            expect(httpLocal.status === 302, 'http ?ui=v2 returns 302');
            expect(
                httpLocal.headers.get('Location') === '/login?next=%2Fc%2F1',
                `preserves encoded next param (got ${String(httpLocal.headers.get('Location'))})`
            );
            expect(
                httpLocal.headers.get('Set-Cookie') === `${PANEL_UI_COOKIE}=v2; Path=/; Max-Age=2592000; SameSite=Lax`,
                `HTTP sets Lax cookie (got ${String(httpLocal.headers.get('Set-Cookie'))})`
            );

            const httpForwarded = await dualApp.request('http://localhost/?ui=v1', {
                headers: { 'x-forwarded-proto': 'http' },
            });
            expect(
                httpForwarded.headers.get('Set-Cookie') === `${PANEL_UI_COOKIE}=v1; Path=/; Max-Age=2592000; SameSite=Lax`,
                'x-forwarded-proto http sets Lax cookie'
            );

            // 5. Open-redirect protection: leading double slash collapsed to single slash
            const doubleSlash = await dualApp.request('http://localhost//evil.example/steal?ui=v2');
            expect(doubleSlash.status === 302, 'double-slash path still 302s');
            expect(
                doubleSlash.headers.get('Location') === '/evil.example/steal',
                `never emits protocol-relative Location (got ${String(doubleSlash.headers.get('Location'))})`
            );
        },
    },
    {
        name: 'invalid ?ui= values and real top-level public files do not set cookies or redirect',
        body: async () => {
            await withPanelUiDefault('v1', async () => {
                for (const query of ['?ui=foo', '?ui=', '?ui=V2', '?ui=v3', '?ui=v2&ui=v1', '?ui=v1&ui=foo']) {
                    const response = await dualApp.request(`https://miniapp.test/c/1${query}`);
                    expect(response.headers.get('Set-Cookie') === null, `${query}: no Set-Cookie`);
                    expect(response.headers.get('Location') === null, `${query}: no Location`);
                    await expectSpaHtml(response, 'v1', V1_INDEX_HTML, `invalid ${query}`);
                }
            });

            // Real top-level file from Vite public/ ignores ?ui=v2
            const favicon = await dualApp.request('https://miniapp.test/favicon.svg?ui=v2');
            expect(favicon.status === 200 && (await favicon.text()) === FAVICON_SVG, 'favicon served directly');
            expect(favicon.headers.get('Content-Type') === 'image/svg+xml', 'favicon MIME preserved');
            expect(favicon.headers.get('Set-Cookie') === null, 'favicon sets no cookie');
            expect(favicon.headers.get(PANEL_UI_HEADER) === null, 'favicon has no X-Panel-UI');
        },
    },
    {
        name: 'SPA HTML selection honors kob_ui cookie over PANEL_UI_DEFAULT and sets X-Panel-UI + Cache-Control + CSP',
        body: async () => {
            // Default unset -> v1
            await withPanelUiDefault(undefined, async () => {
                const res = await dualApp.request('https://miniapp.test/c/-1001/audit');
                await expectSpaHtml(res, 'v1', V1_INDEX_HTML, 'unset default, no cookie');

                const cookieV2 = await dualApp.request('https://miniapp.test/c/-1001/audit', {
                    headers: { Cookie: `${PANEL_UI_COOKIE}=v2` },
                });
                await expectSpaHtml(cookieV2, 'v2', V2_INDEX_HTML, 'unset default, kob_ui=v2');
            });

            // PANEL_UI_DEFAULT=v2 -> v2 by default, invalid cookie still falls through to default, kob_ui=v1 overrides
            await withPanelUiDefault('v2', async () => {
                const defaultV2 = await dualApp.request('https://miniapp.test/');
                await expectSpaHtml(defaultV2, 'v2', V2_INDEX_HTML, 'PANEL_UI_DEFAULT=v2, no cookie');

                const invalidCookie = await dualApp.request('https://miniapp.test/templates', {
                    headers: { Cookie: `${PANEL_UI_COOKIE}=invalid-variant` },
                });
                await expectSpaHtml(invalidCookie, 'v2', V2_INDEX_HTML, 'PANEL_UI_DEFAULT=v2, invalid cookie');

                const overrideV1 = await dualApp.request('https://miniapp.test/templates', {
                    headers: { Cookie: `session=abc; ${PANEL_UI_COOKIE}=v1; theme=dark` },
                });
                await expectSpaHtml(overrideV1, 'v1', V1_INDEX_HTML, 'PANEL_UI_DEFAULT=v2, kob_ui=v1 override');
            });

            // PANEL_UI_DEFAULT=v1 -> v1 by default, kob_ui=v2 overrides
            await withPanelUiDefault('v1', async () => {
                const defaultV1 = await dualApp.request('https://miniapp.test/global');
                await expectSpaHtml(defaultV1, 'v1', V1_INDEX_HTML, 'PANEL_UI_DEFAULT=v1, no cookie');

                const overrideV2 = await dualApp.request('https://miniapp.test/global', {
                    headers: { Cookie: `foo=bar; ${PANEL_UI_COOKIE}=v2` },
                });
                await expectSpaHtml(overrideV2, 'v2', V2_INDEX_HTML, 'PANEL_UI_DEFAULT=v1, kob_ui=v2 override');
            });

            // HEAD follows GET headers without body
            await withPanelUiDefault('v2', async () => {
                const head = await dualApp.request('https://miniapp.test/c/1', { method: 'HEAD' });
                expect(head.status === 200 && (await head.text()) === '', 'HEAD returns 200 with empty body');
                expect(head.headers.get(PANEL_UI_HEADER) === 'v2', 'HEAD carries X-Panel-UI: v2');
                expect(head.headers.get('Cache-Control') === 'no-cache', 'HEAD carries no-cache');
                expect(head.headers.get('Content-Security-Policy') === INDEX_CONTENT_SECURITY_POLICY, 'HEAD carries CSP');
            });

            // Internal dist/v2/ directory is never exposed as raw public files bypassing CSP/version selection
            await withPanelUiDefault('v1', async () => {
                const directV2Html = await dualApp.request('https://miniapp.test/v2/index.html', {
                    headers: { Cookie: `${PANEL_UI_COOKIE}=v1` },
                });
                await expectSpaHtml(directV2Html, 'v1', V1_INDEX_HTML, '/v2/index.html respects kob_ui=v1 and CSP');

                const directV2Asset = await dualApp.request('https://miniapp.test/v2/assets-v2/app-v2.js');
                await expectSpaHtml(directV2Asset, 'v1', V1_INDEX_HTML, '/v2/assets-v2/* is not served raw via *');
            });
        },
    },
    {
        name: 'graceful fallback to v1 when v2/index.html is missing, and 503 when dist/index.html is missing',
        body: async () => {
            await withPanelUiDefault('v2', async () => {
                const fallbackFromDefault = await v1OnlyApp.request('https://miniapp.test/c/1');
                await expectSpaHtml(fallbackFromDefault, 'v1', V1_INDEX_HTML, 'missing v2/index.html with PANEL_UI_DEFAULT=v2');

                const fallbackFromCookie = await v1OnlyApp.request('https://miniapp.test/c/1', {
                    headers: { Cookie: `${PANEL_UI_COOKIE}=v2` },
                });
                await expectSpaHtml(fallbackFromCookie, 'v1', V1_INDEX_HTML, 'missing v2/index.html with kob_ui=v2');

                const missingV2Asset = await v1OnlyApp.request('https://miniapp.test/assets-v2/app-v2.js');
                expect(missingV2Asset.status === 404, 'missing v2 asset returns 404 even in v1-only build');
            });

            // Unbuilt staticRoot returns 503 for SPA, ?ui=v2, /assets/*, and /assets-v2/*
            for (const path of ['/', '/?ui=v2', '/assets/app-v1.js', '/assets-v2/app-v2.js']) {
                const unbuilt = await unbuiltApp.request(`https://miniapp.test${path}`);
                expect(unbuilt.status === 503, `unbuilt ${path} returns 503 (got ${unbuilt.status})`);
                expect(unbuilt.headers.get('Cache-Control') === 'no-store', `unbuilt ${path} is no-store`);
                expect(unbuilt.headers.get('Set-Cookie') === null, `unbuilt ${path} sets no cookie`);
                expect((await unbuilt.text()).includes('面板前端未构建'), `unbuilt ${path} shows notice`);
            }
        },
    },
    {
        name: 'full panel app keeps /api/* and /robots.txt ahead of ?ui= switching while serving v2 SPA',
        body: async () => {
            const health = await fullPanelApp.request('https://miniapp.test/api/health?ui=v2');
            expect(health.status === 200, '/api/health?ui=v2 is not redirected');
            expect(health.headers.get('Set-Cookie') === null, '/api/health?ui=v2 sets no cookie');

            const robots = await fullPanelApp.request('https://miniapp.test/robots.txt?ui=v2');
            expect(robots.status === 200, '/robots.txt?ui=v2 is not redirected');
            expect(robots.headers.get('Set-Cookie') === null, '/robots.txt?ui=v2 sets no cookie');
            expect((await robots.text()).includes('User-agent: *'), '/robots.txt body intact');

            await withPanelUiDefault('v2', async () => {
                const page = await fullPanelApp.request('https://miniapp.test/c/-1001');
                await expectSpaHtml(page, 'v2', V2_INDEX_HTML, 'full panel app serves v2 SPA');
                expect(page.headers.get('X-Content-Type-Options') === 'nosniff', 'securityHeaders still applied');
                expect(page.headers.get('X-Frame-Options') === null, 'still embeddable in Telegram Web iframe');
            });

            const switched = await fullPanelApp.request('https://miniapp.test/c/-1001?ui=v2&tab=general');
            expect(switched.status === 302, 'full panel app redirects ?ui=v2');
            expect(switched.headers.get('Location') === '/c/-1001?tab=general', 'full panel app strips ui param');
            expect(
                switched.headers.get('Set-Cookie') ===
                    `${PANEL_UI_COOKIE}=v2; Path=/; Max-Age=2592000; Secure; SameSite=None; Partitioned`,
                'full panel app sets CHIPS cookie'
            );
            expect(switched.headers.get('X-Content-Type-Options') === 'nosniff', 'securityHeaders on redirect');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) results.push(await runCase(testCase.name, testCase.body));
reportResults(results);
