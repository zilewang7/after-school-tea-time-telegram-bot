import { useCallback, useMemo, useState } from 'react';
import { match } from 'ts-pattern';
import { describeWriteFailure } from '../../api';
import type {
    ScheduledTaskView,
    ScheduleStatusFilter,
    WriteFailureView,
} from '../../api';
import { ChoiceChips, type ChoiceOption } from '../../components/choice-chips';
import { ErrorView, LoadingView } from '../../components/status-views';
import { useChatScope } from '../../context/chat-scope-context';
import { useApi } from '../../context/panel-context';
import { chatLabelOf } from '../../format';
import { useApiQuery } from '../../hooks/use-api-query';
import { useSuccessHaptic } from '../../hooks/use-telegram-feedback';

const FILTER_OPTIONS: readonly ChoiceOption<ScheduleStatusFilter>[] = [
    { value: 'active', label: '待执行' },
    { value: 'terminal', label: '历史记录' },
    { value: 'all', label: '全部' },
];

type CancelState =
    | { kind: 'idle' }
    | { kind: 'cancelling'; taskId: number }
    | { kind: 'failed'; view: WriteFailureView };

const formatIsoTime = (iso: string, timeZone: string): string => {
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

const statusLabelOf = (status: ScheduledTaskView['status']): string =>
    match(status)
        .with('pending', () => '待执行')
        .with('running', () => '执行中')
        .with('completed', () => '已完成')
        .with('failed', () => '失败')
        .with('missed', () => '已错过')
        .with('cancelled', () => '已取消')
        .exhaustive();

const modeLabelOf = (mode: ScheduledTaskView['mode']): string =>
    match(mode)
        .with('static', () => '直发')
        .with('agent', () => 'AI会话')
        .exhaustive();

const scheduleLabelOf = (task: ScheduledTaskView): string =>
    match(task.scheduleKind)
        .with('once', () => '一次性')
        .with('interval', () => `每 ${Math.round((task.intervalSeconds ?? 0) / 60)} 分钟`)
        .with('cron', () => `cron: ${task.cronExpr ?? ''}`)
        .exhaustive();

interface TaskCardProps {
    task: ScheduledTaskView;
    cancelling: boolean;
    onCancel: (taskId: number) => void;
}

const TaskCard = ({ task, cancelling, onCancel }: TaskCardProps) => {
    const [confirming, setConfirming] = useState(false);

    const handleRequestCancel = useCallback(() => setConfirming(true), []);
    const handleAbortCancel = useCallback(() => setConfirming(false), []);
    const handleConfirmCancel = useCallback(() => {
        setConfirming(false);
        onCancel(task.id);
    }, [onCancel, task.id]);

    const scheduledTime = useMemo(
        () => formatIsoTime(task.nextRunAt, task.timezone),
        [task.nextRunAt, task.timezone]
    );

    return (
        <li className="card">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong>
                    #{task.id} · {task.title}
                </strong>
                <span className="row" style={{ gap: 6, alignItems: 'center' }}>
                    <span className="badge">{modeLabelOf(task.mode)}</span>
                    <span className="hint">{statusLabelOf(task.status)}</span>
                </span>
            </div>
            <p className="hint" style={{ marginTop: 4 }}>
                {scheduleLabelOf(task)} · {scheduledTime}（{task.timezone}）
                {task.scheduleKind !== 'once'
                    ? task.maxRuns !== null
                        ? ` · 已执行 ${task.runCount}/${task.maxRuns} 次`
                        : ` · 已执行 ${task.runCount} 次`
                    : ''}
            </p>
            {task.targetMessageId !== null && (
                <p className="hint">回复消息 #{task.targetMessageId}</p>
            )}
            <p style={{ marginTop: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {task.payloadText}
            </p>
            {task.lastError !== null && (
                <p className="hint" style={{ marginTop: 4 }}>
                    备注：{task.lastError}
                </p>
            )}
            {task.canCancel && (
                <div className="row" style={{ marginTop: 8, gap: 8 }}>
                    {confirming ? (
                        <>
                            <button
                                type="button"
                                className="button button-danger"
                                disabled={cancelling}
                                onClick={handleConfirmCancel}
                            >
                                确认取消
                            </button>
                            <button
                                type="button"
                                className="button"
                                disabled={cancelling}
                                onClick={handleAbortCancel}
                            >
                                保留
                            </button>
                        </>
                    ) : (
                        <button
                            type="button"
                            className="button"
                            disabled={cancelling}
                            onClick={handleRequestCancel}
                        >
                            {cancelling ? '正在取消…' : '取消任务'}
                        </button>
                    )}
                </div>
            )}
        </li>
    );
};

/** /c/:chatId/tasks: inspect and cancel per-chat scheduled tasks */
export const ChatTasksPage = () => {
    const { chatId, header } = useChatScope();
    const api = useApi();
    const notifyDone = useSuccessHaptic();
    const [filter, setFilter] = useState<ScheduleStatusFilter>('active');
    const [cancelState, setCancelState] = useState<CancelState>({ kind: 'idle' });

    const subtitle = useMemo(() => (header === null ? null : chatLabelOf(header.name)), [header]);
    const loadTasks = useCallback(
        (signal: AbortSignal) => api.getChatScheduledTasks(chatId, filter, signal),
        [api, chatId, filter]
    );
    const query = useApiQuery(loadTasks);
    const { refresh } = query;

    const handleFilterChange = useCallback((next: ScheduleStatusFilter) => {
        setFilter(next);
        setCancelState({ kind: 'idle' });
    }, []);

    const handleCancel = useCallback(
        (taskId: number) => {
            setCancelState({ kind: 'cancelling', taskId });
            void api.cancelChatScheduledTask(chatId, taskId).then((result) => {
                if (!result.ok) {
                    setCancelState({ kind: 'failed', view: describeWriteFailure(result.failure) });
                    return;
                }
                setCancelState({ kind: 'idle' });
                notifyDone();
                refresh();
            });
        },
        [api, chatId, notifyDone, refresh]
    );

    const cancellingTaskId = cancelState.kind === 'cancelling' ? cancelState.taskId : null;

    return (
        <>
            <header className="page-header">
                <h1>定时任务</h1>
                {subtitle !== null && <p className="hint">{subtitle}</p>}
            </header>

            <section className="section">
                <ChoiceChips
                    label="筛选定时任务状态"
                    options={FILTER_OPTIONS}
                    selected={filter}
                    onSelect={handleFilterChange}
                />
            </section>

            {cancelState.kind === 'failed' && (
                <section className="section">
                    <p className="error-text">{cancelState.view.message}</p>
                </section>
            )}

            <section className="section">
                {match(query.state)
                    .with({ status: 'loading' }, () => <LoadingView />)
                    .with({ status: 'error' }, ({ failure }) => (
                        <ErrorView failure={failure} onRetry={query.reload} />
                    ))
                    .with({ status: 'success' }, ({ data }) => (
                        <>
                            <p className="hint">
                                待执行 {data.activeCount} / {data.maxPerChat} 条
                                {data.enabled ? '' : ' · 本聊天定时任务工具当前未开启'}
                                {data.settingsLocked ? ' · 设置已锁定（仅创建者或机主可取消）' : ''}
                            </p>
                            {data.tasks.length === 0 ? (
                                <p className="placeholder">
                                    {filter === 'active' ? '没有待执行的定时任务' : '暂无记录'}
                                </p>
                            ) : (
                                <ul className="list" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                                    {data.tasks.map((task) => (
                                        <TaskCard
                                            key={task.id}
                                            task={task}
                                            cancelling={cancellingTaskId === task.id}
                                            onCancel={handleCancel}
                                        />
                                    ))}
                                </ul>
                            )}
                        </>
                    ))
                    .exhaustive()}
            </section>
        </>
    );
};
