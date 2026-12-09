/**
 * The panel's hono app: the API under /api and the built front end.
 *
 * Per API request (design §7): body limit (413) → initData (401) → per-user
 * rate limit (429) → handler under a 30s ceiling (504), whose access check
 * (403 / 503) comes before its parameter checks (400). /api/health sits in
 * front of all of it. Every response gets the security headers and one log
 * line.
 *
 * Built without I/O: offline cases drive it through `app.request()` with a
 * fake membership lookup and a scratch static root.
 */
import { Api } from 'grammy';
import { Hono, type Context } from 'hono';
import { getToolConfig } from '../config/tool-config.js';
import type { HistoryService } from '../services/luoxu-history-service.js';
import type { PanelEventBus } from '../services/panel-event-bus.js';
import type { ThinkingStream } from '../services/thinking-stream.js';
import { isStartParamToken } from '../shared/contracts/start-param.js';
import { searchLinkEnabled } from '../shared/search-page.js';
import { toolLogLinkEnabled } from '../shared/tool-log-page.js';
import { createMembershipChecker, type MembershipLookup } from './access/membership.js';
import type { ChatNameLookup } from './chat-names.js';
import type { PanelEnv } from './context.js';
import { errorBody, PANEL_MESSAGES } from './errors.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { createBodyLimit } from './middleware/body-limit.js';
import { handlePanelError } from './middleware/error-handler.js';
import { createIssueQuota, DEFAULT_ISSUE_QUOTA, type IssueQuotaLimits } from './middleware/issue-quota.js';
import { createRateLimit } from './middleware/rate-limit.js';
import { requestLog } from './middleware/request-log.js';
import { securityHeaders } from './middleware/security-headers.js';
import { createHandlerTimeout } from './middleware/timeout.js';
import { registerPublicFileRoutes } from './public-files.js';
import { registerAuditRoute } from './routes/audit.js';
import { registerCatalogRoute } from './routes/catalog.js';
import { registerChatSettingsRoute } from './routes/chat-settings.js';
import { registerChatRoutes } from './routes/chats.js';
import { registerGlobalRoutes } from './routes/global.js';
import { registerHealthRoute } from './routes/health.js';
import { registerIssueRoutes } from './routes/issues.js';
import { registerMeRoute } from './routes/me.js';
import { registerNotepadRoutes } from './routes/notepad.js';
import { registerPromptTemplateRoutes } from './routes/prompt-templates.js';
import { registerSettingsPreviewRoute } from './routes/settings-preview.js';
import type { ConversationRouteDeps } from './routes/conversation-deps.js';
import { registerConversationExportRoute } from './routes/conversation-export.js';
import { registerConversationLinksRoute } from './routes/conversation-links.js';
import { registerConversationRoutes } from './routes/conversations.js';
import { registerDownloadTicketRoute, registerSignedExportRoute } from './routes/downloads.js';
import { registerEventRoutes, registerPublicThinkingStreamRoute } from './routes/events.js';
import { registerExclusionRoutes } from './routes/exclusions.js';
import { registerHistoryRoutes } from './routes/history.js';
import { registerJailbreakRoutes } from './routes/jailbreak.js';
import { registerModelCatalogRoute } from './routes/model-catalog.js';
import { registerModelViewRoute } from './routes/model-view.js';
import { registerReplyRoute } from './routes/replies.js';
import { registerScheduledTaskRoutes } from './routes/scheduled-tasks.js';
import { registerShareRoutes } from './routes/shares.js';
import { registerStatsRoute } from './routes/stats.js';
import { registerStatusRoute } from './routes/status.js';
import { registerStudioRoutes, type StudioCloudClient, type StudioComfyClient } from './routes/studio.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';
import { registerOpsRoutes, type OpsRouteDeps } from './routes/ops.js';
import type { SavePreparedShareFn } from './share/prepared-message.js';
import { registerPublicShareApiRoutes } from './share/public-api.js';
import { getWebAuthRuntime, type WebAuthRuntime } from './auth/web-auth-runtime.js';
import { registerPublicWebAuthRoutes, registerWebLogoutRoute } from './routes/web-auth.js';
import { registerSharePublicRoutes } from './share/public-routes.js';
import { createExportSigner } from './share/signed-export.js';
import { createMediaSigner } from './share/signed-media.js';
import { registerSignedMediaRoute } from './share/signed-media-routes.js';
import { createWidgetSigner } from './share/signed-widget.js';
import { registerSignedWidgetRoute } from './share/signed-widget-routes.js';
import { registerSearchPublicRoutes } from './search/search-routes.js';
import { registerStaticRoutes } from './static.js';
import { thinkingLinkEnabled } from './thinking/thinking-config.js';
import { registerPublicThinkingApiRoutes, registerThinkingPublicRoutes } from './thinking/thinking-routes.js';
import { registerToolLogPublicRoutes } from './tool-log/tool-log-routes.js';

