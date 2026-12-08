/**
 * Shared Vite settings for the panel frontend (supports v1 and v2 variants).
 *
 * There is deliberately no vite.config.ts: Vite expects a default export there,
 * so build.mts and dev.mts drive Vite through its programmatic API instead.
 */
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { InlineConfig } from 'vite';

export type UiVariant = 'v1' | 'v2';

export interface BaseConfigOptions {
    variant?: UiVariant;
}

/**
 * The browsers Vite 7 built for by default. Vite 8 moved its default up to
 * Safari 16.4. The panel runs in the web view of whatever phone opens it, so
 * the older baseline stays until someone decides to drop those devices.
 */
export const BROWSER_TARGETS = ['chrome107', 'edge107', 'firefox104', 'safari16'] as const;

export const webappRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

export const parseUiVariant = (raw: string | undefined, fallback: UiVariant = 'v2'): UiVariant => {
    const trimmed = raw?.trim();
    if (trimmed === 'v1' || trimmed === 'v2') return trimmed;
    return fallback;
};

export const createBaseConfig = (options: BaseConfigOptions = {}): InlineConfig => {
    const variant = options.variant ?? 'v1';
    const isV2 = variant === 'v2';

    return {
        root: webappRoot,
        // History routing: index.html is served for every non-asset path, so assets must be absolute
        base: '/',
        configFile: false,
        clearScreen: false,
        plugins: [react()],
        ...(isV2
            ? {
                  css: {
                      modules: {
                          localsConvention: 'camelCaseOnly',
                      },
                  },
              }
            : {}),
        build: {
            assetsDir: isV2 ? 'assets-v2' : 'assets',
            target: [...BROWSER_TARGETS],
        },
        server: {
            fs: {
                allow: [repoRoot],
            },
        },
    };
};
