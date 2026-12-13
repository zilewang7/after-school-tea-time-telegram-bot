/**
 * Reply summary, reply detail, metrics, widgets, tool records, and capability
 * event DTOs shared between the panel API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { ErrorKind, MediaAttachment, PricingFlag } from '../core/common.js';

export interface ToolUsageView {
    name: string;
    count: number;
    failed: number;
}

/**
 * Joins a tool name and a usage detail in toolUsage, e.g.
 * `load_skill:history-sql` (audit P2-23). Provider-safe tool names never
 * contain it, so an entry carrying it is always a detail.
 */
export const TOOL_USAGE_DETAIL_SEPARATOR = ':';

/** The toolUsage entry name of one detail of a successful call */
export const toolUsageDetailName = (toolName: string, detail: string): string =>
    `${toolName}${TOOL_USAGE_DETAIL_SEPARATOR}${detail}`;

/** A detail entry labels a call already counted under its tool; it is not a call itself */
export const isToolUsageDetailName = (name: string): boolean => name.includes(TOOL_USAGE_DETAIL_SEPARATOR);

/** Executed calls in a toolUsage list: detail entries are left out of the total */
export const countToolUsageCalls = (
    usage: readonly { readonly name: string; readonly count: number }[]
): number => usage.reduce((total, entry) => (isToolUsageDetailName(entry.name) ? total : total + entry.count), 0);

export interface SourceView {
    uri: string;
    title: string | null;
}

export interface ToolCallLinkView {
    text: string;
    url: string;
}

export interface ToolCallView {
    name: string;
    argument: string | null;
    result: string | null;
    failed: boolean;
    ms: number | null;
    links: ToolCallLinkView[];
}

export interface SearchGroundingView {
    queries: string[];
    imageQueries: string[];
    sources: SourceView[];
}

export interface ToolRecords {
    mode: string | null;
    toolUsage: ToolUsageView[];
    calls: string[];
    callLog: ToolCallView[];
    toolCallsTruncated: number;
    sources: SourceView[];
    codeInterpreter: string[];
    searches: SearchGroundingView[];
}

export interface AgentToolCallRecord {
    name: string;
    argument?: string;
    result?: string;
    failed?: boolean;
    ms?: number;
    links?: ToolCallLinkView[];
}

export interface AgentStats {
    mode?: string;
    reasoningTokens?: number;
    toolUsage?: Array<{ name: string; count: number; failed?: number }>;
    toolCalls?: AgentToolCallRecord[];
    toolCallsTruncated?: number;
    codeInterpreterSummary?: string[];
}

/** The tree node's summary of a reply's current version */
export interface ReplySummary {
    firstMessageId: number;
    versionCount: number;
    currentVersion: number | null;
    model: string | null;
    text: string | null;
    thinkingText: string | null;
    toolSummary: ToolUsageView[];
    errorMessage: string | null;
    wasStoppedByUser: boolean;
    media: MediaAttachment[];
    richAnswerMarkdown?: string;
}

export type ReplyOutcome = 'ok' | 'error' | 'stopped' | 'empty';

export const CAPABILITY_EVENT_KINDS = [
    'effort_rejected',
    'thinking_budget_fallback',
    'tools_rejected',
    'media_rejected',
    'max_tokens_downgraded',
    'output_truncated',
] as const;

export type CapabilityEventKind = (typeof CAPABILITY_EVENT_KINDS)[number];

export type CapabilityEvent =
    | { readonly kind: 'effort_rejected'; readonly effort: string; readonly fallback?: string | null }
    | { readonly kind: 'thinking_budget_fallback'; readonly from?: string | null }
    | { readonly kind: 'tools_rejected' }
    | { readonly kind: 'media_rejected'; readonly modality?: string | null }
    | { readonly kind: 'max_tokens_downgraded'; readonly from: number; readonly to: number }
    | { readonly kind: 'output_truncated'; readonly reason?: string | null; readonly limit?: number | null };

/** One version's reply_metrics row, as the reply detail shows it */
export interface ReplyMetric {
    id: number;
    versionId: number;
    model: string;
    platform: string;
    route: string | null;
    commandType: string;
    isRetry: boolean;
    startedAt: string;
    requestStartedAt: string | null;
    firstChunkAt: string | null;
    finishedAt: string;
    firstChunkMs: number | null;
    durationMs: number;
    outcome: ReplyOutcome;
    errorKind: ErrorKind | null;
    errorSummary: string | null;
    rounds: number | null;
    toolCalls: number;
    toolFailures: number;
    toolUsage: readonly ToolUsageView[];
    promptTokens: number | null;
    cachedTokens: number | null;
    cacheWriteTokens: number | null;
    outputTokens: number | null;
    thoughtsTokens: number | null;
    imageOutputTokens: number | null;
    contextMessages: number | null;
    contextImages: number | null;
    textChars: number | null;
    thinkingChars: number | null;
    hasImage: boolean;
    imageCount: number;
    hasSticker: boolean;
    hasFile: boolean;
    roundRetries: number | null;
    tierRequested: 'priority' | null;
    priorityRounds: number | null;
    priorityPromptTokens: number | null;
    priorityCachedTokens: number | null;
    priorityOutputTokens: number | null;
    resumedRounds: number | null;
    checkpointRounds: number | null;
    thinkingEffortRequested: string | null;
    thinkingEffortSent: string | null;
    thinkingEffortFallback: string | null;
    costUsd: number | null;
    imageCostUsd: number | null;
    imageGenerations: number;
    pricing: PricingFlag;
    priorityAtStandardPrice: boolean;
    catalogVersion: string | null;
    capabilityEvents: readonly CapabilityEvent[];
    /** Members only; omitted for observers */
    triggerUserId?: number | null;
}

export type WidgetDeliveredAs = 'widget' | 'link';

export interface ReplyAttachment {
    kind: 'image' | 'sticker' | 'file' | 'widget';
    mimeType: string | null;
    sizeBytes: number;
    deliveredAs?: WidgetDeliveredAs;
    hasImage?: boolean;
}

export interface ReplyWidget {
    mode: 'a2ui' | 'html';
    htmlBytes: number;
    zlibBytes: number;
    deliveredAs: WidgetDeliveredAs;
    viewUrl: string;
    imageUrl: string;
    shareUrl: string | null;
    expiresAt: string;
}

export interface ReplyVersion {
    versionId: number;
    createdAt: string;
    model: string | null;
    text: string;
    thinkingText: string | null;
    tools: ToolRecords;
    agentStats: AgentStats | null;
    errorMessage: string | null;
    wasStoppedByUser: boolean;
    attachments: ReplyAttachment[];
    media: MediaAttachment[];
    richAnswerMarkdown?: string;
    widget?: ReplyWidget;
    hasModelParts: boolean;
    metrics: ReplyMetric | null;
}

export interface ReplyDetail {
    firstMessageId: number;
    userMessageId: number;
    rootId: number | null;
    commandType: string | null;
    generating: boolean;
    versionCount: number;
    currentVersion: number | null;
    versions: ReplyVersion[];
    /** Members only; omitted for observers */
    triggerUserId?: number | null;
}
