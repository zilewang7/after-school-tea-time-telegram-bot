/**
 * Real-time SSE endpoints (Phase 3 Slice 3A):
 * - `GET /api/events?topics=reply,task,studio,ops&chatId=<optional>` (authenticated)
 * - `GET /api/public/thinking/:token/stream` (public, token-authenticated)
 *
 * Streams use Web `ReadableStream` with explicit anti-buffering headers, 20s
 * `: ping` comments, 25m max lifetime `reconnect`, `Last-Event-ID` ring-buffer
 * replay (`sync.required` on miss), per-user eviction (3/user -> `evicted`),
 * global caps (100 auth / 200 public thinking), `PANEL_SSE_ENABLED=0` circuit
 * breaker, and `closeAllSseStreams()` for <3s graceful shutdown in `stopPanel()`.
 */
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
    panelEventBus,
    SSE_HEARTBEAT_INTERVAL_MS,
    SSE_MAX_LIFETIME_MS,
    SSE_SHUTDOWN_RETRY_AFTER_MS,
    type PanelEventBus,
    type SseConnectionHandle,
} from '../../services/panel-event-bus.js';
import { thinkingStream, type ThinkingStream } from '../../services/thinking-stream.js';
import type { VisibleChatAccess } from '../../shared/contracts/core/common.js';
import {
    isPanelSseTopic,
    PANEL_SSE_TOPICS,
    type EvictedEventPayload,
    type PanelSseEnvelope,
    type PanelSseTopic,
    type ReconnectEventPayload,
    type ServerShutdownEventPayload,
    type SyncRequiredEventPayload,
    type ThinkingStreamChunkPayload,
    type ThinkingStreamDonePayload,
    type ThinkingStreamSnapshotPayload,
} from '../../shared/contracts/realtime/events.js';
import { listAccessibleChats } from '../access/chat-access.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv } from '../context.js';
import { errorBody, PanelError } from '../errors.js';
import { invalid, parseChatId } from '../request.js';
import { clientIpOf, createPublicRateLimiter } from '../share/public-routes.js';
import { thinkingAttemptKeyOf } from '../thinking/thinking-link-service.js';
import { loadThinkingDocument } from '../thinking/thinking-view.js';

const NOINDEX = 'noindex, nofollow';
const NO_STORE = 'no-store';
const THINKING_NOT_FOUND_MESSAGE = '思考过程不存在';
const THINKING_STREAM_RATE_LIMIT = { limit: 120, windowMs: 60_000 } as const;

const SSE_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Robots-Tag': NOINDEX,
};

const encoder = new TextEncoder();

const formatSseComment = (comment: string): string => `: ${comment}\n\n`;

const formatSseEvent = (event: string, data: unknown, id?: string): string => {
    const lines: string[] = [];
    if (id !== undefined && id !== '') lines.push(`id: ${id}`);
    lines.push(`event: ${event}`);
    lines.push(`data: ${JSON.stringify(data)}`);
    return `${lines.join('\n')}\n\n`;
};

const parseTopicsQuery = (raw: string | undefined, isOwner: boolean): Set<PanelSseTopic> => {
    if (raw === undefined || raw.trim() === '') {
        const defaults = new Set<PanelSseTopic>(PANEL_SSE_TOPICS);
        if (!isOwner) defaults.delete('ops');
        return defaults;
    }
    const topics = new Set<PanelSseTopic>();
    for (const piece of raw.split(',')) {
        const trimmed = piece.trim();
        if (trimmed === '') continue;
        if (!isPanelSseTopic(trimmed)) {
            throw invalid(`不支持的 SSE 订阅主题：${trimmed}`);
        }
        if (trimmed === 'ops' && !isOwner) continue;
        topics.add(trimmed);
    }
    if (topics.size === 0) {
        throw invalid('至少需要订阅一个有效的 SSE 主题');
    }
    return topics;
};

const parseOptionalOffset = (raw: string | undefined, maxLength: number): number => {
    if (raw === undefined || raw.trim() === '') return 0;
    const parsed = Number(raw.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxLength) return 0;
    return parsed;
};

const publicNotFoundJson = (context: Context<PanelEnv>): Response =>
    context.json(errorBody('not_found', THINKING_NOT_FOUND_MESSAGE), 404, {
        'Cache-Control': NO_STORE,
        'X-Robots-Tag': NOINDEX,
    });

