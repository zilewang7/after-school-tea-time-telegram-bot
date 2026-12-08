/**
 * Dev server for the panel frontend.
 *
 * Supports PANEL_UI_VARIANT=v1|v2 (default v2).
 * /api and the public share routes (/s/) are proxied to a running bot
 * (PANEL_API_ORIGIN, default http://127.0.0.1:8080).
 */
import { createServer, type Plugin } from 'vite';
import { createBaseConfig, parseUiVariant } from './vite-config.mts';

const apiOrigin = process.env.PANEL_API_ORIGIN || 'http://127.0.0.1:8080';
const port = Number(process.env.PANEL_DEV_PORT || 5173);
const variant = parseUiVariant(process.env.PANEL_UI_VARIANT, 'v2');

const isSpaHtmlRequest = (url: string | undefined, acceptHeader: string | undefined): boolean => {
    if (url === undefined || acceptHeader === undefined || !acceptHeader.includes('text/html')) return false;
    const pathname = url.split('?')[0] ?? '/';
    if (pathname === '/' || pathname === '/index.html') return true;
    if (
        pathname.startsWith('/@') ||
        pathname.startsWith('/api') ||
        pathname.startsWith('/s/') ||
        pathname.startsWith('/src/') ||
        pathname.startsWith('/src-v2/') ||
        pathname.startsWith('/tools-core/') ||
        pathname.startsWith('/node_modules/')
    ) {
        return false;
    }
    return !/\.[a-z0-9]+$/i.test(pathname);
};

const createV2EntryPlugin = (): Plugin => ({
    name: 'k-on-bot-v2-dev-entry',
    configureServer: (server) => {
        server.middlewares.use((request, _response, next) => {
            if (isSpaHtmlRequest(request.url, request.headers.accept)) {
                request.url = '/index.v2.html';
            }
            next();
        });
    },
});

const baseConfig = createBaseConfig({ variant });
const server = await createServer({
    ...baseConfig,
    plugins: [...(baseConfig.plugins ?? []), ...(variant === 'v2' ? [createV2EntryPlugin()] : [])],
    mode: 'development',
    server: {
        ...baseConfig.server,
        port,
        strictPort: true,
        proxy: {
            '/api': { target: apiOrigin, changeOrigin: true },
            // The share page's widget iframes and media come from the public /s/ routes
            // ('/s/' matches the public routes but not the SPA's own /share/:token page)
            '/s/': { target: apiOrigin, changeOrigin: true },
        },
    },
});

await server.listen();
server.printUrls();
console.log(`[webapp:${variant}] /api and /s/ -> ${apiOrigin}`);
