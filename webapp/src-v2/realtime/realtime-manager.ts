import type { PanelApiClient } from '../api';
import type { PanelSseEnvelope, PanelSseTopic } from '../contracts';
import {
    realtimeModeOf,
    type RealtimeConnectionState,
    type RealtimeEnvironment,
    type RealtimeSnapshot,
    type RealtimeSubscription,
    type SseEventFrame,
} from './realtime-types';
import { createSseFrameParser, parseServerShutdownRetryMs, parseSseEnvelope } from './sse-parser';

export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000;
export const DEFAULT_HIDDEN_GRACE_MS = 5_000;
export const DEFAULT_MIN_RESUME_GAP_MS = 1_500;
export const DEFAULT_UNSUBSCRIBE_DELAY_MS = 1_000;
export const DEFAULT_SSE_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_SSE_RECONNECT_MAX_MS = 30_000;
export const DEFAULT_SSE_DEGRADE_THRESHOLD = 3;
export const DEFAULT_SSE_RECOVERY_PROBE_MS = 5 * 60_000;

const SSE_UNSUPPORTED_STATUSES: ReadonlySet<number> = new Set([404, 405, 501]);

const createDefaultEnvironment = (): RealtimeEnvironment => ({
    now: () => Date.now(),
    isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
    subscribeVisibility: (listener) => {
        if (typeof document === 'undefined') return () => {};
        document.addEventListener('visibilitychange', listener);
        return () => document.removeEventListener('visibilitychange', listener);
    },
    subscribeOnline: (listener) => {
        if (typeof window === 'undefined') return () => {};
        window.addEventListener('online', listener);
        return () => window.removeEventListener('online', listener);
    },
    scheduleTimeout: (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        return () => clearTimeout(handle);
    },
    random: () => Math.random(),
});

export interface RealtimeManagerOptions {
    readonly api: PanelApiClient;
    /** Set false in Phase 1-2 to skip probing /api/events and poll immediately (default true). */
    readonly sseEnabled?: boolean;
    readonly eventsPath?: string;
    readonly heartbeatTimeoutMs?: number;
    readonly hiddenGraceMs?: number;
    readonly minResumeGapMs?: number;
    readonly unsubscribeDelayMs?: number;
    readonly sseReconnectBaseMs?: number;
    readonly sseReconnectMaxMs?: number;
    readonly sseDegradeThreshold?: number;
    readonly sseRecoveryProbeMs?: number;
    /** Jitter ratio in [0, 0.5] applied to SSE reconnect delays (default 0.2; set 0 in deterministic tests). */
    readonly jitterRatio?: number;
    readonly env?: Partial<RealtimeEnvironment>;
}

interface InternalSubscriber {
    readonly id: number;
    readonly topic: PanelSseTopic;
    readonly chatId: number | null;
    readonly pollIntervalMs: number;
    readonly maxPollIntervalMs: number;
    readonly immediatePoll: boolean;
    readonly filter?: (envelope: PanelSseEnvelope) => boolean;
    readonly onEvent?: (envelope: PanelSseEnvelope) => void;
    readonly onPoll: (signal: AbortSignal) => void | Promise<void>;
    readonly onSyncRequired?: () => void;
    pollTimerCancel: (() => void) | null;
    pollController: AbortController | null;
    pollInFlight: boolean;
    consecutivePollErrors: number;
    lastPollAt: number | null;
}

const isPollingState = (state: RealtimeConnectionState): boolean =>
    state === 'degraded_polling' || state === 'evicted_passive';

/**
 * Shared single-connection realtime transport manager with SSE + Page Visibility
 * pausing + exponential-backoff polling fallback.
 */
export class RealtimeManager {
    private readonly api: PanelApiClient;
    private readonly eventsPath: string;
    private readonly heartbeatTimeoutMs: number;
    private readonly hiddenGraceMs: number;
    private readonly minResumeGapMs: number;
    private readonly unsubscribeDelayMs: number;
    private readonly sseReconnectBaseMs: number;
    private readonly sseReconnectMaxMs: number;
    private readonly sseDegradeThreshold: number;
    private readonly sseRecoveryProbeMs: number;
    private readonly jitterRatio: number;
    private readonly env: RealtimeEnvironment;