export interface PanelAppOptions {
    botToken: string;
    /** getChatMember; production passes the panel's own Api, tests a fake */
    membershipLookup: MembershipLookup;
    /** Directory of the built front end */
    staticRoot: string;
    startedAt: Date;
    /** Short commit hash; null when unknown */
    version: string | null;
    /** Clock in ms (default Date.now) */
    now?: () => number;
    /** Requests per user per window (default 60 per 60s) */
    rateLimit?: { limit: number; windowMs: number };
    /** Ceiling of one API handler (default 30s) */
    handlerTimeoutMs?: number;
    /** The bot's own Api (autoRetry attached) for the group notice of a panel issue; absent = no notices */
    botApi?: Api;
    /** Issues one user may file from the panel per window (default 5 per hour) */
    issueQuota?: IssueQuotaLimits;
    /**
     * getChat on the panel's own Api (conversation links refresh a stale
     * username with it); tests pass a fake. Absent: the stored username only.
     */
    chatLookup?: ChatNameLookup;
    /**
     * The panel's own Api. The model view hands it to the tool constructors,
     * which never call it there; default: a client for botToken (no I/O).
     */
    toolApi?: Api;
    /**
     * SHARE_ENABLED is not 0: the public share pages and the share API exist
     * (design §5.6/§7.4). Default: the env.
     */
    shareEnabled?: boolean;
    /**
     * Browser login runtime (design §5.4); default: the process-wide singleton.
     * Offline cases pass their own stores so codes and sessions are inspectable.
     */
    webAuth?: WebAuthRuntime;
    /**
     * THINKING_LINK is on and WEBAPP_PUBLIC_URL is set: the fast thinking page and
     * its public API exist (design §10). Default: the env.
     */
    thinkingEnabled?: boolean;
    /**
     * SEARCH_LINK is on and WEBAPP_PUBLIC_URL is set: the public Google-search
     * fast page exists (design 2026-1113-1831 §3.5). Default: the env.
     */
    searchEnabled?: boolean;
    /**
     * TOOL_LOG_LINK is on and WEBAPP_PUBLIC_URL is set: the public tool-call log
     * fast page exists (design 2026-1119-1835 §13.2). Default: the env.
     */
    toolLogEnabled?: boolean;
    /** Optional injected Luoxu history service (offline tests pass a stub-backed service) */
    historyService?: HistoryService;
    /** Override Luoxu history read sub-rate-limit (default 20 per 60s) */
    historyRateLimit?: { limit: number; windowMs: number };
    /** Override Luoxu history SQL sub-rate-limit (default 10 per 60s) */
    historySqlRateLimit?: { limit: number; windowMs: number };
    /** Optional overrides for owner ops probes and Decision 4A stop (offline tests) */
    opsDeps?: OpsRouteDeps;
    /** Optional SSE event bus override (offline tests) */
    eventBus?: PanelEventBus;
    /** Optional SSE heartbeat interval override in ms (offline tests) */
    sseHeartbeatIntervalMs?: number;
    /** Optional SSE max lifetime override in ms (offline tests) */
    sseMaxLifetimeMs?: number;
    /** Optional live thinking stream override (offline tests) */
    thinkingStream?: ThinkingStream;
    /** Optional ComfyUI client override for Studio routes (offline tests) */
    studioComfy?: StudioComfyClient;
    /** Optional paid cloud image engine client override for Studio routes (offline tests) */
    studioCloud?: StudioCloudClient;
    /** Optional Studio submit rate-limit override (offline tests) */
    studioRateLimit?: { limit: number; windowMs: number };
    /** Optional Studio background poll interval override in ms (offline tests) */
    studioPollIntervalMs?: number;
    /** Optional prepared inline share message saver override (offline tests) */
    savePreparedMessage?: SavePreparedShareFn;
}

const BODY_LIMIT_BYTES = 32 * 1024;
const DEFAULT_RATE_LIMIT = { limit: 60, windowMs: 60_000 };
const DEFAULT_HANDLER_TIMEOUT_MS = 30_000;
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

const isApiPath = (path: string): boolean => path === '/api' || path.startsWith('/api/');

const isSsePath = (path: string): boolean =>
    path === '/api/events' || /^\/api\/public\/thinking\/[^/]+\/stream$/.test(path);

const apiNotFound = (context: Context<PanelEnv>): Response =>
    context.json(errorBody('not_found', PANEL_MESSAGES.notFound), 404);

