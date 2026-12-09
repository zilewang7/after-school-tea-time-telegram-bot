/**
 * Real-time SSE envelope and topic vocabulary shared between the panel event
 * bus, Hono SSE routes, and the Mini App realtime client.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export const PANEL_SSE_TOPICS = ['reply', 'task', 'studio', 'ops'] as const;

export type PanelSseTopic = (typeof PANEL_SSE_TOPICS)[number];

const PANEL_SSE_TOPIC_SET: ReadonlySet<string> = new Set(PANEL_SSE_TOPICS);

export const isPanelSseTopic = (value: string): value is PanelSseTopic => PANEL_SSE_TOPIC_SET.has(value);

export const PANEL_SSE_EVENT_TYPES = [
    'reply.lifecycle',
    'reply.error',
    'task.changed',
    'studio.job',
    'ops.status',
    'sync.required',
    'server.shutdown',
    'evicted',
    'reconnect',
] as const;

export type PanelSseEventType = (typeof PANEL_SSE_EVENT_TYPES)[number];

export interface PanelSseEnvelope<T extends string = string, P = unknown> {
    readonly id: string;
    readonly topic: PanelSseTopic;
    readonly type: T;
    readonly at: string;
    readonly chatId: number | null;
    readonly payload: P;
}

export interface ReplyLifecycleEventPayload {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly rootId: number | null;
    readonly model: string | null;
    readonly phase: string;
    readonly statusLine: string | null;
    readonly finished?: boolean;
    readonly outcome?: string;
    readonly errorKind?: string;
}

export interface ReplyErrorEventPayload {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly model: string | null;
    readonly errorKind: string;
    readonly errorSummary: string;
}

export type TaskChangedAction = 'created' | 'updated' | 'toggled' | 'deleted' | 'cancelled' | 'fired';

export interface TaskChangedEventPayload {
    readonly chatId: number;
    readonly taskId: number;
    readonly action: TaskChangedAction;
    readonly status: string;
    readonly nextRunAt: string | null;
}

export interface StudioJobEventPayload {
    readonly chatId: number;
    readonly jobId: string;
    readonly kind: 'image' | 'video';
    readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
    readonly progress?: number | null;
    readonly stage?: string | null;
    readonly queuePosition?: number | null;
    readonly errorMessage?: string | null;
    readonly mediaCount?: number;
}

export type OpsStatusEventKind =
    | 'mcp'
    | 'cleanup'
    | 'resumable'
    | 'active_replies'
    | 'emergency_stop'
    | 'catalog'
    | 'status';

export interface OpsStatusEventPayload {
    readonly kind: OpsStatusEventKind;
    readonly summary: string;
}

export interface SyncRequiredEventPayload {
    readonly reason: 'buffer_evicted' | 'reconnected';
    readonly topics: readonly PanelSseTopic[];
}

export interface ReconnectEventPayload {
    readonly reason: 'max_lifetime';
}

export interface EvictedEventPayload {
    readonly reason: 'connection_limit_exceeded';
}

export interface ServerShutdownEventPayload {
    readonly retryAfterMs: number;
}

export interface ThinkingStreamSnapshotPayload {
    readonly offset: number;
    readonly text: string;
    readonly truncated: boolean;
    readonly done: boolean;
}

export interface ThinkingStreamChunkPayload {
    readonly offset: number;
    readonly delta: string;
    readonly truncated: boolean;
}

export interface ThinkingStreamDonePayload {
    readonly offset: number;
    readonly truncated: boolean;
}
