/**
 * `/tasks` command and `sched:cancel:<id>` inline callback handler.
 *
 * Cancellation permission:
 * - Owner or task creator: allowed immediately with zero Bot API calls.
 * - Other members in group chats: live `getChatMember` check allows group
 *   creator / administrator; on 429 or Bot API failure gracefully degrades to
 *   creator / owner only without crashing or hanging.
 */
import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { match } from 'ts-pattern';
import { isOwnerUser } from '../../config/owner.js';
import {
    editMarkdownNoticeVia,
    sendBotNotice,
    sendMarkdownNotice,
} from '../../services/bot-notice-service.js';
import {
    formatRelativeDelay,
    formatScheduledTimeLocal,
} from '../../services/scheduler-cron.js';
import {
    cancelScheduledTask,
    getScheduledTask,
    listScheduledTasks,
    type ScheduledTask,
} from '../../services/scheduler-service.js';
import { to } from '../../shared/result.js';
import { boldText, codeText, plainText } from '../../telegram/formatters/entity-text.js';
import {
    renderExpandableBlock,
    type MarkdownReplyOptions,
} from '../../telegram/markdown-message.js';
import { chatSubPageDirectLink } from './mini-app-link.js';

export const SCHEDULE_CANCEL_CALLBACK_PREFIX = 'sched:cancel:';
const TASKS_DISPLAY_LIMIT = 15;
/** Lists above this many active tasks collapse full schedule details into an expandable quote */
const COMPACT_TASKS_THRESHOLD = 5;

const TASKS_USAGE_MARKDOWN = [
    '**定时任务用法**',
    '- /tasks 或 `/tasks list` — 查看本聊天待执行定时任务',
    '- `/tasks cancel <ID>` — 取消指定定时任务（`ID` 前的 `#` 可省略）',
    '',
    '<details>',
    '**取消权限与示例**',
    '- 示例：`/tasks cancel 12` 或 `/tasks cancel #12`',
    '- 权限：任务创建者、群管理员或机主可取消；也可直接点击列表下方按钮取消',
    '</details>',
].join('\n');

export interface CancelPermissionCheckDeps {
    readonly isOwner?: (userId: number | undefined) => boolean;
    readonly getChatMemberStatus?: (chatId: number, userId: number) => Promise<string>;
}

export type CancelPermissionResult =
    | { readonly allowed: true }
    | { readonly allowed: false; readonly message: string };

/**
 * Check whether `actorId` may cancel `task` from Telegram (`/tasks cancel` or inline button).
 * Exported for offline unit testing of admin check and 429/error fallback.
 */
export const canUserCancelTaskInTelegram = async (
    task: Pick<ScheduledTask, 'chatId' | 'creatorUserId'>,
    actorId: number | undefined,
    deps: CancelPermissionCheckDeps
): Promise<CancelPermissionResult> => {
    if (actorId === undefined) {
        return { allowed: false, message: '无法识别操作者身份。' };
    }
    const ownerCheck = deps.isOwner ?? isOwnerUser;
    if (ownerCheck(actorId)) {
        return { allowed: true };
    }
    if (task.creatorUserId !== null && task.creatorUserId === actorId) {
        return { allowed: true };
    }
    if (task.chatId > 0) {
        return { allowed: false, message: '只有任务创建者或机主可以取消该任务。' };
    }

    if (deps.getChatMemberStatus === undefined) {
        return { allowed: false, message: '只有任务创建者、群管理员或机主可以取消该任务。' };
    }

    try {
        const status = await deps.getChatMemberStatus(task.chatId, actorId);
        if (status === 'creator' || status === 'administrator') {
            return { allowed: true };
        }
        return { allowed: false, message: '只有任务创建者、群管理员或机主可以取消该任务。' };
    } catch (error) {
        // 429 or transient Bot API error: gracefully fall back to creator/owner-only
        console.warn(
            `[tasks] getChatMember fallback for chat=${task.chatId} user=${actorId}:`,
            error instanceof Error ? error.message : error
        );
        return {
            allowed: false,
            message: '暂时无法校验群管理员身份，目前仅任务创建者或机主可取消。',
        };
    }
};

const modeBadgeOf = (mode: ScheduledTask['mode']): string =>
    match(mode)
        .with('static', () => '直发')
        .with('agent', () => 'AI会话')
        .exhaustive();

const kindBadgeOf = (task: ScheduledTask): string =>
    match(task.scheduleKind)
        .with('once', () => '一次')
        .with('interval', () => `每${Math.round((task.intervalSeconds ?? 0) / 60)}分`)
        .with('cron', () => `cron:${task.cronExpr ?? ''}`)
        .exhaustive();

