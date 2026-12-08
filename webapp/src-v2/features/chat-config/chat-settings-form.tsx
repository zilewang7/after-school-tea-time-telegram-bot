import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { describeWriteError, type PanelApiError } from '../../api';
import {
    CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS,
    GEMINI_PRIORITY_APPLIES_HINT,
    GEMINI_PRIORITY_HELP,
    GEMINI_PRIORITY_LABEL,
    GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE,
    PROMPT_ADDENDUM_MAX_CODE_POINTS,
    countCodePoints,
    effectiveGeminiPriorityOf,
    promptAddendumValueOf,
    type ChatDetailResponse,
    type ChatPromptTemplateSummary,
    type ModelCatalogEntryView,
    type ThinkingEffort,
} from '../../contracts';
import { useHost } from '../../host';
import { usePatchChatSettingsMutation } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Button, Card, Toggle } from '../../ui';
import { AddendumSection } from './addendum-section';
import {
    clearAddendumDraft,
    restoreAddendumDraft,
    storeAddendumDraft,
    useChatDraftLifecycleLocks,
} from './chat-config-hooks';
import {
    changedSettingsOf,
    effectiveDraftModelOf,
    modelDraftOf,
    resolveModelDraft,
    templateIdsValueOf,
    type ModelDraft,
} from './chat-config-utils';
import {
    banner,
    bannerDanger,
    bannerInfo,
    bannerSuccess,
    bannerWarning,
    buttonRow,
    chevron,
    chevronOpen,
    chip,
    chipActive,
    chipGroup,
    collapsible,
    collapsibleBody,
    collapsibleHeader,
    collapsibleMeta,
    collapsibleTitle,
    collapsibleTitleGroup,
    divider,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    input,
    saveBar,
    select,
    stack,
    stackLg,
} from './chat-config.module.css';
import { TemplatesSection } from './templates-section';
import {
    THINKING_EFFORT_TRADEOFF_HINT,
    THINKING_EFFORT_UNSUPPORTED_HINT,
    resolveDraftThinkingEffortView,
    thinkingEffortChipsOf,
    thinkingEffortIssueOf,
    thinkingEffortUnsupportedOf,
} from './thinking-effort-resolver';

const DRAFT_DEBOUNCE_MS = 500;
const MODEL_UNSET_OPTION = '__unset__';
const MODEL_CUSTOM_OPTION = '__custom__';
const TIMEZONE_UNSET_OPTION = '__tz_unset__';
const TIMEZONE_CUSTOM_OPTION = '__tz_custom__';

