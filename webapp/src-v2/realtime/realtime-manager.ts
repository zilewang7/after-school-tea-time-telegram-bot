import { parsePanelErrorBody, type PanelApiClient } from '../api';
import type { PanelSseEnvelope, PanelSseTopic } from '../contracts';
import {
    realtimeModeOf,
    SSE_BACKED_TOPICS,
    type RealtimeConnectionState,
    type RealtimeEnvironment,
    type RealtimeSnapshot,
    type RealtimeSubscription,
    type SseEventFrame,
} from './realtime-types';
import {
    createSseFrameParser,
    parseServerShutdownRetryMs,
    parseSseEnvelope,
    parseSyncRequiredTopics,
} from './sse-parser';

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
    /** Set false to skip probing /api/events and poll immediately (default true). */
    readonly sseEnabled?: boolean;
    /** Topics delivered over SSE (default `SSE_BACKED_TOPICS`); other topics always poll. */
    readonly sseBackedTopics?: readonly PanelSseTopic[];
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
    /** False: the backend never pushes this topic, so the subscriber polls even while SSE is up. */
    readonly sseBacked: boolean;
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

const isFallbackPollingState = (state: RealtimeConnectionState): boolean =>
    state === 'degraded_polling' || state === 'evicted_passive';

const isStreamingState = (state: RealtimeConnectionState): boolean =>
    state === 'connecting' || state === 'connected_sse';

const isFeatureDisabledResponse = async (response: Response): Promise<boolean> => {
    try {
        return parsePanelErrorBody(await response.json())?.detailCode === 'feature_disabled';
    } catch {
        return false;
    }
};