const joinRenderedLines = (lines: readonly RenderedMessage[]): RenderedMessage =>
    concatMessages(...lines.flatMap((line, index) => (index > 0 ? ['\n', line] : [line])));

const renderFullTaskItem = (task: ScheduledTask, nowMs: number): RenderedMessage => {
    const localTime = formatScheduledTimeLocal(task.nextRunAt, task.timezone);
    const rel = formatRelativeDelay(task.nextRunAt.getTime(), nowMs);
    return concatMessages(
        codeText(`#${task.id}`),
        plainText(` · [${modeBadgeOf(task.mode)} · ${kindBadgeOf(task)}] ${localTime}（${rel}）\n  ${task.title}`)
    );
};

const renderCompactTaskItem = (task: ScheduledTask, nowMs: number): RenderedMessage => {
    const rel = formatRelativeDelay(task.nextRunAt.getTime(), nowMs);
    return concatMessages(codeText(`#${task.id}`), plainText(` · ${task.title}（${rel}）`));
};

const renderTaskScheduleDetail = (task: ScheduledTask, nowMs: number): RenderedMessage => {
    const localTime = formatScheduledTimeLocal(task.nextRunAt, task.timezone);
    const rel = formatRelativeDelay(task.nextRunAt.getTime(), nowMs);
    return concatMessages(
        codeText(`#${task.id}`),
        plainText(` · [${modeBadgeOf(task.mode)} · ${kindBadgeOf(task)}] ${localTime}（${rel}）`)
    );
};

const TASKS_FOOTER: RenderedMessage = concatMessages(
    plainText('使用 '),
    codeText('/tasks cancel <ID>'),
    plainText(' 或点击下方按钮取消。')
);

export const renderTasksListMessage = (
    tasks: readonly ScheduledTask[],
    nowMs: number,
    chatId?: number
): {
    readonly text: string;
    readonly message: RenderedMessage;
    readonly keyboard: InlineKeyboard | undefined;
} => {
    const panelUrl = chatId === undefined ? null : chatSubPageDirectLink(chatId, 'tasks');
    if (tasks.length === 0) {
        const empty = plainText('本聊天当前没有待执行的定时任务。');
        const keyboard = panelUrl === null ? undefined : new InlineKeyboard().url('📋 在面板管理任务', panelUrl);
        return { text: empty.text, message: empty, keyboard };
    }
    const shown = tasks.slice(0, TASKS_DISPLAY_LIMIT);
    const header = boldText(
        `⏰ 本聊天待执行定时任务（共 ${tasks.length} 条${tasks.length > shown.length ? `，显示前 ${shown.length} 条` : ''}）：`
    );

    const body =
        shown.length <= COMPACT_TASKS_THRESHOLD
            ? concatMessages(
                  header,
                  '\n',
                  joinRenderedLines(shown.map((task) => renderFullTaskItem(task, nowMs))),
                  '\n\n',
                  TASKS_FOOTER
              )
            : concatMessages(
                  header,
                  '\n',
                  joinRenderedLines(shown.map((task) => renderCompactTaskItem(task, nowMs))),
                  '\n\n',
                  renderExpandableBlock(
                      joinRenderedLines(shown.map((task) => renderTaskScheduleDetail(task, nowMs))),
                      '详细执行时间与模式'
                  ),
                  '\n\n',
                  TASKS_FOOTER
              );

    const keyboard = new InlineKeyboard();
    shown.forEach((task, index) => {
        keyboard.text(`取消 #${task.id}`, `${SCHEDULE_CANCEL_CALLBACK_PREFIX}${task.id}`);
        if ((index + 1) % 3 === 0 && index + 1 < shown.length) {
            keyboard.row();
        }
    });
    if (panelUrl !== null) {
        keyboard.row().url('📋 在面板管理任务', panelUrl);
    }
    return { text: body.text, message: body, keyboard };
};

