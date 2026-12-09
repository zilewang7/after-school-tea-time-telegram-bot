import { useCallback, useMemo, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { Badge, Toggle } from '../../ui';
import {
    badgesRow,
    divider,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    input,
    pipelineOutputRow,
    pipelineStageCard,
    pipelineStageHeader,
    pipelineStageNumber,
    pipelineStageTitle,
    pipelineTriggerChip,
    pipelineTriggerChipJb,
    pipelineTriggerChipLink,
    pipelineTriggerRow,
    scopeBadgeOwner,
    select,
} from './chat-config.module.css';

const TIMEZONE_UNSET_OPTION = '__tz_unset__';
const TIMEZONE_CUSTOM_OPTION = '__tz_custom__';

export const TIMEZONE_PRESETS: readonly { readonly value: string; readonly label: string }[] = [
    { value: 'Asia/Shanghai', label: 'Asia/Shanghai (北京时间 UTC+8)' },
    { value: 'Asia/Tokyo', label: 'Asia/Tokyo (东京 UTC+9)' },
    { value: 'Asia/Hong_Kong', label: 'Asia/Hong_Kong (香港 UTC+8)' },
    { value: 'Asia/Taipei', label: 'Asia/Taipei (台北 UTC+8)' },
    { value: 'Asia/Singapore', label: 'Asia/Singapore (新加坡 UTC+8)' },
    { value: 'UTC', label: 'UTC' },
    { value: 'America/New_York', label: 'America/New_York (美东)' },
    { value: 'America/Los_Angeles', label: 'America/Los_Angeles (美西)' },
    { value: 'Europe/London', label: 'Europe/London (伦敦)' },
    { value: 'Europe/Berlin', label: 'Europe/Berlin (柏林)' },
];

export type TimeZoneDraft =
    | { readonly kind: 'unset' }
    | { readonly kind: 'preset'; readonly value: string }
    | { readonly kind: 'custom'; readonly text: string };

export const timeZoneDraftOf = (saved: string | null | undefined): TimeZoneDraft => {
    if (saved === null || saved === undefined || saved.trim() === '') return { kind: 'unset' };
    if (TIMEZONE_PRESETS.some((item) => item.value === saved)) {
        return { kind: 'preset', value: saved };
    }
    return { kind: 'custom', text: saved };
};

const isClientValidTimeZone = (tz: string): boolean => {
    if (tz === '' || tz.length > 64) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

export const resolveTimeZoneDraft = (
    draft: TimeZoneDraft
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly error: string } => {
    if (draft.kind === 'unset') return { ok: true, value: null };
    if (draft.kind === 'preset') return { ok: true, value: draft.value };
    const trimmed = draft.text.trim();
    if (trimmed === '') return { ok: true, value: null };
    if (!isClientValidTimeZone(trimmed)) {
        return { ok: false, error: `无效的 IANA 时区：${trimmed}` };
    }
    return { ok: true, value: trimmed };
};

export interface PipelineTriggerStageProps {
    readonly chatId: number;
    readonly paused: boolean;
    readonly disabled: boolean;
    readonly onPausedChange: (next: boolean) => void;
}

/** Capability Pipeline Stage 1: Trigger channels (/jb is explicitly tree-level) & pause switch. */
export const PipelineTriggerStage = ({
    chatId,
    paused,
    disabled,
    onPausedChange,
}: PipelineTriggerStageProps) => (
    <section id="pipeline-stage-1" className={pipelineStageCard} aria-label="阶段 1：触发配置">
        <div className={pipelineStageHeader}>
            <span className={pipelineStageNumber} aria-hidden="true">
                1
            </span>
            <h2 className={pipelineStageTitle}>触发</h2>
            {paused ? <Badge tone="warning">已暂停</Badge> : <Badge tone="success">监听中</Badge>}
        </div>

        <div className={pipelineTriggerRow}>
            <span className={pipelineTriggerChip}>@提及 / 回复 bot</span>
            <span className={pipelineTriggerChip}>/chat r</span>
            <Link to={`/c/${chatId}/jailbreak`} className={pipelineTriggerChipJb}>
                /jb → 树级策略 ›
            </Link>
            <Link to={`/c/${chatId}/tasks`} className={pipelineTriggerChipLink}>
                定时任务 agent ›
            </Link>
        </div>

        <Toggle
            checked={paused}
            onChange={onPausedChange}
            disabled={disabled}
            label="暂停本群回复"
            description="暂停期间照常存消息，不触发模型"
        />
    </section>
);

export interface PipelineOutputStageProps {
    readonly richReplies: boolean;
    readonly notepadReadOnly: boolean;
    readonly settingsLocked: boolean;
    readonly timeZoneDraft: TimeZoneDraft;
    readonly resolvedTimeZone: ReturnType<typeof resolveTimeZoneDraft>;
    readonly effectiveTimezoneLabel: string;
    readonly isOwner: boolean;
    readonly isObserver: boolean;
    readonly disabled: boolean;
    readonly saving: boolean;
    readonly onRichRepliesChange: (next: boolean) => void;
    readonly onNotepadReadOnlyChange: (next: boolean) => void;
    readonly onSettingsLockedChange: (next: boolean) => void;
    readonly onTimeZoneDraftChange: (next: TimeZoneDraft) => void;
}

/**
 * Capability Pipeline Stage 5: Output, timezone, `notepadReadOnly` (model memory),
 * and Owner-only `settingsLocked` (distinct from `notepadReadOnly`).
 */
export const PipelineOutputStage = ({
    richReplies,
    notepadReadOnly,
    settingsLocked,
    timeZoneDraft,
    resolvedTimeZone,
    effectiveTimezoneLabel,
    isOwner,
    isObserver,
    disabled,
    saving,
    onRichRepliesChange,
    onNotepadReadOnlyChange,
    onSettingsLockedChange,
    onTimeZoneDraftChange,
}: PipelineOutputStageProps) => {
    const timeZoneSelectValue = useMemo(() => {
        if (timeZoneDraft.kind === 'unset') return TIMEZONE_UNSET_OPTION;
        if (timeZoneDraft.kind === 'preset') return timeZoneDraft.value;
        return TIMEZONE_CUSTOM_OPTION;
    }, [timeZoneDraft]);

    const handleTimeZoneSelectChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const nextValue = event.target.value;
            if (nextValue === TIMEZONE_UNSET_OPTION) {
                onTimeZoneDraftChange({ kind: 'unset' });
            } else if (nextValue === TIMEZONE_CUSTOM_OPTION) {
                onTimeZoneDraftChange({
                    kind: 'custom',
                    text:
                        timeZoneDraft.kind === 'custom'
                            ? timeZoneDraft.text
                            : timeZoneDraft.kind === 'preset'
                              ? timeZoneDraft.value
                              : '',
                });
            } else {
                onTimeZoneDraftChange({ kind: 'preset', value: nextValue });
            }
        },
        [onTimeZoneDraftChange, timeZoneDraft]
    );

    const handleCustomTimeZoneChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onTimeZoneDraftChange({ kind: 'custom', text: event.target.value });
        },
        [onTimeZoneDraftChange]
    );

    return (
        <section id="pipeline-stage-5" className={pipelineStageCard} aria-label="阶段 5：输出与记忆">
            <div className={pipelineStageHeader}>
                <span className={pipelineStageNumber} aria-hidden="true">
                    5
                </span>
                <h2 className={pipelineStageTitle}>输出与记忆</h2>
            </div>

            <Toggle
                checked={richReplies}
                onChange={onRichRepliesChange}
                disabled={disabled}
                label="富文本回复"
                description="实验功能：长回复可能被客户端自动折叠、不便引用"
            />

            <hr className={divider} />

            <div className={fieldGroup}>
                <div className={fieldLabelRow}>
                    <label htmlFor="kob-chat-timezone" className={fieldLabel}>
                        群时区 · 只给定时任务和面板用
                    </label>
                    <Badge tone="neutral">{effectiveTimezoneLabel}</Badge>
                </div>
                <select
                    id="kob-chat-timezone"
                    className={select}
                    value={timeZoneSelectValue}
                    disabled={disabled}
                    onChange={handleTimeZoneSelectChange}
                >
                    <option value={TIMEZONE_UNSET_OPTION}>
                        跟随部署默认（{effectiveTimezoneLabel}）
                    </option>
                    {TIMEZONE_PRESETS.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                    <option value={TIMEZONE_CUSTOM_OPTION}>自定义 IANA 时区…</option>
                </select>
                {timeZoneDraft.kind === 'custom' ? (
                    <input
                        type="text"
                        className={input}
                        value={timeZoneDraft.text}
                        disabled={disabled}
                        placeholder="输入 IANA 时区，如 Europe/Paris"
                        aria-label="自定义群级 IANA 时区"
                        onChange={handleCustomTimeZoneChange}
                    />
                ) : null}
                {!resolvedTimeZone.ok ? <p className={errorText}>{resolvedTimeZone.error}</p> : null}
                <p className={hint}>不写入静态系统提示词，不打穿 Prompt Cache。</p>
            </div>

            <hr className={divider} />

            {/* Explicitly separate notepadReadOnly (model memory) from settingsLocked (panel write guard) */}
            <Toggle
                checked={notepadReadOnly}
                onChange={onNotepadReadOnlyChange}
                disabled={disabled}
                label="小本本对模型只读"
                description="开启后 AI 只能读小本本不能自行修改；不影响成员在面板编辑群设置"
            />

            <hr className={divider} />

            {isOwner && !isObserver ? (
                <div className={fieldGroup}>
                    <div className={badgesRow}>
                        <span className={scopeBadgeOwner}>仅机主</span>
                        <span className={hint}>与「小本本对模型只读」独立</span>
                    </div>
                    <Toggle
                        checked={settingsLocked}
                        onChange={onSettingsLockedChange}
                        disabled={saving}
                        label="锁定本群设置"
                        description="锁定后仅机主可修改本群设置与小本本，成员写操作会返回 403 locked"
                    />
                </div>
            ) : (
                <div className={pipelineOutputRow}>
                    <div className={fieldGroup}>
                        <span className={fieldLabel}>锁定本群设置</span>
                        <span className={hint}>
                            {settingsLocked
                                ? '当前已锁定 · 成员只能只读查看设置与小本本'
                                : '当前未锁定 · 成员可协作调整本群能力管线'}
                        </span>
                    </div>
                    <div className={badgesRow}>
                        <span className={scopeBadgeOwner}>仅机主</span>
                        <Badge tone={settingsLocked ? 'warning' : 'neutral'}>
                            {settingsLocked ? '已锁定' : '未锁定'}
                        </Badge>
                    </div>
                </div>
            )}
        </section>
    );
};
