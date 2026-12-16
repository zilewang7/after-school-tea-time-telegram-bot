/**
 * L3 executor for persistent scheduled tasks.
 *
 * Implements Phase 1 + Phase 2 `static` delivery:
 * - Re-checks chat allowlist, pause state and scheduler enablement before sending;
 * - Refreshes user display names from `telegram_users` to build clickable
 *   `tg://user?id=` mentions that survive `@username` changes;
 * - Renders Markdown via `telegram-md-entities`, splits to Telegram length/entity
 *   budgets, and sends through `runApiCall` with `allow_sending_without_reply: true`;
 * - Records `sentMessageId` immediately for crash-recovery idempotency and writes
 *   a `telegram_messages` row via `writeBotMessageRow` so follow-up replies attach
 *   seamlessly to the context tree;
 * - Classifies permanent (403/400 kicked/blocked/no-rights) vs transient errors.
 *
 * Phase 3 (`mode: 'agent'`) is cleanly reserved in the discriminated dispatch.
 */
import { GrammyError, type Api } from 'grammy';
import { renderMarkdown, splitMessage } from 'telegram-md-entities';
import { match } from 'ts-pattern';
import { isChatAllowed } from '../config/instance.js';
import { getToolConfig, type ToolConfig } from '../config/tool-config.js';
import { writeBotMessageRow } from '../db/bot-message-row.js';
import { findTelegramUsersByIds } from '../db/queries/user-queries.js';
import { getChatSettings, isChatPaused } from '../services/chat-settings-service.js';
import { isPrivateChatAllowed } from '../services/private-chat-gate.js';
import type {
    TaskExecutionContext,
    TaskExecutionResult,
    TaskExecutor,
} from '../services/scheduler-engine.js';
import type { ScheduledTask } from '../services/scheduler-service.js';
import { toolOverrideOf } from '../services/tool-overrides.js';
import { createTgChatLookup, enqueueTgMessageLinkAcquire } from '../services/tg-message-link-service.js';
import { toApiEntities } from '../telegram/api-entities.js';
import { runApiCall } from '../telegram/edit-coordinator.js';
import { TELEGRAM_MAX_ENTITIES, TELEGRAM_MAX_LENGTH } from '../telegram/formatters/message-budget.js';
import { executeScheduledAgentTurn } from './scheduled-agent-turn.js';
import { SCHEDULE_TASK_TOOL_NAME } from './tools/tool-names.js';

/** Only annotate delivery delay when a one-off reminder is noticeably late (>= 5 min) */
const LATE_NOTICE_THRESHOLD_MS = 5 * 60_000;

export interface ScheduledTaskExecutorDependencies {
    readonly api: Api;
    readonly getConfig?: () => ToolConfig;
    readonly isGroupAllowed?: (chatId: number) => boolean;
    readonly isPrivateAllowed?: (userId: number) => Promise<boolean>;
    readonly isPaused?: (chatId: number) => boolean;
    readonly isChatSchedulerEnabled?: (chatId: number, config: ToolConfig) => boolean;
}

/** Whether scheduler delivery is currently enabled for a chat (TOOL_CHAT_IDS + per-chat override) */
export const isSchedulerEnabledForChat = (
    chatId: number,
    config: ToolConfig = getToolConfig()
): boolean => {
    if (config.disabledTools.has(SCHEDULE_TASK_TOOL_NAME)) return false;
    const overrides = getChatSettings(chatId)?.toolOverrides ?? null;
    return toolOverrideOf(overrides, 'scheduler') ?? config.toolChatIds.has(chatId);
};

const escapeLinkLabel = (label: string): string =>
    label.replace(/([\\[\]])/g, '\\$1').replace(/\s+/g, ' ').trim();

