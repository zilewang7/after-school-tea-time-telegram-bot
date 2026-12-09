/**
 * Shared Vite settings for the panel frontend.
 *
 * There is deliberately no vite.config.ts: Vite expects a default export there,
 * so build.mts and dev.mts drive Vite through its programmatic API instead.
 */
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { InlineConfig } from 'vite';

/**
 * The browsers Vite 7 built for by default. Vite 8 moved its default up to
 * Safari 16.4. The panel runs in the web view of whatever phone opens it, so
 * the older baseline stays until someone decides to drop those devices.
 */
export const BROWSER_TARGETS = ['chrome107', 'edge107', 'firefox104', 'safari16'] as const;

export const webappRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

export const createBaseConfig = (): InlineConfig => ({
    root: webappRoot,
    // History routing: index.html is served for every non-asset path, so assets must be absolute
    base: '/',
    configFile: false,
    clearScreen: false,
    plugins: [react()],
    css: {
        modules: {
            localsConvention: 'camelCaseOnly',
        },
    },
    build: {
        assetsDir: 'assets',
        target: [...BROWSER_TARGETS],
    },
    server: {
        fs: {
            allow: [repoRoot],
        },
    },
});
