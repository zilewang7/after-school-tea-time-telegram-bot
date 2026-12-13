/**
 * Phase 3 executor for `mode: 'agent'` scheduled tasks: wakes up a real
 * streaming AI reply turn detached from any inbound `grammy.Context`.
 *
 * Isolation & safety guarantees:
 * - Uses `commandType: 'scheduled'` so `interjection-router` (which only accepts
 *   `'chat'`) is strictly isolated and never absorbs group replies as interjections.
 * - Uses synthetic `userMessageId = 0` on `BotResponse` (never colliding with
 *   real user message ids or `edited_message` triggers), while writing the real
 *   `targetMessageId` (or null) to `telegram_messages.replyToId` via
 *   `writeBotMessageRow` so group members replying to the scheduled message
 *   attach seamlessly to the conversation tree.
 * - Passes `spawnDepth: 1` to `createReplyTools` / `resolveToolAvailability` to
 *   unconditionally disable `schedule_task` (anti-recursion guard) while keeping
 *   `buildStaticPromptOptions` byte-consistent with the declared tools.
 * - Tightens client tool-loop budget (`120_000ms` tool time / `300_000ms` wall)
 *   and bridges `context.signal` (graceful shutdown) into `streamController.abort()`.
 */
import type { Api } from 'grammy';
import { match } from 'ts-pattern';
import {
    buildStaticSystemPrompt,
    capabilitiesOf,
    isOpenCodeGoModel,
    logReplyTraits,
    openCodeGoSessionId,
    resolveRuntimeTraits,
} from '../ai/index.js';
import { isImageOutputModel } from '../ai/model-kinds.js';
import type { ContextUser } from '../ai/types.js';
import { getMessage } from '../db/index.js';
import type { Message } from '../db/messageDTO.js';
import { findChat } from '../db/queries/panel-registry.js';
import { findTelegramUsersByIds } from '../db/queries/user-queries.js';
import { snapshotReplySettings } from '../services/chat-settings-service.js';
import { resolveReplyAddendum } from '../services/prompt-templates-service.js';
import {
    addCapabilityEvent,
    recordContextSize,
    recordImageGeneration,
    recordThinkingEffort,
    setCatalogVersion,
} from '../services/reply-metrics-draft.js';
import { formatScheduledTimeLocal } from '../services/scheduler-cron.js';
import type {
    TaskExecutionContext,
    TaskExecutionResult,
} from '../services/scheduler-engine.js';
import type { ScheduledTask } from '../services/scheduler-service.js';
import { countCodePoints } from '../shared/code-points.js';
import { isErr, to } from '../shared/result.js';
import {
    createProactiveReplyTransport,
    transportChatTitleOf,
    type ReplyTransportChat,
} from '../telegram/reply-transport.js';
import type { WidgetChatType } from '../telegram/widget-link-fallback.js';
import { buildScheduledContext } from './context-builder.js';
import { runStreamedAttempt } from './execute-reply-turn.js';
import { priorityRequestOf } from './priority-request.js';
import {
    createChatContextFromTransport,
    handleResponseError,
} from './response-handler.js';
import { buildStaticPromptOptions } from './static-prompt-options.js';
import { thinkingRequestOf } from './thinking-request.js';
import { buildReplyToolContext, createReplyTools } from './tools/index.js';
import { appendWorkspaceTailForReply } from './workspace/workspace-tail.js';

/** Tightened tool-time budget for autonomous scheduled agent turns (120s vs interactive 600s) */
export const SCHEDULED_AGENT_TOOL_DEADLINE_MS = 120_000;
/** Tightened wall-clock ceiling for autonomous scheduled agent turns (5m vs interactive 20m) */
export const SCHEDULED_AGENT_TOOL_WALL_MS = 300_000;
/** Synthetic BotResponse.userMessageId that never collides with real positive Telegram message ids */
export const SYNTHETIC_SCHEDULED_USER_MESSAGE_ID = 0;
/** Only note late delivery on one-off wakeups delayed by >= 5 minutes */
const LATE_NOTICE_THRESHOLD_MS = 5 * 60_000;

export interface ScheduledAgentTurnDependencies {
    readonly api: Api;
    readonly classifyError: (error: unknown) => TaskExecutionResult;
}

const toError = (error: unknown): Error =>
    error instanceof Error ? error : new Error(String(error));

const normalizeChatType = (rawType: string | undefined, chatId: number): WidgetChatType => {
    if (
        rawType === 'private' ||
        rawType === 'group' ||
        rawType === 'supergroup' ||
        rawType === 'channel'
    ) {
        return rawType;
    }
    return chatId > 0 ? 'private' : 'supergroup';
};

