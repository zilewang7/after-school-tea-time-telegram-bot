/**
 * The built front end (webapp/dist) on the same port as the API (design §4.5,
 * v2 dual-version rollout spec). Registered after every /api and SSR route:
 *  1. (app.ts) an unmatched /api/* is a JSON 404;
 *  2. /assets/* -> <staticRoot>/assets/* and /assets-v2/* -> <staticRoot>/v2/assets-v2/*
 *     serve hashed files, cached forever; a missing one is a plain 404 and never
 *     falls back to index.html (a stale page asking for a deleted chunk would
 *     get HTML and a MIME error);
 *  3. any other GET serves a real top-level public file when there is one (Vite's
 *     public/ copies, excluding the internal v2/ bundle directory), else handles
 *     ?ui=v1|v2 cookie switching via 302 redirect or serves the selected SPA
 *     index.html (v2 when dist/v2/index.html exists and selected via kob_ui
 *     cookie or PANEL_UI_DEFAULT, otherwise v1) — no-cache, with CSP and
 *     X-Panel-UI header — so history routes such as /c/123 survive reloads;
 *  4. POST / PUT / PATCH / DELETE / OPTIONS are 405.
 * Without a build (dist/index.html missing) every GET is a 503 page.
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { getPanelUiDefault, type PanelUiVersion } from '../config/runtime.js';
import type { PanelEnv } from './context.js';

/** Resolved against the compiled file, dist/panel/static.js (src/panel/static.ts under tsx) */
export const DEFAULT_STATIC_ROOT = fileURLToPath(new URL('../../webapp/dist', import.meta.url));

export const PANEL_UI_COOKIE = 'kob_ui';
export const PANEL_UI_HEADER = 'X-Panel-UI';

export const INDEX_CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' https://telegram.org",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
].join('; ');

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const NON_READ_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const INDEX_FILE = 'index.html';
const UI_COOKIE_MAX_AGE_SECONDS = 2_592_000;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
};

