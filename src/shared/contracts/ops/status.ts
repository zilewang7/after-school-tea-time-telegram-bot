/**
 * Live status and in-flight reply DTOs shared between the panel API and the
 * Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { ChatType, ErrorKind, PlatformType, VisibleChatAccess } from '../core/common.js';

export interface StatusChat {
    chatId: number;
    type: ChatType | null;
    title: string | null;
    username: string | null;
}

export type StatusMcpServerState = 'connected' | 'connecting' | 'degraded';

export interface StatusMcpToolView {
    readonly name: string;
    readonly description?: string | null;
    readonly excludePlatforms?: readonly PlatformType[];
}

export interface StatusMcpServerView {
    readonly name: string;
    readonly toolCount: number;
    readonly state?: StatusMcpServerState;
    readonly consecutiveFailures?: number;
    readonly lastError?: string | null;
    readonly excludePlatforms?: readonly PlatformType[];
    readonly tools?: readonly StatusMcpToolView[];
}

export interface StatusSchedulerView {
    readonly pendingCount: number;
    readonly runningCount: number;
    readonly nextRunAt: string | null;
}

export interface ProcessMemoryUsageView {
    readonly rssMb: number;
    readonly heapUsedMb: number;
}

export interface ProcessStatus {
    online: true;
    startedAt: string;
    uptimeSeconds: number;
    version: string | null;
    testInstance: boolean;
    globalDefaultModel: string;
    globalDefaultModelSource: 'panel' | 'env';
    mcpServers: readonly StatusMcpServerView[];
    lastCleanup: { readonly finishedAt: string; readonly elapsedMs: number; readonly summary: string } | null;
    scheduler?: StatusSchedulerView;
    resumableReplies: number;
    memory?: ProcessMemoryUsageView;
}

/** preparing: waiting for media / building context; waiting: request out; streaming: chunk arrived */
export type ReplyPhase = 'preparing' | 'waiting' | 'streaming';

export interface TriggerSummary {
    messageId: number;
    authorName: string;
    text: string;
}

export interface ActiveReply {
    chat: StatusChat;
    access: VisibleChatAccess;
    firstMessageId: number;
    userMessageId: number;
    model: string;
    platform: string;
    commandType: string;
    isRetry: boolean;
    startedAt: string;
    elapsedMs: number;
    phase: ReplyPhase;
    statusLine: string | null;
    trigger: TriggerSummary | null;
}

export interface StatusError {
    at: string;
    chat: StatusChat;
    access: VisibleChatAccess;
    model: string;
    errorKind: ErrorKind;
    errorSummary: string;
    firstMessageId: number;
}

export interface StatusResponse {
    serverTime: string;
    process: ProcessStatus | null;
    active: readonly ActiveReply[];
    recentErrors: readonly StatusError[];
    resumableReplies: number;
}

/** Lightweight live reply entry returned by GET /api/chats/:chatId/active-replies */
export interface ChatActiveReply {
    chatId: number;
    firstMessageId: number;
    model: string;
    startedAt: string;
    phase: ReplyPhase;
    statusLine: string | null;
}

export interface ChatActiveRepliesResponse {
    serverTime: string;
    active: readonly ChatActiveReply[];
}

// ---- Owner Ops Diagnostics Center (Batch 2D / §3.11) ----------------------

export type OpsDependencyKey = 'comfy' | 'luoxu' | 'searxng' | 'tgsConverter' | 'widgetRender' | 'gcs';

export type OpsDependencyStatus = 'ok' | 'degraded' | 'down' | 'disabled';

export interface OpsDependencyProbeView {
    readonly key: OpsDependencyKey;
    readonly label: string;
    readonly configured: boolean;
    readonly status: OpsDependencyStatus;
    readonly latencyMs: number | null;
    readonly detail: string | null;
    readonly extra?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface OpsPlatformReadinessView {
    readonly platform: PlatformType;
    readonly configured: boolean;
    readonly modelCount: number;
    readonly priorityPaygoAvailable?: boolean;
}

export interface OpsStorageWatermarkView {
    readonly sqliteBytes: number | null;
    readonly sqliteWalBytes: number | null;
    readonly sqliteShmBytes?: number | null;
    readonly mediaBlobBytes: number | null;
    readonly mediaBlobFiles: number | null;
    readonly mediaBlobMaxBytes?: number;
    readonly workspaceFiles: number;
    readonly workspaceBytes: number;
    readonly workspaceMaxGlobalBytes: number;
    readonly mediaCacheRows: number;
    readonly mediaCacheBytes?: number;
}

/** GET /api/ops/dependencies (owner-only, 30s cached with ?refresh=1) */
export interface OpsDependenciesResponse {
    readonly checkedAt: string;
    readonly cached: boolean;
    readonly dependencies: readonly OpsDependencyProbeView[];
    readonly platforms: readonly OpsPlatformReadinessView[];
    readonly storage: OpsStorageWatermarkView;
    readonly resumableReplies: number;
}

/** GET /api/ops/config-summary (owner-only, strictly sanitized, zero secrets) */
export interface OpsConfigSummaryResponse {
    readonly instance: {
        readonly testInstance: boolean;
        readonly timeZone: string;
        readonly allowedChatCount: number;
        readonly webLoginEnabled: boolean;
        readonly shareEnabled: boolean;
        readonly thinkingLinkEnabled: boolean;
        readonly searchLinkEnabled: boolean;
        readonly toolLogLinkEnabled: boolean;
    };
    readonly features: {
        readonly geminiClientTools: boolean;
        readonly imageTools: boolean;
        readonly imageReverseSearch: boolean;
        readonly historyTools: boolean;
        readonly historyChatCount: number;
        readonly stickerTools: boolean;
        readonly fileTools: boolean;
        readonly harnessIssues: boolean;
        readonly widgetAllowHtml: boolean;
        readonly widgetGroupFallback: boolean;
    };
    readonly quotas: {
        readonly workspaceMaxFileBytes: number;
        readonly workspaceMaxConversationBytes: number;
        readonly workspaceMaxFiles: number;
        readonly workspaceMaxGlobalBytes: number;
        readonly notepadMaxEntries: number;
        readonly notepadMaxChatChars: number;
        readonly schedulerMaxPerChat: number;
        readonly schedulerMaxPerUser: number;
        readonly schedulerMaxGlobal: number;
    };
}

export type OpsWidgetProbeMode = 'readiness' | 'send';

/** POST /api/ops/widget-probe */
export interface OpsWidgetProbeRequest {
    readonly mode?: OpsWidgetProbeMode;
    readonly chatId?: number;
}

export interface OpsWidgetProbeRootResult {
    readonly available: boolean;
    readonly detail: string;
}

export interface OpsWidgetProbeRendererResult {
    readonly configured: boolean;
    readonly ok: boolean;
    readonly detail: string;
}

export interface OpsWidgetProbeSendResult {
    readonly chatId: number;
    readonly ok: boolean;
    readonly detail: string;
}

export interface OpsWidgetProbeResponse {
    readonly checkedAt: string;
    readonly mode: OpsWidgetProbeMode;
    readonly apiRoot: string;
    readonly cloud: OpsWidgetProbeRootResult;
    readonly local: OpsWidgetProbeRootResult | null;
    readonly renderer: OpsWidgetProbeRendererResult;
    readonly sendResult?: OpsWidgetProbeSendResult;
}

/** POST /api/ops/active-replies/:chatId/:firstMessageId/stop (Decision 4A) */
export interface OpsStopActiveReplyResponse {
    readonly ok: true;
    readonly stopped: boolean;
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly message: string;
}
