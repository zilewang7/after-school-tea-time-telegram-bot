import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type {
    OpsScheduledTaskItem,
    ScheduleMode,
    ScheduleStatusFilter,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi, usePanelRealtime } from '../../query';
import { useLiveResource } from '../../realtime';
import { formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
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
    chip,
    chipActive,
    chipGroup,
    errorNote,
    errorText,
    filterBar,
    hint,
    linkAction,
    loadMoreRow,
    loadingBox,
    modePillAgent,
    modePillStatic,
    nextRunHighlight,
    nextRunRow,
    opsFilterRow,
    opsSelect,
    page,
    pageHeader,
    pageHeaderLeft,
    pageTitle,
    payloadBox,
    quotaMono,
    quotaSummary,
    ruleMono,
    scopePillOwner,
    taskCard,
    taskHead,
    taskList,
    taskTitle,
    titleRow,
} from './tasks.module.css';

const MODE_FILTER_OPTIONS: readonly { readonly value: ScheduleMode | null; readonly label: string }[] = [
    { value: null, label: '全部模式' },
    { value: 'static', label: '直发提醒' },
    { value: 'agent', label: 'AI 会话' },
];

const OpsTaskCard = ({
    task,
    cancelling,
    onCancel,
}: {
    readonly task: OpsScheduledTaskItem;
    readonly cancelling: boolean;
    readonly onCancel: (task: OpsScheduledTaskItem) => void;
}) => {
    const statusMeta = useMemo(() => statusMetaOf(task.status), [task.status]);
    const formattedRunTime = useMemo(
        () => formatIsoInTimeZone(task.nextRunAt, task.timezone),
        [task.nextRunAt, task.timezone]
    );
    const relativeRunTime = useMemo(() => formatRelativeTime(task.nextRunAt), [task.nextRunAt]);

    const handleCancel = useCallback(() => {
        onCancel(task);
    }, [onCancel, task]);

    return (
        <li className={taskCard}>
            <div className={taskHead}>
                <h3 className={taskTitle}>
                    #{task.id} · {task.title}
                </h3>
                <div className={badgesRow}>
                    <span className={task.mode === 'agent' ? modePillAgent : modePillStatic}>
                        {modeLabelOf(task.mode)}
                    </span>
                    <Badge tone={statusMeta.tone} pulse={statusMeta.pulse}>
                        {statusMeta.label}
                    </Badge>
                </div>
            </div>

            <p className={ruleMono}>
                <Link to={`/c/${task.chatId}/tasks`} className={linkAction}>
                    {task.chatTitle ?? `聊天 ${task.chatId}`}
                </Link>
                {' · '}
                {scheduleLabelOf(task)}
            </p>

            <div className={nextRunRow}>
                <span className={nextRunHighlight}>
                    下次 {formattedRunTime}（{relativeRunTime}）
                </span>
                <span className={hint}>{task.timezone}</span>
            </div>

            {task.creatorName !== undefined && task.creatorName !== null ? (
                <p className={hint}>
                    创建者 {task.creatorName}
                    {task.scheduleKind !== 'once'
                        ? ` · 已执行 ${task.runCount}${task.maxRuns !== null ? ` / ${task.maxRuns}` : ''} 次`
                        : ''}
                </p>
            ) : null}

            <p className={payloadBox}>{task.payloadText}</p>

            {task.lastError !== null ? <p className={errorNote}>备注：{task.lastError}</p> : null}

            <div className={actionsRow}>
                <Link to={`/c/${task.chatId}/tasks`} className={linkAction}>
                    进入该群任务页 ›
                </Link>
                {task.canCancel ? (
                    <Button
                        variant="danger"
                        size="sm"
                        loading={cancelling}
                        onClick={handleCancel}
                    >
                        紧急取消
                    </Button>
                ) : null}
            </div>
        </li>
    );
};

/**
 * Owner site-wide scheduled tasks overview (/ops/tasks):
 * Cross-chat status/mode/chat filtering, global quota visibility, drill-down to
 * `/c/:chatId/tasks`, and Fail-Closed L2 owner cancellation.
 */