const publicSseDisabledJson = (context: Context<PanelEnv>): Response =>
    context.json(
        errorBody('internal', '实时事件流已关闭', { detailCode: 'feature_disabled' }),
        503,
        {
            'Cache-Control': NO_STORE,
            'X-Robots-Tag': NOINDEX,
        }
    );

const publicRateLimitedJson = (context: Context<PanelEnv>, retryAfterSeconds: number, detailCode?: string): Response =>
    context.json(
        errorBody('rate_limited', '请求过于频繁，请稍后再试。', detailCode === undefined ? {} : { detailCode }),
        429,
        {
            'Cache-Control': NO_STORE,
            'Retry-After': String(retryAfterSeconds),
            'X-Robots-Tag': NOINDEX,
        }
    );

export interface EventRouteOptions {
    readonly bus?: PanelEventBus;
    readonly now?: () => number;
    readonly heartbeatIntervalMs?: number;
    readonly maxLifetimeMs?: number;
}

export interface PublicThinkingStreamRouteOptions extends EventRouteOptions {
    readonly enabled: boolean;
    readonly stream?: ThinkingStream;
    readonly rateLimit?: { readonly limit: number; readonly windowMs: number };
}

/** Close every active SSE stream on the default process bus (called by `stopPanel()`). */
export const closeAllSseStreams = (retryAfterMs = SSE_SHUTDOWN_RETRY_AFTER_MS): number =>
    panelEventBus.closeAllConnections(retryAfterMs);