/** Prepend clickable `tg://user?id=` mentions not already embedded in the body */
const buildMarkdownWithMentions = async (
    task: ScheduledTask,
    delayMs: number
): Promise<string> => {
    let body = task.payloadText;

    if (task.targetUserIds.length > 0) {
        const users = await findTelegramUsersByIds([...task.targetUserIds]).catch(() => []);
        const byId = new Map(users.map((user) => [user.userId, user]));
        const prefixes: string[] = [];
        for (const userId of task.targetUserIds) {
            if (body.includes(`tg://user?id=${userId}`)) continue;
            const user = byId.get(userId);
            const rawName =
                user?.firstName?.trim() ||
                task.targetFallbackNames[String(userId)]?.trim() ||
                (user?.username ? `@${user.username}` : `用户${userId}`);
            const safeLabel = escapeLinkLabel(rawName) || `用户${userId}`;
            prefixes.push(`[${safeLabel}](tg://user?id=${userId})`);
        }
        if (prefixes.length > 0) {
            body = `${prefixes.join(' ')}\n${body}`;
        }
    }

    if (task.scheduleKind === 'once' && delayMs >= LATE_NOTICE_THRESHOLD_MS) {
        const lateMinutes = Math.max(1, Math.round(delayMs / 60_000));
        body = `${body}\n\n_（比预定时间晚了 ${lateMinutes} 分钟送达）_`;
    }
    return body;
};

const PERMANENT_DISABLE_CHAT_PATTERNS: readonly RegExp[] = [
    /bot was kicked/i,
    /bot was blocked/i,
    /user is deactivated/i,
    /bot is not a member/i,
    /chat not found/i,
    /chat_write_forbidden/i,
    /have no rights to send/i,
    /not enough rights to send/i,
    /group chat was deactivated/i,
    /need administrator rights/i,
];

const PERMANENT_SINGLE_TASK_PATTERNS: readonly RegExp[] = [
    /message thread not found/i,
    /topic_closed/i,
    /topic_deleted/i,
];

/** Classify a Telegram send error into permanent (disable recurring or single) vs transient */
export const classifyDeliveryError = (error: unknown): TaskExecutionResult => {
    const message = error instanceof Error ? error.message : String(error);
    const description =
        error instanceof GrammyError ? `${error.error_code} ${error.description}` : message;

    if (error instanceof GrammyError) {
        if (error.error_code === 429 || error.error_code >= 500) {
            return { kind: 'transient_error', error: description };
        }
        if (
            error.error_code === 403 ||
            PERMANENT_DISABLE_CHAT_PATTERNS.some((pattern) => pattern.test(description))
        ) {
            return {
                kind: 'permanent_error',
                error: description,
                disableChatRecurring: true,
            };
        }
        if (PERMANENT_SINGLE_TASK_PATTERNS.some((pattern) => pattern.test(description))) {
            return {
                kind: 'permanent_error',
                error: description,
                disableChatRecurring: false,
            };
        }
        // Other 4xx errors (e.g. malformed request) will not succeed on retry
        if (error.error_code >= 400 && error.error_code < 500) {
            return {
                kind: 'permanent_error',
                error: description,
                disableChatRecurring: false,
            };
        }
    }

    if (PERMANENT_DISABLE_CHAT_PATTERNS.some((pattern) => pattern.test(description))) {
        return { kind: 'permanent_error', error: description, disableChatRecurring: true };
    }
    if (PERMANENT_SINGLE_TASK_PATTERNS.some((pattern) => pattern.test(description))) {
        return { kind: 'permanent_error', error: description, disableChatRecurring: false };
    }

    return { kind: 'transient_error', error: description };
};

const checkExecutionGates = async (
    task: ScheduledTask,
    deps: ScheduledTaskExecutorDependencies
): Promise<TaskExecutionResult | null> => {
    const config = (deps.getConfig ?? getToolConfig)();
    const allowed =
        task.chatId < 0
            ? (deps.isGroupAllowed ?? isChatAllowed)(task.chatId)
            : await (deps.isPrivateAllowed ?? isPrivateChatAllowed)(task.chatId);
    if (!allowed) {
        return { kind: 'skipped', reason: 'chat_not_allowed', permanent: true };
    }

    const paused = (deps.isPaused ?? isChatPaused)(task.chatId);
    if (paused) {
        return { kind: 'skipped', reason: 'chat_paused' };
    }

    const enabled = (deps.isChatSchedulerEnabled ?? isSchedulerEnabledForChat)(task.chatId, config);
    if (!enabled) {
        return { kind: 'skipped', reason: 'scheduler_disabled' };
    }

    return null;
};

