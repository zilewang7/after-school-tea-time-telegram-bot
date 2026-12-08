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

export interface PanelSseEnvelope<T extends string = string, P = unknown> {
    readonly id: string;
    readonly topic: PanelSseTopic;
    readonly type: T;
    readonly at: string;
    readonly chatId: number | null;
    readonly payload: P;
}
