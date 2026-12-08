/**
 * Panel REST API for per-chat & site-wide scheduled tasks and chat member picker:
 * - GET    /api/chats/:chatId/scheduled-tasks?status=active|terminal|all
 * - POST   /api/chats/:chatId/scheduled-tasks
 * - PATCH  /api/chats/:chatId/scheduled-tasks/:taskId
 * - DELETE /api/chats/:chatId/scheduled-tasks/:taskId
 * - POST   /api/chats/:chatId/scheduled-tasks/preview
 * - GET    /api/chats/:chatId/members?q=&limit=
 * - GET    /api/ops/tasks (and alias /api/ops/scheduled-tasks) [Owner only]
 */
import type { Context, Hono } from 'hono';
import { getToolConfig } from '../../config/tool-config.js';
import { listChatMembersSeen, listChats } from '../../db/queries/panel-registry.js';
import {
    countActiveScheduledTasksGlobal,
    countActiveScheduledTasksInChat,
} from '../../db/queries/scheduled-task-queries.js';
import { findTelegramUsersByIds } from '../../db/queries/user-queries.js';
import { isSchedulerEnabledForChat } from '../../reply/scheduled-task-executor.js';
import {
    isChatSettingsLocked,
    resolveChatTimeZone,
} from '../../services/chat-settings-service.js';
import {
    cancelScheduledTask,
    createScheduledTask,
    getScheduledTask,
    listGlobalScheduledTasks,
    listScheduledTasks,
    previewScheduledTask,
    toScheduledTaskView,
    updateScheduledTask,
    type ScheduledTask,
    type SchedulerServiceResult,
} from '../../services/scheduler-service.js';
import {
    isScheduleMode,
    isScheduleStatusFilter,
    type CancelScheduledTaskResponse,
    type ChatMemberOption,
    type ChatMembersResponse,
    type ChatScheduledTasksResponse,
    type OpsScheduledTaskItem,
    type OpsScheduledTasksResponse,
    type ScheduleMode,
    type ScheduleStatusFilter,
    type ScheduledTaskCreateResponse,
    type ScheduledTaskPatchResponse,
} from '../../shared/contracts/scheduled-tasks.js';
import { requireChatAccess, requireMember } from '../access/require-access.js';
import { requireAuth, requireOwner, type PanelEnv, type RequestAuth } from '../context.js';
import { PanelError } from '../errors.js';
import { invalid, parseChatId, readJsonObject } from '../request.js';
import type { VisibleAccess } from '../types.js';
import {
    displayNameOfTelegramUser,
    loadTaskUserDirectory,
    parseCreateScheduledTaskBody,
    parseIfMatchUpdatedAt,
    parsePatchScheduledTaskBody,
    parsePreviewScheduledTaskBody,
    taskCreatorNameOf,
    taskTargetUsersOf,
} from './scheduled-tasks-body.js';

