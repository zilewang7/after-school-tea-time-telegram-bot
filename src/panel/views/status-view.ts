/**
 * GET /api/status as the API returns it (design §6.6): process facts (owner
 * only), the replies being generated and the recent reply errors, both
 * filtered to the chats the requester can see. Members see what a live reply
 * answers (author and first 40 characters); observers never do.
 *
 * Units: times are ISO strings, durations milliseconds / seconds as named.
 */
import { listMcpServerStatuses } from '../../ai/mcp/index.js';
import { isTestInstance } from '../../config/instance.js';
import type { ChatRow } from '../../db/queries/panel-registry.js';
import type { ChatType } from '../../shared/contracts/core/common.js';
import type {
    ChatActiveRepliesResponse,
    ChatActiveReply,
    ProcessMemoryUsageView,
    StatusMcpServerView,
    StatusSchedulerView,
} from '../../shared/contracts/ops/status.js';
import { getGlobalDefaultModel, getGlobalDefaultModelSource } from '../../services/chat-settings-service.js';
import { getLastCleanupRun } from '../../services/cleanup-status.js';
import type { BotMessageSession } from '../../services/bot-message-service.js';
import type { RecentReplyError } from '../../services/recent-reply-errors.js';
import { summarizeErrorMessage, type ErrorKind } from '../../shared/error-kind.js';
import { countResumableReplies } from '../../state.js';
import type { TriggerSummary } from '../queries/trigger-messages.js';
import type { VisibleAccess } from '../types.js';

export interface ProcessStatusView {
    /** Always true: an answer means the bot process is up */
    readonly online: true;
    readonly startedAt: string;
    readonly uptimeSeconds: number;
    /** Short commit hash; null = unknown (the test image has no git) */
    readonly version: string | null;
    readonly testInstance: boolean;
    readonly globalDefaultModel: string;
    readonly globalDefaultModelSource: 'panel' | 'env';
    /** Configured MCP servers with live connection health state */
    readonly mcpServers: readonly StatusMcpServerView[];
    /** The last hourly cleanup of this process; null until the first one */
    readonly lastCleanup: { readonly finishedAt: string; readonly elapsedMs: number; readonly summary: string } | null;
    /** Persistent scheduler summary for owner ops visibility */
    readonly scheduler?: StatusSchedulerView;
    /** Interrupted replies holding in-memory continue checkpoints */
    readonly resumableReplies: number;
    /** Process RSS and V8 heap usage in MiB */
    readonly memory: ProcessMemoryUsageView;
}

export interface StatusChatView {
    readonly chatId: number;
    readonly type: ChatType | null;
    /** Group title or private chat user's name; null until known */
    readonly title: string | null;
    readonly username: string | null;
}

/**
 * - preparing: waiting for media / building the context, no request yet
 * - waiting: the request is out, no text or thinking yet
 * - streaming: the first chunk arrived
 */
export type ReplyPhase = 'preparing' | 'waiting' | 'streaming';

export interface ActiveReplyView {
    readonly chat: StatusChatView;
    readonly access: VisibleAccess;
    readonly firstMessageId: number;
    readonly userMessageId: number;
    readonly model: string;
    readonly platform: string;
    readonly commandType: string;
    readonly isRetry: boolean;
    readonly startedAt: string;
    readonly elapsedMs: number;
    readonly phase: ReplyPhase;
    /** The tool status the reply shows right now, e.g. 「🎨 正在画图…」; null when no tool runs */
    readonly statusLine: string | null;
    /** Members only; always null for observers */
    readonly trigger: TriggerSummary | null;
}

export interface StatusErrorView {
    readonly at: string;
    readonly chat: StatusChatView;
    readonly access: VisibleAccess;
    readonly model: string;
    readonly errorKind: ErrorKind;
    readonly errorSummary: string;
    readonly firstMessageId: number;
}

