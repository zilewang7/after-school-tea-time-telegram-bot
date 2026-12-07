/**
 * Panel REST API for per-chat scheduled tasks:
 * - GET    /api/chats/:chatId/scheduled-tasks?status=active|terminal|all
 * - DELETE /api/chats/:chatId/scheduled-tasks/:taskId
 *
 * Cancellation permission aligns with `resolveChatAccess` ('member' | 'observer')
 * and `chat-settings.ts` (`isChatSettingsLocked` + `isOwner`):
 * - Owner: always allowed;
 * - Task creator with `member` access: always allowed (even when settingsLocked);
 * - Other `member`: allowed when `!isChatSettingsLocked(chatId)`, else 403 `locked`;
 * - `observer` (non-owner): 403 `forbidden`.
 */
import type { Hono } from 'hono';
import { getToolConfig } from '../../config/tool-config.js';
import { countActiveScheduledTasksInChat } from '../../db/queries/scheduled-task-queries.js';
import { isSchedulerEnabledForChat } from '../../reply/scheduled-task-executor.js';
import { isChatSettingsLocked } from '../../services/chat-settings-service.js';
import {
    cancelScheduledTask,
    getScheduledTask,
    listScheduledTasks,
    toScheduledTaskView,
    type ScheduledTask,
} from '../../services/scheduler-service.js';
import {
    isScheduleStatusFilter,
    type CancelScheduledTaskResponse,
    type ChatScheduledTasksResponse,
    type ScheduleStatusFilter,
} from '../../shared/contracts/scheduled-tasks.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv, type RequestAuth } from '../context.js';
import { PanelError } from '../errors.js';
import { parseChatId } from '../request.js';
import type { VisibleAccess } from '../types.js';

const parseTaskIdParam = (raw: string): number => {
    if (!/^\d+$/.test(raw)) {
        throw new PanelError('invalid', '无效的任务 ID');
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new PanelError('invalid', '无效的任务 ID');
    }
    return parsed;
};

const parseStatusFilter = (raw: string | undefined): ScheduleStatusFilter => {
    if (raw === undefined || raw === '') return 'active';
    if (!isScheduleStatusFilter(raw)) {
        throw new PanelError('invalid', 'status 参数必须是 active、terminal 或 all');
    }
    return raw;
};

const isActiveStatus = (status: ScheduledTask['status']): boolean =>
    status === 'pending' || status === 'running';

export const canCancelTaskInPanel = (input: {
    readonly auth: Pick<RequestAuth, 'user'>;
    readonly access: VisibleAccess;
    readonly task: Pick<ScheduledTask, 'creatorUserId' | 'status'>;
    readonly settingsLocked: boolean;
}): { readonly allowed: true } | { readonly allowed: false; readonly code: 'locked' | 'forbidden'; readonly message: string } => {
    if (!isActiveStatus(input.task.status)) {
        return { allowed: false, code: 'forbidden', message: '该定时任务已结束，无需取消' };
    }
    if (input.auth.user.isOwner) return { allowed: true };
    if (input.access !== 'member') {
        return { allowed: false, code: 'forbidden', message: '只有本聊天成员或机主可以取消定时任务' };
    }
    if (input.task.creatorUserId !== null && input.task.creatorUserId === input.auth.user.id) {
        return { allowed: true };
    }
    if (input.settingsLocked) {
        return {
            allowed: false,
            code: 'locked',
            message: '本聊天的设置已被机主锁定，仅任务创建者或机主可取消',
        };
    }
    return { allowed: true };
};

export const registerScheduledTaskRoutes = (app: Hono<PanelEnv>): void => {
    app.get('/api/chats/:chatId/scheduled-tasks', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const { access } = await requireChatAccess(auth, chatId);
        const filter = parseStatusFilter(context.req.query('status'));

        const config = getToolConfig();
        const settingsLocked = isChatSettingsLocked(chatId);
        const [tasks, activeCount] = await Promise.all([
            listScheduledTasks(chatId, { filter, limit: 50 }),
            countActiveScheduledTasksInChat(chatId),
        ]);

        const body: ChatScheduledTasksResponse = {
            chatId,
            enabled: isSchedulerEnabledForChat(chatId, config),
            activeCount,
            maxPerChat: config.schedulerMaxPerChat,
            settingsLocked,
            tasks: tasks.map((task) =>
                toScheduledTaskView(
                    task,
                    canCancelTaskInPanel({ auth, access, task, settingsLocked }).allowed
                )
            ),
        };
        return context.json(body);
    });

    app.delete('/api/chats/:chatId/scheduled-tasks/:taskId', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const { access } = await requireChatAccess(auth, chatId);
        const taskId = parseTaskIdParam(context.req.param('taskId'));

        const task = await getScheduledTask(chatId, taskId);
        if (task === null) {
            throw new PanelError('not_found', `未找到定时任务 #${taskId}`);
        }

        const settingsLocked = isChatSettingsLocked(chatId);
        if (isActiveStatus(task.status)) {
            const check = canCancelTaskInPanel({ auth, access, task, settingsLocked });
            if (!check.allowed) {
                throw new PanelError(check.code, check.message);
            }
        }

        const result = await cancelScheduledTask(chatId, taskId, {
            reason: `cancelled_in_panel:${auth.user.id}`,
        });
        if (!result.ok) {
            throw new PanelError(result.code === 'not_found' ? 'not_found' : 'conflict', result.message);
        }

        const body: CancelScheduledTaskResponse = {
            cancelled: result.value.cancelled,
            task: toScheduledTaskView(result.value.task, false),
        };
        return context.json(body);
    });
};