export const registerEventRoutes = (app: Hono<PanelEnv>, options: EventRouteOptions = {}): void => {
    const bus = options.bus ?? panelEventBus;
    const now = options.now ?? Date.now;
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;
    const maxLifetimeMs = options.maxLifetimeMs ?? SSE_MAX_LIFETIME_MS;

    app.get('/api/events', async (context) => {
        if (!bus.isEnabled()) {
            throw new PanelError('internal', '实时事件流暂不可用', {
                status: 503,
                detailCode: 'feature_disabled',
            });
        }

        const auth = requireAuth(context);
        const subscribedTopics = parseTopicsQuery(context.req.query('topics'), auth.user.isOwner);

        const rawChatId = context.req.query('chatId');
        let filterChatId: number | null = null;
        const chatAccessMap = new Map<number, VisibleChatAccess>();

        if (rawChatId !== undefined && rawChatId !== '') {
            filterChatId = parseChatId(rawChatId);
            const granted = await requireChatAccess(auth, filterChatId);
            chatAccessMap.set(filterChatId, granted.access);
        } else {
            const accessible = await listAccessibleChats(auth.access);
            for (const entry of accessible) {
                chatAccessMap.set(entry.chat.chatId, entry.access);
            }
        }

        const canReceive = (envelope: PanelSseEnvelope): boolean => {
            if (!subscribedTopics.has(envelope.topic)) return false;
            if (envelope.topic === 'ops') return auth.user.isOwner;
            if (filterChatId !== null && envelope.chatId !== filterChatId) return false;
            if (envelope.chatId !== null) {
                const access = chatAccessMap.get(envelope.chatId);
                if (access === undefined) return false;
                // Studio events carry member-scoped creation status; never expose to observers
                if (envelope.topic === 'studio' && access !== 'member') return false;
            }
            return true;
        };

        const lastEventId = (context.req.header('Last-Event-ID') ?? context.req.query('lastEventId') ?? '').trim();
        const connectionId = randomUUID();
        const signal = context.req.raw.signal;

        let closed = false;
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        let heartbeatTimer: NodeJS.Timeout | undefined;
        let lifetimeTimer: NodeJS.Timeout | undefined;
        let unsubscribeBus: (() => void) | null = null;
        let releaseRegistration: (() => void) | null = null;

        const enqueue = (frame: string): void => {
            if (closed || controllerRef === null) return;
            try {
                controllerRef.enqueue(encoder.encode(frame));
            } catch {
                cleanup();
            }
        };

        const cleanup = (): void => {
            if (closed) return;
            closed = true;
            if (heartbeatTimer !== undefined) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = undefined;
            }
            if (lifetimeTimer !== undefined) {
                clearTimeout(lifetimeTimer);
                lifetimeTimer = undefined;
            }
            unsubscribeBus?.();
            unsubscribeBus = null;
            releaseRegistration?.();
            releaseRegistration = null;
            signal.removeEventListener('abort', cleanup);
            const controller = controllerRef;
            controllerRef = null;
            if (controller !== null) {
                try {
                    controller.close();
                } catch {
                    // Stream may already be closed or errored by client disconnect
                }
            }
        };

        const handle: SseConnectionHandle = {
            id: connectionId,
            onEvict: () => {
                const payload: EvictedEventPayload = { reason: 'connection_limit_exceeded' };
                enqueue(formatSseEvent('evicted', payload));
                cleanup();
            },
            onShutdown: (retryAfterMs) => {
                const payload: ServerShutdownEventPayload = { retryAfterMs };
                enqueue(formatSseEvent('server.shutdown', payload));
                cleanup();
            },
        };

        const registration = bus.registerAuthConnection(auth.user.id, handle);
        if (!registration.ok) {
            throw new PanelError('rate_limited', '实时连接数已达上限，请稍后再试', {
                retryAfterSeconds: 5,
                detailCode: 'sse_limit_reached',
            });
        }
        releaseRegistration = registration.release;

        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controllerRef = controller;
                if (signal.aborted) {
                    cleanup();
                    return;
                }
                signal.addEventListener('abort', cleanup, { once: true });

                // Flush initial comment frame immediately so proxies forward headers without waiting
                enqueue(formatSseComment(`ping ${now()}`));

                const replayedIds = new Set<string>();
                if (lastEventId !== '') {
                    const replay = bus.replaySince(lastEventId);
                    if (replay.status === 'evicted') {
                        const payload: SyncRequiredEventPayload = {
                            reason: 'buffer_evicted',
                            topics: [...subscribedTopics],
                        };
                        enqueue(formatSseEvent('sync.required', payload));
                    } else {
                        for (const envelope of replay.events) {
                            if (!canReceive(envelope)) continue;
                            replayedIds.add(envelope.id);
                            enqueue(formatSseEvent(envelope.type, envelope, envelope.id));
                        }
                    }
                }

                unsubscribeBus = bus.subscribe((envelope) => {
                    if (replayedIds.has(envelope.id)) return;
                    if (!canReceive(envelope)) return;
                    enqueue(formatSseEvent(envelope.type, envelope, envelope.id));
                });

                if (!closed) {
                    heartbeatTimer = setInterval(() => {
                        enqueue(formatSseComment(`ping ${now()}`));
                    }, heartbeatIntervalMs);
                    heartbeatTimer.unref();

                    lifetimeTimer = setTimeout(() => {
                        const payload: ReconnectEventPayload = { reason: 'max_lifetime' };
                        enqueue(formatSseEvent('reconnect', payload));
                        cleanup();
                    }, maxLifetimeMs);
                    lifetimeTimer.unref();
                }
            },
            cancel() {
                cleanup();
            },
        });

        return new Response(stream, { status: 200, headers: SSE_RESPONSE_HEADERS });
    });
};

