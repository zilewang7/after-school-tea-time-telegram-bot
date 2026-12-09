/**
 * Headers every response carries. No X-Frame-Options and no frame-ancestors:
 * Telegram Web embeds the panel in an iframe. The CSP itself is only set on
 * index.html (static.ts).
 */
import type { MiddlewareHandler } from 'hono';
import { PANEL_CONTRACT_VERSION, PANEL_CONTRACT_VERSION_HEADER } from '../../shared/contracts/core/version.js';
import type { PanelEnv } from '../context.js';

export const securityHeaders: MiddlewareHandler<PanelEnv> = async (context, next) => {
    await next();
    context.header('X-Content-Type-Options', 'nosniff');
    context.header('Referrer-Policy', 'no-referrer');
    if (context.req.path === '/api' || context.req.path.startsWith('/api/')) {
        const contentType = context.res.headers.get('Content-Type') ?? '';
        // Preserve SSE `Cache-Control: no-cache, no-transform` so reverse proxies do not buffer streams
        if (!contentType.toLowerCase().includes('text/event-stream')) {
            context.header('Cache-Control', 'no-store');
        }
        context.header(PANEL_CONTRACT_VERSION_HEADER, String(PANEL_CONTRACT_VERSION));
    }
};
