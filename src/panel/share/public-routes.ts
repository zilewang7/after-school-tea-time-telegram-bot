/**
 * The public share routes (design §5.6): `/s/<token>` and the resources its
 * page needs. No initData, no cookies — the token is the permission. Every
 * response is `noindex`, and a token that is unknown, revoked or malformed
 * gets the same 404 page (never a hint about which).
 *
 * `SHARE_ENABLED=0` turns the whole set off (404), leaving the rest of the
 * panel untouched (design §7.4).
 */
import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { createChatAccessResolver, MembershipUnavailableError } from '../access/chat-access.js';
import type { MembershipChecker } from '../access/membership.js';
import { WEB_SESSION_COOKIE, type WebSessionStore } from '../auth/web-session.js';
import { panelUserOfWebSession } from '../auth/web-user.js';
import type { PanelEnv } from '../context.js';
import { ensurePreviewImage, loadPublicShare, recordSharePageView, type PublicShare } from './share-link-service.js';
import { loadShareMedia } from './share-media.js';
import { serveMedia } from '../media/media-content.js';
import { renderShareNotFoundPage, renderSharePage } from './share-page.js';
import { findShareRowByToken } from './share-store.js';
import { widgetsOfContent } from './share-content.js';
import { baseUrlOfRequest, miniAppShareLink } from './share-urls.js';
import { widgetDocumentOf } from './signed-widget.js';
import type { WidgetTheme } from '../../widget-image/index.js';

const SHARE_PAGE_CSP_DIRECTIVES = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self'",
    "frame-src 'self'",
    "script-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
] as const;

/**
 * The share page allows our own inline style/script and same-origin iframes only.
 * `frame-ancestors` is intentionally omitted so Telegram Web / desktop Mini App
 * WebView iframes can load `/s/:token` directly without being blocked.
 */
export const SHARE_PAGE_CSP = SHARE_PAGE_CSP_DIRECTIVES.join('; ');

const NOINDEX = 'noindex, nofollow';

/** Requests per IP per window (design §5.6); the public share API reuses it */
export const PUBLIC_RATE_LIMIT = { limit: 120, windowMs: 60_000 } as const;
/** Above this many tracked addresses, finished windows are swept */
const SWEEP_THRESHOLD = 1000;

export interface PublicRateLimiterOptions {
    limit: number;
    windowMs: number;
    now: () => number;
}

/** A fixed-window per-key limiter; in memory, reset by a restart */
export const createPublicRateLimiter = (options: PublicRateLimiterOptions): ((key: string) => boolean) => {
    const windows = new Map<string, { startedAt: number; count: number }>();
    return (key) => {
        const now = options.now();
        if (windows.size > SWEEP_THRESHOLD) {
            for (const [trackedKey, window] of windows) {
                if (now - window.startedAt >= options.windowMs) windows.delete(trackedKey);
            }
        }
        const current = windows.get(key);
        const window =
            current !== undefined && now - current.startedAt < options.windowMs
                ? current
                : { startedAt: now, count: 0 };
        windows.set(key, window);
        window.count += 1;
        return window.count <= options.limit;
    };
};

/** The client address behind Traefik; 'unknown' when no proxy header is present */
export const clientIpOf = (context: Context<PanelEnv>): string => {
    const forwarded = context.req.header('x-forwarded-for');
    if (forwarded !== undefined && forwarded.trim() !== '') return forwarded.split(',')[0]?.trim() ?? 'unknown';
    const realIp = context.req.header('x-real-ip');
    return realIp !== undefined && realIp.trim() !== '' ? realIp.trim() : 'unknown';
};

const themeOf = (raw: string | undefined): WidgetTheme => (raw === 'dark' ? 'dark' : 'light');

const notFoundResponse = (context: Context<PanelEnv>): Response =>
    context.html(renderShareNotFoundPage(), 404, {
        'Cache-Control': 'no-store',
        'Content-Security-Policy': SHARE_PAGE_CSP,
        'X-Robots-Tag': NOINDEX,
    });

const disabledResponse = (context: Context<PanelEnv>): Response => context.text('Not Found', 404);

const rateLimitedResponse = (context: Context<PanelEnv>): Response =>
    context.text('Too Many Requests', 429, { 'Retry-After': '60' });

/** The JSON form of the same share, advertised as an alternate representation */
const jsonAlternateUrlOf = (baseUrl: string, token: string): string => `${baseUrl}/api/public/shares/${token}`;

const pageResponse = (body: string, alternateJsonUrl?: string): Response =>
    new Response(body, {
        status: 200,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': SHARE_PAGE_CSP,
            'X-Robots-Tag': NOINDEX,
            ...(alternateJsonUrl === undefined
                ? {}
                : { Link: `<${alternateJsonUrl}>; rel="alternate"; type="application/json"` }),
        },
    });

