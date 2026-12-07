/**
 * `schedule_task`: single multi-action built-in tool for managing scheduled
 * reminders, delayed replies and recurring jobs scoped strictly to the current chat.
 *
 * Supports Phase 1 (one-off) and Phase 2 (`interval_seconds` / 5-field `cron`
 * with IANA `timezone`). Always echoes normalized local time + relative delay
 * so the model can confirm accurately with the user.
 */
import { match } from 'ts-pattern';
import type { ToolHandler, ToolResult } from '../../ai/tools/tool-types.js';
import { getToolConfig, type ToolConfig } from '../../config/tool-config.js';
import {
    formatRelativeDelay,
    formatScheduledTimeLocal,
} from '../../services/scheduler-cron.js';
import {
    cancelScheduledTask,
    createScheduledTask,
    listScheduledTasks,
    updateScheduledTask,
    type ScheduledTask,
} from '../../services/scheduler-service.js';
import {
    isScheduleMode,
    SCHEDULE_MAX_DELAY_SECONDS,
    SCHEDULE_MAX_INTERVAL_SECONDS,
    SCHEDULE_MAX_MENTION_USERS,
    SCHEDULE_MAX_RUNS_LIMIT,
    SCHEDULE_MIN_DELAY_SECONDS,
    SCHEDULE_MIN_INTERVAL_SECONDS,
    type ScheduleMode,
} from '../../shared/contracts/scheduled-tasks.js';
import type { ReplyToolContext } from './reply-tool-context.js';
import type { ScheduleTaskToolState } from './schedule-task-state.js';
import { SCHEDULE_TASK_TOOL_NAME } from './tool-names.js';
import { traceText } from './tool-trace.js';

const DESCRIPTION =
    '在本聊天创建、查看、修改或取消定时任务（一次性提醒、延迟回复指定消息、周期任务或到点主动唤醒 AI 会话）。' +
    'action 可选 create / list / cancel / update。' +
    'mode 默认 static（静态直发，0 费用）；需到点查实时信息、读小本本或调用工具后再回复时传 mode="agent"。' +
    '相对延迟优先用 delay_seconds，绝对时间用带时区的 ISO 8601 run_at；周期任务支持 interval_seconds（≥900）或 5 段 cron + timezone。' +
    '所有操作严格限定在当前聊天内。';

const INPUT_SCHEMA = {
    type: 'object',
    properties: {
        action: {
            type: 'string',
            enum: ['create', 'list', 'cancel', 'update'],
            description: '操作类型：create 创建、list 查看本聊天待执行任务、cancel 取消、update 修改',
        },
        delay_seconds: {
            type: 'integer',
            minimum: SCHEDULE_MIN_DELAY_SECONDS,
            maximum: SCHEDULE_MAX_DELAY_SECONDS,
            description: '相对当前时间的延迟秒数（与 run_at 二选一；“10 分钟后”传 600 最不易算错）',
        },
        run_at: {
            type: 'string',
            description: 'ISO 8601 绝对触发时间，推荐带时区偏移如 "2026-12-08T09:00:00+08:00"（与 delay_seconds 二选一）',
        },
        interval_seconds: {
            type: 'integer',
            minimum: SCHEDULE_MIN_INTERVAL_SECONDS,
            maximum: SCHEDULE_MAX_INTERVAL_SECONDS,
            description: '可选：固定周期秒数（≥900 即 15 分钟，与 cron 互斥）',
        },
        cron: {
            type: 'string',
            description: '可选：标准 5 段 cron（分 时 日 月 周，如 "0 9 * * 1-5"，最小间隔 15 分钟，与 interval_seconds 互斥）',
        },
        timezone: {
            type: 'string',
            description: '可选：IANA 时区（如 "Asia/Shanghai"），默认跟随服务器时区',
        },
        max_runs: {
            type: 'integer',
            minimum: 1,
            maximum: SCHEDULE_MAX_RUNS_LIMIT,
            description: '可选：周期任务最大执行次数（1..365；默认 90 天自动过期）',
        },
        mode: {
            type: 'string',
            enum: ['static', 'agent'],
            description:
                '可选：执行模式，默认 static（到点直接发送 text，0 模型费用）；传 agent 时到点真正开启一轮 AI 会话执行 text 指令（可调用工具与读取小本本，但禁止再创建定时任务）',
        },
        title: {
            type: 'string',
            description: '可选：简短任务标题（≤60 字，供 /tasks 与面板展示）',
        },
        text: {
            type: 'string',
            description: 'static 模式为到点直接发送的 Markdown 正文；agent 模式为到点唤醒 AI 执行的任务指令（≤2000 字）',
        },
        reply_to_message: {
            type: 'integer',
            description: '可选：到点回复上下文中的 #N 消息（只传数字，不带 #；省略则普通发送）',
        },
        mention_users: {
            type: 'array',
            items: { type: 'integer' },
            maxItems: SCHEDULE_MAX_MENTION_USERS,
            description: '可选：到点要 @ 的 Telegram userId 数组（从运行时用户花名册获取）',
        },
        context_snapshot: {
            type: 'string',
            description: '可选：简要背景摘要（≤800 字，防止 7 天消息清理后丢失背景）',
        },
        dedupe_key: {
            type: 'string',
            description: '可选：幂等去重键（同聊天同键活跃任务不重复创建）',
        },
        task_id: {
            type: 'integer',
            description: 'cancel / update 必填：任务 ID（不带 #）',
        },
    },
    required: ['action'],
};

