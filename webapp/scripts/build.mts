/**
 * Production build of the panel frontend into webapp/dist (or WEBAPP_OUT_DIR).
 * The bot serves dist/index.html for history routes and dist/assets/* as immutable files.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import { createBaseConfig, webappRoot } from './vite-config.mts';

/**
 * Output directory, relative to webapp/. The deploy script builds into a
 * staging directory and swaps it in once the server build succeeded too.
 */
const outDir = process.env.WEBAPP_OUT_DIR || 'dist';

/**
 * The browsers Vite 7 built for by default. Vite 8 moved its default up to
 * Safari 16.4. The panel runs in the web view of whatever phone opens it, so
 * the older baseline stays until someone decides to drop those devices.
 */
const BROWSER_TARGETS = ['chrome107', 'edge107', 'firefox104', 'safari16'];

/** A script tag without `src`: the page's Content-Security-Policy (src/panel/static.ts) blocks it */
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>/i;

await build({
    ...createBaseConfig(),
    mode: 'production',
    build: {
        outDir,
        assetsDir: 'assets',
        emptyOutDir: true,
        sourcemap: false,
        reportCompressedSize: true,
        target: BROWSER_TARGETS,
        rolldownOptions: {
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
                            test: /[\\/]webapp[\\/]src[\\/](pages[\\/]tools|tools)[\\/]/,
                            priority: 20,
                        },
                    ],
                },
            },
        },
    },
});

// A bundler or plugin that starts to inline a loader would leave a page that
// opens blank in production; fail the build here, where the start script and
// `pnpm verify` both notice.
const builtPage = readFileSync(resolve(webappRoot, outDir, 'index.html'), 'utf8');
if (INLINE_SCRIPT.test(builtPage)) {
    throw new Error('the built index.html contains an inline script, which the Content-Security-Policy of the panel blocks');
}
if (/vendor-tgmd/.test(builtPage)) {
    throw new Error('the built index.html must not preload vendor-tgmd on initial entry');
}
