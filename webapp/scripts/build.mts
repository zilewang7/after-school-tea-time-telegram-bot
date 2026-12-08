/**
 * Production dual-pass build of the panel frontend into webapp/dist (or WEBAPP_OUT_DIR).
 *
 * Pass 1 (v1): emits dist/index.html + dist/assets/* (frozen legacy surface).
 * Pass 2 (v2): emits dist/v2/index.html + dist/v2/assets-v2/* with automated
 * domain code-splitting and 5 hard build-time assertions.
 */
import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { BROWSER_TARGETS, createBaseConfig, webappRoot } from './vite-config.mts';

/**
 * Output directory, relative to webapp/ (or absolute when passed by tests).
 * The deploy script builds into a staging directory and swaps it in once the
 * server build succeeds too.
 */
const outDir = process.env.WEBAPP_OUT_DIR || 'dist';
const resolvedOutDir = resolve(webappRoot, outDir);
const resolvedV2OutDir = join(resolvedOutDir, 'v2');

/** A script tag without `src`: the page's Content-Security-Policy (src/panel/static.ts) blocks it */
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>/i;

const FEATURE_DOMAIN_PATTERN = /[\\/]webapp[\\/]src(?:-v2)?[\\/]features[\\/]([a-z0-9-]+)[\\/]/;
const ALLOWED_V2_CHUNK_PATTERN = /^(index|rolldown-runtime|vendor-[a-z-]+|app-core|rich-content|feature-[a-z-]+)-.+\.js$/;
const FORBIDDEN_V2_ENTRY_CHUNK = /\b(vendor-tgmd|vendor-virtual|rich-content|feature-[a-z0-9-]+)-/i;
const V2_ENTRY_GZIP_BUDGET_BYTES = 165 * 1024;

