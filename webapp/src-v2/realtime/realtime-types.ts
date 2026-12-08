import { match } from 'ts-pattern';
import type { PanelSseEnvelope, PanelSseTopic } from '../contracts';

/** Simplified transport mode exposed to UI badges and early v2 stubs. */
export type RealtimeMode = 'idle' | 'sse' | 'polling';

/** Full RealtimeManager state machine per architecture spec §1.2(3) & M1. */
export type RealtimeConnectionState =
    | 'idle'
    | 'connecting'
    | 'connected_sse'
    | 'reconnecting'
    | 'evicted_passive'
    | 'degraded_polling'
    | 'paused_hidden';

export const PANEL_SSE_SYSTEM_EVENTS = ['sync.required', 'server.shutdown', 'evicted', 'reconnect'] as const;

export type PanelSseSystemEvent = (typeof PANEL_SSE_SYSTEM_EVENTS)[number];

export const realtimeModeOf = (state: RealtimeConnectionState): RealtimeMode =>
    match(state)
        .returnType<RealtimeMode>()
        .with('idle', 'paused_hidden', () => 'idle')
        .with('connecting', 'connected_sse', 'reconnecting', () => 'sse')
        .with('degraded_polling', 'evicted_passive', () => 'polling')
        .exhaustive();

export interface RealtimeSnapshot {
    readonly state: RealtimeConnectionState;
    readonly mode: RealtimeMode;
    readonly sseAvailable: boolean;
    readonly consecutiveFailures: number;
    readonly lastEventId: string | null;
    readonly activeSubscriberCount: number;
}

export interface RealtimeEnvironment {
    readonly now: () => number;
    readonly isVisible: () => boolean;
    readonly subscribeVisibility: (listener: () => void) => () => void;
    readonly subscribeOnline: (listener: () => void) => () => void;
    readonly scheduleTimeout: (callback: () => void, delayMs: number) => () => void;
    readonly random: () => number;
}

export interface RealtimeSubscription {
    readonly topic: PanelSseTopic;
    readonly chatId?: number | null;
    readonly pollIntervalMs: number;
    readonly maxPollIntervalMs?: number;
    /** Run an immediate poll when entering degraded polling (default false). */
    readonly immediatePoll?: boolean;
    readonly filter?: (envelope: PanelSseEnvelope) => boolean;
    readonly onEvent?: (envelope: PanelSseEnvelope) => void;
    readonly onPoll: (signal: AbortSignal) => void | Promise<void>;
    readonly onSyncRequired?: () => void;
}

export interface SseCommentFrame {
    readonly kind: 'comment';
    readonly comment: string;
}

export interface SseEventFrame {
    readonly kind: 'event';
    readonly event: string;
    readonly data: string;
    readonly id: string | null;
    readonly retryMs: number | null;
}

export type SseFrame = SseCommentFrame | SseEventFrame;
