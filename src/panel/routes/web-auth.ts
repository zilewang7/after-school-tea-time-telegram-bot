/**
 * Web login and multi-device session management routes (design §5 & v2 §3.10):
 * - `GET /api/public/web-config` (public)
 * - `POST /api/auth/code` (public: redeems one-time code, creates cookie session,
 *   and fires a non-blocking DM security notification pointing to `/account/sessions`)
 * - `POST /api/auth/logout` (authenticated: drops current cookie session)
 * - `GET /api/auth/sessions` (authenticated: lists caller's active web sessions)
 * - `DELETE /api/auth/sessions/others` (authenticated: revokes all other sessions)
 * - `DELETE /api/auth/sessions/:sessionId` (authenticated: revokes one session)
 */
import { InlineKeyboard, type Api } from 'grammy';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Context, Hono } from 'hono';
import { getBotUserName } from '../../config/bot-identity.js';
import { isPanelSseEnabled } from '../../config/runtime.js';
import { encodeStartParam } from '../../shared/contracts/core/start-param.js';
import { miniAppDirectLink } from '../../shared/public-url.js';
import type { WebAuthRuntime } from '../auth/web-auth-runtime.js';
import {
    maskIpHint,
    summarizeUserAgent,
    WEB_SESSION_COOKIE,
    WEB_SESSION_TTL_MS,
} from '../auth/web-session.js';
import { panelUserOfWebSession } from '../auth/web-user.js';
import { requireAuth, type PanelEnv } from '../context.js';
import { errorBody, PANEL_MESSAGES, PanelError } from '../errors.js';
import { invalid } from '../request.js';
import { clientIpOf, createPublicRateLimiter } from '../share/public-routes.js';

/** A wrong code is cheap to try; ten per ten minutes per address is plenty */
const LOGIN_RATE_LIMIT = { limit: 10, windowMs: 10 * 60_000 } as const;
/** The biggest code body we accept (the field itself is capped far lower) */
const MAX_CODE_BODY_CHARS = 256;
/** Opaque sessionId format (16-byte base64url or 16-char legacy hex) */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export interface PublicWebAuthRouteOptions {
    /** Bot API used strictly for non-blocking DM new-device login notices; null/absent skips DM */
    readonly botApi?: Api | null;
}

export interface NewDeviceLoginNoticeInput {
    readonly deviceLabel: string;
    readonly ipHint: string | null;
    readonly loggedInAtIso: string;
    readonly publicUrl: string;
    readonly directLink: string | null;
}

export interface BuiltNewDeviceLoginNotice {
    readonly text: string;
    readonly replyMarkup: InlineKeyboard | undefined;
}

const formatLoginTime = (iso: string): string => {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    return parsed.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
};

/**
 * Pure builder for the private-DM new-device login security alert.
 * Prefers a native `web_app` button opening `/account/sessions` on HTTPS deployments,
 * falling back to the `startapp=sessions` Direct Link when only the bot username is known.
 */
export const buildNewDeviceLoginNotice = (input: NewDeviceLoginNoticeInput): BuiltNewDeviceLoginNotice => {
    const lines = [
        '🔐 你的网页端面板有新设备登录',
        '',
        `设备：${input.deviceLabel}`,
        `时间：${formatLoginTime(input.loggedInAtIso)}`,
        `来源：${input.ipHint ?? '未知'}`,
        '',
        '如非本人操作，请立即前往设备管理下线该会话。',
    ];
    let replyMarkup: InlineKeyboard | undefined;
    const normalizedPublicUrl = input.publicUrl.replace(/\/+$/, '');
    if (normalizedPublicUrl.startsWith('https://')) {
        replyMarkup = new InlineKeyboard().webApp(
            '管理已登录设备',
            `${normalizedPublicUrl}/account/sessions`
        );
    } else if (input.directLink !== null && input.directLink !== '') {
        replyMarkup = new InlineKeyboard().url('管理已登录设备', input.directLink);
    }
    return { text: lines.join('\n'), replyMarkup };
};

const dispatchNewDeviceLoginNotice = (
    botApi: Api | null | undefined,
    userId: number,
    input: NewDeviceLoginNoticeInput
): void => {
    // Private DM only: Telegram user IDs are strictly positive, never touch group chats
    if (botApi === null || botApi === undefined || !Number.isSafeInteger(userId) || userId <= 0) {
        return;
    }
    const notice = buildNewDeviceLoginNotice(input);
    const sendOptions = notice.replyMarkup === undefined ? undefined : { reply_markup: notice.replyMarkup };
    setImmediate(() => {
        void botApi
            .sendMessage(userId, notice.text, sendOptions)
            .catch((error: unknown) => {
                console.warn(`[web-login] new-device DM notification failed user=${userId}:`, error);
            });
    });
};

const readCodeOf = async (context: Context<PanelEnv>): Promise<string> => {
    let body: unknown;
    try {
        body = await context.req.json();
    } catch {
        throw new PanelError('invalid', '请求格式不正确');
    }
    if (typeof body !== 'object' || body === null || !('code' in body)) {
        throw new PanelError('invalid', '请求格式不正确');
    }
    const raw = body.code;
    if (typeof raw !== 'string' || raw.length > MAX_CODE_BODY_CHARS) {
        throw new PanelError('invalid', '身份码格式不正确');
    }
    return raw;
};

const disabledResponse = (context: Context<PanelEnv>): Response =>
    context.json(errorBody('not_found', PANEL_MESSAGES.notFound), 404);