export const createPanelApp = (options: PanelAppOptions): Hono<PanelEnv> => {
    const now = options.now ?? Date.now;
    const checker = createMembershipChecker({ lookup: options.membershipLookup, now });
    const rateLimit = options.rateLimit ?? DEFAULT_RATE_LIMIT;
    const shareEnabled = options.shareEnabled ?? getToolConfig().shareEnabled;
    const thinkingEnabled = options.thinkingEnabled ?? thinkingLinkEnabled();
    const searchEnabled = options.searchEnabled ?? searchLinkEnabled();
    const toolLogEnabled = options.toolLogEnabled ?? toolLogLinkEnabled();
    const webAuth = options.webAuth ?? getWebAuthRuntime();
    const bodyLimit = createBodyLimit({
        maxSize: BODY_LIMIT_BYTES,
        onTooLarge: (context) => context.json(errorBody('too_large', PANEL_MESSAGES.tooLarge), 413),
    });
    const widgetSigner = createWidgetSigner({ botToken: options.botToken, now });
    // Chat media the panel shows (images / stickers / video / files)
    const mediaSigner = createMediaSigner({ botToken: options.botToken, now });
    // Two-step signed export/download tickets (/e/:token, domain-separated HMAC)
    const exportSigner = createExportSigner({ botToken: options.botToken, now });
    const app = new Hono<PanelEnv>();

    app.onError(handlePanelError);
    app.use('*', requestLog);
    app.use('*', securityHeaders);

    registerHealthRoute(app, { startedAt: options.startedAt, version: options.version });

    // The public share JSON authenticates with its token, not initData, so it
    // sits in front of the /api middleware stack like /api/health. With
    // SHARE_ENABLED=0 it answers the same JSON 404 an unknown token gets.
    registerPublicShareApiRoutes(app, { enabled: shareEnabled, now });
    // The thinking JSON and SSE stream also authenticate with their token, so they
    // sit in front of the /api middleware stack too; off answers an unknown-token 404.
    registerPublicThinkingApiRoutes(app, { enabled: thinkingEnabled, now });
    registerPublicThinkingStreamRoute(app, {
        enabled: thinkingEnabled,
        now,
        ...(options.eventBus !== undefined ? { bus: options.eventBus } : {}),
        ...(options.sseHeartbeatIntervalMs !== undefined
            ? { heartbeatIntervalMs: options.sseHeartbeatIntervalMs }
            : {}),
        ...(options.sseMaxLifetimeMs !== undefined ? { maxLifetimeMs: options.sseMaxLifetimeMs } : {}),
        ...(options.thinkingStream !== undefined ? { stream: options.thinkingStream } : {}),
    });

    // The web login creates the credential, so it sits in front of the auth
    // middleware; its tiny JSON body still goes through the same limit.
    app.use('/api/auth/code', bodyLimit);
    registerPublicWebAuthRoutes(app, webAuth, { botApi: options.botApi ?? null });

    app.use('/api/*', bodyLimit);
    app.use(
        '/api/*',
        createAuthMiddleware({
            botToken: options.botToken,
            checker,
            now,
            webSessions: webAuth.enabled ? webAuth.sessions : null,
        })
    );
    app.use('/api/*', createRateLimit({ ...rateLimit, now }));
    app.use(
        '/api/*',
        createHandlerTimeout(options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS, {
            skip: isSsePath,
        })
    );

    registerEventRoutes(app, {
        now,
        ...(options.eventBus !== undefined ? { bus: options.eventBus } : {}),
        ...(options.sseHeartbeatIntervalMs !== undefined
            ? { heartbeatIntervalMs: options.sseHeartbeatIntervalMs }
            : {}),
        ...(options.sseMaxLifetimeMs !== undefined ? { maxLifetimeMs: options.sseMaxLifetimeMs } : {}),
    });
    registerMeRoute(app);
    registerWebLogoutRoute(app, webAuth);
    const busDeps = options.eventBus === undefined ? {} : { bus: options.eventBus };
    registerChatRoutes(app);
    registerChatSettingsRoute(app, busDeps);
    registerNotepadRoutes(app);
    registerSettingsPreviewRoute(app);
    registerPromptTemplateRoutes(app);
    registerGlobalRoutes(app, busDeps);
    registerAuditRoute(app);
    registerIssueRoutes(app, {
        botApi: options.botApi ?? null,
        quota: createIssueQuota({ ...(options.issueQuota ?? DEFAULT_ISSUE_QUOTA), now }),
    });

    // Conversations (phase 2)
    const conversationDeps: ConversationRouteDeps = {
        toolApi: options.toolApi ?? new Api(options.botToken),
        chatLookup: options.chatLookup ?? null,
        now,
        mediaSigner,
        botApi: options.botApi ?? null,
    };
    registerConversationRoutes(app, conversationDeps);
    registerJailbreakRoutes(app, { now });
    registerWorkspaceRoutes(app);
    registerModelViewRoute(app, conversationDeps);
    registerConversationExportRoute(app, conversationDeps);
    registerDownloadTicketRoute(app, { exportSigner, conversationDeps, now });
    registerConversationLinksRoute(app, conversationDeps);
    registerStudioRoutes(app, {
        mediaSigner,
        botApi: options.botApi ?? null,
        now,
        ...(options.eventBus !== undefined ? { bus: options.eventBus } : {}),
        ...(options.studioComfy !== undefined ? { comfy: options.studioComfy } : {}),
        ...(options.studioCloud !== undefined ? { cloud: options.studioCloud } : {}),
        ...(options.studioRateLimit !== undefined ? { rateLimit: options.studioRateLimit } : {}),
        ...(options.studioPollIntervalMs !== undefined ? { pollIntervalMs: options.studioPollIntervalMs } : {}),
    });
    registerHistoryRoutes(app, {
        now,
        ...(options.historyService !== undefined ? { historyService: options.historyService } : {}),
        ...(options.historyRateLimit !== undefined ? { rateLimit: options.historyRateLimit } : {}),
        ...(options.historySqlRateLimit !== undefined
            ? { sqlRateLimit: options.historySqlRateLimit }
            : {}),
    });
    registerReplyRoute(app, { signer: widgetSigner, mediaSigner });
    registerScheduledTaskRoutes(app);
    registerExclusionRoutes(app, { botApi: options.botApi ?? null });
    registerStatsRoute(app, { now });
    registerStatusRoute(app, { startedAt: options.startedAt, version: options.version });
    registerOpsRoutes(app, {
        now,
        ...(options.eventBus !== undefined ? { bus: options.eventBus } : {}),
        ...options.opsDeps,
    });
    // Owner-only model catalog view, upstream refresh, and manual enabled/price patch
    registerModelCatalogRoute(app, {
        now,
        ...(options.eventBus !== undefined ? { bus: options.eventBus } : {}),
    });
    // Read-only reference catalog: skills/ specs and STICKER_CATALOG
    registerCatalogRoute(app);
    // SHARE_ENABLED=0: no share API, so these paths fall through to the JSON 404
    if (shareEnabled) {
        registerShareRoutes(app, {
            botApi: options.botApi ?? null,
            ...(options.savePreparedMessage !== undefined
                ? { savePreparedMessage: options.savePreparedMessage }
                : {}),
        });
    }

    // Method-bound rather than app.all, so the request log can tell it from middleware
    app.on(HTTP_METHODS, '/api/*', apiNotFound);

    // Signed widget resources (panel iframes), signed media/downloads, and public
    // share pages, all before the static catch-all so they never serve the SPA.
    registerSignedWidgetRoute(app, { signer: widgetSigner });
    registerSignedMediaRoute(app, { signer: mediaSigner });
    registerSignedExportRoute(app, { exportSigner, conversationDeps, now });
    registerSharePublicRoutes(app, {
        enabled: shareEnabled,
        now,
        webSessions: webAuth.enabled ? webAuth.sessions : null,
        checker,
    });
    // /t/<token> is SSR like /s/<token>: registered before the static catch-all so
    // it never serves the SPA
    registerThinkingPublicRoutes(app, { enabled: thinkingEnabled, now });
    // Legacy public SPA paths (/share/:token and /think/:token) converge onto
    // the single SSR pages (/s/:token and /t/:token) via 302 redirects.
    app.get('/share/:token', (context) => {
        const token = context.req.param('token');
        if (!shareEnabled || !isStartParamToken(token)) return context.text('Not Found', 404);
        return context.redirect(`/s/${encodeURIComponent(token)}`, 302);
    });
    app.get('/think/:token', (context) => {
        const token = context.req.param('token');
        if (!thinkingEnabled || !isStartParamToken(token)) return context.text('Not Found', 404);
        return context.redirect(`/t/${encodeURIComponent(token)}`, 302);
    });
    // /g/<token> is the GoogleSearch fast page: SSR like /t, registered before the
    // static catch-all so it never serves the SPA
    registerSearchPublicRoutes(app, { enabled: searchEnabled, now });
    // /x/<token> is the public tool-call log page: SSR like /g, registered before
    // the static catch-all so it never serves the SPA
    registerToolLogPublicRoutes(app, { enabled: toolLogEnabled, now });

    // /robots.txt and /llms.txt are real files, served before the static catch-all
    // so a crawler never gets the SPA's index.html in their place.
    registerPublicFileRoutes(app);

    registerStaticRoutes(app, options.staticRoot);
    // Methods outside HTTP_METHODS reach nothing above
    app.notFound((context) =>
        isApiPath(context.req.path) ? apiNotFound(context) : context.text('Method Not Allowed', 405)
    );
    return app;
};