const resolveTransportChat = async (chatId: number): Promise<ReplyTransportChat> => {
    const row = await findChat(chatId).catch(() => null);
    const type = normalizeChatType(row?.type, chatId);
    const title = row?.title ?? undefined;
    return {
        id: chatId,
        type,
        ...(title !== undefined && title !== '' ? { title } : {}),
    };
};

const resolveAnchorMessage = async (task: ScheduledTask): Promise<Message | null> => {
    const candidates: number[] = [];
    if (task.targetMessageId !== null && task.targetMessageId > 0) {
        candidates.push(task.targetMessageId);
    }
    if (
        task.sourceMessageId !== null &&
        task.sourceMessageId > 0 &&
        !candidates.includes(task.sourceMessageId)
    ) {
        candidates.push(task.sourceMessageId);
    }
    if (
        task.sourceRootId !== null &&
        task.sourceRootId > 0 &&
        !candidates.includes(task.sourceRootId)
    ) {
        candidates.push(task.sourceRootId);
    }
    for (const candidateId of candidates) {
        const message = await getMessage(task.chatId, candidateId).catch(() => null);
        if (message !== null) return message;
    }
    return null;
};

const describeScheduleKind = (task: ScheduledTask): string =>
    match(task.scheduleKind)
        .with('once', () => '一次性')
        .with('interval', () => `周期（每 ${Math.round((task.intervalSeconds ?? 0) / 60)} 分钟）`)
        .with('cron', () => `周期（cron: ${task.cronExpr ?? ''}）`)
        .exhaustive();

const escapeLinkLabel = (label: string): string =>
    label.replace(/([\\[\]])/g, '\\$1').replace(/\s+/g, ' ').trim();

interface ScheduledParticipants {
    readonly extraUsers: readonly ContextUser[];
    readonly creatorLabel: string;
    readonly mentionMarkdownList: readonly string[];
}

const loadScheduledParticipants = async (
    task: ScheduledTask
): Promise<ScheduledParticipants> => {
    const lookupIds = new Set<number>(task.targetUserIds);
    if (task.creatorUserId !== null && task.creatorUserId > 0) {
        lookupIds.add(task.creatorUserId);
    }
    const rows =
        lookupIds.size > 0
            ? await findTelegramUsersByIds([...lookupIds]).catch(() => [])
            : [];
    const byId = new Map(rows.map((row) => [row.userId, row]));

    const extraUsers: ContextUser[] = [];
    for (const userId of lookupIds) {
        const row = byId.get(userId);
        const fallback = task.targetFallbackNames[String(userId)];
        const firstName = row?.firstName?.trim() || fallback?.trim() || `用户${userId}`;
        extraUsers.push({
            userId,
            ...(row?.username ? { username: row.username } : {}),
            firstName,
            ...(row?.lastName ? { lastName: row.lastName } : {}),
            ...(row?.isBot !== null && row?.isBot !== undefined ? { isBot: row.isBot } : {}),
            mentionedOnly: true,
        });
    }

    const creatorRow =
        task.creatorUserId !== null ? byId.get(task.creatorUserId) : undefined;
    const creatorLabel =
        task.creatorUserId === null
            ? '未知'
            : `${creatorRow?.firstName?.trim() || task.targetFallbackNames[String(task.creatorUserId)]?.trim() || `用户${task.creatorUserId}`}（id ${task.creatorUserId}）`;

    const mentionMarkdownList: string[] = [];
    for (const userId of task.targetUserIds) {
        const row = byId.get(userId);
        const rawName =
            row?.firstName?.trim() ||
            task.targetFallbackNames[String(userId)]?.trim() ||
            (row?.username ? `@${row.username}` : `用户${userId}`);
        const safeLabel = escapeLinkLabel(rawName) || `用户${userId}`;
        mentionMarkdownList.push(`[${safeLabel}](tg://user?id=${userId})`);
    }

    return { extraUsers, creatorLabel, mentionMarkdownList };
};

