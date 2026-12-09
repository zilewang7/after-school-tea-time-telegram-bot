/**
 * Process-local real-time event bus and SSE connection registry (Phase 3 Slice 3A).
 *
 * Lives in Layer 2 (`services/`) so L2 producers (`bot-message`, `scheduler`,
 * `recent-reply-errors`, etc.) and L3 producers (`studio`, `panel`) can emit
 * events without upward imports, while L3 `src/panel/routes/events.ts` consumes
 * events and manages active SSE streams.
 *
 * Keeps a bounded ring buffer (200 events / 2 minutes) for `Last-Event-ID`
 * replay, enforces per-user (3, evicting oldest) and process-global (100 auth /
 * 200 public thinking) stream caps, and supports clean shutdown broadcast.
 */
import { isPanelSseEnabled } from '../config/runtime.js';
import type {
    OpsStatusEventPayload,
    PanelSseEnvelope,
    PanelSseTopic,
    ReplyErrorEventPayload,
    ReplyLifecycleEventPayload,
    TaskChangedEventPayload,
} from '../shared/contracts/realtime/events.js';

export const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
export const SSE_MAX_LIFETIME_MS = 25 * 60 * 1000;
export const SSE_RING_BUFFER_MAX_ITEMS = 200;
export const SSE_RING_BUFFER_TTL_MS = 2 * 60 * 1000;
export const SSE_MAX_CONNECTIONS_PER_USER = 3;
export const SSE_MAX_GLOBAL_AUTH_CONNECTIONS = 100;
export const SSE_MAX_GLOBAL_THINKING_CONNECTIONS = 200;
export const SSE_SHUTDOWN_RETRY_AFTER_MS = 3_000;

export interface PanelEventInput<T extends string = string, P = unknown> {
    readonly topic: PanelSseTopic;
    readonly type: T;
    readonly chatId?: number | null;
    readonly payload: P;
}

export type PanelEventListener = (envelope: PanelSseEnvelope) => void;

export interface SseConnectionHandle {
    readonly id: string;
    readonly onEvict: () => void;
    readonly onShutdown: (retryAfterMs: number) => void;
}

export type ReplayResult =
    | { readonly status: 'ok'; readonly events: readonly PanelSseEnvelope[] }
    | { readonly status: 'evicted'; readonly events: readonly [] };

export type RegisterConnectionResult =
    | { readonly ok: true; readonly release: () => void; readonly evictedIds: readonly string[] }
    | { readonly ok: false; readonly reason: 'global_limit_reached' };

export interface PanelEventBusOptions {
    readonly now?: () => number;
    readonly ringBufferMaxItems?: number;
    readonly ringBufferTtlMs?: number;
    readonly maxConnectionsPerUser?: number;
    readonly maxGlobalAuthConnections?: number;
    readonly maxGlobalThinkingConnections?: number;
    readonly enabled?: () => boolean;
}

interface BufferedEvent {
    readonly recordedAtMs: number;
    readonly envelope: PanelSseEnvelope;
}

export interface PanelEventBus {
    isEnabled(): boolean;
    emit<T extends string, P>(input: PanelEventInput<T, P>): PanelSseEnvelope<T, P>;
    subscribe(listener: PanelEventListener): () => void;
    replaySince(lastEventId: string): ReplayResult;
    registerAuthConnection(userId: number, handle: SseConnectionHandle): RegisterConnectionResult;
    registerThinkingConnection(handle: SseConnectionHandle): RegisterConnectionResult;
    closeAllConnections(retryAfterMs?: number): number;
    stats(): {
        readonly bufferedEvents: number;
        readonly authConnections: number;
        readonly thinkingConnections: number;
    };
    reset(): void;
}