const extractLocalEntryAssets = (html: string, assetsPrefix: string): string[] => {
    const assets = new Set<string>();
    const tagRe = /<(?:script|link)\b[^>]*\b(?:src|href)=["']([^"']+)["'][^>]*>/gi;
    for (const match of html.matchAll(tagRe)) {
        const ref = match[1];
        if (ref === undefined || !ref.startsWith(`/${assetsPrefix}/`)) continue;
        // Include module scripts, modulepreload hints, and stylesheets referenced in HTML
        const tag = match[0].toLowerCase();
        const isScript = tag.startsWith('<script');
        const isStylesheet = /\brel=["']stylesheet["']/.test(tag);
        const isModulePreload = /\brel=["']modulepreload["']/.test(tag);
        if (isScript || isStylesheet || isModulePreload) {
            assets.add(ref.slice(1));
        }
    }
    return [...assets].sort();
};

const assertTargetBaseline = (): void => {
    const targets: readonly string[] = BROWSER_TARGETS;
    if (!targets.includes('safari16') || !targets.includes('chrome107')) {
        throw new Error(`BROWSER_TARGETS must keep safari16 and chrome107 (got: ${targets.join(', ')})`);
    }
};

const verifyV1Output = (v1Root: string): void => {
    const builtPage = readFileSync(resolve(v1Root, 'index.html'), 'utf8');
    if (INLINE_SCRIPT.test(builtPage)) {
        throw new Error('the built index.html contains an inline script, which the Content-Security-Policy of the panel blocks');
    }
    if (/vendor-tgmd/.test(builtPage)) {
        throw new Error('the built index.html must not preload vendor-tgmd on initial entry');
    }
};

const verifyV2Output = (v2Root: string): void => {
    assertTargetBaseline();

    const builtV2HtmlPath = resolve(v2Root, 'index.v2.html');
    const finalV2HtmlPath = resolve(v2Root, 'index.html');
    if (existsSync(builtV2HtmlPath)) {
        renameSync(builtV2HtmlPath, finalV2HtmlPath);
    }
    if (!existsSync(finalV2HtmlPath)) {
        throw new Error(`v2 build did not produce ${finalV2HtmlPath}`);
    }

    const builtV2Page = readFileSync(finalV2HtmlPath, 'utf8');

    // Assertion 1: CSP — zero inline <script>
    if (INLINE_SCRIPT.test(builtV2Page)) {
        throw new Error('the built v2/index.html contains an inline script, which the Content-Security-Policy of the panel blocks');
    }

    // Assertion 2: heavy/lazy chunks never referenced or preloaded in v2/index.html
    const forbiddenEntryHit = FORBIDDEN_V2_ENTRY_CHUNK.exec(builtV2Page);
    if (forbiddenEntryHit !== null) {
        throw new Error(`the built v2/index.html must not preload lazy chunk "${forbiddenEntryHit[1]}" on initial entry`);
    }

    // Assertion 3: zero stray chunks in v2/assets-v2/*.js
    const assetsDir = resolve(v2Root, 'assets-v2');
    const jsFiles = readdirSync(assetsDir).filter((name) => name.endsWith('.js')).sort();
    const strayChunks = jsFiles.filter((name) => !ALLOWED_V2_CHUNK_PATTERN.test(name));
    if (strayChunks.length > 0) {
        throw new Error(`v2 build emitted stray JS chunk(s) outside allowed groups: ${strayChunks.join(', ')}`);
    }

    // Assertion 4: initial entry gzip total <= 165 KB
    const entryAssets = extractLocalEntryAssets(builtV2Page, 'assets-v2');
    if (entryAssets.length === 0) {
        throw new Error('v2/index.html does not reference any /assets-v2/ entry assets');
    }

    let totalRawBytes = 0;
    let totalGzipBytes = 0;
    const rows: string[] = [];
    for (const relPath of entryAssets) {
        const content = readFileSync(resolve(v2Root, relPath));
        const rawBytes = content.length;
        const gzipBytes = gzipSync(content).length;
        totalRawBytes += rawBytes;
        totalGzipBytes += gzipBytes;
        rows.push(`  ${relPath.padEnd(46)} ${(rawBytes / 1024).toFixed(1).padStart(7)} KB raw | ${(gzipBytes / 1024).toFixed(2).padStart(7)} KB gzip`);
    }

    console.log(
        `\n[webapp v2] entry bundle audit (${entryAssets.length} files, total ${(totalRawBytes / 1024).toFixed(1)} KB raw / ${(totalGzipBytes / 1024).toFixed(2)} KB gzip, limit ${(V2_ENTRY_GZIP_BUDGET_BYTES / 1024).toFixed(0)} KB gzip):`
    );
    for (const row of rows) console.log(row);

    if (totalGzipBytes > V2_ENTRY_GZIP_BUDGET_BYTES) {
        throw new Error(
            `v2 initial entry gzip size ${(totalGzipBytes / 1024).toFixed(2)} KB exceeds ${(V2_ENTRY_GZIP_BUDGET_BYTES / 1024).toFixed(0)} KB budget`
        );
    }
};

// --- Pass 1: build v1 into <outDir> (dist/index.html + dist/assets/*) ---
const v1Base = createBaseConfig({ variant: 'v1' });
await build({
    ...v1Base,
    mode: 'production',
    build: {
        ...v1Base.build,
        outDir: resolvedOutDir,
        assetsDir: 'assets',
        emptyOutDir: true,
        sourcemap: false,
        reportCompressedSize: true,
        target: [...BROWSER_TARGETS],
        rolldownOptions: {
            input: resolve(webappRoot, 'index.html'),
            output: {
                codeSplitting: {
                    includeDependenciesRecursively: false,
                    groups: [
                        // 1. Long-lived React/Router/ts-pattern vendor cache
                        {
                            name: 'vendor-react',
                            test: /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|ts-pattern|cookie|set-cookie-parser)[\\/]/,
                            priority: 40,
                        },
                        // 2. Heavy markdown/entity parser (~125 KB): strictly lazy, never preloaded on entry
                        {
                            name: 'vendor-tgmd',
                            test: /[\\/]node_modules[\\/]/,
                            priority: 35,
                        },
                        // 3. Shared rich-answer & media: lazy, used only by conversations & reply-detail
                        {
                            name: 'rich-content',
                            test: /[\\/]webapp[\\/]src[\\/](rich[\\/]|components[\\/]media-attachment-view|hooks[\\/]use-widget-height)/,
                            priority: 30,
                        },
                        // 4. Shared runtime, hooks, components, contracts & tiny cross-domain helpers
                        {
                            name: 'app-shared',
                            test: /[\\/]src[\\/]shared[\\/]contracts[\\/]|[\\/]webapp[\\/]src[\\/](api|context|routing|issues)[\\/]|[\\/]webapp[\\/]src[\\/]hooks[\\/](?!use-navigation-back-button)|[\\/]webapp[\\/]src[\\/]components[\\/](?!app-shell)|[\\/]webapp[\\/]src[\\/](addendum|clipboard|download|format|format-metrics|gemini-priority|model-draft|prompt-templates|snapshot-store|storage|telegram|telegram-features|thinking-effort|tool-groups)\.[jt]sx?$|[\\/]webapp[\\/]src[\\/]pages[\\/]conversations[\\/]conversation-list[\\/]generating-store\.[jt]s$/,
                            priority: 25,
                        },
                        // 5. Lazy domain page groups (exclude entry-bundled tab badges)
                        {
                            name: 'page-issues',
                            test: /[\\/]webapp[\\/]src[\\/]pages[\\/]issues[\\/](?!issue-tab-badges)/,
                            priority: 20,
                        },
                        {
                            name: 'page-conversations',
                            test: /[\\/]webapp[\\/]src[\\/](pages[\\/]conversations[\\/](?!chat-generating-badge)|share[\\/])/,
                            priority: 20,
                        },
                        {
                            name: 'page-observability',
                            test: /[\\/]webapp[\\/]src[\\/]pages[\\/](stats|status)[\\/]/,
                            priority: 20,
                        },
                        {
                            name: 'page-settings',
                            test: /[\\/]webapp[\\/]src[\\/]pages[\\/](home-settings|chat-tools|audit|model-catalog|prompt-templates|notepad|chat-tasks)[\\/]/,
                            priority: 20,
                        },
                        {
                            name: 'page-tools',
                            test: /[\\/]webapp[\\/](?:tools-core|src[\\/](?:pages[\\/]tools|tools))[\\/]/,
                            priority: 20,
                        },
                    ],
                },
            },
        },
    },
});
verifyV1Output(resolvedOutDir);

// --- Pass 2: build v2 into <outDir>/v2 (dist/v2/index.html + dist/v2/assets-v2/*) ---
const v2Base = createBaseConfig({ variant: 'v2' });
await build({
    ...v2Base,
    mode: 'production',
    build: {
        ...v2Base.build,
        outDir: resolvedV2OutDir,
        assetsDir: 'assets-v2',
        emptyOutDir: true,
        sourcemap: false,
        reportCompressedSize: true,
        target: [...BROWSER_TARGETS],
        rolldownOptions: {
            input: { index: resolve(webappRoot, 'index.v2.html') },
            output: {
                codeSplitting: {
                    includeDependenciesRecursively: false,
                    groups: [
                        {
                            name: 'vendor-react',
                            test: /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|ts-pattern|cookie|set-cookie-parser)[\\/]/,
                            priority: 50,
                        },
                        {
                            name: 'vendor-query',
                            test: /[\\/]node_modules[\\/]@tanstack[\\/](react-query|query-core)[\\/]/,
                            priority: 45,
                        },
                        {
                            name: 'vendor-virtual',
                            test: /[\\/]node_modules[\\/]@tanstack[\\/](react-virtual|virtual-core)[\\/]/,
                            priority: 45,
                        },
                        {
                            name: 'vendor-tgmd',
                            test: /[\\/]node_modules[\\/]telegram-md-entities[\\/]/,
                            priority: 40,
                        },
                        // Catch-all for any remaining third-party dependency so it is visible in build audit
                        {
                            name: 'vendor-misc',
                            test: /[\\/]node_modules[\\/]/,
                            priority: 35,
                        },
                        {
                            name: 'rich-content',
                            test: /[\\/]webapp[\\/]src(?:-v2)?[\\/]ui[\\/]rich[\\/]/,
                            priority: 30,
                        },
                        // Explicitly bind shared webapp/tools-core into feature-tools so vendor-tgmd never leaks into entry
                        {
                            name: 'feature-tools',
                            test: /[\\/]webapp[\\/](?:tools-core|src(?:-v2)?[\\/]features[\\/]tools)[\\/]/,
                            priority: 28,
                        },
                        {
                            name: 'app-core',
                            test: /[\\/]src[\\/]shared[\\/]contracts[\\/]|[\\/]webapp[\\/]src(?:-v2)?[\\/](contracts|shared|host|api|realtime|query|ui[\\/](?!rich[\\/]))[\\/]/,
                            priority: 25,
                        },
                        {
                            debugName: 'feature-domain',
                            name: (moduleId: string): string | null => {
                                const matched = FEATURE_DOMAIN_PATTERN.exec(moduleId);
                                return matched?.[1] === undefined ? null : `feature-${matched[1]}`;
                            },
                            priority: 20,
                        },
                    ],
                },
            },
        },
    },
});
verifyV2Output(resolvedV2OutDir);
