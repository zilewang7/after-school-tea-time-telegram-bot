import { useCallback, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type { ScheduledTaskView, ScheduleStatusFilter } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import { TaskEditorSheet } from './task-editor-sheet';
import {
    STATUS_FILTER_OPTIONS,
    formatIsoInTimeZone,
    modeLabelOf,
    scheduleLabelOf,
    statusMetaOf,
} from './task-format';
import {
    actionsRow,
    badgesRow,
    banner,
    bannerDanger,
    bannerTitle,
    bannerWarning,
    chip,
    chipActive,
    chipGroup,
    errorNote,
    errorText,
    headerActions,
    hint,
    linkAction,
    loadingBox,
    page,
    payloadBox,
    quotaSummary,
    stack,
    taskCard,
    taskHead,
    taskList,
    taskTitle,
} from './tasks.module.css';

const CHAT_ID_PATTERN = /^-?\d+$/;

const parseChatId = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

interface TaskItemCardProps {
    readonly task: ScheduledTaskView;
    readonly cancelling: boolean;
    readonly onEdit: (task: ScheduledTaskView) => void;
    readonly onCancel: (task: ScheduledTaskView) => void;
}

const TaskItemCard = ({ task, cancelling, onEdit, onCancel }: TaskItemCardProps) => {
    const statusMeta = useMemo(() => statusMetaOf(task.status), [task.status]);
    const formattedRunTime = useMemo(
        () => formatIsoInTimeZone(task.nextRunAt, task.timezone),
        [task.nextRunAt, task.timezone]
    );
    const relativeRunTime = useMemo(() => formatRelativeTime(task.nextRunAt), [task.nextRunAt]);

    const handleEditClick = useCallback(() => {
        onEdit(task);
    }, [onEdit, task]);

    const handleCancelClick = useCallback(() => {
        onCancel(task);
    }, [onCancel, task]);

    const mentionSummary = useMemo(() => {
        if (task.targetUsers !== undefined && task.targetUsers.length > 0) {
            return `提及 ${task.targetUsers.map((user) => `@${user.displayName}`).join('、')}`;
        }
        if (task.targetUserIds.length > 0) {
            return `提及 ${task.targetUserIds.length} 位成员`;
        }
        return null;
    }, [task.targetUserIds.length, task.targetUsers]);

    const metaParts = useMemo(
        () =>
            [
                task.creatorName !== undefined && task.creatorName !== null ? `创建者 ${task.creatorName}` : null,
                task.targetMessageId !== null ? `回复消息 #${task.targetMessageId}` : null,
                mentionSummary,
            ].filter((item): item is string => item !== null),
        [mentionSummary, task.creatorName, task.targetMessageId]
    );

    return (
        <li className={taskCard}>
            <div className={taskHead}>
                <h3 className={taskTitle}>
                    #{task.id} · {task.title}
                </h3>
                <div className={badgesRow}>
                    <Badge tone="neutral">{modeLabelOf(task.mode)}</Badge>
                    <Badge tone={statusMeta.tone} pulse={statusMeta.pulse}>
                        {statusMeta.label}
                    </Badge>
                </div>
            </div>

            <p className={hint}>
                {scheduleLabelOf(task)} · {formattedRunTime}（{task.timezone}，{relativeRunTime}）
            </p>

            {task.scheduleKind !== 'once' ? (
                <p className={hint}>
                    已执行 {task.runCount}
                    {task.maxRuns !== null ? ` / ${task.maxRuns}` : ''} 次
                    {task.expiresAt !== null
                        ? ` · 截止 ${formatIsoInTimeZone(task.expiresAt, task.timezone)}`
                        : ''}
                </p>
            ) : null}

            {metaParts.length > 0 ? <p className={hint}>{metaParts.join(' · ')}</p> : null}

            <p className={payloadBox}>{task.payloadText}</p>

            {task.lastError !== null ? <p className={errorNote}>备注：{task.lastError}</p> : null}

            {task.canEdit === true || task.canCancel ? (
                <div className={actionsRow}>
                    {task.canEdit === true ? (
                        <Button variant="secondary" size="sm" onClick={handleEditClick}>
                            编辑
                        </Button>
                    ) : null}
                    {task.canCancel ? (
                        <Button
                            variant="danger"
                            size="sm"
                            loading={cancelling}
                            onClick={handleCancelClick}
                        >
                            取消任务
                        </Button>
                    ) : null}
                </div>
            ) : null}
        </li>
    );
};

/**
 * Per-chat scheduled tasks workbench (/c/:chatId/tasks):
 * Full CRUD (`once`/`interval`/`cron`, `static`/`agent`, `@` member picker,
 * live next-3-runs preview) + Fail-Closed cancel confirmation.
 */
export const TasksPage = () => {
    const { chatId: rawChatId } = useParams();
    const chatId = useMemo(() => parseChatId(rawChatId), [rawChatId]);
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();

    const [filter, setFilter] = useState<ScheduleStatusFilter>('active');
    const [cancellingId, setCancellingId] = useState<number | null>(null);
    const [cancelError, setCancelError] = useState<string | null>(null);
    const [editorState, setEditorState] = useState<
        | { readonly open: false; readonly task: null }
        | { readonly open: true; readonly task: ScheduledTaskView | null }
    >({ open: false, task: null });

    const resolvedChatId = chatId ?? 0;

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(resolvedChatId),
        queryFn: ({ signal }) => api.getChatDetail(resolvedChatId, signal),
        enabled: chatId !== null,
    });

    const tasksQuery = useQuery({
        queryKey: panelQueryKeys.chatScheduledTasks(resolvedChatId, filter),
        queryFn: ({ signal }) => api.getChatScheduledTasks(resolvedChatId, filter, signal),
        enabled: chatId !== null,
        placeholderData: keepPreviousData,
    });

    const invalidateChatTaskCaches = useCallback(() => {
        if (chatId === null) return;
        void queryClient.invalidateQueries({
            queryKey: ['panel', 'chats', chatId, 'scheduled-tasks'],
        });
        void queryClient.invalidateQueries({
            queryKey: panelQueryKeys.chatDetail(chatId),
        });
        void queryClient.invalidateQueries({
            queryKey: ['panel', 'ops', 'tasks'],
        });
    }, [chatId, queryClient]);

    const cancelMutation = useMutation({
        mutationFn: (taskId: number) => api.cancelChatScheduledTask(resolvedChatId, taskId),
        onMutate: (taskId) => {
            setCancellingId(taskId);
            setCancelError(null);
        },
        onSuccess: (_data, taskId) => {
            host.ui.haptic.notify('success');
            host.ui.toast({ message: `已取消定时任务 #${taskId}`, tone: 'success' });
            invalidateChatTaskCaches();
        },
        onError: (error: unknown) => {
            const message = isPanelApiError(error) ? describeWriteError(error).message : '取消定时任务失败';
            setCancelError(message);
            host.ui.haptic.notify('error');
        },
        onSettled: () => {
            setCancellingId(null);
        },
    });

    const handleRequestCancel = useCallback(
        (task: ScheduledTaskView) => {
            void host.ui
                .confirm({
                    title: '取消定时任务',
                    message: `确定取消任务 #${task.id}「${task.title}」？取消后将不再按计划触发。`,
                    confirmLabel: '确认取消',
                    cancelLabel: '保留任务',
                    intent: 'destructive',
                    level: 'L2',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    cancelMutation.mutate(task.id);
                });
        },
        [cancelMutation, host.ui]
    );

    const handleOpenCreate = useCallback(() => {
        setCancelError(null);
        setEditorState({ open: true, task: null });
    }, []);

    const handleOpenEdit = useCallback((task: ScheduledTaskView) => {
        setCancelError(null);
        setEditorState({ open: true, task });
    }, []);

    const handleCloseEditor = useCallback(() => {
        setEditorState({ open: false, task: null });
    }, []);

    const handleEditorSaved = useCallback(
        (savedTask: ScheduledTaskView, actionMode: 'create' | 'edit') => {
            setEditorState({ open: false, task: null });
            host.ui.toast({
                message:
                    actionMode === 'create'
                        ? `已创建定时任务 #${savedTask.id}`
                        : `已更新定时任务 #${savedTask.id}`,
                tone: 'success',
            });
            invalidateChatTaskCaches();
        },
        [host.ui, invalidateChatTaskCaches]
    );

    const handleRefresh = useCallback(() => {
        setCancelError(null);
        void tasksQuery.refetch();
    }, [tasksQuery]);

    if (chatId === null) {
        return (
            <section className={page} aria-label="定时任务">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    const subtitle = detailQuery.data?.chat.title ?? `聊天 ${chatId}`;
    const canCreate = tasksQuery.data?.canCreate === true;
    const defaultTimeZone =
        tasksQuery.data?.chatTimezone ?? detailQuery.data?.chatTimezone ?? 'Asia/Shanghai';

    return (
        <section className={page} aria-label="定时任务">
            <SectionHeader
                title="定时任务"
                subtitle={subtitle}
                action={
                    <div className={headerActions}>
                        {canCreate ? (
                            <Button variant="primary" size="sm" onClick={handleOpenCreate}>
                                + 新建任务
                            </Button>
                        ) : null}
                        <Button
                            variant="secondary"
                            size="sm"
                            loading={tasksQuery.isFetching && !tasksQuery.isPending}
                            onClick={handleRefresh}
                        >
                            刷新
                        </Button>
                    </div>
                }
            />

            <div className={chipGroup} role="radiogroup" aria-label="筛选定时任务状态">
                {STATUS_FILTER_OPTIONS.map((option) => {
                    const active = filter === option.value;
                    return (
                        <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={joinClassNames(chip, active && chipActive)}
                            onClick={() => {
                                setCancelError(null);
                                setFilter(option.value);
                            }}
                        >
                            {option.label}
                        </button>
                    );
                })}
            </div>

            {cancelError !== null ? (
                <div className={`${banner} ${bannerDanger}`} role="alert">
                    <p className={errorText}>{cancelError}</p>
                </div>
            ) : null}

            {tasksQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载定时任务" />
                    <span>正在加载定时任务列表…</span>
                </div>
            ) : tasksQuery.isError || tasksQuery.data === undefined ? (
                <ErrorState
                    message={
                        isPanelApiError(tasksQuery.error)
                            ? describeReadError(tasksQuery.error)
                            : '加载定时任务失败'
                    }
                    onRetry={handleRefresh}
                />
            ) : (
                <>
                    {!tasksQuery.data.enabled ? (
                        <div className={`${banner} ${bannerWarning}`}>
                            <div className={stack}>
                                <p className={bannerTitle}>本聊天未开启定时任务工具</p>
                                <p className={hint}>
                                    开启后即可在此可视化新建/编辑提醒与周期任务，或在群内让 bot 设置。
                                </p>
                            </div>
                            <Link
                                to={`/c/${chatId}/settings/tools?highlight=scheduler`}
                                className={linkAction}
                            >
                                前往工具页开启 ›
                            </Link>
                        </div>
                    ) : null}

                    <div className={quotaSummary}>
                        <Badge tone="accent">
                            待执行 {tasksQuery.data.activeCount} / {tasksQuery.data.maxPerChat}
                        </Badge>
                        <Badge tone="neutral">默认时区 {defaultTimeZone}</Badge>
                        {tasksQuery.data.settingsLocked ? (
                            <Badge tone="warning">设置已锁定（仅创建者或机主可编辑/取消）</Badge>
                        ) : null}
                    </div>

                    {tasksQuery.data.tasks.length === 0 ? (
                        <EmptyState
                            title={filter === 'active' ? '没有待执行的定时任务' : '暂无任务记录'}
                            description={
                                tasksQuery.data.enabled
                                    ? canCreate
                                        ? '点击「新建任务」配置一次性、间隔或 Cron 提醒，也可在群里直接告知 bot。'
                                        : '当前视图仅支持只读查看本聊天的定时任务。'
                                    : '请先前往工具矩阵开启「定时任务」工具组。'
                            }
                            action={
                                canCreate ? (
                                    <Button variant="primary" size="sm" onClick={handleOpenCreate}>
                                        + 新建定时任务
                                    </Button>
                                ) : undefined
                            }
                        />
                    ) : (
                        <ul className={taskList}>
                            {tasksQuery.data.tasks.map((task) => (
                                <TaskItemCard
                                    key={task.id}
                                    task={task}
                                    cancelling={cancellingId === task.id}
                                    onEdit={handleOpenEdit}
                                    onCancel={handleRequestCancel}
                                />
                            ))}
                        </ul>
                    )}
                </>
            )}

            <TaskEditorSheet
                open={editorState.open}
                chatId={chatId}
                defaultTimeZone={defaultTimeZone}
                editingTask={editorState.task}
                onClose={handleCloseEditor}
                onSaved={handleEditorSaved}
            />
        </section>
    );
};