export const createPanelEventBus = (options: PanelEventBusOptions = {}): PanelEventBus => {
    const now = options.now ?? Date.now;
    const ringMax = options.ringBufferMaxItems ?? SSE_RING_BUFFER_MAX_ITEMS;
    const ringTtlMs = options.ringBufferTtlMs ?? SSE_RING_BUFFER_TTL_MS;
    const maxPerUser = options.maxConnectionsPerUser ?? SSE_MAX_CONNECTIONS_PER_USER;
    const maxGlobalAuth = options.maxGlobalAuthConnections ?? SSE_MAX_GLOBAL_AUTH_CONNECTIONS;
    const maxGlobalThinking = options.maxGlobalThinkingConnections ?? SSE_MAX_GLOBAL_THINKING_CONNECTIONS;
    const enabledCheck = options.enabled ?? isPanelSseEnabled;

    let sequence = 0;
    const buffer: BufferedEvent[] = [];
    const listeners = new Set<PanelEventListener>();
    const authConnections = new Map<string, { readonly userId: number; readonly handle: SseConnectionHandle }>();
    const authByUser = new Map<number, string[]>();
    const thinkingConnections = new Map<string, SseConnectionHandle>();

    const pruneBuffer = (atMs: number): void => {
        const cutoff = atMs - ringTtlMs;
        let dropCount = 0;
        while (dropCount < buffer.length) {
            const entry = buffer[dropCount];
            if (entry === undefined || entry.recordedAtMs > cutoff) break;
            dropCount += 1;
        }
        if (dropCount > 0) {
            buffer.splice(0, dropCount);
        }
        if (buffer.length > ringMax) {
            buffer.splice(0, buffer.length - ringMax);
        }
    };

    const removeAuthConnection = (connectionId: string): void => {
        const entry = authConnections.get(connectionId);
        if (entry === undefined) return;
        authConnections.delete(connectionId);
        const list = authByUser.get(entry.userId);
        if (list !== undefined) {
            const index = list.indexOf(connectionId);
            if (index !== -1) list.splice(index, 1);
            if (list.length === 0) authByUser.delete(entry.userId);
        }
    };

    const emit = <T extends string, P>(input: PanelEventInput<T, P>): PanelSseEnvelope<T, P> => {
        const atMs = now();
        sequence += 1;
        const envelope: PanelSseEnvelope<T, P> = {
            id: `${atMs}-${sequence}`,
            topic: input.topic,
            type: input.type,
            at: new Date(atMs).toISOString(),
            chatId: input.chatId ?? null,
            payload: input.payload,
        };
        buffer.push({ recordedAtMs: atMs, envelope });
        pruneBuffer(atMs);

        for (const listener of Array.from(listeners)) {
            try {
                listener(envelope);
            } catch (error: unknown) {
                console.warn('[panel-sse] event listener failed:', error);
            }
        }
        return envelope;
    };

    const subscribe = (listener: PanelEventListener): (() => void) => {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    };

    const replaySince = (lastEventId: string): ReplayResult => {
        pruneBuffer(now());
        const index = buffer.findIndex((entry) => entry.envelope.id === lastEventId);
        if (index === -1) {
            return { status: 'evicted', events: [] };
        }
        const events = buffer.slice(index + 1).map((entry) => entry.envelope);
        return { status: 'ok', events };
    };

    const registerAuthConnection = (userId: number, handle: SseConnectionHandle): RegisterConnectionResult => {
        const evictedHandles: SseConnectionHandle[] = [];
        const evictedIds: string[] = [];
        const userList = authByUser.get(userId) ?? [];

        // Evict oldest connections for this user first so a single user's tabs
        // rotate cleanly instead of tripping the global cap unnecessarily.
        while (userList.length >= maxPerUser) {
            const oldestId = userList[0];
            if (oldestId === undefined) break;
            const oldest = authConnections.get(oldestId);
            removeAuthConnection(oldestId);
            if (oldest !== undefined) {
                evictedIds.push(oldestId);
                evictedHandles.push(oldest.handle);
            }
        }

        if (authConnections.size >= maxGlobalAuth) {
            for (const evicted of evictedHandles) {
                try {
                    evicted.onEvict();
                } catch {
                    // Best effort eviction notification
                }
            }
            return { ok: false, reason: 'global_limit_reached' };
        }

        const nextList = authByUser.get(userId) ?? [];
        nextList.push(handle.id);
        authByUser.set(userId, nextList);
        authConnections.set(handle.id, { userId, handle });

        for (const evicted of evictedHandles) {
            try {
                evicted.onEvict();
            } catch {
                // Best effort eviction notification
            }
        }

        let released = false;
        return {
            ok: true,
            evictedIds,
            release: () => {
                if (released) return;
                released = true;
                removeAuthConnection(handle.id);
            },
        };
    };

    const registerThinkingConnection = (handle: SseConnectionHandle): RegisterConnectionResult => {
        if (thinkingConnections.size >= maxGlobalThinking) {
            return { ok: false, reason: 'global_limit_reached' };
        }
        thinkingConnections.set(handle.id, handle);
        let released = false;
        return {
            ok: true,
            evictedIds: [],
            release: () => {
                if (released) return;
                released = true;
                thinkingConnections.delete(handle.id);
            },
        };
    };

    const closeAllConnections = (retryAfterMs = SSE_SHUTDOWN_RETRY_AFTER_MS): number => {
        const authList = [...authConnections.values()].map((entry) => entry.handle);
        const thinkingList = [...thinkingConnections.values()];
        authConnections.clear();
        authByUser.clear();
        thinkingConnections.clear();

        for (const handle of [...authList, ...thinkingList]) {
            try {
                handle.onShutdown(retryAfterMs);
            } catch {
                // Shutdown must never throw across remaining handles
            }
        }
        return authList.length + thinkingList.length;
    };

    const reset = (): void => {
        closeAllConnections();
        buffer.length = 0;
        listeners.clear();
        sequence = 0;
    };

    return {
        isEnabled: () => enabledCheck(),
        emit,
        subscribe,
        replaySince,
        registerAuthConnection,
        registerThinkingConnection,
        closeAllConnections,
        stats: () => ({
            bufferedEvents: buffer.length,
            authConnections: authConnections.size,
            thinkingConnections: thinkingConnections.size,
        }),
        reset,
    };
};