    private readonly subscribers = new Map<number, InternalSubscriber>();
    private readonly stateListeners = new Set<() => void>();
    private nextSubscriberId = 1;

    private state: RealtimeConnectionState = 'idle';
    private sseAvailable: boolean;
    private consecutiveSseFailures = 0;
    private lastEventId: string | null = null;
    private activeStreamKey: string | null = null;
    private disposed = false;

    private streamController: AbortController | null = null;
    private streamGeneration = 0;
    private cancelWatchdogTimer: (() => void) | null = null;
    private cancelReconnectTimer: (() => void) | null = null;
    private cancelHiddenGraceTimer: (() => void) | null = null;
    private cancelIdleDelayTimer: (() => void) | null = null;
    private cancelRecoveryProbeTimer: (() => void) | null = null;
    private cancelResumeTimer: (() => void) | null = null;

    private readonly unsubscribeVisibility: () => void;
    private readonly unsubscribeOnline: () => void;
    private snapshot: RealtimeSnapshot;

    constructor(options: RealtimeManagerOptions) {
        this.api = options.api;
        this.sseAvailable = options.sseEnabled ?? true;
        this.eventsPath = options.eventsPath ?? '/api/events';
        this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
        this.hiddenGraceMs = options.hiddenGraceMs ?? DEFAULT_HIDDEN_GRACE_MS;
        this.minResumeGapMs = options.minResumeGapMs ?? DEFAULT_MIN_RESUME_GAP_MS;
        this.unsubscribeDelayMs = options.unsubscribeDelayMs ?? DEFAULT_UNSUBSCRIBE_DELAY_MS;
        this.sseReconnectBaseMs = options.sseReconnectBaseMs ?? DEFAULT_SSE_RECONNECT_BASE_MS;
        this.sseReconnectMaxMs = options.sseReconnectMaxMs ?? DEFAULT_SSE_RECONNECT_MAX_MS;
        this.sseDegradeThreshold = options.sseDegradeThreshold ?? DEFAULT_SSE_DEGRADE_THRESHOLD;
        this.sseRecoveryProbeMs = options.sseRecoveryProbeMs ?? DEFAULT_SSE_RECOVERY_PROBE_MS;
        this.jitterRatio = options.jitterRatio ?? 0.2;

        const baseEnv = createDefaultEnvironment();
        this.env = {
            now: options.env?.now ?? baseEnv.now,
            isVisible: options.env?.isVisible ?? baseEnv.isVisible,
            subscribeVisibility: options.env?.subscribeVisibility ?? baseEnv.subscribeVisibility,
            subscribeOnline: options.env?.subscribeOnline ?? baseEnv.subscribeOnline,
            scheduleTimeout: options.env?.scheduleTimeout ?? baseEnv.scheduleTimeout,
            random: options.env?.random ?? baseEnv.random,
        };

        this.snapshot = this.buildSnapshot();
        this.unsubscribeVisibility = this.env.subscribeVisibility(() => {
            this.handleVisibilityChange();
        });
        this.unsubscribeOnline = this.env.subscribeOnline(() => {
            this.handleOnline();
        });
    }

    getSnapshot = (): RealtimeSnapshot => this.snapshot;

    subscribeState = (listener: () => void): (() => void) => {
        this.stateListeners.add(listener);
        return () => {
            this.stateListeners.delete(listener);
        };
    };