export const OpsTasksPage = () => {
    const api = usePanelApi();
    const realtime = usePanelRealtime();
    const host = useHost();
    const navigate = useNavigate();
    const queryClient = useQueryClient();

    const [status, setStatus] = useState<ScheduleStatusFilter>('active');
    const [modeFilter, setModeFilter] = useState<ScheduleMode | null>(null);
    const [chatFilter, setChatFilter] = useState<number | null>(null);
    const [extraTasks, setExtraTasks] = useState<readonly OpsScheduledTaskItem[]>([]);
    const [loadingMore, setLoadingMore] = useState(false);
    const [nextCursorOverride, setNextCursorOverride] = useState<number | null | undefined>(undefined);
    const [cancellingKey, setCancellingKey] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
        gcTime: Number.POSITIVE_INFINITY,
    });

    const queryFilters = useMemo(
        () => ({ status, chatId: chatFilter, mode: modeFilter }),
        [chatFilter, modeFilter, status]
    );

    const tasksQuery = useQuery({
        queryKey: panelQueryKeys.opsTasks(queryFilters),
        queryFn: ({ signal }) => api.getOpsScheduledTasks(queryFilters, signal),
        enabled: meQuery.data?.isOwner === true,
        placeholderData: keepPreviousData,
    });

    const resetPagination = useCallback(() => {
        setExtraTasks([]);
        setNextCursorOverride(undefined);
        setActionError(null);
    }, []);

    const handleOpsTasksRefresh = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: ['panel', 'ops', 'tasks'] });
    }, [queryClient]);

    const handleOpsTasksPoll = useCallback(
        async (signal: AbortSignal) => {
            await queryClient.fetchQuery({
                queryKey: panelQueryKeys.opsTasks(queryFilters),
                queryFn: () => api.getOpsScheduledTasks(queryFilters, signal),
                staleTime: 0,
            });
        },
        [api, queryClient, queryFilters]
    );

    useLiveResource({
        manager: realtime,
        topic: 'task',
        enabled: meQuery.data?.isOwner === true,
        pollIntervalMs: 30_000,
        maxPollIntervalMs: 60_000,
        immediatePoll: false,
        onPoll: handleOpsTasksPoll,
        onEvent: handleOpsTasksRefresh,
        onSyncRequired: handleOpsTasksRefresh,
    });

    const cancelMutation = useMutation({
        mutationFn: (task: OpsScheduledTaskItem) => api.cancelChatScheduledTask(task.chatId, task.id),
        onMutate: (task) => {
            setCancellingKey(`${task.chatId}:${task.id}`);
            setActionError(null);
        },
        onSuccess: (_data, task) => {
            host.ui.haptic.notify('success');
            host.ui.toast({ message: `已取消任务 #${task.id}`, tone: 'success' });
            resetPagination();
            void queryClient.invalidateQueries({ queryKey: ['panel', 'ops', 'tasks'] });
            void queryClient.invalidateQueries({ queryKey: ['panel', 'chats', task.chatId, 'scheduled-tasks'] });
            void queryClient.invalidateQueries({ queryKey: panelQueryKeys.chatDetail(task.chatId) });
        },
        onError: (error: unknown) => {
            host.ui.haptic.notify('error');
            setActionError(isPanelApiError(error) ? describeWriteError(error).message : '取消定时任务失败');
        },
        onSettled: () => {
            setCancellingKey(null);
        },
    });

    const handleRequestCancel = useCallback(
        (task: OpsScheduledTaskItem) => {
            void host.ui
                .confirm({
                    title: '取消全站定时任务',
                    message: `确定取消「${task.chatTitle ?? `聊天 ${task.chatId}`}」的任务 #${task.id}（${task.title}）？`,
                    confirmLabel: '确认取消',
                    cancelLabel: '保留任务',
                    intent: 'destructive',
                    level: 'L2',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    cancelMutation.mutate(task);
                });
        },
        [cancelMutation, host.ui]
    );

    const effectiveNextBeforeId =
        nextCursorOverride !== undefined ? nextCursorOverride : (tasksQuery.data?.nextBeforeId ?? null);

    const handleLoadMore = useCallback(() => {
        if (effectiveNextBeforeId === null || loadingMore) return;
        setLoadingMore(true);
        setActionError(null);
        void api
            .getOpsScheduledTasks({ ...queryFilters, beforeId: effectiveNextBeforeId })
            .then((pageData) => {
                setExtraTasks((current) => [...current, ...pageData.tasks]);
                setNextCursorOverride(pageData.nextBeforeId);
            })
            .catch((error: unknown) => {
                setActionError(isPanelApiError(error) ? describeReadError(error) : '加载更多任务失败');
            })
            .finally(() => {
                setLoadingMore(false);
            });
    }, [api, effectiveNextBeforeId, loadingMore, queryFilters]);

    const handleChatFilterChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const raw = event.target.value;
            resetPagination();
            if (raw === '') {
                setChatFilter(null);
                return;
            }
            const parsed = Number(raw);
            setChatFilter(Number.isSafeInteger(parsed) ? parsed : null);
        },
        [resetPagination]
    );

    const handleRefresh = useCallback(() => {
        resetPagination();
        void tasksQuery.refetch();
    }, [resetPagination, tasksQuery]);

    const handleGoHome = useCallback(() => {
        void navigate('/');
    }, [navigate]);

    const allTasks = useMemo(() => {
        const base = tasksQuery.data?.tasks ?? [];
        if (extraTasks.length === 0) return base;
        const seen = new Set(base.map((item) => item.id));
        const merged = [...base];
        for (const item of extraTasks) {
            if (!seen.has(item.id)) {
                seen.add(item.id);
                merged.push(item);
            }
        }
        return merged;
    }, [extraTasks, tasksQuery.data?.tasks]);

    if (meQuery.isPending) {
        return (
            <section className={page} aria-label="全站定时任务">
                <div className={loadingBox}>
                    <Spinner size="sm" label="正在验证机主权限" />
                    <span>正在加载全站定时任务…</span>
                </div>
            </section>
        );
    }

    if (meQuery.isError) {
        return (
            <section className={page} aria-label="全站定时任务">
                <ErrorState
                    title="无法验证机主权限"
                    message={isPanelApiError(meQuery.error) ? describeReadError(meQuery.error) : '无法获取账号信息'}
                    onRetry={() => void meQuery.refetch()}
                />
            </section>
        );
    }

    if (!meQuery.data.isOwner) {
        return (
            <section className={page} aria-label="全站定时任务">
                <Card>
                    <EmptyState
                        title="仅机主可以访问全站定时任务"
                        description="当前账号没有运维舱权限，请返回首页管理各自群聊的任务。"
                        action={
                            <Button variant="secondary" size="sm" onClick={handleGoHome}>
                                返回首页
                            </Button>
                        }
                    />
                </Card>
            </section>
        );
    }

    return (
        <section className={page} aria-label="全站定时任务">
            <header className={pageHeader}>
                <div className={pageHeaderLeft}>
                    <div className={titleRow}>
                        <h2 className={pageTitle}>全站定时任务总览</h2>
                        <span className={scopePillOwner}>仅机主</span>
                    </div>
                    <p className={hint}>跨群调度配额水位、触发计划与机主紧急取消</p>
                </div>
                <Button
                    variant="secondary"
                    size="sm"
                    loading={tasksQuery.isFetching && !tasksQuery.isPending}
                    onClick={handleRefresh}
                >
                    刷新
                </Button>
            </header>

            <div className={filterBar}>
                <div className={chipGroup} role="radiogroup" aria-label="任务状态筛选">
                    {STATUS_FILTER_OPTIONS.map((option) => {
                        const active = status === option.value;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                className={joinClassNames(chip, active && chipActive)}
                                onClick={() => {
                                    resetPagination();
                                    setStatus(option.value);
                                }}
                            >
                                {option.label}
                            </button>
                        );
                    })}
                </div>

                <div className={opsFilterRow}>
                    <div className={chipGroup} role="radiogroup" aria-label="执行模式筛选">
                        {MODE_FILTER_OPTIONS.map((option) => {
                            const active = modeFilter === option.value;
                            return (
                                <button
                                    key={option.value ?? 'all'}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    className={joinClassNames(chip, active && chipActive)}
                                    onClick={() => {
                                        resetPagination();
                                        setModeFilter(option.value);
                                    }}
                                >
                                    {option.label}
                                </button>
                            );
                        })}
                    </div>

                    <select
                        className={opsSelect}
                        aria-label="按聊天筛选"
                        value={chatFilter === null ? '' : String(chatFilter)}
                        onChange={handleChatFilterChange}
                    >
                        <option value="">全部聊天</option>
                        {meQuery.data.chats.map((chat) => (
                            <option key={chat.chatId} value={String(chat.chatId)}>
                                {chat.title ?? `聊天 ${chat.chatId}`}
                            </option>
                        ))}
                    </select>
                </div>
            </div>

            {actionError !== null ? (
                <div className={`${banner} ${bannerDanger}`} role="alert">
                    <p className={errorText}>{actionError}</p>
                </div>
            ) : null}

            {tasksQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载全站任务" />
                    <span>正在加载全站定时任务…</span>
                </div>
            ) : tasksQuery.isError || tasksQuery.data === undefined ? (
                <ErrorState
                    message={
                        isPanelApiError(tasksQuery.error)
                            ? describeReadError(tasksQuery.error)
                            : '加载全站定时任务失败'
                    }
                    onRetry={handleRefresh}
                />
            ) : (
                <>
                    <div className={quotaSummary}>
                        <span className={quotaMono}>
                            全站待执行 {tasksQuery.data.globalActiveCount} / {tasksQuery.data.maxGlobal}
                        </span>
                        <span>·</span>
                        <span>当前展示 {allTasks.length} 条任务</span>
                    </div>

                    {allTasks.length === 0 ? (
                        <EmptyState
                            title="暂无符合条件的定时任务"
                            description="可切换状态、模式或聊天筛选条件查看历史记录。"
                        />
                    ) : (
                        <>
                            <ul className={taskList}>
                                {allTasks.map((task) => (
                                    <OpsTaskCard
                                        key={`${task.chatId}:${task.id}`}
                                        task={task}
                                        cancelling={cancellingKey === `${task.chatId}:${task.id}`}
                                        onCancel={handleRequestCancel}
                                    />
                                ))}
                            </ul>

                            {effectiveNextBeforeId !== null ? (
                                <div className={loadMoreRow}>
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        loading={loadingMore}
                                        onClick={handleLoadMore}
                                    >
                                        加载更多任务
                                    </Button>
                                </div>
                            ) : null}
                        </>
                    )}
                </>
            )}
        </section>
    );
};
