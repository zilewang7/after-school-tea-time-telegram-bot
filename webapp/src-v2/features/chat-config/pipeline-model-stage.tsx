import { useCallback, useMemo, type ChangeEvent } from 'react';
import {
    GEMINI_PRIORITY_APPLIES_HINT,
    GEMINI_PRIORITY_HELP,
    GEMINI_PRIORITY_LABEL,
    GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE,
    IMAGE_MODEL_NOT_CHAT_MESSAGE,
    effectiveGeminiPriorityOf,
    type ThinkingEffort,
} from '../../contracts';
import { joinClassNames } from '../../shared';
import { Badge } from '../../ui';
import type { ModelDraft, ResolvedModel } from './chat-config-utils';
import {
    THINKING_EFFORT_TRADEOFF_HINT,
    THINKING_EFFORT_UNSUPPORTED_HINT,
    type DraftThinkingEffortResolution,
    type ThinkingEffortChip,
} from './thinking-effort-resolver';
import {
    badgesRow,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    input,
    pipelineEffortBar,
    pipelineEffortBtn,
    pipelineEffortBtnActive,
    pipelineModelBtn,
    pipelineModelBtnActive,
    pipelineModelGrid,
    pipelinePriorityRow,
    pipelinePriorityRowDim,
    pipelineStageCard,
    pipelineStageHeader,
    pipelineStageMeta,
    pipelineStageNumber,
    pipelineStageTitle,
    scopeBadgeOwner,
} from './chat-config.module.css';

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
    { value: null, label: `跟随全局（${globalOn ? '开' : '关'}）`, disabled: false },
    { value: true, label: '开', disabled: !canEnable && savedChoice !== true },
    { value: false, label: '关', disabled: false },
];

export interface PipelineModelStageProps {
    readonly models: readonly string[];
    readonly globalDefaultModel: string;
    readonly savedEffectiveModel: string;
    readonly draftEffectiveModel: string;
    readonly modelDraft: ModelDraft;
    readonly resolvedModel: ResolvedModel;
    readonly thinkingEffort: ThinkingEffort | null;
    readonly draftThinking: DraftThinkingEffortResolution;
    readonly thinkingChips: readonly ThinkingEffortChip[];
    readonly thinkingUnsupported: boolean;
    readonly thinkingIssue: string | null;
    readonly geminiPriority: boolean | null;
    readonly savedGeminiPriority: boolean | null;
    readonly globalGeminiPriority: boolean;
    readonly geminiPriorityCanEnable: boolean;
    readonly isOwner: boolean;
    readonly isObserver: boolean;
    readonly disabled: boolean;
    readonly onModelDraftChange: (next: ModelDraft) => void;
    readonly onThinkingEffortChange: (next: ThinkingEffort | null) => void;
    readonly onGeminiPriorityChange: (next: boolean | null) => void;
}

/**
 * Capability Pipeline Stage 2: Model selection grid + dynamic `reasoning.efforts`
 * segmented control (derived from model catalog / server view; no backup model field)
 * + Owner-only Priority PayGo control.
 */