const executeStaticTask = async (
    task: ScheduledTask,
    context: TaskExecutionContext,
    deps: ScheduledTaskExecutorDependencies
): Promise<TaskExecutionResult> => {
    if (context.signal.aborted) {
        return { kind: 'transient_error', error: 'scheduler_stopping' };
    }

    const markdown = await buildMarkdownWithMentions(task, context.delayMs);
    const rendered = renderMarkdown(markdown);
    const chunks = splitMessage(rendered, {
        maxLength: TELEGRAM_MAX_LENGTH,
        maxEntities: TELEGRAM_MAX_ENTITIES,
    });
    const toSend = chunks.length > 0 ? chunks : [{ text: task.payloadText, entities: [] }];

    let firstMessageId: number | null = null;
    let firstSentDate: Date = context.now;

    try {
        for (let index = 0; index < toSend.length; index += 1) {
            const chunk = toSend[index];
            if (chunk === undefined) continue;
            const entities = toApiEntities(chunk.entities);
            const sent = await runApiCall(task.chatId, () =>
                deps.api.sendMessage(task.chatId, chunk.text, {
                    ...(entities.length > 0 ? { entities } : {}),
                    ...(index === 0 && task.targetMessageId !== null
                        ? {
                              reply_parameters: {
                                  message_id: task.targetMessageId,
                                  allow_sending_without_reply: true,
                              },
                          }
                        : {}),
                    ...(task.targetThreadId !== null
                        ? { message_thread_id: task.targetThreadId }
                        : {}),
                })
            );
            if (firstMessageId === null) {
                firstMessageId = sent.message_id;
                firstSentDate = sent.date > 0 ? new Date(sent.date * 1000) : context.now;
                await context.onSentMessageId(firstMessageId);
            }
        }
    } catch (error) {
        // If chunk 1 already went out, consider delivery completed so crash/retry never duplicates it
        if (firstMessageId !== null) {
            console.warn(
                `[scheduler] task #${task.id} delivered first chunk (${firstMessageId}) before failing on follow-up chunk:`,
                error
            );
        } else {
            return classifyDeliveryError(error);
        }
    }

    if (firstMessageId === null) {
        return { kind: 'transient_error', error: 'empty_send_result' };
    }

    // Best-effort persist into telegram_messages so users replying to the reminder stay in context
    const storedText = toSend.map((chunk) => chunk.text).join('\n');
    try {
        await writeBotMessageRow({
            chatId: task.chatId,
            messageId: firstMessageId,
            replyToId: task.targetMessageId,
            date: firstSentDate,
            text: storedText,
            modelParts: null,
            file: null,
            fileMime: null,
        });
        enqueueTgMessageLinkAcquire(
            typeof deps.api?.getChat === 'function' ? createTgChatLookup(deps.api) : null,
            {
                chatId: task.chatId,
                chatTitle: null,
                messageId: firstMessageId,
                text: storedText,
            }
        );
    } catch (error) {
        console.warn(
            `[scheduler] failed to record bot message row for task #${task.id} (${firstMessageId}):`,
            error
        );
    }

    return { kind: 'sent', sentMessageId: firstMessageId };
};

export const createScheduledTaskExecutor = (
    deps: ScheduledTaskExecutorDependencies
): TaskExecutor => {
    return async (task, context) => {
        const blocked = await checkExecutionGates(task, deps);
        if (blocked !== null) return blocked;

        return match(task.mode)
            .with('static', () => executeStaticTask(task, context, deps))
            .with('agent', () =>
                executeScheduledAgentTurn(task, context, {
                    api: deps.api,
                    classifyError: classifyDeliveryError,
                })
            )
            .exhaustive();
    };
};
