/**
 * Owner-only Ops Diagnostics & Emergency Stop routes (Batch 2D / §3.11 + Decision 4A):
 *
 * - GET  /api/ops/dependencies                          6 external dep probes + 5 AI platforms + storage watermarks (30s cache, ?refresh=1 1/5s throttle)
 * - GET  /api/ops/config-summary                        strictly sanitized runtime config overview (0 I/O, zero secrets)
 * - POST /api/ops/widget-probe                          on-demand widget readiness / send probe (1/30s throttle)
 * - POST /api/ops/active-replies/:chatId/:firstMessageId/stop   Decision 4A owner emergency stop reusing stopResponse()
 */
import type { Hono } from 'hono';
import { readToolConfig } from '../../config/tool-config.js';
import { stopResponse } from '../../services/bot-message-service.js';
import {
    emitOpsStatusEvent,
    panelEventBus,
    type PanelEventBus,
} from '../../services/panel-event-bus.js';
import {
    getOpsConfigSummary,
    getOpsDependencies,
    runOpsWidgetProbe,
    type OpsProbeService,
} from '../../services/ops-probe-service.js';
import type {
    OpsStopActiveReplyResponse,
    OpsWidgetProbeMode,
} from '../../shared/contracts/ops/status.js';
import { requireAuth, requireOwner, type PanelContext, type PanelEnv } from '../context.js';
import { PANEL_MESSAGES, PanelError } from '../errors.js';
import { isJsonRecord, parseJson } from '../json.js';
import { checkBodyKeys, invalid, parseChatId, parseOptionalPositiveInteger } from '../request.js';

const DEPENDENCIES_REFRESH_COOLDOWN_MS = 5_000;
const WIDGET_PROBE_COOLDOWN_MS = 30_000;

const WIDGET_PROBE_BODY_KEYS: ReadonlySet<string> = new Set(['mode', 'chatId']);

export interface OpsRouteDeps {
    readonly now?: () => number;
    readonly bus?: PanelEventBus;
    readonly probeService?: Pick<OpsProbeService, 'getDependencies' | 'getConfigSummary' | 'runWidgetProbe'>;
    readonly stopReply?: (chatId: number, firstMessageId: number) => Promise<boolean>;
}

const isRefreshFlag = (raw: string | undefined): boolean => raw === '1' || raw === 'true';

const parseWidgetProbeBody = async (
    context: PanelContext
): Promise<{ readonly mode: OpsWidgetProbeMode; readonly chatId?: number }> => {
    const text = (await context.req.text()).trim();
    if (text === '') return { mode: 'readiness' };
    const parsed = parseJson(text);
    if (!isJsonRecord(parsed)) throw invalid(PANEL_MESSAGES.invalidJson);
    checkBodyKeys(parsed, WIDGET_PROBE_BODY_KEYS);

    let mode: OpsWidgetProbeMode = 'readiness';
    if (parsed.mode !== undefined) {
        if (parsed.mode !== 'readiness' && parsed.mode !== 'send') {
            throw invalid('mode 必须是 readiness 或 send');
        }
        mode = parsed.mode;
    }

    let chatId: number | undefined;
    if (parsed.chatId !== undefined) {
        if (typeof parsed.chatId !== 'number' || !Number.isSafeInteger(parsed.chatId) || parsed.chatId === 0) {
            throw invalid(PANEL_MESSAGES.invalidChatId);
        }
        chatId = parsed.chatId;
    }

    if (mode === 'send') {
        const resolvedChatId = chatId ?? readToolConfig().widgetProbeChatId;
        if (resolvedChatId === null) {
            throw invalid('发送探测需要提供 chatId，或先配置 WIDGET_PROBE_CHAT_ID');
        }
        return { mode, chatId: resolvedChatId };
    }

    return { mode };
};

const remainingCooldownSeconds = (
    lastRunByUser: ReadonlyMap<number, number>,
    userId: number,
    nowMs: number,
    cooldownMs: number
): number => {
    const previous = lastRunByUser.get(userId);
    if (previous === undefined) return 0;
    const remainingMs = previous + cooldownMs - nowMs;
    return remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;
};

export const registerOpsRoutes = (app: Hono<PanelEnv>, deps: OpsRouteDeps = {}): void => {
    const now = deps.now ?? Date.now;
    const bus = deps.bus ?? panelEventBus;
    const probeService = deps.probeService ?? {
        getDependencies: getOpsDependencies,
        getConfigSummary: getOpsConfigSummary,
        runWidgetProbe: runOpsWidgetProbe,
    };
    const stopReply = deps.stopReply ?? stopResponse;

    const lastDepsRefreshByUser = new Map<number, number>();
    const lastWidgetProbeByUser = new Map<number, number>();

    app.get('/api/ops/dependencies', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);

        const refresh = isRefreshFlag(context.req.query('refresh'));
        if (refresh) {
            const currentMs = now();
            const retryAfterSeconds = remainingCooldownSeconds(
                lastDepsRefreshByUser,
                auth.user.id,
                currentMs,
                DEPENDENCIES_REFRESH_COOLDOWN_MS
            );
            if (retryAfterSeconds > 0) {
                throw new PanelError('rate_limited', '重探过于频繁，请稍后再试', { retryAfterSeconds });
            }
            lastDepsRefreshByUser.set(auth.user.id, currentMs);
        }

        const payload = await probeService.getDependencies({ refresh });
        return context.json(payload);
    });

    app.get('/api/ops/config-summary', (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);
        return context.json(probeService.getConfigSummary());
    });

    app.post('/api/ops/widget-probe', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);

        const currentMs = now();
        const retryAfterSeconds = remainingCooldownSeconds(
            lastWidgetProbeByUser,
            auth.user.id,
            currentMs,
            WIDGET_PROBE_COOLDOWN_MS
        );
        if (retryAfterSeconds > 0) {
            throw new PanelError('rate_limited', 'Widget 探测过于频繁，请稍后再试', { retryAfterSeconds });
        }

        const request = await parseWidgetProbeBody(context);
        lastWidgetProbeByUser.set(auth.user.id, currentMs);

        const result = await probeService.runWidgetProbe(request);
        return context.json(result);
    });

    // Decision 4A: owner-only emergency stop for stuck in-flight replies
    app.post('/api/ops/active-replies/:chatId/:firstMessageId/stop', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);

        const chatId = parseChatId(context.req.param('chatId'));
        const firstMessageId = parseOptionalPositiveInteger(
            context.req.param('firstMessageId'),
            'firstMessageId'
        );
        if (firstMessageId === undefined) {
            throw invalid('firstMessageId 必须是正整数');
        }

        const stopped = await stopReply(chatId, firstMessageId);
        if (stopped) {
            emitOpsStatusEvent(
                {
                    kind: 'emergency_stop',
                    summary: `stopped ${chatId}:${firstMessageId}`,
                },
                bus
            );
        }
        const body: OpsStopActiveReplyResponse = {
            ok: true,
            stopped,
            chatId,
            firstMessageId,
            message: stopped ? '已发送紧急中止信号' : '该回复已结束或不在运行中',
        };
        return context.json(body);
    });
};