    subscribe(subscription: RealtimeSubscription): () => void {
        if (this.disposed) return () => {};
        this.clearIdleDelayTimer();

        const id = this.nextSubscriberId++;
        const maxPollIntervalMs =
            subscription.maxPollIntervalMs ?? Math.max(subscription.pollIntervalMs * 4, 30_000);

        const internal: InternalSubscriber = {
            id,
            topic: subscription.topic,
            chatId: subscription.chatId ?? null,
            pollIntervalMs: subscription.pollIntervalMs,
            maxPollIntervalMs,
            immediatePoll: subscription.immediatePoll ?? false,
            filter: subscription.filter,
            onEvent: subscription.onEvent,
            onPoll: subscription.onPoll,
            onSyncRequired: subscription.onSyncRequired,
            pollTimerCancel: null,
            pollController: null,
            pollInFlight: false,
            consecutivePollErrors: 0,
            lastPollAt: subscription.immediatePoll === true ? null : this.env.now(),
        };

        this.subscribers.set(id, internal);
        this.publishSnapshot();

        if (!this.env.isVisible()) {
            this.setState('paused_hidden');
        } else if (this.state === 'idle') {
            this.startTransport();
        } else if (isPollingState(this.state)) {
            this.startSubscriberPolling(internal, internal.immediatePoll);
        } else if (this.state === 'connected_sse' || this.state === 'connecting') {
            const desiredKey = this.buildStreamPath();
            if (desiredKey !== this.activeStreamKey) {
                this.connectSse();
            }
        }

        return () => {
            this.unsubscribeSubscriber(id);
        };
    }

    /** Trigger an immediate refresh poll for all active subscribers (used by manual Refresh button). */
    refreshNow(): void {
        if (this.disposed || this.subscribers.size === 0) return;
        for (const subscriber of this.subscribers.values()) {
            void this.runSubscriberPoll(subscriber, false);
        }
    }