export interface ScheduleTaskToolOptions {
    readonly context: ReplyToolContext;
    readonly state: ScheduleTaskToolState;
    readonly now?: () => Date;
    readonly config?: ToolConfig;
}

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | null =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : null;

const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' ? value : undefined;

const optionalInt = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

const parseOptionalInt = (
    raw: Readonly<Record<string, unknown>>,
    field: string
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly error: string } => {
    if (raw[field] === undefined || raw[field] === null) return { ok: true, value: undefined };
    const parsed = optionalInt(raw[field]);
    if (parsed === undefined) {
        return { ok: false, error: `参数有误：${field} 必须是整数。` };
    }
    return { ok: true, value: parsed };
};

const parseOptionalString = (
    raw: Readonly<Record<string, unknown>>,
    field: string
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly error: string } => {
    if (raw[field] === undefined || raw[field] === null) return { ok: true, value: undefined };
    const parsed = optionalString(raw[field]);
    if (parsed === undefined) {
        return { ok: false, error: `参数有误：${field} 必须是字符串。` };
    }
    return { ok: true, value: parsed };
};

const parseOptionalMentionUsers = (
    raw: Readonly<Record<string, unknown>>
): { readonly ok: true; readonly value: readonly number[] | undefined } | { readonly ok: false; readonly error: string } => {
    const field = raw.mention_users;
    if (field === undefined || field === null) return { ok: true, value: undefined };
    if (!Array.isArray(field)) {
        return { ok: false, error: '参数有误：mention_users 必须是用户 ID（正整数）数组。' };
    }
    const ids: number[] = [];
    for (const item of field) {
        if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
            return { ok: false, error: '参数有误：mention_users 的每一项必须是正整数 userId。' };
        }
        ids.push(item);
    }
    return { ok: true, value: ids };
};

const collectFallbackNamesFromContext = (
    context: ReplyToolContext,
    userIds: readonly number[]
): Readonly<Record<string, string>> => {
    if (userIds.length === 0) return {};
    const wanted = new Set(userIds);
    const names: Record<string, string> = {};
    if (context.requester.userId !== null && wanted.has(context.requester.userId)) {
        names[String(context.requester.userId)] = context.requester.name;
    }
    for (const entry of context.contextIndex.values()) {
        if (
            entry.authorUserId !== undefined &&
            entry.authorUserId !== null &&
            wanted.has(entry.authorUserId) &&
            entry.authorName !== undefined &&
            !(String(entry.authorUserId) in names)
        ) {
            names[String(entry.authorUserId)] = entry.authorName;
        }
    }
    return names;
};

const parseOptionalMode = (
    raw: Readonly<Record<string, unknown>>
): { readonly ok: true; readonly value: ScheduleMode | undefined } | { readonly ok: false; readonly error: string } => {
    if (raw.mode === undefined || raw.mode === null) return { ok: true, value: undefined };
    if (typeof raw.mode !== 'string' || !isScheduleMode(raw.mode)) {
        return { ok: false, error: '参数有误：mode 必须是 static 或 agent。' };
    }
    return { ok: true, value: raw.mode };
};