const TIMEZONE_PRESETS: readonly { readonly value: string; readonly label: string }[] = [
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

type TimeZoneDraft =
    | { readonly kind: 'unset' }
    | { readonly kind: 'preset'; readonly value: string }
    | { readonly kind: 'custom'; readonly text: string };

const timeZoneDraftOf = (saved: string | null | undefined): TimeZoneDraft => {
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

const resolveTimeZoneDraft = (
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

interface PriorityOption {
    readonly value: boolean | null;
    readonly label: string;
    readonly disabled: boolean;
}

const buildPriorityOptions = (
    globalOn: boolean,
    canEnable: boolean,
    savedChoice: boolean | null
): readonly PriorityOption[] => [
    { value: null, label: `跟随全局（当前为${globalOn ? '开' : '关'}）`, disabled: false },
    { value: true, label: '开', disabled: !canEnable && savedChoice !== true },
    { value: false, label: '关', disabled: false },
];

export interface ChatSettingsFormProps {
    readonly chatId: number;
    readonly detail: ChatDetailResponse;
    readonly models: readonly string[];
    readonly templatesStatus: 'loading' | 'error' | 'success';
    readonly templatesError: string | null;
    readonly templates: readonly ChatPromptTemplateSummary[];
    readonly catalogModels: readonly ModelCatalogEntryView[] | undefined;
    readonly viewerId: number;
    readonly isOwner: boolean;
    readonly onReloadAll: () => void;
    readonly onReloadTemplates: () => void;
}

/**
 * Interactive per-chat settings editor.
 * Mounts with `key={detail.settings.updatedAt}` so server updates cleanly reset the draft
 * while mutations execute strictly FIFO via `usePatchChatSettingsMutation` (`scope.id`).
 */
export const ChatSettingsForm = ({
    chatId,
    detail,
    models,
    templatesStatus,
    templatesError,
    templates,
    catalogModels,
    viewerId,
    isOwner,
    onReloadAll,
    onReloadTemplates,
}: ChatSettingsFormProps) => {
    const host = useHost();
    const { settings } = detail;
    const isObserver = detail.chat.access === 'observer';
    const writable = !isObserver && (!settings.settingsLocked || isOwner);

    const [addendumStart] = useState(() =>
        writable
            ? restoreAddendumDraft(host.storage, chatId, settings.promptAddendum)
            : { text: settings.promptAddendum ?? '', restoredFromDraft: false }
    );
    const [modelDraft, setModelDraft] = useState<ModelDraft>(() => modelDraftOf(settings.model, models));
    const [addendumText, setAddendumText] = useState(addendumStart.text);
    const [paused, setPaused] = useState(settings.paused);
    const [settingsLocked, setSettingsLocked] = useState(settings.settingsLocked);
    const [geminiPriority, setGeminiPriority] = useState<boolean | null>(settings.geminiPriority);
    const [thinkingEffort, setThinkingEffort] = useState<ThinkingEffort | null>(settings.thinkingEffort);
    const [richReplies, setRichReplies] = useState(settings.richReplies);
    const [timeZoneDraft, setTimeZoneDraft] = useState<TimeZoneDraft>(() =>
        timeZoneDraftOf(settings.timezone)
    );
    const [templateIds, setTemplateIds] = useState<readonly number[]>(() => settings.promptTemplateIds ?? []);
    const [promptTemplatesAuto, setPromptTemplatesAuto] = useState(settings.promptTemplatesAuto);
    const [advancedOpen, setAdvancedOpen] = useState(
        () =>
            (settings.promptTemplateIds?.length ?? 0) > 0 ||
            settings.promptTemplatesAuto ||
            settings.richReplies ||
            (settings.timezone !== null && settings.timezone !== undefined)
    );
    const [textFocused, setTextFocused] = useState(false);
    const [feedback, setFeedback] = useState<
        | { readonly kind: 'idle' }
        | { readonly kind: 'saved' }
        | { readonly kind: 'error'; readonly message: string; readonly suggestRefresh: boolean }
    >({ kind: 'idle' });

    const handleMutationSuccess = useCallback(() => {
        clearAddendumDraft(host.storage, chatId);
        setFeedback({ kind: 'saved' });
        host.ui.haptic.notify('success');
        host.ui.toast({ message: '设置已保存，立即对后续回复生效', tone: 'success' });
    }, [chatId, host]);

    const handleMutationConflict = useCallback(
        (error: PanelApiError) => {
            const view = describeWriteError(error);
            setFeedback({ kind: 'error', message: view.message, suggestRefresh: true });
            host.ui.haptic.notify('error');
        },
        [host]
    );

    const handleMutationError = useCallback(
        (error: PanelApiError) => {
            const view = describeWriteError(error);
            setFeedback({ kind: 'error', message: view.message, suggestRefresh: view.suggestRefresh });
            host.ui.haptic.notify('error');
        },
        [host]
    );

    const patchMutation = usePatchChatSettingsMutation(chatId, {
        onSuccess: handleMutationSuccess,
        onConflict: handleMutationConflict,
        onError: handleMutationError,
    });

    // Persist unsaved addendum draft locally so accidental panel closes do not lose typing
    useEffect(() => {
        if (!writable) return undefined;
        const timer = setTimeout(() => {
            storeAddendumDraft(host.storage, chatId, addendumText, settings.promptAddendum);
        }, DRAFT_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [addendumText, chatId, host.storage, settings.promptAddendum, writable]);

    const resolvedModel = useMemo(() => resolveModelDraft(modelDraft), [modelDraft]);
    const draftEffectiveModel = useMemo(
        () => effectiveDraftModelOf(resolvedModel, detail.globalDefaultModel, detail.effectiveModel),
        [detail.effectiveModel, detail.globalDefaultModel, resolvedModel]
    );

    const addendumValue = useMemo(() => promptAddendumValueOf(addendumText), [addendumText]);
    const addendumLength = useMemo(() => countCodePoints(addendumValue ?? ''), [addendumValue]);
    const templateIdsValue = useMemo(() => templateIdsValueOf(templateIds), [templateIds]);

    const templateContentLength = useMemo(() => {
        const selected = new Set(templateIds);
        let total = 0;
        for (const template of templates) {
            if (selected.has(template.id)) {
                total += template.contentLength;
            }
        }
        return total;
    }, [templateIds, templates]);

    const composedAddendumLength = addendumLength + templateContentLength;

    const resolvedTimeZone = useMemo(() => resolveTimeZoneDraft(timeZoneDraft), [timeZoneDraft]);

    const changes = useMemo(
        () =>
            changedSettingsOf(settings, {
                model: resolvedModel,
                addendumValue,
                templateIds: templateIdsValue,
                templatesAuto: promptTemplatesAuto,
                paused,
                settingsLocked,
                geminiPriority,
                thinkingEffort,
                richReplies,
                timezone: resolvedTimeZone.ok ? resolvedTimeZone.value : (settings.timezone ?? null),
            }),
        [
            addendumValue,
            geminiPriority,
            paused,
            promptTemplatesAuto,
            resolvedModel,
            resolvedTimeZone,
            richReplies,
            settings,
            settingsLocked,
            templateIdsValue,
            thinkingEffort,
        ]
    );

    const dirty = !resolvedModel.ok || !resolvedTimeZone.ok || Object.keys(changes).length > 0;
    const valid =
        resolvedModel.ok &&
        resolvedTimeZone.ok &&
        addendumLength <= PROMPT_ADDENDUM_MAX_CODE_POINTS &&
        composedAddendumLength <= CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS;
    const saving = patchMutation.isPending;
    const formDisabled = !writable || saving;

    useChatDraftLifecycleLocks(dirty && writable, textFocused);

    // Real-time recalculated thinking effort view for the draft model
    const draftThinking = useMemo(
        () =>
            resolveDraftThinkingEffortView({
                draftEffectiveModel,
                savedEffectiveModel: detail.effectiveModel,
                serverView: detail.thinkingEffortView,
                choice: thinkingEffort,
                catalogModels,
            }),
        [catalogModels, detail.effectiveModel, detail.thinkingEffortView, draftEffectiveModel, thinkingEffort]
    );

    const thinkingChips = useMemo(() => thinkingEffortChipsOf(draftThinking.view), [draftThinking.view]);
    const thinkingUnsupported = useMemo(
        () => thinkingEffortUnsupportedOf(draftThinking.view),
        [draftThinking.view]
    );
    const thinkingIssue = useMemo(() => thinkingEffortIssueOf(draftThinking.view), [draftThinking.view]);

    const priorityOptions = useMemo(
        () =>
            buildPriorityOptions(
                detail.globalGeminiPriority,
                detail.geminiPriorityCanEnable,
                settings.geminiPriority
            ),
        [detail.geminiPriorityCanEnable, detail.globalGeminiPriority, settings.geminiPriority]
    );

    const draftEffectivePriority = useMemo(
        () =>
            effectiveGeminiPriorityOf(
                geminiPriority,
                detail.globalGeminiPriority,
                detail.geminiPriorityCanEnable
            ),
        [detail.geminiPriorityCanEnable, detail.globalGeminiPriority, geminiPriority]
    );

    const modelSelectValue = useMemo(() => {
        if (modelDraft.kind === 'unset') return MODEL_UNSET_OPTION;
        if (modelDraft.kind === 'menu') return modelDraft.id;
        return MODEL_CUSTOM_OPTION;
    }, [modelDraft]);

    const handleModelSelectChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const nextValue = event.target.value;
        setFeedback({ kind: 'idle' });
        if (nextValue === MODEL_UNSET_OPTION) {
            setModelDraft({ kind: 'unset' });
        } else if (nextValue === MODEL_CUSTOM_OPTION) {
            setModelDraft((current) => ({
                kind: 'custom',
                text: current.kind === 'custom' ? current.text : current.kind === 'menu' ? current.id : '',
            }));
        } else {
            setModelDraft({ kind: 'menu', id: nextValue });
        }
    }, []);

    const handleCustomModelChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setFeedback({ kind: 'idle' });
        setModelDraft({ kind: 'custom', text: event.target.value });
    }, []);

    const handleToggleTemplateId = useCallback((templateId: number) => {
        setFeedback({ kind: 'idle' });
        setTemplateIds((current) =>
            current.includes(templateId)
                ? current.filter((id) => id !== templateId)
                : [...current, templateId]
        );
    }, []);

    const handleLockChange = useCallback(
        (nextLocked: boolean) => {
            if (nextLocked === settings.settingsLocked) {
                setSettingsLocked(nextLocked);
                return;
            }
            void host.ui
                .confirm({
                    title: nextLocked ? '锁定本聊天设置' : '解除设置锁定',
                    message: nextLocked
                        ? '锁定后，只有机主可以修改本聊天的设置与小本本。确定锁定？'
                        : '解除锁定后，本聊天的成员将恢复修改权限。确定解除？',
                    confirmLabel: nextLocked ? '确认锁定' : '确认解锁',
                    cancelLabel: '取消',
                    intent: nextLocked ? 'destructive' : 'default',
                    level: 'L2',
                })
                .then((result) => {
                    if (result.confirmed) {
                        setFeedback({ kind: 'idle' });
                        setSettingsLocked(nextLocked);
                    }
                });
        },
        [host.ui, settings.settingsLocked]
    );

    const handleSave = useCallback(() => {
        if (!writable || !dirty || !valid || saving) return;
        setFeedback({ kind: 'idle' });
        patchMutation.mutate(changes);
    }, [changes, dirty, patchMutation, saving, valid, writable]);

    const handleResetDraft = useCallback(() => {
        clearAddendumDraft(host.storage, chatId);
        setModelDraft(modelDraftOf(settings.model, models));
        setAddendumText(settings.promptAddendum ?? '');
        setPaused(settings.paused);
        setSettingsLocked(settings.settingsLocked);
        setGeminiPriority(settings.geminiPriority);
        setThinkingEffort(settings.thinkingEffort);
        setRichReplies(settings.richReplies);
        setTimeZoneDraft(timeZoneDraftOf(settings.timezone));
        setTemplateIds(settings.promptTemplateIds ?? []);
        setPromptTemplatesAuto(settings.promptTemplatesAuto);
        setFeedback({ kind: 'idle' });
    }, [chatId, host.storage, models, settings]);

    const handleTimeZoneSelectChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const nextValue = event.target.value;
        setFeedback({ kind: 'idle' });
        if (nextValue === TIMEZONE_UNSET_OPTION) {
            setTimeZoneDraft({ kind: 'unset' });
        } else if (nextValue === TIMEZONE_CUSTOM_OPTION) {
            setTimeZoneDraft((current) => ({
                kind: 'custom',
                text: current.kind === 'custom' ? current.text : current.kind === 'preset' ? current.value : '',
            }));
        } else {
            setTimeZoneDraft({ kind: 'preset', value: nextValue });
        }
    }, []);

    const handleCustomTimeZoneChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setFeedback({ kind: 'idle' });
        setTimeZoneDraft({ kind: 'custom', text: event.target.value });
    }, []);

    const timeZoneSelectValue = useMemo(() => {
        if (timeZoneDraft.kind === 'unset') return TIMEZONE_UNSET_OPTION;
        if (timeZoneDraft.kind === 'preset') return timeZoneDraft.value;
        return TIMEZONE_CUSTOM_OPTION;
    }, [timeZoneDraft]);

    const handleToggleAdvanced = useCallback(() => {
        setAdvancedOpen((open) => !open);
    }, []);

    const advancedSummary = useMemo(() => {
        const parts: string[] = [];
        if (templateIds.length > 0) parts.push(`${templateIds.length} 个模板`);
        if (promptTemplatesAuto) parts.push('自动模板开');
        if (richReplies) parts.push('富文本开');
        if (resolvedTimeZone.ok && resolvedTimeZone.value !== null) parts.push(`时区 ${resolvedTimeZone.value}`);
        return parts.length === 0 ? '默认收起' : parts.join(' · ');
    }, [promptTemplatesAuto, resolvedTimeZone, richReplies, templateIds.length]);

    const draftModelDiffers = draftEffectiveModel !== detail.effectiveModel;

    return (
        <div className={stackLg}>
            {isObserver ? (
                <div className={`${banner} ${bannerWarning}`}>
                    <p className={hint}>当前为机主观察者只读视图，不可修改此聊天配置。</p>
                </div>
            ) : !writable ? (
                <div className={`${banner} ${bannerWarning}`}>
                    <p className={hint}>本聊天的设置已被机主锁定，当前仅可只读查看。</p>
                </div>
            ) : null}

            <Card variant="default" padding="md">
                <div className={stackLg}>
                    {/* Model Picker */}
                    <div className={fieldGroup}>
                        <div className={fieldLabelRow}>
                            <label htmlFor="v2-chat-model" className={fieldLabel}>
                                对话模型
                            </label>
                            {draftModelDiffers ? (
                                <Badge tone="accent">草稿：{draftEffectiveModel}</Badge>
                            ) : (
                                <Badge tone="neutral">当前：{detail.effectiveModel}</Badge>
                            )}
                        </div>
                        <select
                            id="v2-chat-model"
                            className={select}
                            value={modelSelectValue}
                            disabled={formDisabled}
                            onChange={handleModelSelectChange}
                        >
                            <option value={MODEL_UNSET_OPTION}>
                                跟随全局默认（{detail.globalDefaultModel}）
                            </option>
                            {models.map((modelId) => (
                                <option key={modelId} value={modelId}>
                                    {modelId}
                                </option>
                            ))}
                            <option value={MODEL_CUSTOM_OPTION}>自定义模型 ID…</option>
                        </select>

                        {modelDraft.kind === 'custom' ? (
                            <input
                                type="text"
                                className={input}
                                value={modelDraft.text}
                                disabled={formDisabled}
                                placeholder="输入模型 ID，如 gemini-2.5-pro"
                                aria-label="自定义模型 ID"
                                onChange={handleCustomModelChange}
                            />
                        ) : null}

                        {!resolvedModel.ok ? <p className={errorText}>{resolvedModel.error}</p> : null}
                    </div>

                    <hr className={divider} />

                    {/* Thinking Effort (recalculated in real time from draft model) */}
                    <div className={fieldGroup}>
                        <div className={fieldLabelRow}>
                            <span className={fieldLabel}>思考等级</span>
                            {draftThinking.origin !== 'server' ? (
                                <Badge tone="accent">
                                    {draftThinking.origin === 'catalog'
                                        ? '已按目录实时重算'
                                        : '草稿实时预估'}
                                </Badge>
                            ) : null}
                        </div>

                        <div className={chipGroup} role="radiogroup" aria-label="思考等级">
                            {thinkingChips.map((item) => {
                                const active = thinkingEffort === item.value;
                                return (
                                    <button
                                        key={item.value ?? 'default'}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        disabled={formDisabled || (item.disabled && !active)}
                                        className={joinClassNames(chip, active && chipActive)}
                                        onClick={() => {
                                            setFeedback({ kind: 'idle' });
                                            setThinkingEffort(item.value);
                                            host.ui.haptic.selection();
                                        }}
                                    >
                                        {item.label}
                                    </button>
                                );
                            })}
                        </div>

                        {thinkingUnsupported ? (
                            <p className={hint}>{THINKING_EFFORT_UNSUPPORTED_HINT}</p>
                        ) : (
                            <p className={hint}>{THINKING_EFFORT_TRADEOFF_HINT}</p>
                        )}
                        {thinkingIssue !== null ? <p className={errorText}>{thinkingIssue}</p> : null}
                    </div>

                    <hr className={divider} />

                    {/* Custom Prompt Addendum */}
                    <AddendumSection
                        chatId={chatId}
                        text={addendumText}
                        normalizedValue={addendumValue ?? ''}
                        length={addendumLength}
                        restoredFromDraft={addendumStart.restoredFromDraft}
                        templateIds={templateIds}
                        promptTemplatesAuto={promptTemplatesAuto}
                        isOwner={isOwner}
                        disabled={formDisabled}
                        onChange={(nextText) => {
                            setFeedback({ kind: 'idle' });
                            setAddendumText(nextText);
                        }}
                        onFocusChange={setTextFocused}
                    />

                    <hr className={divider} />

                    {/* Pause Switch */}
                    <Toggle
                        checked={paused}
                        onChange={(next) => {
                            setFeedback({ kind: 'idle' });
                            setPaused(next);
                        }}
                        disabled={formDisabled}
                        label="暂停 bot"
                        description="暂停后 bot 在本聊天不再响应新消息"
                    />
                </div>
            </Card>

            {/* Collapsible Advanced Settings */}
            <div className={collapsible}>
                <button
                    type="button"
                    className={collapsibleHeader}
                    aria-expanded={advancedOpen}
                    onClick={handleToggleAdvanced}
                >
                    <span className={collapsibleTitleGroup}>
                        <span className={collapsibleTitle}>高级设置</span>
                        <span className={collapsibleMeta}>{advancedSummary}</span>
                    </span>
                    <span className={joinClassNames(chevron, advancedOpen && chevronOpen)} aria-hidden="true">
                        ›
                    </span>
                </button>
                {advancedOpen ? (
                    <div className={collapsibleBody}>
                        <TemplatesSection
                            status={templatesStatus}
                            errorMessage={templatesError}
                            templates={templates}
                            selectedIds={templateIds}
                            auto={promptTemplatesAuto}
                            templateContentLength={templateContentLength}
                            addendumLength={addendumLength}
                            draftEffectiveModel={draftEffectiveModel}
                            savedEffectiveModel={detail.effectiveModel}
                            viewerId={viewerId}
                            disabled={formDisabled}
                            onAutoChange={(nextAuto) => {
                                setFeedback({ kind: 'idle' });
                                setPromptTemplatesAuto(nextAuto);
                            }}
                            onToggleTemplate={handleToggleTemplateId}
                            onRetry={onReloadTemplates}
                        />
                        <hr className={divider} />
                        <Toggle
                            checked={richReplies}
                            onChange={(next) => {
                                setFeedback({ kind: 'idle' });
                                setRichReplies(next);
                            }}
                            disabled={formDisabled}
                            label="富文本回复"
                            description="实验功能：长回复可能被客户端自动折叠、不便引用"
                        />
                        <hr className={divider} />
                        <div className={fieldGroup}>
                            <div className={fieldLabelRow}>
                                <label htmlFor="v2-chat-timezone" className={fieldLabel}>
                                    群级时区
                                </label>
                                <Badge tone="neutral">
                                    当前：{detail.chatTimezone ?? settings.timezone ?? '默认'}
                                </Badge>
                            </div>
                            <select
                                id="v2-chat-timezone"
                                className={select}
                                value={timeZoneSelectValue}
                                disabled={formDisabled}
                                onChange={handleTimeZoneSelectChange}
                            >
                                <option value={TIMEZONE_UNSET_OPTION}>
                                    跟随部署默认（{detail.chatTimezone ?? 'Asia/Shanghai'}）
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
                                    disabled={formDisabled}
                                    placeholder="输入 IANA 时区，如 Europe/Paris"
                                    aria-label="自定义群级 IANA 时区"
                                    onChange={handleCustomTimeZoneChange}
                                />
                            ) : null}
                            {!resolvedTimeZone.ok ? (
                                <p className={errorText}>{resolvedTimeZone.error}</p>
                            ) : null}
                            <p className={hint}>
                                仅用于本群定时任务默认时区与面板时间显示，不会写入模型静态提示词，不影响 Prompt Cache。
                            </p>
                        </div>
                    </div>
                ) : null}
            </div>

            {/* Owner-only Governance Controls */}
            {isOwner && !isObserver ? (
                <Card variant="default" padding="md">
                    <div className={stackLg}>
                        <div className={fieldGroup}>
                            <div className={fieldLabelRow}>
                                <span className={fieldLabel}>{GEMINI_PRIORITY_LABEL}</span>
                                <Badge tone={draftEffectivePriority ? 'accent' : 'neutral'}>
                                    生效：{draftEffectivePriority ? '开' : '关'}
                                </Badge>
                            </div>
                            <div className={chipGroup} role="radiogroup" aria-label={GEMINI_PRIORITY_LABEL}>
                                {priorityOptions.map((option) => {
                                    const active = geminiPriority === option.value;
                                    return (
                                        <button
                                            key={String(option.value)}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            disabled={formDisabled || option.disabled}
                                            className={joinClassNames(chip, active && chipActive)}
                                            onClick={() => {
                                                setFeedback({ kind: 'idle' });
                                                setGeminiPriority(option.value);
                                                host.ui.haptic.selection();
                                            }}
                                        >
                                            {option.label}
                                        </button>
                                    );
                                })}
                            </div>
                            <p className={hint}>{GEMINI_PRIORITY_HELP}</p>
                            <p className={hint}>{GEMINI_PRIORITY_APPLIES_HINT}</p>
                            {!detail.geminiPriorityCanEnable ? (
                                <p className={hint}>{GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE}</p>
                            ) : null}
                        </div>

                        <hr className={divider} />

                        <Toggle
                            checked={settingsLocked}
                            onChange={handleLockChange}
                            disabled={saving}
                            label="锁定本聊天设置"
                            description="锁定后仅机主可修改本聊天的设置与小本本"
                        />
                    </div>
                </Card>
            ) : null}

            {/* Feedback & Sticky Save Bar */}
            {feedback.kind === 'error' ? (
                <div className={`${banner} ${bannerDanger}`} role="alert">
                    <div className={stack}>
                        <p className={errorText}>{feedback.message}</p>
                        {feedback.suggestRefresh ? (
                            <div>
                                <Button variant="secondary" size="sm" onClick={onReloadAll}>
                                    刷新最新配置
                                </Button>
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {feedback.kind === 'saved' && !dirty ? (
                <div className={`${banner} ${bannerSuccess}`}>
                    <p className={hint}>已保存，立即对本聊天后续回复生效。</p>
                </div>
            ) : null}

            {writable && dirty ? (
                <div className={saveBar}>
                    <span className={hint}>
                        {valid ? '有未保存修改，保存后立即生效' : '请先修正标红字段后再保存'}
                    </span>
                    <div className={buttonRow}>
                        <Button variant="ghost" size="sm" disabled={saving} onClick={handleResetDraft}>
                            还原
                        </Button>
                        <Button
                            variant="primary"
                            size="sm"
                            loading={saving}
                            disabled={!valid}
                            onClick={handleSave}
                        >
                            保存设置
                        </Button>
                    </div>
                </div>
            ) : writable ? (
                <div className={`${banner} ${bannerInfo}`}>
                    <p className={hint}>所有修改已与服务端同步。</p>
                </div>
            ) : null}
        </div>
    );
};
