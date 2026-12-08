/**
 * Live status and in-flight reply DTOs shared between the panel API and the
 * Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { ChatType, ErrorKind, VisibleChatAccess } from '../core/common.js';

export interface StatusChat {
    chatId: number;
    type: ChatType | null;
    title: string | null;
    username: string | null;
}

export type StatusMcpServerState = 'connected' | 'connecting' | 'degraded';

export interface StatusMcpServerView {
    readonly name: string;
    readonly toolCount: number;
    readonly state?: StatusMcpServerState;
    readonly consecutiveFailures?: number;
    readonly lastError?: string | null;
}

export interface StatusSchedulerView {
    readonly pendingCount: number;
    readonly runningCount: number;
    readonly nextRunAt: string | null;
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