export const registerPublicThinkingStreamRoute = (
    app: Hono<PanelEnv>,
    options: PublicThinkingStreamRouteOptions
): void => {
    const bus = options.bus ?? panelEventBus;
    const now = options.now ?? Date.now;
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;
    const maxLifetimeMs = options.maxLifetimeMs ?? SSE_MAX_LIFETIME_MS;
    const liveStream = options.stream ?? thinkingStream;
    const allow = createPublicRateLimiter({ ...(options.rateLimit ?? THINKING_STREAM_RATE_LIMIT), now });

    app.get('/api/public/thinking/:token/stream', async (context) => {
        if (!options.enabled) return publicNotFoundJson(context);
        if (!bus.isEnabled()) return publicSseDisabledJson(context);
        if (!allow(clientIpOf(context))) return publicRateLimitedJson(context, 60);

        const document = await loadThinkingDocument(context.req.param('token'));
        if (document === null) return publicNotFoundJson(context);

        const attemptKey = thinkingAttemptKeyOf(document.row);
        const liveEntry = liveStream.read(attemptKey);
        const initialText = liveEntry !== null ? liveEntry.text : document.text;
        const initialTruncated = liveEntry !== null ? liveEntry.truncated : false;
        const initialDone = liveEntry !== null ? liveEntry.done : document.done;
        const requestedOffset = parseOptionalOffset(
            context.req.header('Last-Event-ID') ?? context.req.query('after'),
            initialText.length
        );

        const connectionId = randomUUID();
        const signal = context.req.raw.signal;

        let closed = false;
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        let heartbeatTimer: NodeJS.Timeout | undefined;
        let lifetimeTimer: NodeJS.Timeout | undefined;
        let unsubscribeThinking: (() => void) | null = null;
        let releaseRegistration: (() => void) | null = null;

        const enqueue = (frame: string): void => {
            if (closed || controllerRef === null) return;
            try {
                controllerRef.enqueue(encoder.encode(frame));
            } catch {
                cleanup();
            }
        };

        const cleanup = (): void => {
            if (closed) return;
            closed = true;
            if (heartbeatTimer !== undefined) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = undefined;
            }
            if (lifetimeTimer !== undefined) {
                clearTimeout(lifetimeTimer);
                lifetimeTimer = undefined;
            }
            unsubscribeThinking?.();
            unsubscribeThinking = null;
            releaseRegistration?.();
            releaseRegistration = null;
            signal.removeEventListener('abort', cleanup);
            const controller = controllerRef;
            controllerRef = null;
            if (controller !== null) {
                try {
                    controller.close();
                } catch {
                    // Stream may already be closed
                }
            }
        };

        const handle: SseConnectionHandle = {
            id: connectionId,
            onEvict: () => {
                const payload: EvictedEventPayload = { reason: 'connection_limit_exceeded' };
                enqueue(formatSseEvent('evicted', payload));
                cleanup();
            },
            onShutdown: (retryAfterMs) => {
                const payload: ServerShutdownEventPayload = { retryAfterMs };
                enqueue(formatSseEvent('server.shutdown', payload));
                cleanup();
            },
        };

        const registration = bus.registerThinkingConnection(handle);
        if (!registration.ok) {
            return publicRateLimitedJson(context, 5, 'sse_limit_reached');
        }
        releaseRegistration = registration.release;

        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controllerRef = controller;
                if (signal.aborted) {
                    cleanup();
                    return;
                }
                signal.addEventListener('abort', cleanup, { once: true });

                let sentOffset = initialText.length;
                const snapshot: ThinkingStreamSnapshotPayload = {
                    offset: requestedOffset,
                    text: initialText.slice(requestedOffset),
                    truncated: initialTruncated,
                    done: initialDone,
                };
                enqueue(formatSseEvent('thinking.snapshot', snapshot, String(sentOffset)));

                if (initialDone) {
                    const donePayload: ThinkingStreamDonePayload = {
                        offset: sentOffset,
                        truncated: initialTruncated,
                    };
                    enqueue(formatSseEvent('thinking.done', donePayload, String(sentOffset)));
                    cleanup();
                    return;
                }

                unsubscribeThinking = liveStream.subscribe(attemptKey, (update) => {
                    if (closed) return;
                    if (update.kind === 'chunk') {
                        const nextEnd = update.offset + update.delta.length;
                        if (nextEnd <= sentOffset) return;
                        const sliceStart = Math.max(0, sentOffset - update.offset);
                        const delta = update.delta.slice(sliceStart);
                        const chunkPayload: ThinkingStreamChunkPayload = {
                            offset: sentOffset,
                            delta,
                            truncated: update.truncated,
                        };
                        sentOffset = nextEnd;
                        enqueue(formatSseEvent('thinking.chunk', chunkPayload, String(sentOffset)));
                        return;
                    }
                    const donePayload: ThinkingStreamDonePayload = {
                        offset: Math.max(sentOffset, update.offset),
                        truncated: update.truncated,
                    };
                    sentOffset = donePayload.offset;
                    enqueue(formatSseEvent('thinking.done', donePayload, String(sentOffset)));
                    cleanup();
                });

                if (!closed) {
                    heartbeatTimer = setInterval(() => {
                        enqueue(formatSseComment(`ping ${now()}`));
                    }, heartbeatIntervalMs);
                    heartbeatTimer.unref();

                    lifetimeTimer = setTimeout(() => {
                        const payload: ReconnectEventPayload = { reason: 'max_lifetime' };
                        enqueue(formatSseEvent('reconnect', payload));
                        cleanup();
                    }, maxLifetimeMs);
                    lifetimeTimer.unref();
                }
            },
            cancel() {
                cleanup();
            },
        });

        return new Response(stream, { status: 200, headers: SSE_RESPONSE_HEADERS });
    });
};