const buildScheduledWakeupPrompt = (
    task: ScheduledTask,
    participants: ScheduledParticipants,
    delayMs: number,
    hasAnchorContext: boolean
): string => {
    const scheduledLocal = formatScheduledTimeLocal(task.nextRunAt, task.timezone);
    const lines: string[] = [
        `[system] 定时任务 #${task.id} 已到点自动唤醒（AI 会话模式，请直接面向聊天室自然回复）。`,
        `- 任务标题：${task.title}`,
        `- 计划时间：${scheduledLocal}`,
        `- 触发类型：${describeScheduleKind(task)}`,
        `- 创建者：${participants.creatorLabel}`,
    ];
    if (task.scheduleKind === 'once' && delayMs >= LATE_NOTICE_THRESHOLD_MS) {
        const lateMinutes = Math.max(1, Math.round(delayMs / 60_000));
        lines.push(`- 延迟送达提示：本次因服务重启或排队比预定时间晚了约 ${lateMinutes} 分钟`);
    }
    if (participants.mentionMarkdownList.length > 0) {
        lines.push(
            `- 需要提及（@）的成员（请在回复中直接保留这些可点击提及链接）：${participants.mentionMarkdownList.join(' ')}`
        );
    }
    if (task.contextSnapshot !== null && task.contextSnapshot !== '') {
        lines.push(`- 历史背景摘要（创建任务时固化）：${task.contextSnapshot}`);
    }
    lines.push(
        hasAnchorContext
            ? '- 上方已附带该任务关联的原会话上下文；请结合上下文、小本本及可用工具完成下方指令。本轮不能再创建新的定时任务。'
            : '- 关联的原消息已超出 7 天保留期或本任务无关联原消息；请依据任务背景、小本本及可用工具独立完成下方指令。本轮不能再创建新的定时任务。'
    );
    lines.push('', '任务指令：', task.payloadText);
    return lines.join('\n');
};

/**
 * Run a scheduled `mode: 'agent'` task as a real streaming AI reply turn.
 * Pre-execution allowlist/pause/enablement gates are verified by the caller.
 */