/** Process-wide panel event bus singleton. */
export const panelEventBus = createPanelEventBus();

export const emitPanelEvent = <T extends string, P>(input: PanelEventInput<T, P>): PanelSseEnvelope<T, P> =>
    panelEventBus.emit(input);

export const emitReplyLifecycleEvent = (
    payload: ReplyLifecycleEventPayload,
    bus: PanelEventBus = panelEventBus
): PanelSseEnvelope<'reply.lifecycle', ReplyLifecycleEventPayload> =>
    bus.emit({
        topic: 'reply',
        type: 'reply.lifecycle',
        chatId: payload.chatId,
        payload,
    });

export const emitReplyErrorEvent = (
    payload: ReplyErrorEventPayload,
    bus: PanelEventBus = panelEventBus
): PanelSseEnvelope<'reply.error', ReplyErrorEventPayload> =>
    bus.emit({
        topic: 'reply',
        type: 'reply.error',
        chatId: payload.chatId,
        payload,
    });

export const emitTaskChangedEvent = (
    payload: TaskChangedEventPayload,
    bus: PanelEventBus = panelEventBus
): PanelSseEnvelope<'task.changed', TaskChangedEventPayload> =>
    bus.emit({
        topic: 'task',
        type: 'task.changed',
        chatId: payload.chatId,
        payload,
    });

export const emitOpsStatusEvent = (
    payload: OpsStatusEventPayload,
    bus: PanelEventBus = panelEventBus
): PanelSseEnvelope<'ops.status', OpsStatusEventPayload> =>
    bus.emit({
        topic: 'ops',
        type: 'ops.status',
        chatId: null,
        payload,
    });

export const subscribePanelEvents = (listener: PanelEventListener): (() => void) =>
    panelEventBus.subscribe(listener);
