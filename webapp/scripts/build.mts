/**
 * Production build of the panel frontend into webapp/dist (or WEBAPP_OUT_DIR):
 * dist/index.html + dist/assets/*, with domain code-splitting and hard
 * build-time assertions (CSP, lazy chunks off the entry, no stray chunks,
 * entry gzip budget).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
const ASSETS_DIR = 'assets';

/** A script tag without `src`: the page's Content-Security-Policy (src/panel/static.ts) blocks it */
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>/i;

const FEATURE_DOMAIN_PATTERN = /[\\/]webapp[\\/]src[\\/]features[\\/]([a-z0-9-]+)[\\/]/;
const ALLOWED_CHUNK_PATTERN = /^(index|rolldown-runtime|vendor-[a-z-]+|app-core|rich-content|feature-[a-z-]+)-.+\.js$/;
const FORBIDDEN_ENTRY_CHUNK = /\b(vendor-tgmd|vendor-virtual|rich-content|feature-[a-z0-9-]+)-/i;
/** CI hard cap of the initial entry (scripts, modulepreloads, stylesheets), gzip */
const ENTRY_GZIP_BUDGET_BYTES = 165 * 1024;

const extractLocalEntryAssets = (html: string): string[] => {
    const assets = new Set<string>();
    const tagRe = /<(?:script|link)\b[^>]*\b(?:src|href)=["']([^"']+)["'][^>]*>/gi;
    for (const match of html.matchAll(tagRe)) {
        const ref = match[1];
        if (ref === undefined || !ref.startsWith(`/${ASSETS_DIR}/`)) continue;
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

const verifyOutput = (root: string): void => {
    assertTargetBaseline();
    const builtPage = readFileSync(resolve(root, 'index.html'), 'utf8');

    // Assertion 1: CSP — zero inline <script>
    if (INLINE_SCRIPT.test(builtPage)) {
        throw new Error('the built index.html contains an inline script, which the Content-Security-Policy of the panel blocks');
    }

    // Assertion 2: heavy/lazy chunks never referenced or preloaded in index.html
    const forbiddenEntryHit = FORBIDDEN_ENTRY_CHUNK.exec(builtPage);
    if (forbiddenEntryHit !== null) {
        throw new Error(`the built index.html must not preload lazy chunk "${forbiddenEntryHit[1]}" on initial entry`);
    }

    // Assertion 3: zero stray chunks in assets/*.js
    const jsFiles = readdirSync(resolve(root, ASSETS_DIR))
        .filter((name) => name.endsWith('.js'))
        .sort();
    const strayChunks = jsFiles.filter((name) => !ALLOWED_CHUNK_PATTERN.test(name));
    if (strayChunks.length > 0) {
        throw new Error(`build emitted stray JS chunk(s) outside allowed groups: ${strayChunks.join(', ')}`);
    }

    // Assertion 4: initial entry gzip total within the budget
    const entryAssets = extractLocalEntryAssets(builtPage);
    if (entryAssets.length === 0) {
        throw new Error(`index.html does not reference any /${ASSETS_DIR}/ entry assets`);
    }

    let totalRawBytes = 0;
    let totalGzipBytes = 0;
    const rows: string[] = [];
    for (const relPath of entryAssets) {
        const content = readFileSync(resolve(root, relPath));
        const rawBytes = content.length;
        const gzipBytes = gzipSync(content).length;
        totalRawBytes += rawBytes;
        totalGzipBytes += gzipBytes;
        rows.push(`  ${relPath.padEnd(46)} ${(rawBytes / 1024).toFixed(1).padStart(7)} KB raw | ${(gzipBytes / 1024).toFixed(2).padStart(7)} KB gzip`);
    }

    console.log(
        `\n[webapp] entry bundle audit (${entryAssets.length} files, total ${(totalRawBytes / 1024).toFixed(1)} KB raw / ${(totalGzipBytes / 1024).toFixed(2)} KB gzip, limit ${(ENTRY_GZIP_BUDGET_BYTES / 1024).toFixed(0)} KB gzip):`
    );
    for (const row of rows) console.log(row);

    if (totalGzipBytes > ENTRY_GZIP_BUDGET_BYTES) {
        throw new Error(
            `initial entry gzip size ${(totalGzipBytes / 1024).toFixed(2)} KB exceeds ${(ENTRY_GZIP_BUDGET_BYTES / 1024).toFixed(0)} KB budget`
        );
    }
};

const baseConfig = createBaseConfig();
await build({
    ...baseConfig,
    mode: 'production',
    build: {
        ...baseConfig.build,
        outDir: resolvedOutDir,
        assetsDir: ASSETS_DIR,
        emptyOutDir: true,
        sourcemap: false,
        reportCompressedSize: true,
        target: [...BROWSER_TARGETS],
        rolldownOptions: {
            input: { index: resolve(webappRoot, 'index.html') },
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
                        // Telegram-style rich text (pulls in vendor-tgmd): only ever imported lazily
                        {
                            name: 'rich-content',
                            test: /[\\/]webapp[\\/]src[\\/]ui[\\/]rich[\\/]/,
                            priority: 30,
                        },
                        // Explicitly bind shared webapp/tools-core into feature-tools so vendor-tgmd never leaks into entry
                        {
                            name: 'feature-tools',
                            test: /[\\/]webapp[\\/](?:tools-core|src[\\/]features[\\/]tools)[\\/]/,
                            priority: 28,
                        },
                        {
                            name: 'app-core',
                            test: /[\\/]src[\\/]shared[\\/]contracts[\\/]|[\\/]webapp[\\/]src[\\/](contracts|shared|host|api|realtime|query|ui[\\/](?!rich[\\/]))[\\/]/,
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
verifyOutput(resolvedOutDir);
