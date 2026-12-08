import { useCallback, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { match } from 'ts-pattern';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type { ScheduledTaskView, ScheduleStatus, ScheduleStatusFilter } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, EmptyState, ErrorState, SectionHeader, Spinner, type BadgeTone } from '../../ui';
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

const FILTER_OPTIONS: readonly { readonly value: ScheduleStatusFilter; readonly label: string }[] = [
    { value: 'active', label: '待执行' },
    { value: 'terminal', label: '历史记录' },
    { value: 'all', label: '全部' },
];

const formatIsoInTimeZone = (iso: string, timeZone: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    try {
        return new Intl.DateTimeFormat('zh-CN', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).format(date);
    } catch {
        return date.toLocaleString('zh-CN', { hour12: false });
    }
};

const statusMetaOf = (status: ScheduleStatus): { readonly label: string; readonly tone: BadgeTone; readonly pulse: boolean } =>
    match(status)
        .with('pending', () => ({ label: '待执行', tone: 'accent' as const, pulse: false }))
        .with('running', () => ({ label: '执行中', tone: 'accent' as const, pulse: true }))
        .with('completed', () => ({ label: '已完成', tone: 'success' as const, pulse: false }))
        .with('failed', () => ({ label: '失败', tone: 'danger' as const, pulse: false }))
        .with('missed', () => ({ label: '已错过', tone: 'warning' as const, pulse: false }))
        .with('cancelled', () => ({ label: '已取消', tone: 'neutral' as const, pulse: false }))
        .exhaustive();

const modeLabelOf = (mode: ScheduledTaskView['mode']): string =>
    match(mode)
        .with('static', () => '直发提醒')
        .with('agent', () => 'AI 会话')
        .exhaustive();

const scheduleLabelOf = (task: ScheduledTaskView): string =>
    match(task.scheduleKind)
        .with('once', () => '一次性')
        .with('interval', () => {
            const mins = Math.round((task.intervalSeconds ?? 0) / 60);
            if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
            return `每 ${mins} 分钟`;
        })
        .with('cron', () => `cron: ${task.cronExpr ?? ''}`)
        .exhaustive();

interface TaskItemCardProps {
    readonly task: ScheduledTaskView;
    readonly cancelling: boolean;
    readonly onCancel: (task: ScheduledTaskView) => void;
}

const TaskItemCard = ({ task, cancelling, onCancel }: TaskItemCardProps) => {
    const statusMeta = useMemo(() => statusMetaOf(task.status), [task.status]);
    const formattedRunTime = useMemo(
        () => formatIsoInTimeZone(task.nextRunAt, task.timezone),
        [task.nextRunAt, task.timezone]
    );
    const relativeRunTime = useMemo(() => formatRelativeTime(task.nextRunAt), [task.nextRunAt]);

    const handleCancelClick = useCallback(() => {
        onCancel(task);
    }, [onCancel, task]);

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

            {task.targetMessageId !== null || task.targetUserIds.length > 0 ? (
                <p className={hint}>
                    {[
                        task.targetMessageId !== null ? `回复消息 #${task.targetMessageId}` : null,
                        task.targetUserIds.length > 0 ? `提及 ${task.targetUserIds.length} 位成员` : null,
                    ]
                        .filter((item): item is string => item !== null)
                        .join(' · ')}
                </p>
            ) : null}

            <p className={payloadBox}>{task.payloadText}</p>

            {task.lastError !== null ? <p className={errorNote}>备注：{task.lastError}</p> : null}

            {task.canCancel ? (
                <div className={actionsRow}>
                    <Button
                        variant="danger"
                        size="sm"
                        loading={cancelling}
                        onClick={handleCancelClick}
                    >
                        取消任务
                    </Button>
                </div>
            ) : null}
        </li>
    );
};

/**
 * Per-chat scheduled tasks view (/c/:chatId/tasks):
 * Read-only task inspection + Fail-Closed cancel confirmation + direct guidance link
 * to `/c/:chatId/settings/tools` when the scheduler tool is disabled.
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

    const cancelMutation = useMutation({
        mutationFn: (taskId: number) => api.cancelChatScheduledTask(resolvedChatId, taskId),
        onMutate: (taskId) => {
            setCancellingId(taskId);
            setCancelError(null);
        },
        onSuccess: (_data, taskId) => {
            host.ui.haptic.notify('success');
            host.ui.toast({ message: `已取消定时任务 #${taskId}`, tone: 'success' });
            if (chatId !== null) {
                void queryClient.invalidateQueries({
                    queryKey: ['panel', 'chats', chatId, 'scheduled-tasks'],
                });
            }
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

    return (
        <section className={page} aria-label="定时任务">
            <SectionHeader
                title="定时任务"
                subtitle={subtitle}
                action={
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={tasksQuery.isFetching && !tasksQuery.isPending}
                        onClick={handleRefresh}
                    >
                        刷新
                    </Button>
                }
            />

            <div className={chipGroup} role="radiogroup" aria-label="筛选定时任务状态">
                {FILTER_OPTIONS.map((option) => {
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
                                    开启后即可在群内让 bot 设置提醒、延迟回复或周期任务。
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
                        {tasksQuery.data.settingsLocked ? (
                            <Badge tone="warning">设置已锁定（仅创建者或机主可取消）</Badge>
                        ) : null}
                        <span>新建或修改定时任务请先在聊天中直接告知 bot（可视化创建将在后续阶段上线）</span>
                    </div>

                    {tasksQuery.data.tasks.length === 0 ? (
                        <EmptyState
                            title={filter === 'active' ? '没有待执行的定时任务' : '暂无任务记录'}
                            description={
                                tasksQuery.data.enabled
                                    ? '在聊天里 @bot 说“明天 9 点提醒我开会”即可创建。'
                                    : '请先前往工具矩阵开启「定时任务」工具组。'
                            }
                        />
                    ) : (
                        <ul className={taskList}>
                            {tasksQuery.data.tasks.map((task) => (
                                <TaskItemCard
                                    key={task.id}
                                    task={task}
                                    cancelling={cancellingId === task.id}
                                    onCancel={handleRequestCancel}
                                />
                            ))}
                        </ul>
                    )}
                </>
            )}
        </section>
    );
};
