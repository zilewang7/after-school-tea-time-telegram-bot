import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { describeWriteError, type PanelApiError } from '../../api';
import {
    CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS,
    PROMPT_ADDENDUM_MAX_CODE_POINTS,
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    countCodePoints,
    estimateAddendumTokens,
    promptAddendumValueOf,
    thinkingEffortLabel,
    type ChatDetailResponse,
    type ChatPromptTemplateSummary,
    type ModelCatalogEntryView,
    type ThinkingEffort,
    type ToolGroupEntry,
    type ToolOverrides,
    type ToolStatsRow,
} from '../../contracts';
import { useHost } from '../../host';
import { toggleToolGroupOverride, usePatchChatSettingsMutation } from '../../query';
import { joinClassNames } from '../../shared';
import { Button } from '../../ui';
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
    bannerSuccess,
    bannerWarning,
    chevron,
    chevronOpen,
    collapsible,
    collapsibleBody,
    collapsibleHeader,
    collapsibleMeta,
    collapsibleTitle,
    collapsibleTitleGroup,
    errorText,
    hint,
    pipelineCenterCol,
    pipelineConnector,
    pipelineFlowArrow,
    pipelineFlowBar,
    pipelineFlowItem,
    pipelineFlowNum,
    pipelineFlowSum,
    pipelineFlowText,
    pipelineFlowTitle,
    pipelineLeftCol,
    pipelineMainGrid,
    pipelinePresetBtn,
    pipelinePresetsBar,
    pipelinePresetsLabel,
    pipelineReadOnlyBanner,
    pipelineRightCol,
    pipelineStageCard,
    pipelineStageHeader,
    pipelineStageMeta,
    pipelineStageNumber,
    pipelineStageTitle,
    pipelineTemplateAddLink,
    pipelineTemplatePill,
    pipelineTemplatePills,
    stack,
    stackLg,
} from './chat-config.module.css';
import {
    buildPipelinePresets,
    buildToolUsage7dMap,
    computePipelineDiffSummary,
    resolveToolTilePresentation,
    type PipelinePreset,
} from './pipeline-diff';
import { PipelineDiffAside, PipelineDiffMobileBar } from './pipeline-diff-bar';
import { PipelineModelStage } from './pipeline-model-stage';
import {
    PipelineOutputStage,
    PipelineTriggerStage,
    resolveTimeZoneDraft,
    timeZoneDraftOf,
    type TimeZoneDraft,
} from './pipeline-output-stage';
import { PipelineToolsStage } from './pipeline-tools-stage';
import { TemplatesSection } from './templates-section';
import {
    resolveDraftThinkingEffortView,
    thinkingEffortChipsOf,
    thinkingEffortIssueOf,
    thinkingEffortUnsupportedOf,
} from './thinking-effort-resolver';

const DRAFT_DEBOUNCE_MS = 500;

const shortEffortLabel = (effort: ThinkingEffort | null): string => {
    if (effort === null) return THINKING_EFFORT_DEFAULT_LABEL;
    if (effort === THINKING_EFFORT_OFF) return THINKING_EFFORT_OFF_LABEL;
    return thinkingEffortLabel(effort);
};

export interface ChatSettingsFormProps {
    readonly chatId: number;
    readonly detail: ChatDetailResponse;
    readonly models: readonly string[];
    readonly templatesStatus: 'loading' | 'error' | 'success';
    readonly templatesError: string | null;
    readonly templates: readonly ChatPromptTemplateSummary[];
    readonly catalogModels: readonly ModelCatalogEntryView[] | undefined;
    readonly toolStats7d: readonly ToolStatsRow[] | undefined;
    readonly viewerId: number;
    readonly isOwner: boolean;
    readonly onReloadAll: () => void;
    readonly onReloadTemplates: () => void;
}

