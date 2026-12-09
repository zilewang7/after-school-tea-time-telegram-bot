import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { describeWriteError, isPanelApiError } from '../../api';
import {
    SCHEDULE_MAX_RUNS_LIMIT,
    SCHEDULE_MIN_INTERVAL_SECONDS,
    SCHEDULE_PAYLOAD_MAX_CODE_POINTS,
    SCHEDULE_TITLE_MAX_CODE_POINTS,
    countCodePoints,
    type ScheduleKind,
    type ScheduleMode,
    type ScheduledTaskCreateRequest,
    type ScheduledTaskPatchRequest,
    type ScheduledTaskPreviewRequest,
    type ScheduledTaskPreviewResponse,
    type ScheduledTaskView,
} from '../../contracts';
import { useHost, useHostClosingConfirmation } from '../../host';
import { usePanelApi } from '../../query';
import { formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, Sheet, Spinner } from '../../ui';
import {
    COMMON_TIMEZONES,
    CRON_PRESETS,
    DELAY_PRESETS,
    INTERVAL_PRESETS,
    MODE_OPTIONS,
    SCHEDULE_KIND_OPTIONS,
    formatIsoInTimeZone,
    toZonedDateTimeLocalValue,
} from './task-format';
import { TaskMemberPicker } from './task-member-picker';
import {
    banner,
    bannerDanger,
    chip,
    chipActive,
    chipGroup,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    formGrid,
    formStack,
    hint,
    input,
    previewBox,
    previewHead,
    previewList,
    previewRow,
    select,
    sheetFooter,
    textarea,
} from './tasks.module.css';

const PREVIEW_DEBOUNCE_MS = 350;
const CUSTOM_TIMEZONE_OPTION = '__custom__';

type OnceTriggerMode = 'delay' | 'runAt';

export interface TaskEditorSheetProps {
    readonly open: boolean;
    readonly chatId: number;
    readonly defaultTimeZone: string;
    readonly editingTask: ScheduledTaskView | null;
    readonly onClose: () => void;
    readonly onSaved: (task: ScheduledTaskView, mode: 'create' | 'edit') => void;
}

const isKnownTimeZoneOption = (tz: string): boolean =>
    COMMON_TIMEZONES.some((option) => option.value === tz);

const buildSchedulePayload = (state: {
    readonly scheduleKind: ScheduleKind;
    readonly onceMode: OnceTriggerMode;
    readonly delaySeconds: number;
    readonly runAtLocal: string;
    readonly intervalMinutes: number;
    readonly cronExpr: string;
    readonly timezone: string;
    readonly maxRunsText: string;
}): { readonly ok: true; readonly spec: ScheduledTaskPreviewRequest } | { readonly ok: false; readonly error: string } => {
    const tz = state.timezone.trim();
    if (tz === '') {
        return { ok: false, error: '请填写有效的 IANA 时区（如 Asia/Shanghai）' };
    }
    const rawMaxRuns = state.maxRunsText.trim();
    let maxRuns: number | undefined;
    if (state.scheduleKind !== 'once' && rawMaxRuns !== '') {
        if (!/^\d+$/.test(rawMaxRuns)) {
            return { ok: false, error: '最大执行次数必须是正整数' };
        }
        const parsed = Number.parseInt(rawMaxRuns, 10);
        if (parsed < 1 || parsed > SCHEDULE_MAX_RUNS_LIMIT) {
            return { ok: false, error: `最大执行次数必须在 1 到 ${SCHEDULE_MAX_RUNS_LIMIT} 之间` };
        }
        maxRuns = parsed;
    }

    if (state.scheduleKind === 'once') {
        if (state.onceMode === 'delay') {
            if (!Number.isInteger(state.delaySeconds) || state.delaySeconds < 15) {
                return { ok: false, error: '延迟秒数至少为 15 秒' };
            }
            return { ok: true, spec: { delaySeconds: state.delaySeconds, timezone: tz } };
        }
        const trimmedRunAt = state.runAtLocal.trim();
        if (trimmedRunAt === '') {
            return { ok: false, error: '请选择具体的触发日期和时间' };
        }
        return { ok: true, spec: { runAt: trimmedRunAt, timezone: tz } };
    }

    if (state.scheduleKind === 'interval') {
        const minMinutes = Math.ceil(SCHEDULE_MIN_INTERVAL_SECONDS / 60);
        if (!Number.isFinite(state.intervalMinutes) || state.intervalMinutes < minMinutes) {
            return { ok: false, error: `固定间隔至少为 ${minMinutes} 分钟` };
        }
        return {
            ok: true,
            spec: {
                intervalSeconds: Math.round(state.intervalMinutes * 60),
                timezone: tz,
                ...(maxRuns !== undefined ? { maxRuns } : {}),
            },
        };
    }

    const trimmedCron = state.cronExpr.trim();
    if (trimmedCron === '') {
        return { ok: false, error: '请输入 5 段 Cron 表达式（如 0 9 * * 1-5）' };
    }
    return {
        ok: true,
        spec: {
            cronExpr: trimmedCron,
            timezone: tz,
            ...(maxRuns !== undefined ? { maxRuns } : {}),
        },
    };
};