const describeScheduleMode = (mode: ScheduleMode): string =>
    match(mode)
        .with('static', () => '直发')
        .with('agent', () => 'AI会话')
        .exhaustive();

const describeScheduleKind = (task: ScheduledTask): string =>
    match(task.scheduleKind)
        .with('once', () => '一次性')
        .with('interval', () => `每 ${Math.round((task.intervalSeconds ?? 0) / 60)} 分钟`)
        .with('cron', () => `cron(${task.cronExpr ?? ''})`)
        .exhaustive();

const formatTaskSummaryLine = (task: ScheduledTask, nowMs: number): string => {
    const localTime = formatScheduledTimeLocal(task.nextRunAt, task.timezone);
    const relative = formatRelativeDelay(task.nextRunAt.getTime(), nowMs);
    const kindLabel = describeScheduleKind(task);
    const modeLabel = describeScheduleMode(task.mode);
    const runsNote =
        task.scheduleKind === 'once'
            ? ''
            : task.maxRuns !== null
              ? ` · 已执行 ${task.runCount}/${task.maxRuns} 次`
              : ` · 已执行 ${task.runCount} 次`;
    return `- #${task.id} [${modeLabel} · ${kindLabel}] ${localTime}（${relative}）· ${task.title}${runsNote}`;
};

const okResult = (text: string): ToolResult => ({
    content: text,
    isError: false,
    images: [],
    record: null,
    trace: { result: traceText(text) },
});

const errorResult = (text: string): ToolResult => ({
    content: text,
    isError: true,
    images: [],
    record: null,
    trace: { result: traceText(text) },
});