const pngResponse = (data: Buffer, cacheControl: string): Response =>
    new Response(new Uint8Array(data), {
        status: 200,
        headers: {
            'Content-Type': 'image/png',
            'Cache-Control': cacheControl,
            'X-Robots-Tag': NOINDEX,
        },
    });

/** A widget document may only be framed by our own pages (the share page, the panel) */
const WIDGET_DOCUMENT_CSP = [...SHARE_PAGE_CSP_DIRECTIVES, "frame-ancestors 'self'"].join('; ');

const widgetDocumentResponse = (document: string): Response =>
    new Response(document, {
        status: 200,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': WIDGET_DOCUMENT_CSP,
            'X-Robots-Tag': NOINDEX,
        },
    });

/** Telegram's link-preview crawler; every other client is a reader's browser */
const TELEGRAM_CRAWLER_PATTERN = /TelegramBot/i;
const isTelegramCrawler = (userAgent: string): boolean => TELEGRAM_CRAWLER_PATTERN.test(userAgent);

const MESSAGE_ID_PATTERN = /^\d{1,15}$/;
const INDEX_PATTERN = /^\d{1,3}$/;

const parseMessageId = (raw: string): number | null => {
    if (!MESSAGE_ID_PATTERN.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
};

export interface SharePublicRouteOptions {
    /** SHARE_ENABLED is not 0 */
    enabled: boolean;
    now?: () => number;
    rateLimit?: { limit: number; windowMs: number };
    /** Browser sessions; when paired with `checker`, group members with `kob_web` redirect to the live panel view */
    webSessions?: WebSessionStore | null;
    /** Membership checker paired with `webSessions` */
    checker?: MembershipChecker;
}

const memberPanelRedirectResponse = (location: string): Response =>
    new Response(null, {
        status: 302,
        headers: {
            Location: location,
            'Cache-Control': 'no-store',
            Vary: 'Cookie',
            'X-Robots-Tag': NOINDEX,
        },
    });

/**
 * When a browser reader holds a valid `kob_web` session and can open the
 * share's chat (`member` or `observer`), send them to the live internal panel
 * page instead of the static snapshot. `?snapshot=1` opts out so a member can
 * still inspect the frozen snapshot; Telegram 429 falls back silently to SSR.
 */
const resolveMemberPanelRedirect = async (
    context: Context<PanelEnv>,
    share: PublicShare,
    webSessions: WebSessionStore | null | undefined,
    checker: MembershipChecker | undefined
): Promise<string | null> => {
    if (context.req.query('snapshot') === '1') return null;
    if (webSessions === null || webSessions === undefined || checker === undefined) return null;
    const sessionToken = getCookie(context, WEB_SESSION_COOKIE);
    if (sessionToken === undefined || sessionToken === '') return null;
    const session = await webSessions.resolve(sessionToken);
    if (session === null) return null;
    const user = await panelUserOfWebSession(session.userId);
    const resolver = createChatAccessResolver(user, checker);
    let access: 'member' | 'observer' | 'none';
    try {
        access = await resolver.resolve(share.row.chatId);
    } catch (error) {
        if (error instanceof MembershipUnavailableError) return null;
        throw error;
    }
    if (access !== 'member' && access !== 'observer') return null;
    if (share.content.kind === 'reply') {
        const focus = share.content.widget === null ? '' : '?focus=widget';
        return `/c/${share.row.chatId}/replies/${share.content.firstMessageId}${focus}`;
    }
    return `/c/${share.row.chatId}/conv/${share.content.rootId}`;
};

export const registerSharePublicRoutes = (app: Hono<PanelEnv>, options: SharePublicRouteOptions): void => {
    const now = options.now ?? Date.now;
    const allow = createPublicRateLimiter({ ...(options.rateLimit ?? PUBLIC_RATE_LIMIT), now });

    /** null when the request may proceed; the response to send otherwise */
    const blockedBy = (context: Context<PanelEnv>): Response | null => {
        if (!options.enabled) return disabledResponse(context);
        if (!allow(clientIpOf(context))) return rateLimitedResponse(context);
        return null;
    };

    // GET /s/<token>: the SSR page (design §5.7)
    app.get('/s/:token', async (context) => {
        const blocked = blockedBy(context);
        if (blocked !== null) return blocked;
        const share = await loadPublicShare(context.req.param('token'));
        if (share === null) return notFoundResponse(context);
        const redirectLocation = await resolveMemberPanelRedirect(context, share, options.webSessions, options.checker);
        if (redirectLocation !== null) return memberPanelRedirectResponse(redirectLocation);
        recordSharePageView(share.row.token);
        const baseUrl = baseUrlOfRequest(context.req.url);
        // The footer button opens the share itself in the Mini App; /api/me
        // sends a member straight to the reply/chat page and everyone else
        // lands back here with `?from=miniapp` (which hides the button).
        const miniAppLink = miniAppShareLink(share.row.token);
        // Only a stored widget render is an og:image; text shares preview as text
        const preview =
            share.row.previewImageBase64 === null
                ? null
                : { width: share.row.previewWidth, height: share.row.previewHeight };
        return pageResponse(
            renderSharePage({
                token: share.row.token,
                baseUrl,
                content: share.content,
                preview,
                miniAppLink,
                hideMiniAppButton: context.req.query('from') === 'miniapp',
            }),
            jsonAlternateUrlOf(baseUrl, share.row.token)
        );
    });

    // GET /s/<token>/preview: what the group fallback's link preview points at
    // (design §18). Telegram's crawler is answered with the widget render, so the
    // message preview is only the picture; a browser gets the page itself with
    // the card revealed, because tapping that preview is a reader's way in. A UA
    // that is not the crawler falls back to the page, which still works.
    app.get('/s/:token/preview', async (context) => {
        const blocked = blockedBy(context);
        if (blocked !== null) return blocked;
        const share = await loadPublicShare(context.req.param('token'));
        if (share === null) return notFoundResponse(context);
        if (isTelegramCrawler(context.req.header('user-agent') ?? '')) {
            if (share.row.previewImageBase64 === null) return context.text('Not Found', 404);
            return pngResponse(Buffer.from(share.row.previewImageBase64, 'base64'), 'no-store');
        }
        const redirectLocation = await resolveMemberPanelRedirect(context, share, options.webSessions, options.checker);
        if (redirectLocation !== null) return memberPanelRedirectResponse(redirectLocation);
        const baseUrl = baseUrlOfRequest(context.req.url);
        const preview =
            share.row.previewImageBase64 === null
                ? null
                : { width: share.row.previewWidth, height: share.row.previewHeight };
        return pageResponse(
            renderSharePage({
                token: share.row.token,
                baseUrl,
                content: share.content,
                preview,
                miniAppLink: miniAppShareLink(share.row.token),
                hideMiniAppButton: context.req.query('from') === 'miniapp',
                mode: 'preview',
            })
        );
    });

    // GET /s/<token>/og.png: the stored widget render; 404 when there is none.
    // A missing image is drawn on the first fetch, so a link created while the
    // renderer was down (and a row created before the image meant "the widget
    // itself") still previews once the crawler asks for it.
    app.get('/s/:token/og.png', async (context) => {
        const blocked = blockedBy(context);
        if (blocked !== null) return blocked;
        const token = context.req.param('token');
        const row = await findShareRowByToken(token);
        if (row === null || row.revokedAt !== null) return context.text('Not Found', 404);
        if (row.previewImageBase64 === null) {
            const rendered = await ensurePreviewImage(token);
            if (!rendered) return context.text('Not Found', 404);
        }
        const fresh = row.previewImageBase64 === null ? await findShareRowByToken(token) : row;
        if (fresh === null || fresh.previewImageBase64 === null) return context.text('Not Found', 404);
        return pngResponse(Buffer.from(fresh.previewImageBase64, 'base64'), 'public, max-age=300');
    });

    // GET /s/<token>/widget/<index>: the document a share page's iframe loads
    app.get('/s/:token/widget/:index', async (context) => {
        const blocked = blockedBy(context);
        if (blocked !== null) return blocked;
        const rawIndex = context.req.param('index');
        if (!INDEX_PATTERN.test(rawIndex)) return context.text('Not Found', 404);
        const index = Number(rawIndex);
        const share = await loadPublicShare(context.req.param('token'));
        if (share === null) return context.text('Not Found', 404);
        const widget = widgetsOfContent(share.content)[index];
        if (widget === undefined) return context.text('Not Found', 404);
        return widgetDocumentResponse(widgetDocumentOf(widget.html, themeOf(context.req.query('theme'))));
    });

    // GET /s/<token>/media/<messageId>/<slot>: one attachment of the shared content.
    // `?i=` is the 0-based picture position: a v5 reply may carry several pictures
    // (and the `preview` slot already numbered a message's captured link previews).
    app.get('/s/:token/media/:messageId/:slot', async (context) => {
        const blocked = blockedBy(context);
        if (blocked !== null) return blocked;
        const messageId = parseMessageId(context.req.param('messageId'));
        if (messageId === null) return context.text('Not Found', 404);
        const row = await findShareRowByToken(context.req.param('token'));
        if (row === null || row.revokedAt !== null) return context.text('Not Found', 404);
        const rawIndex = context.req.query('i');
        const mediaIndex = rawIndex === undefined ? 0 : Number(rawIndex);
        if (!Number.isSafeInteger(mediaIndex) || mediaIndex < 0) return context.text('Not Found', 404);
        const media = await loadShareMedia(row, messageId, context.req.param('slot'), mediaIndex);
        if (media === null) return context.text('Not Found', 404);
        return serveMedia(context, media);
    });
};