export interface StatusResponse {
    readonly serverTime: string;
    /** Owner only; null for everyone else */
    readonly process: ProcessStatusView | null;
    /** Longest running first */
    readonly active: readonly ActiveReplyView[];
    /** Newest first, at most 50 (in memory: emptied by a restart) */
    readonly recentErrors: readonly StatusErrorView[];
    /** Interrupted replies holding in-memory continue checkpoints */
    readonly resumableReplies: number;
}

const bytesToMb = (bytes: number): number => Math.round((bytes / (1024 * 1024)) * 10) / 10;

export const buildProcessStatus = (
    info: { startedAt: Date; version: string | null },
    now: Date,
    scheduler?: StatusSchedulerView,
    resumableReplies: number = countResumableReplies(now.getTime())
): ProcessStatusView => {
    const cleanup = getLastCleanupRun();
    const memoryUsage = process.memoryUsage();
    return {
        online: true,
        startedAt: info.startedAt.toISOString(),
        uptimeSeconds: Math.max(0, Math.floor((now.getTime() - info.startedAt.getTime()) / 1000)),
        version: info.version,
        testInstance: isTestInstance(),
        globalDefaultModel: getGlobalDefaultModel(),
        globalDefaultModelSource: getGlobalDefaultModelSource(),
        mcpServers: listMcpServerStatuses().map((server) => ({
            name: server.name,
            toolCount: server.toolCount,
            state: server.state,
            consecutiveFailures: server.consecutiveFailures,
            lastError: server.lastError === null ? null : summarizeErrorMessage(server.lastError),
            excludePlatforms: server.excludePlatforms,
            tools: server.tools,
        })),
        lastCleanup:
            cleanup === null
                ? null
                : { finishedAt: cleanup.finishedAt.toISOString(), elapsedMs: cleanup.elapsedMs, summary: cleanup.summary },
        ...(scheduler === undefined ? {} : { scheduler }),
        resumableReplies,
        memory: {
            rssMb: bytesToMb(memoryUsage.rss),
            heapUsedMb: bytesToMb(memoryUsage.heapUsed),
        },
    };
};

export const toStatusChatView = (chatId: number, chat: ChatRow | undefined): StatusChatView => ({
    chatId,
    type: chat?.type ?? null,
    title: chat?.title ?? null,
    username: chat?.username ?? null,
});

const phaseOf = (session: BotMessageSession): ReplyPhase => {
    if (session.metrics.requestStartedAt === null) return 'preparing';
    return session.metrics.firstChunkAt === null ? 'waiting' : 'streaming';
};

export const toActiveReplyView = (input: {
    session: BotMessageSession;
    chat: StatusChatView;
    access: VisibleAccess;
    trigger: TriggerSummary | null;
    now: Date;
}): ActiveReplyView => {
    const { session, access, now } = input;
    return {
        chat: input.chat,
        access,
        firstMessageId: session.firstMessageId,
        userMessageId: session.userMessageId,
        model: session.model,
        platform: session.metrics.platform,
        commandType: session.metrics.commandType,
        isRetry: session.isRetry,
        startedAt: session.metrics.startedAt.toISOString(),
        elapsedMs: Math.max(0, now.getTime() - session.metrics.startedAt.getTime()),
        phase: phaseOf(session),
        statusLine: session.statusLine,
        trigger: access === 'member' ? input.trigger : null,
    };
};

export const toChatActiveReplyView = (session: BotMessageSession): ChatActiveReply => ({
    chatId: session.chatId,
    firstMessageId: session.firstMessageId,
    model: session.model,
    startedAt: session.metrics.startedAt.toISOString(),
    phase: phaseOf(session),
    statusLine: session.statusLine,
});

export type { ChatActiveRepliesResponse, ChatActiveReply };

export const toStatusErrorView = (entry: RecentReplyError, chat: StatusChatView, access: VisibleAccess): StatusErrorView => ({
    at: entry.at.toISOString(),
    chat,
    access,
    model: entry.model,
    errorKind: entry.errorKind,
    errorSummary: entry.errorSummary,
    firstMessageId: entry.firstMessageId,
});