/**
 * Capability Pipeline workbench for per-chat settings.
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
    toolStats7d,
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
    const [toolOverrides, setToolOverrides] = useState<ToolOverrides | null>(() =>
        settings.toolOverrides === null ? null : { ...settings.toolOverrides }
    );
    const [geminiPriority, setGeminiPriority] = useState<boolean | null>(settings.geminiPriority);
    const [thinkingEffort, setThinkingEffort] = useState<ThinkingEffort | null>(settings.thinkingEffort);
    const [richReplies, setRichReplies] = useState(settings.richReplies);
    const [notepadReadOnly, setNotepadReadOnly] = useState(settings.notepadReadOnly);
    const [timeZoneDraft, setTimeZoneDraft] = useState<TimeZoneDraft>(() =>
        timeZoneDraftOf(settings.timezone)
    );
    const [templateIds, setTemplateIds] = useState<readonly number[]>(() => settings.promptTemplateIds ?? []);
    const [promptTemplatesAuto, setPromptTemplatesAuto] = useState(settings.promptTemplatesAuto);
    const [templatesOpen, setTemplatesOpen] = useState(
        () => (settings.promptTemplateIds?.length ?? 0) > 0 || settings.promptTemplatesAuto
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
        host.ui.toast({ message: '能力管线配置已应用，立即对后续回复生效', tone: 'success' });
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
    const defaultTimezone = detail.chatTimezone ?? settings.timezone ?? 'Asia/Shanghai';
    const effectiveTimezoneLabel =
        resolvedTimeZone.ok && resolvedTimeZone.value !== null ? resolvedTimeZone.value : defaultTimezone;

    const changes = useMemo(
        () =>
            changedSettingsOf(settings, {
                model: resolvedModel,
                addendumValue,
                templateIds: templateIdsValue,
                templatesAuto: promptTemplatesAuto,
                paused,
                settingsLocked,
                toolOverrides,
                geminiPriority,
                thinkingEffort,
                richReplies,
                notepadReadOnly,
                timezone: resolvedTimeZone.ok ? resolvedTimeZone.value : (settings.timezone ?? null),
            }),
        [
            addendumValue,
            geminiPriority,
            notepadReadOnly,
            paused,
            promptTemplatesAuto,
            resolvedModel,
            resolvedTimeZone,
            richReplies,
            settings,
            settingsLocked,
            templateIdsValue,
            thinkingEffort,
            toolOverrides,
        ]
    );

    const diffSummary = useMemo(
        () =>
            computePipelineDiffSummary({
                saved: settings,
                patch: changes,
                globalDefaultModel: detail.globalDefaultModel,
                tools: detail.tools,
                defaultTimezone,
            }),
        [changes, defaultTimezone, detail.globalDefaultModel, detail.tools, settings]
    );

    const dirty = !resolvedModel.ok || !resolvedTimeZone.ok || diffSummary.total > 0;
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

    const presets = useMemo(
        () =>
            buildPipelinePresets({
                models,
                globalDefaultModel: detail.globalDefaultModel,
                savedEffectiveModel: detail.effectiveModel,
                serverThinkingView: detail.thinkingEffortView,
                catalogModels,
            }),
        [catalogModels, detail.effectiveModel, detail.globalDefaultModel, detail.thinkingEffortView, models]
    );

    const usage7dByKey = useMemo(
        () => buildToolUsage7dMap(detail.tools, toolStats7d),
        [detail.tools, toolStats7d]
    );

    const enabledToolsCount = useMemo(() => {
        let count = 0;
        for (const entry of detail.tools) {
            if (resolveToolTilePresentation(entry, toolOverrides, isOwner).effectiveEnabled) {
                count += 1;
            }
        }
        return count;
    }, [detail.tools, isOwner, toolOverrides]);

    const selectedTemplateNames = useMemo(() => {
        const selected = new Set(templateIds);
        return templates.filter((item) => selected.has(item.id)).map((item) => item.name);
    }, [templateIds, templates]);

    const handleApplyPreset = useCallback(
        (preset: PipelinePreset) => {
            if (formDisabled) return;
            host.ui.haptic.selection();
            setFeedback({ kind: 'idle' });
            setModelDraft(modelDraftOf(preset.model, models));
            setThinkingEffort(preset.thinkingEffort);
        },
        [formDisabled, host.ui.haptic, models]
    );

    const handleModelDraftChange = useCallback(
        (next: ModelDraft) => {
            host.ui.haptic.selection();
            setFeedback({ kind: 'idle' });
            setModelDraft(next);
        },
        [host.ui.haptic]
    );

    const handleThinkingEffortChange = useCallback(
        (next: ThinkingEffort | null) => {
            host.ui.haptic.selection();
            setFeedback({ kind: 'idle' });
            setThinkingEffort(next);
        },
        [host.ui.haptic]
    );

    const handleGeminiPriorityChange = useCallback(
        (next: boolean | null) => {
            host.ui.haptic.selection();
            setFeedback({ kind: 'idle' });
            setGeminiPriority(next);
        },
        [host.ui.haptic]
    );

    const handleToggleTemplateId = useCallback((templateId: number) => {
        setFeedback({ kind: 'idle' });
        setTemplateIds((current) =>
            current.includes(templateId)
                ? current.filter((id) => id !== templateId)
                : [...current, templateId]
        );
    }, []);

    const handleToggleTool = useCallback(
        (group: ToolGroupEntry, nextEnabled: boolean) => {
            host.ui.haptic.selection();
            setFeedback({ kind: 'idle' });
            setToolOverrides((current) => toggleToolGroupOverride(current, group, nextEnabled));
        },
        [host.ui.haptic]
    );

    const handleResetAllToolsToEnv = useCallback(() => {
        host.ui.haptic.selection();
        setFeedback({ kind: 'idle' });
        const preserved: ToolOverrides = {};
        for (const entry of detail.tools) {
            const savedValue = settings.toolOverrides?.[entry.key];
            if (savedValue === undefined) continue;
            if (entry.blocked || (entry.key === 'sms' && !isOwner)) {
                preserved[entry.key] = savedValue;
            }
        }
        setToolOverrides(Object.keys(preserved).length === 0 ? null : preserved);
    }, [detail.tools, host.ui.haptic, isOwner, settings.toolOverrides]);

    const handleLockChange = useCallback(
        (nextLocked: boolean) => {
            if (nextLocked === settings.settingsLocked) {
                setSettingsLocked(nextLocked);
                return;
            }
            void host.ui
                .confirm({
                    title: nextLocked ? '锁定本群设置' : '解除设置锁定',
                    message: nextLocked
                        ? '锁定后，只有机主可以修改本聊天的设置与小本本（成员写操作返回 403 locked）。确定锁定？'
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
        setToolOverrides(settings.toolOverrides === null ? null : { ...settings.toolOverrides });
        setGeminiPriority(settings.geminiPriority);
        setThinkingEffort(settings.thinkingEffort);
        setRichReplies(settings.richReplies);
        setNotepadReadOnly(settings.notepadReadOnly);
        setTimeZoneDraft(timeZoneDraftOf(settings.timezone));
        setTemplateIds(settings.promptTemplateIds ?? []);
        setPromptTemplatesAuto(settings.promptTemplatesAuto);
        setFeedback({ kind: 'idle' });
    }, [chatId, host.storage, models, settings]);

    const scrollToStage = useCallback((stageId: string) => {
        if (typeof document === 'undefined') return;
        const target = document.getElementById(stageId);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, []);

    const stageFlowItems = useMemo(
        () => [
            {
                id: 'pipeline-stage-1',
                n: '1',
                title: '触发',
                summary: paused ? '已暂停回复' : '@ · 回复 · /jb · 定时',
            },
            {
                id: 'pipeline-stage-2',
                n: '2',
                title: '模型与思考',
                summary: `${draftEffectiveModel} · ${shortEffortLabel(thinkingEffort)}`,
            },
            {
                id: 'pipeline-stage-3',
                n: '3',
                title: '提示词',
                summary: `附加 ${addendumLength}字 · 模板 ${templateIds.length}`,
            },
            {
                id: 'pipeline-stage-4',
                n: '4',
                title: '工具',
                summary: `${enabledToolsCount}/${detail.tools.length} · 4 域`,
            },
            {
                id: 'pipeline-stage-5',
                n: '5',
                title: '输出与记忆',
                summary: `${richReplies ? '富文本' : '纯文本'} · ${effectiveTimezoneLabel}`,
            },
        ],
        [
            addendumLength,
            detail.tools.length,
            draftEffectiveModel,
            effectiveTimezoneLabel,
            enabledToolsCount,
            paused,
            richReplies,
            templateIds.length,
            thinkingEffort,
        ]
    );

    const estimatedPromptTokens = estimateAddendumTokens(composedAddendumLength);

    return (
        <div className={stackLg}>
            {/* Presets strip */}
            <div className={pipelinePresetsBar} role="group" aria-label="快捷能力预设">
                <span className={pipelinePresetsLabel}>预设</span>
                {presets.map((preset) => (
                    <button
                        key={preset.id}
                        type="button"
                        className={pipelinePresetBtn}
                        disabled={formDisabled}
                        title={preset.description}
                        onClick={() => handleApplyPreset(preset)}
                    >
                        {preset.label}
                    </button>
                ))}
            </div>

            {/* Read-only guard banner (distinct from notepadReadOnly) */}
            {isObserver ? (
                <div className={pipelineReadOnlyBanner} role="status">
                    你没有加入这个群 · 观察者只能查看当前配置，无法提交写操作
                </div>
            ) : !writable ? (
                <div className={pipelineReadOnlyBanner} role="status">
                    机主已锁定本群设置 · 你只能查看，写操作会返回 403 locked
                </div>
            ) : null}

            {/* Feedback banners */}
            {feedback.kind === 'error' ? (
                <div className={`${banner} ${bannerDanger}`} role="alert">
                    <div className={stack}>
                        <p className={errorText}>{feedback.message}</p>
                        {feedback.suggestRefresh ? (
                            <div>
                                <Button variant="secondary" size="sm" onClick={onReloadAll}>
                                    拉取最新配置
                                </Button>
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {feedback.kind === 'saved' && !dirty ? (
                <div className={`${banner} ${bannerSuccess}`} role="status">
                    <p className={hint}>已应用 · 线上配置已更新，立即对本群后续回复生效。</p>
                </div>
            ) : null}

            {!valid && dirty ? (
                <div className={`${banner} ${bannerWarning}`} role="status">
                    <p className={hint}>当前草稿存在校验错误（自定义模型、时区或提示词字数超限），请修正后再应用。</p>
                </div>
            ) : null}

            {/* Desktop 5-stage horizontal pipeline summary strip */}
            <nav className={pipelineFlowBar} aria-label="能力管线阶段导航">
                {stageFlowItems.map((stage, index) => (
                    <button
                        key={stage.id}
                        type="button"
                        className={pipelineFlowItem}
                        onClick={() => scrollToStage(stage.id)}
                    >
                        <span className={pipelineFlowNum} aria-hidden="true">
                            {stage.n}
                        </span>
                        <span className={pipelineFlowText}>
                            <span className={pipelineFlowTitle}>{stage.title}</span>
                            <span className={pipelineFlowSum}>{stage.summary}</span>
                        </span>
                        {index < stageFlowItems.length - 1 ? (
                            <span className={pipelineFlowArrow} aria-hidden="true">
                                ›
                            </span>
                        ) : null}
                    </button>
                ))}
            </nav>

            {/* Responsive 3-column desktop workbench / connected vertical mobile pipeline */}
            <div className={pipelineMainGrid}>
                <div className={pipelineLeftCol}>
                    <PipelineTriggerStage
                        chatId={chatId}
                        paused={paused}
                        disabled={formDisabled}
                        onPausedChange={(next) => {
                            setFeedback({ kind: 'idle' });
                            setPaused(next);
                        }}
                    />

                    <div className={pipelineConnector} aria-hidden="true" />

                    <PipelineModelStage
                        models={models}
                        globalDefaultModel={detail.globalDefaultModel}
                        savedEffectiveModel={detail.effectiveModel}
                        draftEffectiveModel={draftEffectiveModel}
                        modelDraft={modelDraft}
                        resolvedModel={resolvedModel}
                        thinkingEffort={thinkingEffort}
                        draftThinking={draftThinking}
                        thinkingChips={thinkingChips}
                        thinkingUnsupported={thinkingUnsupported}
                        thinkingIssue={thinkingIssue}
                        geminiPriority={geminiPriority}
                        savedGeminiPriority={settings.geminiPriority}
                        globalGeminiPriority={detail.globalGeminiPriority}
                        geminiPriorityCanEnable={detail.geminiPriorityCanEnable}
                        isOwner={isOwner}
                        isObserver={isObserver}
                        disabled={formDisabled}
                        onModelDraftChange={handleModelDraftChange}
                        onThinkingEffortChange={handleThinkingEffortChange}
                        onGeminiPriorityChange={handleGeminiPriorityChange}
                    />

                    <div className={pipelineConnector} aria-hidden="true" />

                    {/* Stage 3: Prompt & Templates */}
                    <section id="pipeline-stage-3" className={pipelineStageCard} aria-label="阶段 3：提示词">
                        <div className={pipelineStageHeader}>
                            <span className={pipelineStageNumber} aria-hidden="true">
                                3
                            </span>
                            <h2 className={pipelineStageTitle}>提示词</h2>
                            <span className={pipelineStageMeta}>≈ {estimatedPromptTokens} tok</span>
                        </div>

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

                        <div className={pipelineTemplatePills}>
                            {selectedTemplateNames.map((name) => (
                                <span key={name} className={pipelineTemplatePill}>
                                    {name}
                                </span>
                            ))}
                            {promptTemplatesAuto ? (
                                <span className={pipelineTemplatePill}>按模型自动匹配</span>
                            ) : null}
                            <Link to="/templates" className={pipelineTemplateAddLink}>
                                + 模板 {templateIds.length}/{templates.length}
                            </Link>
                        </div>

                        <div className={collapsible}>
                            <button
                                type="button"
                                className={collapsibleHeader}
                                aria-expanded={templatesOpen}
                                onClick={() => setTemplatesOpen((open) => !open)}
                            >
                                <span className={collapsibleTitleGroup}>
                                    <span className={collapsibleTitle}>模板勾选与自动加载</span>
                                    <span className={collapsibleMeta}>
                                        手动 {templateIds.length} · 自动{promptTemplatesAuto ? '开' : '关'}
                                    </span>
                                </span>
                                <span
                                    className={joinClassNames(chevron, templatesOpen && chevronOpen)}
                                    aria-hidden="true"
                                >
                                    ›
                                </span>
                            </button>
                            {templatesOpen ? (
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
                                </div>
                            ) : null}
                        </div>

                        <p className={hint}>
                            运行时块只拼在系统提示词之后，静态前缀字节不变（不打穿 Prompt Cache）。
                        </p>
                    </section>
                </div>

                <div className={pipelineConnector} aria-hidden="true" />

                {/* Center Column on Desktop / Stage 4 on Mobile */}
                <div className={pipelineCenterCol}>
                    <PipelineToolsStage
                        chatId={chatId}
                        tools={detail.tools}
                        draftOverrides={toolOverrides}
                        usage7dByKey={usage7dByKey}
                        hasUsage7d={toolStats7d !== undefined}
                        writable={writable}
                        isOwner={isOwner}
                        disabled={formDisabled}
                        onToggleTool={handleToggleTool}
                        onResetAllToEnv={handleResetAllToolsToEnv}
                    />

                    <div className={pipelineConnector} aria-hidden="true" />

                    <PipelineOutputStage
                        richReplies={richReplies}
                        notepadReadOnly={notepadReadOnly}
                        settingsLocked={settingsLocked}
                        timeZoneDraft={timeZoneDraft}
                        resolvedTimeZone={resolvedTimeZone}
                        effectiveTimezoneLabel={effectiveTimezoneLabel}
                        isOwner={isOwner}
                        isObserver={isObserver}
                        disabled={formDisabled}
                        saving={saving}
                        onRichRepliesChange={(next) => {
                            setFeedback({ kind: 'idle' });
                            setRichReplies(next);
                        }}
                        onNotepadReadOnlyChange={(next) => {
                            setFeedback({ kind: 'idle' });
                            setNotepadReadOnly(next);
                        }}
                        onSettingsLockedChange={handleLockChange}
                        onTimeZoneDraftChange={(next) => {
                            setFeedback({ kind: 'idle' });
                            setTimeZoneDraft(next);
                        }}
                    />
                </div>

                {/* Right Column Sticky Diff & Recent Audit on Desktop */}
                <div className={pipelineRightCol}>
                    <PipelineDiffAside
                        chatId={chatId}
                        diff={diffSummary}
                        recentAudit={detail.recentAudit}
                        writable={writable}
                        valid={valid}
                        saving={saving}
                        justSaved={feedback.kind === 'saved'}
                        onRevert={handleResetDraft}
                        onApply={handleSave}
                    />
                </div>
            </div>

            {/* Mobile Floating Sticky Diff Bar */}
            <PipelineDiffMobileBar
                diff={diffSummary}
                writable={writable}
                valid={valid}
                saving={saving}
                justSaved={feedback.kind === 'saved'}
                onRevert={handleResetDraft}
                onApply={handleSave}
            />
        </div>
    );
};