export const executeScheduledAgentTurn = async (
    task: ScheduledTask,
    context: TaskExecutionContext,
    deps: ScheduledAgentTurnDependencies
): Promise<TaskExecutionResult> => {
    if (context.signal.aborted) {
        return { kind: 'transient_error', error: 'scheduler_stopping' };
    }

    const chatId = task.chatId;
    const settings = snapshotReplySettings(chatId);
    const model = settings.model;
    const traits = resolveRuntimeTraits(model);
    if (isImageOutputModel(model, traits)) {
        return {
            kind: 'permanent_error',
            error: `scheduled_agent_image_model_unsupported: ${model}`,
            disableChatRecurring: false,
        };
    }

    const capabilities = capabilitiesOf(traits);
    const [chat, addendum, anchorMessage, participants] = await Promise.all([
        resolveTransportChat(chatId),
        resolveReplyAddendum(
            chatId,
            {
                custom: settings.promptAddendum,
                templateIds: settings.promptTemplateIds,
                auto: settings.promptTemplatesAuto,
            },
            model
        ),
        resolveAnchorMessage(task),
        loadScheduledParticipants(task),
    ]);

    if (context.signal.aborted) {
        return { kind: 'transient_error', error: 'scheduler_stopping' };
    }

    const transport = createProactiveReplyTransport({
        api: deps.api,
        chat,
        triggerUserId: task.creatorUserId,
        replyToMessageId: task.targetMessageId,
        allowSendingWithoutReply: true,
        threadId: task.targetThreadId,
    });

    let placeholderError: unknown = null;
    const chatContext = await createChatContextFromTransport(
        transport,
        SYNTHETIC_SCHEDULED_USER_MESSAGE_ID,
        {
            model,
            commandType: 'scheduled',
            richReplies: settings.richReplies,
            replyToMessageId: task.targetMessageId,
            ...(task.sourceRootId === null ? {} : { rootId: task.sourceRootId }),
            onPlaceholderError: (error) => {
                placeholderError = error;
            },
        }
    );

    if (chatContext === null) {
        return placeholderError !== null
            ? deps.classifyError(placeholderError)
            : { kind: 'transient_error', error: 'failed_to_create_scheduled_session' };
    }

    const firstMessageId = chatContext.session.firstMessageId;
    // Crash-idempotency marker: once the placeholder is live in Telegram, record it immediately
    await context.onSentMessageId(firstMessageId);
    // Negative synthetic key avoids any collision with positive userMessageId contextNumbering entries
    const numberingKey = -firstMessageId;
    chatContext.numberingKey = numberingKey;

    const onSchedulerAbort = (): void => {
        chatContext.session.streamController.abort();
    };
    if (context.signal.aborted) {
        onSchedulerAbort();
    } else {
        context.signal.addEventListener('abort', onSchedulerAbort, { once: true });
    }

    try {
        logReplyTraits(traits);
        const promptText = buildScheduledWakeupPrompt(
            task,
            participants,
            context.delayMs,
            anchorMessage !== null
        );
        const chatTitle = transportChatTitleOf(chat) ?? null;
        const ctxResult = await to(
            buildScheduledContext({
                chatId,
                anchorMessage,
                promptText,
                extraUsers: participants.extraUsers,
                fallbackRootIds: task.sourceRootId !== null ? [task.sourceRootId] : [],
                numberingKey,
                capabilities,
                model,
                chatTitle,
                chatAddendum: addendum.text,
            })
        );
        if (isErr(ctxResult)) {
            console.error('[scheduler-agent] Failed to build scheduled context:', ctxResult[0]);
            await handleResponseError(chatContext, toError(ctxResult[0]));
            return { kind: 'sent', sentMessageId: firstMessageId };
        }

        const built = ctxResult[1];
        const { messages: chatContents, contextIndex } = built;
        recordContextSize(chatContext.session.metrics, contextIndex);

        const sessionRootId =
            built.conversationRootIds[0] ?? task.sourceRootId ?? firstMessageId;
        const openCodeGoSession = isOpenCodeGoModel(model)
            ? openCodeGoSessionId(chatId, sessionRootId)
            : null;

        const signal = chatContext.session.streamController.signal;
        const { tools, availability, workspaceState, toolState, availableSkills } = createReplyTools(
            model,
            buildReplyToolContext({
                chat,
                triggerMessage: {
                    messageId: SYNTHETIC_SCHEDULED_USER_MESSAGE_ID,
                    userId: task.creatorUserId,
                    userName: participants.creatorLabel,
                    text: task.payloadText,
                },
                threadId: task.targetThreadId,
                contextIndex,
                conversationRootIds: built.conversationRootIds,
                signal,
                api: transport.api,
                recordImageGeneration: (imageModel, usage, outcome) =>
                    recordImageGeneration(chatContext.session.metrics, imageModel, usage, outcome),
                onCapabilityEvent: (event) => addCapabilityEvent(chatContext.session.metrics, event),
            }),
            settings.toolOverrides,
            undefined,
            capabilities,
            {
                notepadReadOnly: settings.notepadReadOnly,
                // Hard anti-recursion guard: scheduled agent turns can never create new scheduled tasks
                spawnDepth: 1,
            }
        );

        chatContext.mediaState = toolState.media;
        chatContext.contextIndex = contextIndex;
        chatContext.session.rootId = sessionRootId;
        chatContext.session.conversationRootIds = built.conversationRootIds;

        const tail = await appendWorkspaceTailForReply({
            messages: chatContents,
            triggerTurnIndex: built.triggerTurnIndex,
            workspaceState,
            conversationRootIds: built.conversationRootIds,
            contextIndex,
            enabled: availability.workspace,
            handoff: availability.handoff,
            fileTools: availability.file,
            widgetTools: availability.widget,
            richInlineImages: settings.richReplies === true && availability.sendImage,
            richReplies: settings.richReplies,
            availableSkills,
            notepad: availability.notepad,
            notepadReadOnly: availability.notepadReadOnly,
        });

        const systemPrompt = buildStaticSystemPrompt(
            model,
            buildStaticPromptOptions(availability, availableSkills),
            capabilities
        );
        console.log(
            `[scheduler-agent] task=#${task.id} chat=${chatId} model=${model} ` +
                `head=${countCodePoints(systemPrompt)} legend=${built.legendChars} ` +
                `catalog=${tail.catalogChars} tools=${countCodePoints(JSON.stringify(tools.definitions))}`
        );

        const thinking = thinkingRequestOf(model, settings.thinkingEffort, traits);
        recordThinkingEffort(chatContext.session.metrics, thinking.facts);
        setCatalogVersion(chatContext.session.metrics, traits.catalogVersion);

        await runStreamedAttempt(chatContext, {
            messages: chatContents,
            config: {
                model,
                systemPrompt,
                ...(openCodeGoSession ? { sessionId: openCodeGoSession } : {}),
                signal,
                tools,
                toolLoopDeadlineMs: SCHEDULED_AGENT_TOOL_DEADLINE_MS,
                toolLoopWallMs: SCHEDULED_AGENT_TOOL_WALL_MS,
                usageSink: chatContext.session.metrics.usage,
                traits,
                ...priorityRequestOf(settings.geminiPriority),
                ...thinking.platform,
            },
            logTag: 'scheduler-agent',
        });

        return { kind: 'sent', sentMessageId: firstMessageId };
    } catch (error) {
        const failure = toError(error);
        if (!chatContext.isFinalized) {
            console.error(`[scheduler-agent] task #${task.id} failed unexpectedly:`, failure);
            await handleResponseError(chatContext, failure);
        } else {
            console.error(
                `[scheduler-agent] task #${task.id} failed after final delivery:`,
                failure
            );
        }
        return { kind: 'sent', sentMessageId: firstMessageId };
    } finally {
        context.signal.removeEventListener('abort', onSchedulerAbort);
    }
};