export const parseTaskIdFromCancelCallback = (data: string): number | null => {
    if (!data.startsWith(SCHEDULE_CANCEL_CALLBACK_PREFIX)) return null;
    const raw = data.slice(SCHEDULE_CANCEL_CALLBACK_PREFIX.length);
    if (!/^\d+$/.test(raw)) return null;
    const id = Number.parseInt(raw, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const replyWithTasksList = async (ctx: Context): Promise<void> => {
    if (!ctx.chat) return;
    const tasks = await listScheduledTasks(ctx.chat.id, { filter: 'active', limit: 30 });
    const rendered = renderTasksListMessage(tasks, Date.now(), ctx.chat.id);
    await sendMarkdownNotice(ctx, rendered.message, {
        ...(ctx.message?.message_id === undefined
            ? {}
            : { reply_parameters: { message_id: ctx.message.message_id } }),
        ...(rendered.keyboard === undefined ? {} : { reply_markup: rendered.keyboard }),
    });
};

const replyOptionsOf = (ctx: Context): MarkdownReplyOptions | undefined =>
    ctx.message?.message_id === undefined
        ? undefined
        : { reply_parameters: { message_id: ctx.message.message_id } };

export const registerScheduleCommand = (bot: Bot): void => {
    bot.command('tasks', async (ctx) => {
        if (!ctx.chat) return;
        const replyOptions = replyOptionsOf(ctx);

        const rawArgs = (typeof ctx.match === 'string' ? ctx.match : '').trim();
        if (rawArgs === '' || rawArgs === 'list') {
            await replyWithTasksList(ctx);
            return;
        }

        const cancelMatch = /^cancel\s+#?(\d+)$/i.exec(rawArgs);
        if (cancelMatch !== null) {
            const taskId = Number.parseInt(cancelMatch[1] ?? '', 10);
            const task = await getScheduledTask(ctx.chat.id, taskId);
            if (task === null) {
                await sendBotNotice(ctx, `未找到本聊天的定时任务 #${taskId}。`, replyOptions);
                return;
            }
            const permission = await canUserCancelTaskInTelegram(task, ctx.from?.id, {
                getChatMemberStatus: async (chatId, userId) => {
                    const member = await ctx.api.getChatMember(chatId, userId);
                    return member.status;
                },
            });
            if (!permission.allowed) {
                await sendBotNotice(ctx, permission.message, replyOptions);
                return;
            }
            const result = await cancelScheduledTask(ctx.chat.id, taskId, {
                reason: `cancelled_by_user:${ctx.from?.id ?? 0}`,
            });
            if (!result.ok) {
                await sendBotNotice(ctx, result.message, replyOptions);
                return;
            }
            const replyText = result.value.cancelled
                ? `已取消定时任务 #${taskId}（${result.value.task.title}）。`
                : `定时任务 #${taskId} 已为终态（${result.value.task.status}），无需重复取消。`;
            await sendBotNotice(ctx, replyText, replyOptions);
            return;
        }

        await sendMarkdownNotice(ctx, TASKS_USAGE_MARKDOWN, replyOptions);
    });

    bot.on('callback_query:data', async (ctx, next) => {
        const data = ctx.callbackQuery.data;
        const taskId = parseTaskIdFromCancelCallback(data);
        if (taskId === null) {
            return next();
        }
        const message = ctx.callbackQuery.message;
        if (!message) {
            await to(ctx.answerCallbackQuery({ text: '消息已失效' }));
            return;
        }
        const chatId = message.chat.id;
        const task = await getScheduledTask(chatId, taskId);
        if (task === null) {
            await to(ctx.answerCallbackQuery({ text: `未找到任务 #${taskId}` }));
            return;
        }
        const permission = await canUserCancelTaskInTelegram(task, ctx.from?.id, {
            getChatMemberStatus: async (targetChatId, userId) => {
                const member = await ctx.api.getChatMember(targetChatId, userId);
                return member.status;
            },
        });
        if (!permission.allowed) {
            await to(ctx.answerCallbackQuery({ text: permission.message, show_alert: true }));
            return;
        }

        const cancelled = await cancelScheduledTask(chatId, taskId, {
            reason: `cancelled_by_button:${ctx.from?.id ?? 0}`,
        });
        if (!cancelled.ok) {
            await to(ctx.answerCallbackQuery({ text: cancelled.message, show_alert: true }));
            return;
        }

        const toast = cancelled.value.cancelled
            ? `已取消定时任务 #${taskId}`
            : `任务 #${taskId} 已为终态（${cancelled.value.task.status}）`;
        await to(ctx.answerCallbackQuery({ text: toast }));

        // Refresh both the list text and inline keyboard in place
        const remaining = await listScheduledTasks(chatId, { filter: 'active', limit: 30 });
        const nextView = renderTasksListMessage(remaining, Date.now(), chatId);
        await editMarkdownNoticeVia(
            ctx.api,
            chatId,
            message.message_id,
            nextView.message,
            nextView.keyboard === undefined ? undefined : { reply_markup: nextView.keyboard }
        );
    });
};