/**
 * Shared single-connection realtime transport: SSE for SSE-backed topics, polling for
 * the rest, Page Visibility pausing and exponential-backoff polling fallback. Inert
 * while it has no subscribers (no DOM listeners, no timers).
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
    private readonly sseBackedTopics: ReadonlySet<PanelSseTopic>;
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

    private detachListeners: (() => void) | null = null;
    private connectQueued = false;
    private snapshot: RealtimeSnapshot;

    constructor(options: RealtimeManagerOptions) {
        this.api = options.api;
        this.sseAvailable = options.sseEnabled ?? true;
        this.sseBackedTopics = new Set(options.sseBackedTopics ?? SSE_BACKED_TOPICS);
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
        this.env = { ...createDefaultEnvironment(), ...options.env };
        this.snapshot = this.buildSnapshot();
    }

    getSnapshot = (): RealtimeSnapshot => this.snapshot;

    subscribeState = (listener: () => void): (() => void) => {
        this.stateListeners.add(listener);
        return () => {
            this.stateListeners.delete(listener);
        };
    };

    /** Whether `topic` arrives over SSE; subscribers of other topics keep polling. */
    isSseBackedTopic = (topic: PanelSseTopic): boolean => this.sseBackedTopics.has(topic);

    subscribe(subscription: RealtimeSubscription): () => void {
        if (this.disposed) return () => {};
        this.clearIdleDelayTimer();
        this.attachListeners();

        const id = this.nextSubscriberId++;
        const internal: InternalSubscriber = {
            id,
            topic: subscription.topic,
            chatId: subscription.chatId ?? null,
            sseBacked: this.isSseBackedTopic(subscription.topic),
            pollIntervalMs: subscription.pollIntervalMs,
            maxPollIntervalMs:
                subscription.maxPollIntervalMs ?? Math.max(subscription.pollIntervalMs * 4, 30_000),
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
        this.startSubscriberPolling(internal, internal.immediatePoll);
        this.settleTransport();

        return () => {
            this.unsubscribeSubscriber(id);
        };
    }

    /** Trigger an immediate refresh poll for all active subscribers (used by manual Refresh button). */
    refreshNow(): void {
        if (this.disposed) return;
        for (const subscriber of this.subscribers.values()) {
            void this.runSubscriberPoll(subscriber);
        }
    }

    /** Close the transport now, skipping the unsubscribe grace delay, when nobody listens. */
    closeIfIdle(): void {
        if (this.subscribers.size === 0) this.transitionToIdle();
    }

    /** Cleanly tear down SSE, all timers, and DOM listeners. */
    dispose(): void {
        if (this.disposed) return;
        this.transitionToIdle();
        this.disposed = true;
        this.subscribers.clear();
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

    private attachListeners(): void {
        if (this.detachListeners !== null) return;
        const offVisibility = this.env.subscribeVisibility(() => {
            this.handleVisibilityChange();
        });
        const offOnline = this.env.subscribeOnline(() => {
            this.handleOnline();
        });
        this.detachListeners = () => {
            offVisibility();
            offOnline();
        };
    }

    private hasSseBackedSubscriber(): boolean {
        for (const subscriber of this.subscribers.values()) {
            if (subscriber.sseBacked) return true;
        }
        return false;
    }

    private unsubscribeSubscriber(id: number): void {
        const subscriber = this.subscribers.get(id);
        if (subscriber === undefined) return;
        this.stopSubscriberPolling(subscriber);
        this.subscribers.delete(id);
        this.publishSnapshot();
        this.clearIdleDelayTimer();

        if (this.state === 'connected_sse' && this.unsubscribeDelayMs > 0) {
            // Keep the stream briefly so route changes do not churn connections
            this.cancelIdleDelayTimer = this.env.scheduleTimeout(() => {
                this.cancelIdleDelayTimer = null;
                this.settleTransport();
            }, this.unsubscribeDelayMs);
            return;
        }
        this.settleTransport();
    }

    /** Align the transport with the current subscribers: SSE only while an SSE-backed topic needs it. */
    private settleTransport(): void {
        if (this.disposed) return;
        if (this.subscribers.size === 0) {
            this.transitionToIdle();
            return;
        }
        const needsSse = this.hasSseBackedSubscriber();
        if (!this.env.isVisible()) {
            if (this.state === 'idle' || !needsSse) this.pauseHidden();
            return;
        }
        if (!needsSse) {
            this.abortSse();
            this.clearTransportTimers();
            this.setState('polling');
            return;
        }
        if (!this.sseAvailable && (this.state === 'idle' || this.state === 'polling')) {
            this.enterPollingMode('degraded_polling', false);
        } else if (this.streamOutdated()) {
            // Coalesce subscriptions made in one tick (one React commit) into a single request
            this.connectQueued = true;
            queueMicrotask(() => {
                this.connectQueued = false;
                if (this.streamOutdated()) this.connectSse();
            });
        }
    }

    private streamOutdated(): boolean {
        return (
            !this.connectQueued &&
            (this.state === 'idle' ||
                this.state === 'polling' ||
                (isStreamingState(this.state) && this.buildStreamPath() !== this.activeStreamKey))
        );
    }

    private transitionToIdle(): void {
        this.abortSse();
        this.clearAllManagerTimers();
        this.stopAllSubscriberPolling();
        this.setState('idle');
        this.detachListeners?.();
        this.detachListeners = null;
    }

    private pauseHidden(): void {
        this.abortSse();
        this.clearAllManagerTimers();
        this.stopAllSubscriberPolling();
        this.setState('paused_hidden');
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
        if (this.disposed || !this.hasSseBackedSubscriber() || !this.env.isVisible()) return;
        for (const subscriber of this.subscribers.values()) {
            if (subscriber.sseBacked) this.stopSubscriberPolling(subscriber);
        }
        this.clearTransportTimers();
        this.abortSse();

        const path = this.buildStreamPath();
        this.activeStreamKey = path;
        const generation = ++this.streamGeneration;
        const controller = new AbortController();
        this.streamController = controller;
        this.setState('connecting');
        // The watchdog also bounds a request that never answers
        this.armWatchdog(controller, generation);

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
            if (!this.isStaleStream(generation, controller)) this.handleSseFailure();
            return;
        }

        if (this.isStaleStream(generation, controller)) return;

        const status = response.status;
        if (SSE_UNSUPPORTED_STATUSES.has(status)) {
            // No events endpoint on this deployment: poll for the rest of the session
            this.sseAvailable = false;
            this.publishSnapshot();
            this.enterPollingMode('degraded_polling', false);
            return;
        }
        if ((status >= 400 && status < 500) || (status === 503 && (await isFeatureDisabledResponse(response)))) {
            // Auth, rate limit or a switched-off bus: poll and probe again only slowly
            if (!this.isStaleStream(generation, controller)) this.enterPollingMode('degraded_polling', true);
            return;
        }
        const contentType = response.headers.get('Content-Type') ?? '';
        if (!response.ok || response.body === null || !contentType.toLowerCase().includes('text/event-stream')) {
            this.handleSseFailure();
            return;
        }

        this.consecutiveSseFailures = 0;
        this.setState('connected_sse');
        this.armWatchdog(controller, generation);

        const parser = createSseFrameParser();
        const decoder = new TextDecoder();
        const reader = response.body.getReader();
        // Fetch doubles may ignore the abort signal; release the reader explicitly
        controller.signal.addEventListener(
            'abort',
            () => {
                void reader.cancel().catch(() => {});
            },
            { once: true }
        );

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (this.isStaleStream(generation, controller)) return;
                if (!done) this.armWatchdog(controller, generation);
                const frames = done ? parser.flush() : parser.push(decoder.decode(value, { stream: true }));
                for (const frame of frames) {
                    // Lifecycle frames abort this stream themselves
                    if (frame.kind === 'event' && this.handleSseEventFrame(frame) === 'stop_stream') return;
                }
                if (done) break;
            }
        } catch {
            if (!this.isStaleStream(generation, controller)) this.handleSseFailure();
            return;
        } finally {
            if (this.streamGeneration === generation) {
                this.clearWatchdogTimer();
            }
        }

        if (!this.isStaleStream(generation, controller)) this.handleSseFailure();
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
            // Graceful server shutdown: not an error; wait retryAfterMs then reconnect
            this.abortSse();
            this.setState('reconnecting');
            this.scheduleReconnect(parseServerShutdownRetryMs(frame.data));
            return 'stop_stream';
        }

        if (frame.event === 'evicted') {
            // Exceeded per-user 3-connection cap: drop to passive polling, never fight for SSE
            this.enterPollingMode('evicted_passive', false);
            return 'stop_stream';
        }

        if (frame.event === 'sync.required') {
            const topics = parseSyncRequiredTopics(frame.data);
            for (const subscriber of this.subscribers.values()) {
                if (topics !== null && !topics.includes(subscriber.topic)) continue;
                if (subscriber.onSyncRequired !== undefined) {
                    subscriber.onSyncRequired();
                } else {
                    void this.runSubscriberPoll(subscriber);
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
            this.handleSseFailure();
        }, this.heartbeatTimeoutMs);
    }

    private scheduleReconnect(delayMs: number): void {
        this.clearReconnectTimer();
        this.cancelReconnectTimer = this.env.scheduleTimeout(() => {
            this.cancelReconnectTimer = null;
            this.connectSse();
        }, delayMs);
    }

    private handleSseFailure(): void {
        if (this.disposed || !this.hasSseBackedSubscriber()) return;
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
        this.setState('reconnecting');
        this.scheduleReconnect(Math.max(0, Math.round(baseDelay * jitterFactor)));
    }

    /**
     * Fallback polling for SSE-backed subscribers (poll-only subscribers keep their own
     * schedule). `resume` debounces by last poll time instead of honoring `immediatePoll`.
     */
    private enterPollingMode(
        modeState: 'degraded_polling' | 'evicted_passive',
        scheduleRecoveryProbe: boolean,
        resume = false
    ): void {
        this.abortSse();
        this.clearTransportTimers();

        if (!this.env.isVisible()) {
            this.setState('paused_hidden');
            return;
        }

        this.setState(modeState);
        for (const subscriber of this.subscribers.values()) {
            if (resume) {
                this.resumeSubscriberPolling(subscriber);
            } else if (subscriber.sseBacked) {
                this.startSubscriberPolling(subscriber, subscriber.immediatePoll);
            }
        }

        if (scheduleRecoveryProbe && this.sseAvailable && modeState === 'degraded_polling') {
            this.cancelRecoveryProbeTimer = this.env.scheduleTimeout(() => {
                this.cancelRecoveryProbeTimer = null;
                this.consecutiveSseFailures = 0;
                this.connectSse();
            }, this.sseRecoveryProbeMs);
        }
    }

    private shouldPoll(subscriber: InternalSubscriber): boolean {
        return (
            !this.disposed &&
            subscriber.pollIntervalMs > 0 &&
            this.subscribers.has(subscriber.id) &&
            this.env.isVisible() &&
            (!subscriber.sseBacked || isFallbackPollingState(this.state))
        );
    }

    private startSubscriberPolling(subscriber: InternalSubscriber, runImmediately: boolean): void {
        this.clearSubscriberPollTimer(subscriber);
        if (!this.shouldPoll(subscriber)) return;
        if (runImmediately) {
            void this.runSubscriberPoll(subscriber);
        } else {
            this.scheduleNextSubscriberPoll(subscriber, this.nextPollDelayMs(subscriber));
        }
    }

    /** Debounce rapid hide/show: poll now only when the last poll is older than minResumeGapMs. */
    private resumeSubscriberPolling(subscriber: InternalSubscriber): void {
        const elapsed =
            subscriber.lastPollAt === null ? this.minResumeGapMs : this.env.now() - subscriber.lastPollAt;
        if (elapsed >= this.minResumeGapMs) {
            this.startSubscriberPolling(subscriber, true);
        } else {
            this.scheduleNextSubscriberPoll(subscriber, this.minResumeGapMs - elapsed);
        }
    }

    private nextPollDelayMs(subscriber: InternalSubscriber): number {
        if (subscriber.consecutivePollErrors === 0) return subscriber.pollIntervalMs;
        const backedOff = subscriber.pollIntervalMs * 2 ** subscriber.consecutivePollErrors;
        return Math.min(subscriber.maxPollIntervalMs, backedOff);
    }

    private scheduleNextSubscriberPoll(subscriber: InternalSubscriber, delayMs: number): void {
        this.clearSubscriberPollTimer(subscriber);
        if (!this.shouldPoll(subscriber)) return;
        subscriber.pollTimerCancel = this.env.scheduleTimeout(() => {
            subscriber.pollTimerCancel = null;
            void this.runSubscriberPoll(subscriber);
        }, Math.max(0, delayMs));
    }

    private async runSubscriberPoll(subscriber: InternalSubscriber): Promise<void> {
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
            // Keep exactly one pending poll while polling applies (a manual refresh leaves the timer alone)
            if (subscriber.pollTimerCancel === null && this.shouldPoll(subscriber)) {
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

    private resumeAllPolling(): void {
        for (const subscriber of this.subscribers.values()) {
            this.resumeSubscriberPolling(subscriber);
        }
    }

    private handleVisibilityChange(): void {
        if (this.disposed || this.subscribers.size === 0) return;

        if (!this.env.isVisible()) {
            this.stopAllSubscriberPolling();
            this.clearTransportTimers();
            if (isStreamingState(this.state) && this.hiddenGraceMs > 0) {
                // A brief app switch keeps the stream; a longer absence pauses it
                this.cancelHiddenGraceTimer = this.env.scheduleTimeout(() => {
                    this.cancelHiddenGraceTimer = null;
                    if (!this.env.isVisible()) this.pauseHidden();
                }, this.hiddenGraceMs);
                return;
            }
            this.pauseHidden();
            return;
        }

        this.clearHiddenGraceTimer();
        if (isStreamingState(this.state)) {
            // The stream survived the grace window; only poll-only subscribers need to resume
            this.resumeAllPolling();
            return;
        }
        if (this.state !== 'paused_hidden') return;

        if (!this.hasSseBackedSubscriber()) {
            this.setState('polling');
            this.resumeAllPolling();
            return;
        }
        if (this.sseAvailable && this.consecutiveSseFailures < this.sseDegradeThreshold) {
            this.resumeAllPolling();
            this.clearResumeTimer();
            this.cancelResumeTimer = this.env.scheduleTimeout(() => {
                this.cancelResumeTimer = null;
                this.connectSse();
            }, this.minResumeGapMs);
            return;
        }
        this.enterPollingMode('degraded_polling', true, true);
    }

    private handleOnline(): void {
        if (this.state === 'degraded_polling' && this.sseAvailable && this.env.isVisible()) {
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

    /** Timers that drive the SSE transport (not the unsubscribe grace delay or the watchdog). */
    private clearTransportTimers(): void {
        this.clearReconnectTimer();
        this.clearHiddenGraceTimer();
        this.clearRecoveryProbeTimer();
        this.clearResumeTimer();
    }

    private clearAllManagerTimers(): void {
        this.clearTransportTimers();
        this.clearWatchdogTimer();
        this.clearIdleDelayTimer();
    }
}

export const createRealtimeManager = (options: RealtimeManagerOptions): RealtimeManager =>
    new RealtimeManager(options);