interface TaskEditorFormInnerProps {
    readonly chatId: number;
    readonly defaultTimeZone: string;
    readonly editingTask: ScheduledTaskView | null;
    readonly onClose: () => void;
    readonly onSaved: (task: ScheduledTaskView, mode: 'create' | 'edit') => void;
}

const TaskEditorFormInner = ({
    chatId,
    defaultTimeZone,
    editingTask,
    onClose,
    onSaved,
}: TaskEditorFormInnerProps) => {
    const api = usePanelApi();
    const host = useHost();

    const isEdit = editingTask !== null;
    const initialTz = editingTask?.timezone ?? defaultTimeZone;

    const [mode, setMode] = useState<ScheduleMode>(() => editingTask?.mode ?? 'static');
    const [scheduleKind, setScheduleKind] = useState<ScheduleKind>(
        () => editingTask?.scheduleKind ?? 'once'
    );
    const [onceMode, setOnceMode] = useState<OnceTriggerMode>(() =>
        editingTask !== null ? 'runAt' : 'delay'
    );
    const [delaySeconds, setDelaySeconds] = useState<number>(1800);
    const [runAtLocal, setRunAtLocal] = useState<string>(() =>
        editingTask !== null
            ? toZonedDateTimeLocalValue(editingTask.nextRunAt, editingTask.timezone)
            : toZonedDateTimeLocalValue(new Date(Date.now() + 3_600_000).toISOString(), defaultTimeZone)
    );
    const [intervalMinutes, setIntervalMinutes] = useState<number>(() =>
        editingTask?.intervalSeconds !== null && editingTask?.intervalSeconds !== undefined
            ? Math.max(15, Math.round(editingTask.intervalSeconds / 60))
            : 60
    );
    const [cronExpr, setCronExpr] = useState<string>(() => editingTask?.cronExpr ?? '0 9 * * 1-5');
    const [tzChoice, setTzChoice] = useState<string>(() =>
        isKnownTimeZoneOption(initialTz) ? initialTz : CUSTOM_TIMEZONE_OPTION
    );
    const [customTz, setCustomTz] = useState<string>(() => initialTz);
    const [maxRunsText, setMaxRunsText] = useState<string>(() =>
        editingTask?.maxRuns !== null && editingTask?.maxRuns !== undefined && editingTask.scheduleKind !== 'once'
            ? String(editingTask.maxRuns)
            : ''
    );
    const [title, setTitle] = useState<string>(() => editingTask?.title ?? '');
    const [payloadText, setPayloadText] = useState<string>(() => editingTask?.payloadText ?? '');
    const [targetUserIds, setTargetUserIds] = useState<readonly number[]>(
        () => editingTask?.targetUserIds ?? []
    );
    const [submitError, setSubmitError] = useState<string | null>(null);
    const [previewState, setPreviewState] = useState<
        | { readonly kind: 'idle' }
        | { readonly kind: 'loading' }
        | { readonly kind: 'ready'; readonly data: ScheduledTaskPreviewResponse }
        | { readonly kind: 'error'; readonly message: string }
    >({ kind: 'idle' });
    const [previewNonce, setPreviewNonce] = useState(0);

    const effectiveTimezone = tzChoice === CUSTOM_TIMEZONE_OPTION ? customTz : tzChoice;
    const titleLength = useMemo(() => countCodePoints(title.trim()), [title]);
    const payloadLength = useMemo(() => countCodePoints(payloadText.trim()), [payloadText]);

    const scheduleCheck = useMemo(
        () =>
            buildSchedulePayload({
                scheduleKind,
                onceMode,
                delaySeconds,
                runAtLocal,
                intervalMinutes,
                cronExpr,
                timezone: effectiveTimezone,
                maxRunsText,
            }),
        [cronExpr, delaySeconds, effectiveTimezone, intervalMinutes, maxRunsText, onceMode, runAtLocal, scheduleKind]
    );

    const hasUnsavedContent = payloadText.trim() !== '' || title.trim() !== '';
    useHostClosingConfirmation(hasUnsavedContent);

    // Debounced live preview of next 3 trigger times via POST /api/chats/:chatId/scheduled-tasks/preview
    useEffect(() => {
        if (!scheduleCheck.ok) {
            return undefined;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => {
            setPreviewState({ kind: 'loading' });
            void api
                .previewChatScheduledTask(chatId, scheduleCheck.spec, controller.signal)
                .then((data) => {
                    if (controller.signal.aborted) return;
                    setPreviewState({ kind: 'ready', data });
                })
                .catch((error: unknown) => {
                    if (controller.signal.aborted) return;
                    const message = isPanelApiError(error)
                        ? describeWriteError(error).message
                        : '无法计算预演触发时间';
                    setPreviewState({ kind: 'error', message });
                });
        }, PREVIEW_DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [api, chatId, previewNonce, scheduleCheck]);

    const createMutation = useMutation({
        mutationFn: (request: ScheduledTaskCreateRequest) =>
            api.createChatScheduledTask(chatId, request),
        onSuccess: (response) => {
            host.ui.haptic.notify('success');
            onSaved(response.task, 'create');
        },
        onError: (error: unknown) => {
            host.ui.haptic.notify('error');
            setSubmitError(isPanelApiError(error) ? describeWriteError(error).message : '创建定时任务失败');
        },
    });

    const patchMutation = useMutation({
        mutationFn: (input: { readonly taskId: number; readonly patch: ScheduledTaskPatchRequest }) =>
            api.patchChatScheduledTask(chatId, input.taskId, input.patch),
        onSuccess: (response) => {
            host.ui.haptic.notify('success');
            onSaved(response.task, 'edit');
        },
        onError: (error: unknown) => {
            host.ui.haptic.notify('error');
            setSubmitError(isPanelApiError(error) ? describeWriteError(error).message : '保存定时任务失败');
        },
    });

    const saving = createMutation.isPending || patchMutation.isPending;

    const formValid =
        scheduleCheck.ok &&
        payloadLength > 0 &&
        payloadLength <= SCHEDULE_PAYLOAD_MAX_CODE_POINTS &&
        titleLength <= SCHEDULE_TITLE_MAX_CODE_POINTS &&
        previewState.kind !== 'error';

    const handleSubmit = useCallback(() => {
        if (!formValid || !scheduleCheck.ok || saving) return;
        setSubmitError(null);
        const trimmedTitle = title.trim();
        const trimmedPayload = payloadText.trim();

        if (editingTask === null) {
            const request: ScheduledTaskCreateRequest = {
                ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
                payloadText: trimmedPayload,
                mode,
                ...scheduleCheck.spec,
                targetUserIds,
            };
            createMutation.mutate(request);
        } else {
            const patch: ScheduledTaskPatchRequest = {
                ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
                payloadText: trimmedPayload,
                mode,
                ...scheduleCheck.spec,
                targetUserIds,
                expectedUpdatedAt: editingTask.updatedAt,
            };
            patchMutation.mutate({ taskId: editingTask.id, patch });
        }
    }, [
        createMutation,
        editingTask,
        formValid,
        mode,
        patchMutation,
        payloadText,
        saving,
        scheduleCheck,
        targetUserIds,
        title,
    ]);

    const handleTzSelectChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const next = event.target.value;
        setTzChoice(next);
        if (next !== CUSTOM_TIMEZONE_OPTION) {
            setCustomTz(next);
        }
    }, []);

    const handleIntervalInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        const parsed = Number.parseInt(event.target.value, 10);
        setIntervalMinutes(Number.isFinite(parsed) ? parsed : 15);
    }, []);

    const handleRefreshPreview = useCallback(() => {
        setPreviewNonce((current) => current + 1);
    }, []);

    return (
        <div className={formStack}>
            {submitError !== null ? (
                <div className={`${banner} ${bannerDanger}`} role="alert">
                    <p className={errorText}>{submitError}</p>
                </div>
            ) : null}

            {/* Delivery mode */}
            <div className={fieldGroup}>
                <span className={fieldLabel}>执行模式</span>
                <div className={chipGroup} role="radiogroup" aria-label="定时任务执行模式">
                    {MODE_OPTIONS.map((option) => {
                        const active = mode === option.value;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={saving}
                                className={joinClassNames(chip, active && chipActive)}
                                onClick={() => setMode(option.value)}
                            >
                                {option.label}
                            </button>
                        );
                    })}
                </div>
                <p className={hint}>
                    {MODE_OPTIONS.find((item) => item.value === mode)?.description ?? ''}
                </p>
            </div>

            {/* Schedule kind */}
            <div className={fieldGroup}>
                <span className={fieldLabel}>调度类型</span>
                <div className={chipGroup} role="radiogroup" aria-label="调度类型">
                    {SCHEDULE_KIND_OPTIONS.map((option) => {
                        const active = scheduleKind === option.value;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={saving}
                                className={joinClassNames(chip, active && chipActive)}
                                onClick={() => setScheduleKind(option.value)}
                            >
                                {option.label}
                            </button>
                        );
                    })}
                </div>
                <p className={hint}>
                    {SCHEDULE_KIND_OPTIONS.find((item) => item.value === scheduleKind)?.hint ?? ''}
                </p>
            </div>

            {/* Schedule details */}
            {scheduleKind === 'once' ? (
                <div className={fieldGroup}>
                    <div className={chipGroup} role="radiogroup" aria-label="一次性触发方式">
                        <button
                            type="button"
                            role="radio"
                            aria-checked={onceMode === 'delay'}
                            disabled={saving}
                            className={joinClassNames(chip, onceMode === 'delay' && chipActive)}
                            onClick={() => setOnceMode('delay')}
                        >
                            相对延迟
                        </button>
                        <button
                            type="button"
                            role="radio"
                            aria-checked={onceMode === 'runAt'}
                            disabled={saving}
                            className={joinClassNames(chip, onceMode === 'runAt' && chipActive)}
                            onClick={() => setOnceMode('runAt')}
                        >
                            指定时间
                        </button>
                    </div>

                    {onceMode === 'delay' ? (
                        <>
                            <div className={chipGroup}>
                                {DELAY_PRESETS.map((preset) => (
                                    <button
                                        key={preset.seconds}
                                        type="button"
                                        disabled={saving}
                                        className={joinClassNames(
                                            chip,
                                            delaySeconds === preset.seconds && chipActive
                                        )}
                                        onClick={() => setDelaySeconds(preset.seconds)}
                                    >
                                        {preset.label}
                                    </button>
                                ))}
                            </div>
                            <input
                                type="number"
                                min={15}
                                step={15}
                                className={input}
                                aria-label="延迟秒数"
                                value={delaySeconds}
                                disabled={saving}
                                onChange={(event) => {
                                    const parsed = Number.parseInt(event.target.value, 10);
                                    setDelaySeconds(Number.isFinite(parsed) ? parsed : 0);
                                }}
                            />
                            <p className={hint}>单位：秒（至少 15 秒，最长 365 天）</p>
                        </>
                    ) : (
                        <>
                            <input
                                type="datetime-local"
                                className={input}
                                aria-label="触发日期时间"
                                value={runAtLocal}
                                disabled={saving}
                                onChange={(event) => setRunAtLocal(event.target.value)}
                            />
                            <p className={hint}>按下方所选时区解释该时间</p>
                        </>
                    )}
                </div>
            ) : null}

            {scheduleKind === 'interval' ? (
                <div className={fieldGroup}>
                    <label htmlFor="kob-task-interval-minutes" className={fieldLabel}>
                        重复间隔（分钟）
                    </label>
                    <div className={chipGroup}>
                        {INTERVAL_PRESETS.map((preset) => (
                            <button
                                key={preset.minutes}
                                type="button"
                                disabled={saving}
                                className={joinClassNames(
                                    chip,
                                    intervalMinutes === preset.minutes && chipActive
                                )}
                                onClick={() => setIntervalMinutes(preset.minutes)}
                            >
                                {preset.label}
                            </button>
                        ))}
                    </div>
                    <input
                        id="kob-task-interval-minutes"
                        type="number"
                        min={15}
                        step={5}
                        className={input}
                        value={intervalMinutes}
                        disabled={saving}
                        onChange={handleIntervalInput}
                    />
                </div>
            ) : null}

            {scheduleKind === 'cron' ? (
                <div className={fieldGroup}>
                    <label htmlFor="kob-task-cron-expr" className={fieldLabel}>
                        5 段 Cron 表达式（分 时 日 月 周）
                    </label>
                    <div className={chipGroup}>
                        {CRON_PRESETS.map((preset) => (
                            <button
                                key={preset.expr}
                                type="button"
                                disabled={saving}
                                className={joinClassNames(chip, cronExpr.trim() === preset.expr && chipActive)}
                                onClick={() => setCronExpr(preset.expr)}
                            >
                                {preset.label}
                            </button>
                        ))}
                    </div>
                    <input
                        id="kob-task-cron-expr"
                        type="text"
                        className={input}
                        value={cronExpr}
                        disabled={saving}
                        placeholder="0 9 * * 1-5"
                        onChange={(event) => setCronExpr(event.target.value)}
                    />
                    <p className={hint}>连续两次触发最小间隔 15 分钟（支持 MON-FRI、*/30 等标准语法）</p>
                </div>
            ) : null}

            {/* Timezone & optional maxRuns */}
            <div className={formGrid}>
                <div className={fieldGroup}>
                    <label htmlFor="kob-task-timezone" className={fieldLabel}>
                        执行时区
                    </label>
                    <select
                        id="kob-task-timezone"
                        className={select}
                        value={tzChoice}
                        disabled={saving}
                        onChange={handleTzSelectChange}
                    >
                        {COMMON_TIMEZONES.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                        <option value={CUSTOM_TIMEZONE_OPTION}>自定义 IANA 时区…</option>
                    </select>
                    {tzChoice === CUSTOM_TIMEZONE_OPTION ? (
                        <input
                            type="text"
                            className={input}
                            aria-label="自定义 IANA 时区"
                            value={customTz}
                            disabled={saving}
                            placeholder="例如 Europe/Paris"
                            onChange={(event) => setCustomTz(event.target.value)}
                        />
                    ) : null}
                </div>

                {scheduleKind !== 'once' ? (
                    <div className={fieldGroup}>
                        <label htmlFor="kob-task-max-runs" className={fieldLabel}>
                            最多执行次数（可选）
                        </label>
                        <input
                            id="kob-task-max-runs"
                            type="number"
                            min={1}
                            max={SCHEDULE_MAX_RUNS_LIMIT}
                            className={input}
                            value={maxRunsText}
                            disabled={saving}
                            placeholder={`留空默认最长 90 天（上限 ${SCHEDULE_MAX_RUNS_LIMIT}）`}
                            onChange={(event) => setMaxRunsText(event.target.value)}
                        />
                    </div>
                ) : null}
            </div>

            {/* Live Next-3-Runs Preview */}
            <div className={previewBox} aria-live="polite">
                <div className={previewHead}>
                    <span className={fieldLabel}>触发时间实时预演（未来最多 3 次）</span>
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={!scheduleCheck.ok || previewState.kind === 'loading'}
                        onClick={handleRefreshPreview}
                    >
                        重算
                    </Button>
                </div>

                {!scheduleCheck.ok ? (
                    <p className={errorText}>{scheduleCheck.error}</p>
                ) : previewState.kind === 'loading' ? (
                    <p className={hint}>
                        <Spinner size="sm" label="正在计算预演时间" /> 正在计算下次触发时间…
                    </p>
                ) : previewState.kind === 'error' ? (
                    <p className={errorText}>{previewState.message}</p>
                ) : previewState.kind === 'ready' ? (
                    <ol className={previewList}>
                        {previewState.data.nextRuns.map((iso, index) => (
                            <li key={`${iso}-${index}`} className={previewRow}>
                                <Badge tone={index === 0 ? 'accent' : 'neutral'}>第 {index + 1} 次</Badge>
                                <span>{formatIsoInTimeZone(iso, previewState.data.timezone)}</span>
                                <span className={hint}>（{formatRelativeTime(iso)}）</span>
                            </li>
                        ))}
                    </ol>
                ) : (
                    <p className={hint}>调整调度规则后将自动预演接下来的触发时间</p>
                )}
            </div>

            {/* Title & Payload */}
            <div className={fieldGroup}>
                <div className={fieldLabelRow}>
                    <label htmlFor="kob-task-title" className={fieldLabel}>
                        任务标题（可选）
                    </label>
                    <span className={hint}>
                        {titleLength} / {SCHEDULE_TITLE_MAX_CODE_POINTS}
                    </span>
                </div>
                <input
                    id="kob-task-title"
                    type="text"
                    className={input}
                    value={title}
                    disabled={saving}
                    placeholder="留空自动截取正文首行"
                    onChange={(event) => setTitle(event.target.value)}
                />
                {titleLength > SCHEDULE_TITLE_MAX_CODE_POINTS ? (
                    <p className={errorText}>标题不能超过 {SCHEDULE_TITLE_MAX_CODE_POINTS} 字</p>
                ) : null}
            </div>

            <div className={fieldGroup}>
                <div className={fieldLabelRow}>
                    <label htmlFor="kob-task-payload" className={fieldLabel}>
                        {mode === 'agent' ? 'AI 执行指令' : '到点提醒正文'}
                    </label>
                    <span className={hint}>
                        {payloadLength} / {SCHEDULE_PAYLOAD_MAX_CODE_POINTS}
                    </span>
                </div>
                <textarea
                    id="kob-task-payload"
                    className={textarea}
                    rows={4}
                    value={payloadText}
                    disabled={saving}
                    placeholder={
                        mode === 'agent'
                            ? '例如：帮大家总结一下今天群里的重要待办并提醒提交周报'
                            : '例如：别忘了 10 点开站会！'
                    }
                    onChange={(event) => setPayloadText(event.target.value)}
                />
                {payloadLength > SCHEDULE_PAYLOAD_MAX_CODE_POINTS ? (
                    <p className={errorText}>正文不能超过 {SCHEDULE_PAYLOAD_MAX_CODE_POINTS} 字</p>
                ) : null}
            </div>

            {/* @ Member Picker */}
            <TaskMemberPicker
                chatId={chatId}
                selectedIds={targetUserIds}
                initialKnownUsers={editingTask?.targetUsers}
                disabled={saving}
                onChange={setTargetUserIds}
            />

            <div className={sheetFooter}>
                <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
                    取消
                </Button>
                <Button
                    variant="primary"
                    size="sm"
                    loading={saving}
                    disabled={!formValid}
                    onClick={handleSubmit}
                >
                    {isEdit ? '保存修改' : '创建定时任务'}
                </Button>
            </div>
        </div>
    );
};

/** Sheet drawer hosting the create/edit scheduled task form. */
export const TaskEditorSheet = ({
    open,
    chatId,
    defaultTimeZone,
    editingTask,
    onClose,
    onSaved,
}: TaskEditorSheetProps) => (
    <Sheet
        open={open}
        onClose={onClose}
        title={editingTask === null ? '新建定时任务' : `编辑定时任务 #${editingTask.id}`}
        description={
            editingTask === null
                ? '支持一次性、固定间隔与 Cron 周期调度，保存前可实时预演下 3 次触发时间'
                : '修改仅对待执行任务生效，提交时自动校验乐观锁版本'
        }
    >
        {open ? (
            <TaskEditorFormInner
                key={editingTask === null ? 'create' : `edit:${editingTask.id}:${editingTask.updatedAt}`}
                chatId={chatId}
                defaultTimeZone={defaultTimeZone}
                editingTask={editingTask}
                onClose={onClose}
                onSaved={onSaved}
            />
        ) : null}
    </Sheet>
);