const parsePositiveIntParam = (raw: string, label: string): number => {
    if (!/^\d+$/.test(raw)) {
        throw invalid(`无效的${label}`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw invalid(`无效的${label}`);
    }
    return parsed;
};

const parseStatusFilter = (raw: string | undefined): ScheduleStatusFilter => {
    if (raw === undefined || raw === '') return 'active';
    if (!isScheduleStatusFilter(raw)) {
        throw invalid('status 参数必须是 active、terminal 或 all');
    }
    return raw;
};

const parseOptionalMode = (raw: string | undefined): ScheduleMode | undefined => {
    if (raw === undefined || raw === '') return undefined;
    if (!isScheduleMode(raw)) {
        throw invalid('mode 参数必须是 static 或 agent');
    }
    return raw;
};

const parseOptionalLimit = (raw: string | undefined, fallback: number, max: number): number => {
    if (raw === undefined || raw === '') return fallback;
    const parsed = parsePositiveIntParam(raw, 'limit');
    return Math.min(parsed, max);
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

export const canEditTaskInPanel = (input: {
    readonly auth: Pick<RequestAuth, 'user'>;
    readonly access: VisibleAccess;
    readonly task: Pick<ScheduledTask, 'creatorUserId' | 'status'>;
    readonly settingsLocked: boolean;
}):
    | { readonly allowed: true }
    | { readonly allowed: false; readonly code: 'locked' | 'forbidden' | 'conflict'; readonly message: string } => {
    if (input.access !== 'member') {
        return { allowed: false, code: 'forbidden', message: '观察者模式下仅可只读查看定时任务' };
    }
    if (input.task.status !== 'pending') {
        return { allowed: false, code: 'conflict', message: '只有待执行的定时任务可以编辑' };
    }
    if (input.auth.user.isOwner) return { allowed: true };
    if (input.task.creatorUserId !== null && input.task.creatorUserId === input.auth.user.id) {
        return { allowed: true };
    }
    if (input.settingsLocked) {
        return {
            allowed: false,
            code: 'locked',
            message: '本聊天的设置已被机主锁定，仅任务创建者或机主可编辑',
        };
    }
    return { allowed: true };
};

const toSchedulerPanelError = (
    result: Extract<SchedulerServiceResult<unknown>, { readonly ok: false }>
): PanelError => {
    if (result.code === 'invalid') {
        return new PanelError('invalid', result.message);
    }
    if (result.code === 'quota') {
        return new PanelError('conflict', result.message, { detailCode: 'quota_exceeded' });
    }
    if (result.code === 'not_found') {
        return new PanelError('not_found', result.message);
    }
    return new PanelError(
        'conflict',
        result.message,
        result.currentUpdatedAt !== undefined
            ? { detailCode: 'etag_mismatch', currentUpdatedAt: result.currentUpdatedAt }
            : {}
    );
};

const handleOpsTasksList = async (context: Context<PanelEnv>): Promise<Response> => {
    const auth = requireAuth(context);
    requireOwner(auth);

    const filter = parseStatusFilter(context.req.query('status'));
    const rawChatId = context.req.query('chatId');
    const chatId = rawChatId !== undefined && rawChatId !== '' ? parseChatId(rawChatId) : undefined;
    const mode = parseOptionalMode(context.req.query('mode'));
    const rawBeforeId = context.req.query('beforeId');
    const beforeId =
        rawBeforeId !== undefined && rawBeforeId !== ''
            ? parsePositiveIntParam(rawBeforeId, 'beforeId')
            : undefined;
    const limit = parseOptionalLimit(context.req.query('limit'), 50, 100);

    const config = getToolConfig();
    const [{ tasks, nextBeforeId }, globalActiveCount, chats] = await Promise.all([
        listGlobalScheduledTasks({ filter, chatId, mode, beforeId, limit }),
        countActiveScheduledTasksGlobal(),
        listChats(),
    ]);

    const chatById = new Map(chats.map((chat) => [chat.chatId, chat]));
    const directory = await loadTaskUserDirectory(tasks);

    const items: OpsScheduledTaskItem[] = tasks.map((task) => {
        const chat = chatById.get(task.chatId);
        return {
            ...toScheduledTaskView(task, isActiveStatus(task.status), {
                canEdit: false,
                creatorName: taskCreatorNameOf(task, directory),
                targetUsers: taskTargetUsersOf(task, directory),
            }),
            chatTitle: chat?.title ?? null,
            chatType: chat?.type ?? null,
        };
    });

    const body: OpsScheduledTasksResponse = {
        globalActiveCount,
        maxGlobal: config.schedulerMaxGlobal,
        tasks: items,
        nextBeforeId,
    };
    return context.json(body);
};

export const registerScheduledTaskRoutes = (app: Hono<PanelEnv>): void => {
    app.get('/api/chats/:chatId/scheduled-tasks', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const { access } = await requireChatAccess(auth, chatId);
        const filter = parseStatusFilter(context.req.query('status'));

        const config = getToolConfig();
        const enabled = isSchedulerEnabledForChat(chatId, config);
        const settingsLocked = isChatSettingsLocked(chatId);
        const chatTimezone = resolveChatTimeZone(chatId);
        const [tasks, activeCount] = await Promise.all([
            listScheduledTasks(chatId, { filter, limit: 50 }),
            countActiveScheduledTasksInChat(chatId),
        ]);

        // Observers never read chat member roster / display names
        const directory = access === 'member' ? await loadTaskUserDirectory(tasks) : null;
        const canCreate = access === 'member' && enabled && (auth.user.isOwner || !settingsLocked);

        const body: ChatScheduledTasksResponse = {
            chatId,
            enabled,
            activeCount,
            maxPerChat: config.schedulerMaxPerChat,
            settingsLocked,
            canCreate,
            chatTimezone,
            tasks: tasks.map((task) =>
                toScheduledTaskView(
                    task,
                    canCancelTaskInPanel({ auth, access, task, settingsLocked }).allowed,
                    {
                        canEdit: canEditTaskInPanel({ auth, access, task, settingsLocked }).allowed,
                        creatorName: directory === null ? null : taskCreatorNameOf(task, directory),
                        targetUsers: directory === null ? [] : taskTargetUsersOf(task, directory),
                    }
                )
            ),
        };
        return context.json(body);
    });

    app.post('/api/chats/:chatId/scheduled-tasks/preview', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);

        const rawBody = await readJsonObject(context);
        const parsed = parsePreviewScheduledTaskBody(rawBody);
        const result = previewScheduledTask({
            chatId,
            delaySeconds: parsed.delaySeconds,
            runAt: parsed.runAt,
            intervalSeconds: parsed.intervalSeconds,
            cronExpr: parsed.cronExpr,
            timezone: parsed.timezone,
            maxRuns: parsed.maxRuns,
        });
        if (!result.ok) {
            throw toSchedulerPanelError(result);
        }
        return context.json(result.value);
    });

    app.post('/api/chats/:chatId/scheduled-tasks', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const config = getToolConfig();
        if (!isSchedulerEnabledForChat(chatId, config)) {
            throw new PanelError(
                'forbidden',
                '本聊天未开启定时任务工具，请先在工具设置中启用',
                { detailCode: 'feature_disabled' }
            );
        }
        const settingsLocked = isChatSettingsLocked(chatId);
        if (settingsLocked && !auth.user.isOwner) {
            throw new PanelError('locked', '本聊天的设置已被机主锁定，暂不可新建定时任务');
        }

        const rawBody = await readJsonObject(context);
        const parsed = parseCreateScheduledTaskBody(rawBody);
        const targetFallbackNames: Record<string, string> = {};
        if (parsed.targetUserIds !== undefined && parsed.targetUserIds.length > 0) {
            const users = await findTelegramUsersByIds([...parsed.targetUserIds]);
            for (const user of users) {
                targetFallbackNames[String(user.userId)] = displayNameOfTelegramUser(user);
            }
        }

        const result = await createScheduledTask({
            chatId,
            creatorUserId: auth.user.id,
            title: parsed.title,
            payloadText: parsed.payloadText,
            mode: parsed.mode,
            delaySeconds: parsed.delaySeconds,
            runAt: parsed.runAt,
            intervalSeconds: parsed.intervalSeconds,
            cronExpr: parsed.cronExpr,
            timezone: parsed.timezone,
            maxRuns: parsed.maxRuns,
            targetUserIds: parsed.targetUserIds,
            targetFallbackNames,
            targetMessageId: parsed.targetMessageId,
            targetThreadId: parsed.targetThreadId,
            config,
        });
        if (!result.ok) {
            throw toSchedulerPanelError(result);
        }

        const task = result.value.task;
        const directory = await loadTaskUserDirectory([task]);
        const body: ScheduledTaskCreateResponse = {
            task: toScheduledTaskView(
                task,
                canCancelTaskInPanel({ auth, access: granted.access, task, settingsLocked }).allowed,
                {
                    canEdit: canEditTaskInPanel({ auth, access: granted.access, task, settingsLocked }).allowed,
                    creatorName: taskCreatorNameOf(task, directory),
                    targetUsers: taskTargetUsersOf(task, directory),
                }
            ),
            deduplicated: result.value.deduplicated,
        };
        context.header('ETag', `W/"${task.updatedAt.getTime()}"`);
        return context.json(body, result.value.deduplicated ? 200 : 201);
    });

    app.patch('/api/chats/:chatId/scheduled-tasks/:taskId', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);
        const taskId = parsePositiveIntParam(context.req.param('taskId'), '任务 ID');

        const existing = await getScheduledTask(chatId, taskId);
        if (existing === null) {
            throw new PanelError('not_found', `未找到定时任务 #${taskId}`);
        }

        const settingsLocked = isChatSettingsLocked(chatId);
        const editCheck = canEditTaskInPanel({
            auth,
            access: granted.access,
            task: existing,
            settingsLocked,
        });
        if (!editCheck.allowed) {
            throw new PanelError(editCheck.code, editCheck.message);
        }

        const rawBody = await readJsonObject(context);
        const { patch, expectedUpdatedAt } = parsePatchScheduledTaskBody(rawBody);
        const effectiveExpected =
            expectedUpdatedAt ?? parseIfMatchUpdatedAt(context.req.header('If-Match'));

        let targetFallbackNames: Record<string, string> | undefined;
        if (patch.targetUserIds !== undefined) {
            targetFallbackNames = {};
            if (patch.targetUserIds.length > 0) {
                const users = await findTelegramUsersByIds([...patch.targetUserIds]);
                for (const user of users) {
                    targetFallbackNames[String(user.userId)] = displayNameOfTelegramUser(user);
                }
            }
        }

        const result = await updateScheduledTask({
            chatId,
            taskId,
            title: patch.title,
            payloadText: patch.payloadText,
            mode: patch.mode,
            delaySeconds: patch.delaySeconds,
            runAt: patch.runAt,
            intervalSeconds: patch.intervalSeconds,
            cronExpr: patch.cronExpr,
            timezone: patch.timezone,
            maxRuns: patch.maxRuns,
            targetUserIds: patch.targetUserIds,
            targetFallbackNames,
            targetMessageId: patch.targetMessageId,
            expectedUpdatedAt: effectiveExpected,
        });
        if (!result.ok) {
            throw toSchedulerPanelError(result);
        }

        const updated = result.value;
        const directory = await loadTaskUserDirectory([updated]);
        const body: ScheduledTaskPatchResponse = {
            task: toScheduledTaskView(
                updated,
                canCancelTaskInPanel({ auth, access: granted.access, task: updated, settingsLocked }).allowed,
                {
                    canEdit: canEditTaskInPanel({ auth, access: granted.access, task: updated, settingsLocked }).allowed,
                    creatorName: taskCreatorNameOf(updated, directory),
                    targetUsers: taskTargetUsersOf(updated, directory),
                }
            ),
        };
        context.header('ETag', `W/"${updated.updatedAt.getTime()}"`);
        return context.json(body);
    });

    app.delete('/api/chats/:chatId/scheduled-tasks/:taskId', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const { access } = await requireChatAccess(auth, chatId);
        const taskId = parsePositiveIntParam(context.req.param('taskId'), '任务 ID');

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
            throw toSchedulerPanelError(result);
        }

        const body: CancelScheduledTaskResponse = {
            cancelled: result.value.cancelled,
            task: toScheduledTaskView(result.value.task, false, { canEdit: false }),
        };
        return context.json(body);
    });

    app.get('/api/chats/:chatId/members', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        // Observer may never read a chat's member roster
        requireMember(granted);

        const limit = parseOptionalLimit(context.req.query('limit'), 50, 100);
        const queryText = (context.req.query('q') ?? '').trim().toLowerCase();

        const seenRows = await listChatMembersSeen(chatId, queryText === '' ? limit : 100);
        const userIds = seenRows.map((row) => row.userId);
        const users = await findTelegramUsersByIds(userIds);
        const userById = new Map(users.map((user) => [user.userId, user]));

        const members: ChatMemberOption[] = [];
        for (const row of seenRows) {
            const user = userById.get(row.userId);
            const displayName =
                user === undefined ? `用户 #${row.userId}` : displayNameOfTelegramUser(user);
            const username = user?.username ?? null;
            if (queryText !== '') {
                const haystack = `${displayName} ${username ?? ''} ${row.userId}`.toLowerCase();
                if (!haystack.includes(queryText)) continue;
            }
            members.push({
                userId: row.userId,
                displayName,
                username,
                messageCount: row.messageCount,
                lastSeenAt: row.lastSeenAt.toISOString(),
            });
            if (members.length >= limit) break;
        }

        const body: ChatMembersResponse = { members };
        return context.json(body);
    });

    // Site-wide Owner scheduled task overview (exposed on both /api/ops/tasks and /api/ops/scheduled-tasks)
    app.get('/api/ops/tasks', handleOpsTasksList);
    app.get('/api/ops/scheduled-tasks', handleOpsTasksList);
};