export const PipelineModelStage = ({
    models,
    globalDefaultModel,
    savedEffectiveModel,
    draftEffectiveModel,
    modelDraft,
    resolvedModel,
    thinkingEffort,
    draftThinking,
    thinkingChips,
    thinkingUnsupported,
    thinkingIssue,
    geminiPriority,
    savedGeminiPriority,
    globalGeminiPriority,
    geminiPriorityCanEnable,
    isOwner,
    isObserver,
    disabled,
    onModelDraftChange,
    onThinkingEffortChange,
    onGeminiPriorityChange,
}: PipelineModelStageProps) => {
    const priorityOptions = useMemo(
        () => buildPriorityOptions(globalGeminiPriority, geminiPriorityCanEnable, savedGeminiPriority),
        [geminiPriorityCanEnable, globalGeminiPriority, savedGeminiPriority]
    );

    const draftEffectivePriority = useMemo(
        () => effectiveGeminiPriorityOf(geminiPriority, globalGeminiPriority, geminiPriorityCanEnable),
        [geminiPriority, geminiPriorityCanEnable, globalGeminiPriority]
    );

    const isGeminiModel = useMemo(
        () => draftEffectiveModel.toLowerCase().includes('gemini'),
        [draftEffectiveModel]
    );

    const handleCustomInputChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onModelDraftChange({ kind: 'custom', text: event.target.value });
        },
        [onModelDraftChange]
    );

    const handleToggleCustom = useCallback(() => {
        if (modelDraft.kind === 'custom') {
            onModelDraftChange({ kind: 'unset' });
        } else {
            onModelDraftChange({
                kind: 'custom',
                text: modelDraft.kind === 'menu' ? modelDraft.id : '',
            });
        }
    }, [modelDraft, onModelDraftChange]);

    const draftModelDiffers = draftEffectiveModel !== savedEffectiveModel;
    const ownerWritable = isOwner && !isObserver && !disabled;

    return (
        <section id="pipeline-stage-2" className={pipelineStageCard} aria-label="阶段 2：模型与思考">
            <div className={pipelineStageHeader}>
                <span className={pipelineStageNumber} aria-hidden="true">
                    2
                </span>
                <h2 className={pipelineStageTitle}>模型与思考</h2>
                <span className={pipelineStageMeta}>全局默认 {globalDefaultModel}</span>
            </div>

            <div className={fieldGroup}>
                <div className={fieldLabelRow}>
                    <span className={fieldLabel}>对话模型</span>
                    <div className={badgesRow}>
                        {draftModelDiffers ? (
                            <Badge tone="accent">草稿：{draftEffectiveModel}</Badge>
                        ) : (
                            <Badge tone="neutral">当前：{savedEffectiveModel}</Badge>
                        )}
                    </div>
                </div>

                <div className={pipelineModelGrid} role="radiogroup" aria-label="对话模型">
                    <button
                        type="button"
                        role="radio"
                        aria-checked={modelDraft.kind === 'unset'}
                        disabled={disabled}
                        className={joinClassNames(
                            pipelineModelBtn,
                            modelDraft.kind === 'unset' && pipelineModelBtnActive
                        )}
                        onClick={() => onModelDraftChange({ kind: 'unset' })}
                    >
                        跟随全局（{globalDefaultModel}）
                    </button>

                    {models.map((modelId) => {
                        const active = modelDraft.kind === 'menu' && modelDraft.id === modelId;
                        return (
                            <button
                                key={modelId}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={disabled}
                                className={joinClassNames(pipelineModelBtn, active && pipelineModelBtnActive)}
                                onClick={() => onModelDraftChange({ kind: 'menu', id: modelId })}
                            >
                                {modelId}
                            </button>
                        );
                    })}

                    <button
                        type="button"
                        role="radio"
                        aria-checked={modelDraft.kind === 'custom'}
                        disabled={disabled}
                        className={joinClassNames(
                            pipelineModelBtn,
                            modelDraft.kind === 'custom' && pipelineModelBtnActive
                        )}
                        onClick={handleToggleCustom}
                    >
                        自定义模型 ID…
                    </button>
                </div>

                {modelDraft.kind === 'custom' ? (
                    <input
                        type="text"
                        className={input}
                        value={modelDraft.text}
                        disabled={disabled}
                        placeholder="输入模型 ID，如 gemini-2.5-pro"
                        aria-label="自定义模型 ID"
                        onChange={handleCustomInputChange}
                    />
                ) : null}

                {!resolvedModel.ok ? <p className={errorText}>{resolvedModel.error}</p> : null}
                <p className={hint}>{IMAGE_MODEL_NOT_CHAT_MESSAGE}</p>
            </div>

            <div className={fieldGroup}>
                <div className={fieldLabelRow}>
                    <span className={fieldLabel}>思考等级 · 当前模型可选</span>
                    {draftThinking.origin !== 'server' ? (
                        <Badge tone="accent">
                            {draftThinking.origin === 'catalog' ? '已按目录实时重算' : '草稿实时预估'}
                        </Badge>
                    ) : null}
                </div>

                <div className={pipelineEffortBar} role="radiogroup" aria-label="思考等级">
                    {thinkingChips.map((item) => {
                        const active = thinkingEffort === item.value;
                        return (
                            <button
                                key={item.value ?? 'default'}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={disabled || (item.disabled && !active)}
                                className={joinClassNames(
                                    pipelineEffortBtn,
                                    active && pipelineEffortBtnActive
                                )}
                                onClick={() => onThinkingEffortChange(item.value)}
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

            <div
                className={joinClassNames(
                    pipelinePriorityRow,
                    !isOwner && pipelinePriorityRowDim
                )}
            >
                <div className={fieldGroup}>
                    <div className={fieldLabelRow}>
                        <span className={fieldLabel}>{GEMINI_PRIORITY_LABEL}</span>
                        <div className={badgesRow}>
                            <span className={scopeBadgeOwner}>仅机主</span>
                            <Badge tone={draftEffectivePriority ? 'accent' : 'neutral'}>
                                生效：{draftEffectivePriority ? '开' : '关'}
                            </Badge>
                        </div>
                    </div>

                    {isOwner && !isObserver ? (
                        <>
                            <div
                                className={pipelineEffortBar}
                                role="radiogroup"
                                aria-label={GEMINI_PRIORITY_LABEL}
                            >
                                {priorityOptions.map((option) => {
                                    const active = geminiPriority === option.value;
                                    return (
                                        <button
                                            key={String(option.value)}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            disabled={!ownerWritable || option.disabled}
                                            className={joinClassNames(
                                                pipelineEffortBtn,
                                                active && pipelineEffortBtnActive
                                            )}
                                            onClick={() => onGeminiPriorityChange(option.value)}
                                        >
                                            {option.label}
                                        </button>
                                    );
                                })}
                            </div>
                            <p className={hint}>{GEMINI_PRIORITY_HELP}</p>
                            <p className={hint}>
                                {isGeminiModel
                                    ? GEMINI_PRIORITY_APPLIES_HINT
                                    : '当前所选模型不是 Gemini，开启也不会生效。'}
                            </p>
                            {!geminiPriorityCanEnable ? (
                                <p className={hint}>{GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE}</p>
                            ) : null}
                        </>
                    ) : (
                        <p className={hint}>
                            {isGeminiModel
                                ? `跟随全局：${globalGeminiPriority ? '开' : '关'} · ${GEMINI_PRIORITY_APPLIES_HINT}`
                                : '当前模型不是 Gemini，开启也不生效。'}
                        </p>
                    )}
                </div>
            </div>
        </section>
    );
};