    /** Cleanly tear down SSE, all timers, and DOM listeners. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.unsubscribeVisibility();
        this.unsubscribeOnline();
        this.abortSse();
        this.clearAllManagerTimers();
        for (const subscriber of this.subscribers.values()) {
            this.stopSubscriberPolling(subscriber);
        }
        this.subscribers.clear();
        this.setState('idle');
    }

    private buildSnapshot(): RealtimeSnapshot {
        return {
            state: this.state,
            mode: realtimeModeOf(this.state),
            sseAvailable: this.sseAvailable,
            consecutiveFailures: this.consecutiveSseFailures,
            lastEventId: this.lastEventId,
            activeSubscriberCount: this.subscribers.size,
        };
    }

    private publishSnapshot(): void {
        this.snapshot = this.buildSnapshot();
        for (const listener of this.stateListeners) {
            listener();
        }
    }

    private setState(nextState: RealtimeConnectionState): void {
        if (this.state === nextState) return;
        this.state = nextState;
        this.publishSnapshot();
    }

    private unsubscribeSubscriber(id: number): void {
        const subscriber = this.subscribers.get(id);
        if (subscriber === undefined) return;
        this.stopSubscriberPolling(subscriber);
        this.subscribers.delete(id);
        this.publishSnapshot();

        if (this.subscribers.size === 0) {
            if (this.state === 'connected_sse' && this.unsubscribeDelayMs > 0) {
                this.clearIdleDelayTimer();
                this.cancelIdleDelayTimer = this.env.scheduleTimeout(() => {
                    this.cancelIdleDelayTimer = null;
                    if (this.subscribers.size === 0 && !this.disposed) {
                        this.transitionToIdle();
                    }
                }, this.unsubscribeDelayMs);
            } else {
                this.transitionToIdle();
            }
            return;
        }

        if (this.state === 'connected_sse') {
            const desiredKey = this.buildStreamPath();
            if (desiredKey !== this.activeStreamKey) {
                this.clearIdleDelayTimer();
                if (this.unsubscribeDelayMs > 0) {
                    this.cancelIdleDelayTimer = this.env.scheduleTimeout(() => {
                        this.cancelIdleDelayTimer = null;
                        if (!this.disposed && this.subscribers.size > 0 && this.state === 'connected_sse') {
                            const latestKey = this.buildStreamPath();
                            if (latestKey !== this.activeStreamKey) {
                                this.connectSse();
                            }
                        }
                    }, this.unsubscribeDelayMs);
                } else {
                    this.connectSse();
                }
            }
        }
    }

    private transitionToIdle(): void {
        this.abortSse();
        this.clearAllManagerTimers();
        this.stopAllSubscriberPolling();
        this.setState('idle');
    }

    private startTransport(): void {
        if (this.disposed || this.subscribers.size === 0) {
            this.transitionToIdle();
            return;
        }
        if (!this.env.isVisible()) {
            this.setState('paused_hidden');
            return;
        }
        if (!this.sseAvailable) {
            this.enterPollingMode('degraded_polling', false);
            return;
        }
        this.connectSse();
    }

    private buildStreamPath(): string {
        const topics = new Set<PanelSseTopic>();
        const chatIds = new Set<number>();
        let hasUnscopedChat = false;

        for (const subscriber of this.subscribers.values()) {
            topics.add(subscriber.topic);
            if (subscriber.chatId === null) {
                hasUnscopedChat = true;
            } else {
                chatIds.add(subscriber.chatId);
            }
        }

        const params = new URLSearchParams();
        params.set('topics', [...topics].sort().join(','));
        if (!hasUnscopedChat && chatIds.size === 1) {
            const [onlyChatId] = chatIds;
            if (onlyChatId !== undefined) {
                params.set('chatId', String(onlyChatId));
            }
        }
        return `${this.eventsPath}?${params.toString()}`;
    }

    private connectSse(): void {
        if (this.disposed || this.subscribers.size === 0 || !this.env.isVisible()) return;
        this.stopAllSubscriberPolling();
        this.clearReconnectTimer();
        this.clearRecoveryProbeTimer();
        this.clearResumeTimer();
        this.abortSse();

        const path = this.buildStreamPath();
        this.activeStreamKey = path;
        const generation = ++this.streamGeneration;
        const controller = new AbortController();
        this.streamController = controller;
        this.setState('connecting');

        void this.driveSseStream(path, controller, generation);
    }

    private async driveSseStream(path: string, controller: AbortController, generation: number): Promise<void> {
        let response: Response;
        try {
            response = await this.api.openEventStream(path, {
                signal: controller.signal,
                lastEventId: this.lastEventId,
            });
        } catch {
            if (this.isStaleStream(generation, controller)) return;
            this.handleSseFailure();
            return;
        }

        if (this.isStaleStream(generation, controller)) return;

        if (SSE_UNSUPPORTED_STATUSES.has(response.status)) {
            this.sseAvailable = false;
            this.publishSnapshot();
            this.enterPollingMode('degraded_polling', false);
            return;
        }
        if (response.status === 429) {
            this.enterPollingMode('degraded_polling', true);
            return;
        }
        if (!response.ok || response.body === null) {
            this.handleSseFailure();
            return;
        }

        const contentType = response.headers.get('Content-Type') ?? '';
        if (!contentType.toLowerCase().includes('text/event-stream')) {
            this.handleSseFailure();
            return;
        }

        this.consecutiveSseFailures = 0;
        this.setState('connected_sse');
        this.armWatchdog(controller, generation);

        const parser = createSseFrameParser();
        const decoder = new TextDecoder();
        const reader = response.body.getReader();

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (this.isStaleStream(generation, controller)) return;
                if (done) break;
                this.armWatchdog(controller, generation);
                const text = decoder.decode(value, { stream: true });
                const frames = parser.push(text);
                for (const frame of frames) {
                    if (frame.kind === 'comment') continue;
                    const lifecycleAction = this.handleSseEventFrame(frame);
                    if (lifecycleAction !== 'continue') {
                        await reader.cancel().catch(() => {});
                        return;
                    }
                }
            }
            const remaining = parser.flush();
            for (const frame of remaining) {
                if (frame.kind === 'comment') continue;
                const lifecycleAction = this.handleSseEventFrame(frame);
                if (lifecycleAction !== 'continue') return;
            }
        } catch {
            if (this.isStaleStream(generation, controller)) return;
            this.handleSseFailure();
            return;
        } finally {
            if (this.streamGeneration === generation) {
                this.clearWatchdogTimer();
            }
        }

        if (this.isStaleStream(generation, controller)) return;
        this.handleSseFailure();
    }

    private isStaleStream(generation: number, controller: AbortController): boolean {
        return this.disposed || this.streamGeneration !== generation || controller.signal.aborted;
    }

    private updateLastEventId(nextId: string | null): void {
        if (nextId === null || nextId === '' || this.lastEventId === nextId) return;
        this.lastEventId = nextId;
        this.publishSnapshot();
    }

    private handleSseEventFrame(frame: SseEventFrame): 'continue' | 'stop_stream' {
        this.updateLastEventId(frame.id);

        if (frame.event === 'reconnect') {
            // 25-minute max lifetime reached: immediate zero-backoff reconnect with Last-Event-ID
            this.connectSse();
            return 'stop_stream';
        }

        if (frame.event === 'server.shutdown') {
            // Graceful server shutdown: do not count as error; wait retryAfterMs then reconnect
            const retryMs = parseServerShutdownRetryMs(frame.data);
            this.abortSse();
            this.setState('reconnecting');
            this.clearReconnectTimer();
            this.cancelReconnectTimer = this.env.scheduleTimeout(() => {
                this.cancelReconnectTimer = null;
                if (!this.disposed && this.subscribers.size > 0 && this.env.isVisible()) {
                    this.connectSse();
                }
            }, retryMs);
            return 'stop_stream';
        }

        if (frame.event === 'evicted') {
            // Exceeded per-user 3-connection cap: drop to passive polling, never fight for SSE
            this.abortSse();
            this.enterPollingMode('evicted_passive', false);
            return 'stop_stream';
        }

        if (frame.event === 'sync.required') {
            for (const subscriber of this.subscribers.values()) {
                if (subscriber.onSyncRequired !== undefined) {
                    subscriber.onSyncRequired();
                } else {
                    void this.runSubscriberPoll(subscriber, false);
                }
            }
            return 'continue';
        }

        const envelope = parseSseEnvelope(frame);
        if (envelope === null) return 'continue';
        this.updateLastEventId(envelope.id);

        for (const subscriber of this.subscribers.values()) {
            if (subscriber.topic !== envelope.topic) continue;
            if (subscriber.chatId !== null && envelope.chatId !== null && subscriber.chatId !== envelope.chatId) {
                continue;
            }
            if (subscriber.filter !== undefined && !subscriber.filter(envelope)) continue;
            subscriber.onEvent?.(envelope);
        }
        return 'continue';
    }

    private armWatchdog(controller: AbortController, generation: number): void {
        this.clearWatchdogTimer();
        this.cancelWatchdogTimer = this.env.scheduleTimeout(() => {
            this.cancelWatchdogTimer = null;
            if (this.isStaleStream(generation, controller)) return;
            this.abortSse();
            this.handleSseFailure();
        }, this.heartbeatTimeoutMs);
    }

    private handleSseFailure(): void {
        if (this.disposed || this.subscribers.size === 0) return;
        this.abortSse();
        this.consecutiveSseFailures += 1;
        this.publishSnapshot();

        if (!this.env.isVisible()) {
            this.setState('paused_hidden');
            return;
        }

        if (this.consecutiveSseFailures >= this.sseDegradeThreshold) {
            this.enterPollingMode('degraded_polling', true);
            return;
        }

        const baseDelay = Math.min(
            this.sseReconnectMaxMs,
            this.sseReconnectBaseMs * 2 ** (this.consecutiveSseFailures - 1)
        );
        const jitterFactor = 1 + (this.env.random() * 2 - 1) * this.jitterRatio;
        const delayMs = Math.max(0, Math.round(baseDelay * jitterFactor));

        this.setState('reconnecting');
        this.clearReconnectTimer();
        this.cancelReconnectTimer = this.env.scheduleTimeout(() => {
            this.cancelReconnectTimer = null;
            if (!this.disposed && this.subscribers.size > 0 && this.env.isVisible()) {
                this.connectSse();
            }
        }, delayMs);
    }

    private enterPollingMode(modeState: 'degraded_polling' | 'evicted_passive', scheduleRecoveryProbe: boolean): void {
        this.abortSse();
        this.clearReconnectTimer();
        this.clearHiddenGraceTimer();
        this.clearRecoveryProbeTimer();

        if (!this.env.isVisible()) {
            this.setState('paused_hidden');
            return;
        }

        this.setState(modeState);
        for (const subscriber of this.subscribers.values()) {
            this.startSubscriberPolling(subscriber, subscriber.immediatePoll);
        }

        if (scheduleRecoveryProbe && this.sseAvailable && modeState === 'degraded_polling') {
            this.cancelRecoveryProbeTimer = this.env.scheduleTimeout(() => {
                this.cancelRecoveryProbeTimer = null;
                if (!this.disposed && this.subscribers.size > 0 && this.env.isVisible() && this.sseAvailable) {
                    this.consecutiveSseFailures = 0;
                    this.connectSse();
                }
            }, this.sseRecoveryProbeMs);
        }
    }

    private startSubscriberPolling(subscriber: InternalSubscriber, runImmediately: boolean): void {
        this.clearSubscriberPollTimer(subscriber);
        if (this.disposed || !this.env.isVisible() || !isPollingState(this.state)) return;

        if (runImmediately) {
            void this.runSubscriberPoll(subscriber, true);
        } else {
            this.scheduleNextSubscriberPoll(subscriber, this.nextPollDelayMs(subscriber));
        }
    }

    private nextPollDelayMs(subscriber: InternalSubscriber): number {
        if (subscriber.consecutivePollErrors === 0) return subscriber.pollIntervalMs;
        const backedOff = subscriber.pollIntervalMs * 2 ** subscriber.consecutivePollErrors;
        return Math.min(subscriber.maxPollIntervalMs, backedOff);
    }

    private scheduleNextSubscriberPoll(subscriber: InternalSubscriber, delayMs: number): void {
        this.clearSubscriberPollTimer(subscriber);
        if (this.disposed || !this.env.isVisible() || !isPollingState(this.state)) return;
        subscriber.pollTimerCancel = this.env.scheduleTimeout(() => {
            subscriber.pollTimerCancel = null;
            void this.runSubscriberPoll(subscriber, true);
        }, Math.max(0, delayMs));
    }

    private async runSubscriberPoll(subscriber: InternalSubscriber, rescheduleAfter: boolean): Promise<void> {
        if (this.disposed || subscriber.pollInFlight) return;
        if (!this.subscribers.has(subscriber.id)) return;

        subscriber.pollInFlight = true;
        const controller = new AbortController();
        subscriber.pollController = controller;

        try {
            await subscriber.onPoll(controller.signal);
            subscriber.consecutivePollErrors = 0;
        } catch {
            if (!controller.signal.aborted) {
                subscriber.consecutivePollErrors += 1;
            }
        } finally {
            subscriber.pollInFlight = false;
            subscriber.pollController = null;
            subscriber.lastPollAt = this.env.now();
            if (
                rescheduleAfter &&
                !this.disposed &&
                this.subscribers.has(subscriber.id) &&
                this.env.isVisible() &&
                isPollingState(this.state)
            ) {
                this.scheduleNextSubscriberPoll(subscriber, this.nextPollDelayMs(subscriber));
            }
        }
    }

    private clearSubscriberPollTimer(subscriber: InternalSubscriber): void {
        if (subscriber.pollTimerCancel !== null) {
            subscriber.pollTimerCancel();
            subscriber.pollTimerCancel = null;
        }
    }

    private stopSubscriberPolling(subscriber: InternalSubscriber): void {
        this.clearSubscriberPollTimer(subscriber);
        if (subscriber.pollController !== null) {
            subscriber.pollController.abort();
            subscriber.pollController = null;
        }
    }

    private stopAllSubscriberPolling(): void {
        for (const subscriber of this.subscribers.values()) {
            this.stopSubscriberPolling(subscriber);
        }
    }

    private handleVisibilityChange(): void {
        if (this.disposed || this.subscribers.size === 0) return;

        if (!this.env.isVisible()) {
            this.clearResumeTimer();
            this.clearReconnectTimer();
            this.clearRecoveryProbeTimer();

            if (this.state === 'connected_sse' || this.state === 'connecting') {
                this.clearHiddenGraceTimer();
                if (this.hiddenGraceMs <= 0) {
                    this.abortSse();
                    this.setState('paused_hidden');
                } else {
                    this.cancelHiddenGraceTimer = this.env.scheduleTimeout(() => {
                        this.cancelHiddenGraceTimer = null;
                        if (!this.disposed && !this.env.isVisible()) {
                            this.abortSse();
                            this.setState('paused_hidden');
                        }
                    }, this.hiddenGraceMs);
                }
                return;
            }

            // Polling / reconnecting / evicted_passive pause timers immediately when hidden
            this.stopAllSubscriberPolling();
            this.setState('paused_hidden');
            return;
        }

        // Page became visible again
        this.clearHiddenGraceTimer();

        if (this.state === 'connected_sse' || this.state === 'connecting') {
            return;
        }

        if (this.state === 'evicted_passive') {
            // Re-evaluate SSE gently after debounce when the evicted tab regains visibility
            this.clearResumeTimer();
            this.cancelResumeTimer = this.env.scheduleTimeout(() => {
                this.cancelResumeTimer = null;
                if (!this.disposed && this.subscribers.size > 0 && this.env.isVisible() && this.sseAvailable) {
                    this.connectSse();
                }
            }, this.minResumeGapMs);
            return;
        }

        if (this.state === 'paused_hidden') {
            if (this.sseAvailable && this.consecutiveSseFailures < this.sseDegradeThreshold) {
                this.clearResumeTimer();
                if (this.minResumeGapMs <= 0) {
                    this.connectSse();
                } else {
                    this.cancelResumeTimer = this.env.scheduleTimeout(() => {
                        this.cancelResumeTimer = null;
                        if (!this.disposed && this.subscribers.size > 0 && this.env.isVisible()) {
                            this.connectSse();
                        }
                    }, this.minResumeGapMs);
                }
                return;
            }

            // Resume degraded polling with per-subscriber minResumeGapMs debounce
            this.setState('degraded_polling');
            const now = this.env.now();
            for (const subscriber of this.subscribers.values()) {
                const elapsed = subscriber.lastPollAt === null ? this.minResumeGapMs : now - subscriber.lastPollAt;
                if (elapsed >= this.minResumeGapMs) {
                    void this.runSubscriberPoll(subscriber, true);
                } else {
                    this.scheduleNextSubscriberPoll(subscriber, this.minResumeGapMs - elapsed);
                }
            }
        }
    }

    private handleOnline(): void {
        if (this.disposed || this.subscribers.size === 0 || !this.env.isVisible()) return;
        if (this.state === 'degraded_polling' && this.sseAvailable) {
            this.consecutiveSseFailures = 0;
            this.connectSse();
        }
    }

    private abortSse(): void {
        this.streamGeneration += 1;
        this.activeStreamKey = null;
        this.clearWatchdogTimer();
        if (this.streamController !== null) {
            this.streamController.abort();
            this.streamController = null;
        }
    }

    private clearWatchdogTimer(): void {
        if (this.cancelWatchdogTimer !== null) {
            this.cancelWatchdogTimer();
            this.cancelWatchdogTimer = null;
        }
    }

    private clearReconnectTimer(): void {
        if (this.cancelReconnectTimer !== null) {
            this.cancelReconnectTimer();
            this.cancelReconnectTimer = null;
        }
    }

    private clearHiddenGraceTimer(): void {
        if (this.cancelHiddenGraceTimer !== null) {
            this.cancelHiddenGraceTimer();
            this.cancelHiddenGraceTimer = null;
        }
    }

    private clearIdleDelayTimer(): void {
        if (this.cancelIdleDelayTimer !== null) {
            this.cancelIdleDelayTimer();
            this.cancelIdleDelayTimer = null;
        }
    }

    private clearRecoveryProbeTimer(): void {
        if (this.cancelRecoveryProbeTimer !== null) {
            this.cancelRecoveryProbeTimer();
            this.cancelRecoveryProbeTimer = null;
        }
    }

    private clearResumeTimer(): void {
        if (this.cancelResumeTimer !== null) {
            this.cancelResumeTimer();
            this.cancelResumeTimer = null;
        }
    }

    private clearAllManagerTimers(): void {
        this.clearWatchdogTimer();
        this.clearReconnectTimer();
        this.clearHiddenGraceTimer();
        this.clearIdleDelayTimer();
        this.clearRecoveryProbeTimer();
        this.clearResumeTimer();
    }
}

export const createRealtimeManager = (options: RealtimeManagerOptions): RealtimeManager =>
    new RealtimeManager(options);