export const createScheduleTaskTool = (options: ScheduleTaskToolOptions): ToolHandler => {
    const { context, state } = options;
    const nowFn = options.now ?? (() => new Date());

    const resolveReplyMessageId = (
        replyToNumber: number | undefined
    ): { readonly ok: true; readonly messageId: number | null | undefined } | { readonly ok: false; readonly error: string } => {
        if (replyToNumber === undefined) return { ok: true, messageId: undefined };
        const entry = context.contextIndex.get(replyToNumber);
        if (entry === undefined) {
            return {
                ok: false,
                error: `找不到上下文消息 #${replyToNumber}，请确认消息编号后再试。`,
            };
        }
        return { ok: true, messageId: entry.messageId };
    };

    const handleCreate = async (raw: Readonly<Record<string, unknown>>): Promise<ToolResult> => {
        if (!state.canCreateMore()) {
            return errorResult(
                `单次回复最多创建 ${state.maxPerReply} 条定时任务，本轮已达上限。`
            );
        }

        const delaySeconds = parseOptionalInt(raw, 'delay_seconds');
        if (!delaySeconds.ok) return errorResult(delaySeconds.error);
        const runAt = parseOptionalString(raw, 'run_at');
        if (!runAt.ok) return errorResult(runAt.error);
        const intervalSeconds = parseOptionalInt(raw, 'interval_seconds');
        if (!intervalSeconds.ok) return errorResult(intervalSeconds.error);
        const cronExpr = parseOptionalString(raw, 'cron');
        if (!cronExpr.ok) return errorResult(cronExpr.error);
        const timezone = parseOptionalString(raw, 'timezone');
        if (!timezone.ok) return errorResult(timezone.error);
        const maxRuns = parseOptionalInt(raw, 'max_runs');
        if (!maxRuns.ok) return errorResult(maxRuns.error);
        const mode = parseOptionalMode(raw);
        if (!mode.ok) return errorResult(mode.error);
        const title = parseOptionalString(raw, 'title');
        if (!title.ok) return errorResult(title.error);
        const payloadText = parseOptionalString(raw, 'text');
        if (!payloadText.ok) return errorResult(payloadText.error);
        if (payloadText.value === undefined || payloadText.value.trim() === '') {
            return errorResult('参数有误：create 必须提供非空的 text（到点发送内容）。');
        }
        const replyToMessage = parseOptionalInt(raw, 'reply_to_message');
        if (!replyToMessage.ok) return errorResult(replyToMessage.error);
        const resolvedReply = resolveReplyMessageId(replyToMessage.value);
        if (!resolvedReply.ok) return errorResult(resolvedReply.error);
        const mentionUsers = parseOptionalMentionUsers(raw);
        if (!mentionUsers.ok) return errorResult(mentionUsers.error);
        const contextSnapshot = parseOptionalString(raw, 'context_snapshot');
        if (!contextSnapshot.ok) return errorResult(contextSnapshot.error);
        const dedupeKey = parseOptionalString(raw, 'dedupe_key');
        if (!dedupeKey.ok) return errorResult(dedupeKey.error);

        const now = nowFn();
        const mentionList = mentionUsers.value ?? [];
        const created = await createScheduledTask({
            chatId: context.chatId,
            creatorUserId: context.requester.userId,
            sourceMessageId: context.triggerMessageId,
            sourceRootId: context.conversationRootIds?.[0] ?? null,
            targetMessageId: resolvedReply.messageId ?? null,
            targetThreadId: context.threadId ?? null,
            targetUserIds: mentionList,
            targetFallbackNames: collectFallbackNamesFromContext(context, mentionList),
            delaySeconds: delaySeconds.value,
            runAt: runAt.value,
            intervalSeconds: intervalSeconds.value,
            cronExpr: cronExpr.value,
            timezone: timezone.value,
            maxRuns: maxRuns.value,
            mode: mode.value,
            title: title.value,
            payloadText: payloadText.value,
            contextSnapshot: contextSnapshot.value ?? null,
            dedupeKey: dedupeKey.value ?? null,
            now,
            config: options.config ?? getToolConfig(),
        });

        if (!created.ok) return errorResult(created.message);

        if (!created.value.deduplicated) {
            state.recordCreated();
        }
        const task = created.value.task;
        const localTime = formatScheduledTimeLocal(task.nextRunAt, task.timezone);
        const relative = formatRelativeDelay(task.nextRunAt.getTime(), now.getTime());
        const prefix = created.value.deduplicated
            ? `已存在相同 dedupe_key 的活跃定时任务 #${task.id}`
            : `已创建定时任务 #${task.id}`;
        const kindLabel = describeScheduleKind(task);
        const modeLabel = describeScheduleMode(task.mode);
        const replyNote =
            replyToMessage.value !== undefined ? `，将回复 #${replyToMessage.value}` : '';
        const mentionNote =
            task.targetUserIds.length > 0 ? `，将 @ ${task.targetUserIds.length} 位用户` : '';
        const actionVerb = task.mode === 'agent' ? '唤醒 AI 会话执行' : '发送';
        return okResult(
            `${prefix}（${modeLabel} · ${kindLabel}）：将在 ${localTime}（${relative}）${actionVerb}「${task.title}」${replyNote}${mentionNote}。`
        );
    };

    const handleList = async (): Promise<ToolResult> => {
        const now = nowFn();
        const tasks = await listScheduledTasks(context.chatId, { filter: 'active', limit: 30 });
        if (tasks.length === 0) {
            return okResult('本聊天当前没有待执行的定时任务。');
        }
        const lines = [
            `本聊天当前共有 ${tasks.length} 条待执行定时任务：`,
            ...tasks.map((task) => formatTaskSummaryLine(task, now.getTime())),
        ];
        return okResult(lines.join('\n'));
    };

    const handleCancel = async (raw: Readonly<Record<string, unknown>>): Promise<ToolResult> => {
        const taskId = parseOptionalInt(raw, 'task_id');
        if (!taskId.ok || taskId.value === undefined) {
            return errorResult('参数有误：cancel 必须提供整数 task_id。');
        }
        const result = await cancelScheduledTask(context.chatId, taskId.value, {
            reason: 'cancelled_by_tool',
            now: nowFn(),
        });
        if (!result.ok) return errorResult(result.message);
        if (!result.value.cancelled) {
            return okResult(
                `定时任务 #${taskId.value} 当前已为终态（${result.value.task.status}），无需重复取消。`
            );
        }
        return okResult(`已取消定时任务 #${taskId.value}（${result.value.task.title}）。`);
    };

    const handleUpdate = async (raw: Readonly<Record<string, unknown>>): Promise<ToolResult> => {
        const taskId = parseOptionalInt(raw, 'task_id');
        if (!taskId.ok || taskId.value === undefined) {
            return errorResult('参数有误：update 必须提供整数 task_id。');
        }
        const delaySeconds = parseOptionalInt(raw, 'delay_seconds');
        if (!delaySeconds.ok) return errorResult(delaySeconds.error);
        const runAt = parseOptionalString(raw, 'run_at');
        if (!runAt.ok) return errorResult(runAt.error);
        const intervalSeconds = parseOptionalInt(raw, 'interval_seconds');
        if (!intervalSeconds.ok) return errorResult(intervalSeconds.error);
        const cronExpr = parseOptionalString(raw, 'cron');
        if (!cronExpr.ok) return errorResult(cronExpr.error);
        const timezone = parseOptionalString(raw, 'timezone');
        if (!timezone.ok) return errorResult(timezone.error);
        const maxRuns = parseOptionalInt(raw, 'max_runs');
        if (!maxRuns.ok) return errorResult(maxRuns.error);
        const mode = parseOptionalMode(raw);
        if (!mode.ok) return errorResult(mode.error);
        const title = parseOptionalString(raw, 'title');
        if (!title.ok) return errorResult(title.error);
        const payloadText = parseOptionalString(raw, 'text');
        if (!payloadText.ok) return errorResult(payloadText.error);
        const replyToMessage = parseOptionalInt(raw, 'reply_to_message');
        if (!replyToMessage.ok) return errorResult(replyToMessage.error);
        const resolvedReply = resolveReplyMessageId(replyToMessage.value);
        if (!resolvedReply.ok) return errorResult(resolvedReply.error);
        const mentionUsers = parseOptionalMentionUsers(raw);
        if (!mentionUsers.ok) return errorResult(mentionUsers.error);
        const contextSnapshot = parseOptionalString(raw, 'context_snapshot');
        if (!contextSnapshot.ok) return errorResult(contextSnapshot.error);

        const now = nowFn();
        const result = await updateScheduledTask({
            chatId: context.chatId,
            taskId: taskId.value,
            delaySeconds: delaySeconds.value,
            runAt: runAt.value,
            intervalSeconds: intervalSeconds.value,
            cronExpr: cronExpr.value,
            timezone: timezone.value,
            maxRuns: maxRuns.value,
            mode: mode.value,
            title: title.value,
            payloadText: payloadText.value,
            contextSnapshot: contextSnapshot.value,
            targetMessageId: resolvedReply.messageId,
            targetUserIds: mentionUsers.value,
            targetFallbackNames:
                mentionUsers.value === undefined
                    ? undefined
                    : collectFallbackNamesFromContext(context, mentionUsers.value),
            now,
        });
        if (!result.ok) return errorResult(result.message);
        const task = result.value;
        const localTime = formatScheduledTimeLocal(task.nextRunAt, task.timezone);
        const relative = formatRelativeDelay(task.nextRunAt.getTime(), now.getTime());
        return okResult(
            `已更新定时任务 #${task.id}（${describeScheduleMode(task.mode)} · ${describeScheduleKind(task)}）：下次触发 ${localTime}（${relative}）· 「${task.title}」。`
        );
    };

    return {
        definition: {
            name: SCHEDULE_TASK_TOOL_NAME,
            description: DESCRIPTION,
            inputSchema: INPUT_SCHEMA,
        },
        statusText: '⏰ 正在管理定时任务…',
        execute: async (args): Promise<ToolResult> => {
            const raw = asRecord(args);
            if (raw === null) {
                return errorResult('参数有误：schedule_task 参数必须是对象。');
            }
            const action = optionalString(raw.action);
            return match(action)
                .with('create', () => handleCreate(raw))
                .with('list', () => handleList())
                .with('cancel', () => handleCancel(raw))
                .with('update', () => handleUpdate(raw))
                .otherwise(() =>
                    errorResult('参数有误：action 必须是 create / list / cancel / update 之一。')
                );
        },
    };
};