const currentWebCookieOf = (context: Context<PanelEnv>, authenticatedBy: 'telegram' | 'web'): string | null => {
    if (authenticatedBy !== 'web') return null;
    const token = getCookie(context, WEB_SESSION_COOKIE);
    return token !== undefined && token !== '' ? token : null;
};

/**
 * POST /api/auth/code: redeem a code and set the session cookie.
 * Registered before the /api auth middleware.
 */
export const registerPublicWebAuthRoutes = (
    app: Hono<PanelEnv>,
    auth: WebAuthRuntime,
    options: PublicWebAuthRouteOptions = {}
): void => {
    const allowLoginAttempt = createPublicRateLimiter({ ...LOGIN_RATE_LIMIT, now: auth.now });

    // Who the login page should talk to; safe for anyone to read
    app.get('/api/public/web-config', (context) => {
        const botUsername = getBotUserName() || null;
        return context.json({
            webLoginEnabled: auth.enabled,
            botUsername,
            miniAppUrl: auth.miniAppLink,
            startWebDeepLink: botUsername === null ? null : `https://t.me/${botUsername}?start=web`,
            sseEnabled: isPanelSseEnabled(),
        });
    });

    app.post('/api/auth/code', async (context) => {
        if (!auth.enabled) return disabledResponse(context);
        const clientIp = clientIpOf(context);
        if (!allowLoginAttempt(`login:${clientIp}`)) {
            throw new PanelError('rate_limited', '尝试太频繁，请稍后再试', { retryAfterSeconds: 60 });
        }
        const code = await readCodeOf(context);
        const userId = auth.codes.redeem(code);
        if (userId === null) {
            throw new PanelError('unauthorized', '身份码无效或已过期');
        }
        const userAgentSummary = summarizeUserAgent(context.req.header('user-agent'));
        const ipHint = maskIpHint(clientIp);
        const session = await auth.sessions.create(userId, WEB_SESSION_TTL_MS, {
            userAgentSummary,
            ipHint,
        });
        const user = await panelUserOfWebSession(userId);
        setCookie(context, WEB_SESSION_COOKIE, session.token, {
            path: '/',
            httpOnly: true,
            secure: auth.secureCookies,
            sameSite: 'Lax',
            maxAge: Math.floor(WEB_SESSION_TTL_MS / 1000),
        });
        console.log(`[web-login] session created user=${userId} sid=${session.sessionId}`);
        dispatchNewDeviceLoginNotice(options.botApi, userId, {
            deviceLabel: userAgentSummary,
            ipHint,
            loggedInAtIso: new Date(auth.now()).toISOString(),
            publicUrl: auth.publicUrl,
            directLink: miniAppDirectLink(encodeStartParam({ kind: 'sessions' })),
        });
        return context.json({
            user: {
                id: user.id,
                firstName: user.firstName,
                lastName: user.lastName,
                username: user.username,
            },
            isOwner: user.isOwner,
            expiresAt: session.expiresAt.toISOString(),
            sessionId: session.sessionId,
        });
    });
};

/**
 * Authenticated web session management routes:
 * - POST /api/auth/logout
 * - GET /api/auth/sessions
 * - DELETE /api/auth/sessions/others
 * - DELETE /api/auth/sessions/:sessionId
 */
export const registerWebLogoutRoute = (app: Hono<PanelEnv>, auth: WebAuthRuntime): void => {
    app.post('/api/auth/logout', async (context) => {
        // requireAuth only proves the request is authenticated; the cookie is optional (Telegram)
        requireAuth(context);
        // Logging out does not depend on the switch: an old cookie must still be removable
        const token = getCookie(context, WEB_SESSION_COOKIE);
        if (token !== undefined && token !== '') {
            await auth.sessions.remove(token);
        }
        deleteCookie(context, WEB_SESSION_COOKIE, { path: '/' });
        if (token !== undefined && token !== '') console.log('[web-login] session removed');
        return context.json({ ok: true });
    });

    app.get('/api/auth/sessions', async (context) => {
        const requestAuth = requireAuth(context);
        const currentToken = currentWebCookieOf(context, requestAuth.authenticatedBy);
        const sessions = await auth.sessions.listForUser(requestAuth.user.id, currentToken);
        return context.json({ sessions });
    });

    app.delete('/api/auth/sessions/others', async (context) => {
        const requestAuth = requireAuth(context);
        const currentToken = currentWebCookieOf(context, requestAuth.authenticatedBy);
        const revokedCount = await auth.sessions.revokeOthers(requestAuth.user.id, currentToken);
        return context.json({ revokedCount });
    });

    app.delete('/api/auth/sessions/:sessionId', async (context) => {
        const requestAuth = requireAuth(context);
        const sessionId = context.req.param('sessionId');
        if (!SESSION_ID_PATTERN.test(sessionId)) {
            throw invalid('会话标识格式不正确');
        }
        const currentToken = currentWebCookieOf(context, requestAuth.authenticatedBy);
        const result = await auth.sessions.revokeBySessionId(
            requestAuth.user.id,
            sessionId,
            currentToken
        );
        if (!result.revoked) {
            throw new PanelError('not_found', '登录会话不存在或已失效');
        }
        if (result.revokedCurrent) {
            deleteCookie(context, WEB_SESSION_COOKIE, { path: '/' });
        }
        return context.json({
            revoked: true,
            revokedCurrent: result.revokedCurrent,
        });
    });
};