const NOT_BUILT_PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>面板前端未构建</title></head>
<body><p>面板前端未构建</p></body>
</html>
`;

const contentTypeOf = (filePath: string): string =>
    CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';

/** The file a URL path names inside root; null when it would escape root or is malformed */
const resolveInsideRoot = (root: string, urlPath: string): string | null => {
    let decodedPath: string;
    try {
        decodedPath = decodeURIComponent(urlPath);
    } catch {
        return null;
    }
    if (decodedPath.includes('\0')) return null;
    const resolvedPath = resolve(root, `.${decodedPath}`);
    return resolvedPath.startsWith(root + sep) ? resolvedPath : null;
};

const isRegularFile = async (filePath: string): Promise<boolean> => {
    try {
        return (await stat(filePath)).isFile();
    } catch {
        return false;
    }
};

const fileResponse = async (filePath: string, headers: Record<string, string>): Promise<Response> => {
    const content = await readFile(filePath);
    return new Response(new Uint8Array(content), {
        status: 200,
        headers: { 'Content-Type': contentTypeOf(filePath), ...headers },
    });
};

const notBuiltResponse = (context: Context<PanelEnv>): Response =>
    context.html(NOT_BUILT_PAGE, 503, { 'Cache-Control': 'no-store' });

const indexResponse = (filePath: string, variant: PanelUiVersion): Promise<Response> =>
    fileResponse(filePath, {
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': INDEX_CONTENT_SECURITY_POLICY,
        [PANEL_UI_HEADER]: variant,
    });

/** Strict whitelist parser for query params and cookies; rejects any value other than 'v1' | 'v2'. */
const parsePanelUiVariant = (value: string | undefined): PanelUiVersion | null =>
    value === 'v1' || value === 'v2' ? value : null;

const parseRequestedUiParam = (requestUrl: URL): PanelUiVersion | null => {
    const values = requestUrl.searchParams.getAll('ui');
    if (values.length !== 1) return null;
    return parsePanelUiVariant(values[0]);
};

const isHttpsRequest = (context: Context<PanelEnv>, requestUrl: URL): boolean => {
    const forwardedProto = context.req.header('x-forwarded-proto');
    const firstProto = forwardedProto?.split(',')[0]?.trim().toLowerCase();
    return firstProto === 'https' || requestUrl.protocol === 'https:';
};

/** CHIPS partitioned cookie over HTTPS (required inside Telegram Web iframes); Lax for local HTTP. */
const formatUiCookieHeader = (variant: PanelUiVersion, isHttps: boolean): string =>
    isHttps
        ? `${PANEL_UI_COOKIE}=${variant}; Path=/; Max-Age=${UI_COOKIE_MAX_AGE_SECONDS}; Secure; SameSite=None; Partitioned`
        : `${PANEL_UI_COOKIE}=${variant}; Path=/; Max-Age=${UI_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;

/** Strip `ui` while preserving path and other query params; collapse leading slashes against open redirects. */
const buildRedirectLocation = (requestUrl: URL): string => {
    const safePath = requestUrl.pathname.replace(/^\/+/, '/') || '/';
    const params = new URLSearchParams(requestUrl.search);
    params.delete('ui');
    const query = params.toString();
    return query.length > 0 ? `${safePath}?${query}` : safePath;
};

const serveImmutableAsset = async (
    context: Context<PanelEnv>,
    indexPath: string,
    baseRoot: string,
    allowedDir: string
): Promise<Response> => {
    if (!(await isRegularFile(indexPath))) return notBuiltResponse(context);
    const filePath = resolveInsideRoot(baseRoot, context.req.path);
    const isAsset = filePath !== null && filePath.startsWith(allowedDir + sep);
    if (!isAsset || !(await isRegularFile(filePath))) return context.text('Not Found', 404);
    return fileResponse(filePath, { 'Cache-Control': IMMUTABLE_CACHE });
};

const resolveSpaTarget = async (
    context: Context<PanelEnv>,
    indexPath: string,
    v2IndexPath: string
): Promise<{ filePath: string; variant: PanelUiVersion }> => {
    const cookieVariant = parsePanelUiVariant(getCookie(context, PANEL_UI_COOKIE));
    const preferredVariant = cookieVariant ?? getPanelUiDefault();
    if (preferredVariant === 'v2' && (await isRegularFile(v2IndexPath))) {
        return { filePath: v2IndexPath, variant: 'v2' };
    }
    return { filePath: indexPath, variant: 'v1' };
};

export const registerStaticRoutes = (app: Hono<PanelEnv>, staticRoot: string): void => {
    const root = resolve(staticRoot);
    const indexPath = resolve(root, INDEX_FILE);
    const assetsRoot = resolve(root, 'assets');
    const v2Root = resolve(root, 'v2');
    const v2IndexPath = resolve(v2Root, INDEX_FILE);
    const assetsV2Root = resolve(v2Root, 'assets-v2');

    app.get('/assets/*', (context) => serveImmutableAsset(context, indexPath, root, assetsRoot));

    app.get('/assets-v2/*', (context) => serveImmutableAsset(context, indexPath, v2Root, assetsV2Root));

    app.get('*', async (context) => {
        if (!(await isRegularFile(indexPath))) return notBuiltResponse(context);
        const filePath = resolveInsideRoot(root, context.req.path);
        const isPublicFile =
            filePath !== null &&
            filePath !== indexPath &&
            !filePath.startsWith(v2Root + sep) &&
            (await isRegularFile(filePath));
        if (isPublicFile) {
            return fileResponse(filePath, { 'Cache-Control': 'no-cache' });
        }

        const requestUrl = new URL(context.req.url);
        const requestedUi = parseRequestedUiParam(requestUrl);
        if (requestedUi !== null) {
            context.header('Set-Cookie', formatUiCookieHeader(requestedUi, isHttpsRequest(context, requestUrl)));
            context.header('Cache-Control', 'no-store');
            return context.redirect(buildRedirectLocation(requestUrl), 302);
        }

        const target = await resolveSpaTarget(context, indexPath, v2IndexPath);
        return indexResponse(target.filePath, target.variant);
    });

    // Method-bound rather than app.all, so the request log can tell it from middleware
    app.on(NON_READ_METHODS, '*', (context) => context.text('Method Not Allowed', 405, { Allow: 'GET, HEAD' }));
};
