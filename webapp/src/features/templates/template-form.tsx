import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { describeWriteError, isPanelApiError } from '../../api';
import { countCodePoints, type PromptTemplateDetail, type PromptTemplateVisibility } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Button, Card, Toggle } from '../../ui';
import {
    PROMPT_TEMPLATE_CONTENT_MAX,
    PROMPT_TEMPLATE_NAME_MAX,
    PROMPT_TEMPLATE_SORT_ORDER_MAX,
    matchingModelsOf,
    promptTemplateCreateRequestOf,
    promptTemplateDraftChangedOf,
    promptTemplateDraftOf,
    promptTemplatePatchOf,
    validatePromptTemplateDraft,
    type PromptTemplateDraft,
} from './template-rules';
import {
    badgeRow,
    buttonRow,
    chip,
    chipActive,
    chipRow,
    counterOver,
    errorBanner,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    input,
    matchBox,
    sectionTitle,
    stack,
    textarea,
} from './templates.module.css';

interface VisibilityOption {
    readonly value: PromptTemplateVisibility;
    readonly label: string;
}

const VISIBILITY_OPTIONS: readonly VisibilityOption[] = [
    { value: 'global', label: '全局可见' },
    { value: 'group', label: '同群可见' },
    { value: 'private', label: '完全隐藏' },
];

interface TemplateFormProps {
    readonly template: PromptTemplateDetail | null;
    readonly availableModels: readonly string[];
    readonly onSaved: (saved: PromptTemplateDetail) => void;
    readonly onCancel: () => void;
}

/** Create / edit form for one prompt template with swipe & closing guards and live model matching. */
export const TemplateForm = ({ template, availableModels, onSaved, onCancel }: TemplateFormProps) => {
    const host = useHost();
    const api = usePanelApi();
    const [draft, setDraft] = useState<PromptTemplateDraft>(() => promptTemplateDraftOf(template));
    const [submitted, setSubmitted] = useState(false);

    const validation = useMemo(() => validatePromptTemplateDraft(draft), [draft]);
    const dirty = useMemo(() => promptTemplateDraftChangedOf(template, draft), [template, draft]);
    const matchedModels = useMemo(
        () => matchingModelsOf(validation.modelPatterns, availableModels),
        [validation.modelPatterns, availableModels]
    );

    // Hold vertical swipe lock while editor is open and closing confirmation while dirty
    useEffect(() => host.lifecycle.holdVerticalSwipeLock(), [host]);
    useEffect(() => (dirty ? host.lifecycle.holdClosingConfirmation() : undefined), [dirty, host]);

    const saveMutation = useMutation({
        mutationFn: async (): Promise<PromptTemplateDetail> => {
            if (template === null) {
                const res = await api.createPromptTemplate(promptTemplateCreateRequestOf(draft, validation));
                return res.template;
            }
            const patch = promptTemplatePatchOf(template, draft, validation);
            const res = await api.patchPromptTemplate(template.id, patch);
            return res.template;
        },
        onSuccess: (saved) => {
            host.ui.haptic.notify('success');
            onSaved(saved);
        },
        onError: () => {
            host.ui.haptic.notify('error');
        },
    });

    const handleNameChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setDraft((prev) => ({ ...prev, name: event.target.value }));
    }, []);

    const handleContentChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setDraft((prev) => ({ ...prev, content: event.target.value }));
    }, []);

    const handlePatternsChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setDraft((prev) => ({ ...prev, patternsText: event.target.value }));
    }, []);

    const handleSortOrderChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setDraft((prev) => ({ ...prev, sortOrderText: event.target.value }));
    }, []);

    const handleEnabledChange = useCallback((enabled: boolean) => {
        setDraft((prev) => ({ ...prev, enabled }));
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            setSubmitted(true);
            if (!validation.valid || !dirty || saveMutation.isPending) return;
            saveMutation.mutate();
        },
        [dirty, saveMutation, validation.valid]
    );

    const nameLength = useMemo(() => countCodePoints(draft.name), [draft.name]);
    const contentLength = useMemo(() => countCodePoints(draft.content), [draft.content]);

    const saveError = useMemo(() => {
        if (!saveMutation.isError) return null;
        return isPanelApiError(saveMutation.error) ? describeWriteError(saveMutation.error).message : '保存失败';
    }, [saveMutation.error, saveMutation.isError]);

    const showNameError = (submitted || draft.name !== '') && validation.nameError !== null;
    const showContentError = (submitted || draft.content !== '') && validation.contentError !== null;

    return (
        <Card>
            <form className={stack} onSubmit={handleSubmit}>
                <h3 className={sectionTitle}>{template === null ? '新建模板' : `编辑：${template.name}`}</h3>

                <div className={fieldGroup}>
                    <div className={fieldLabelRow}>
                        <label htmlFor="kob-template-name" className={fieldLabel}>
                            模板名称
                        </label>
                        <span className={joinClassNames(hint, nameLength > PROMPT_TEMPLATE_NAME_MAX && counterOver)}>
                            {nameLength} / {PROMPT_TEMPLATE_NAME_MAX}
                        </span>
                    </div>
                    <input
                        id="kob-template-name"
                        type="text"
                        className={input}
                        value={draft.name}
                        disabled={saveMutation.isPending}
                        placeholder="例如：代码评审引导"
                        onChange={handleNameChange}
                    />
                    {showNameError ? <p className={errorText}>{validation.nameError}</p> : null}
                </div>

                <div className={fieldGroup}>
                    <div className={fieldLabelRow}>
                        <label htmlFor="kob-template-content" className={fieldLabel}>
                            模板内容
                        </label>
                        <span
                            className={joinClassNames(
                                hint,
                                contentLength > PROMPT_TEMPLATE_CONTENT_MAX && counterOver
                            )}
                        >
                            {contentLength} / {PROMPT_TEMPLATE_CONTENT_MAX}
                        </span>
                    </div>
                    <textarea
                        id="kob-template-content"
                        className={textarea}
                        rows={8}
                        value={draft.content}
                        disabled={saveMutation.isPending}
                        placeholder="模板会作为附加提示词注入每条回复的运行时块末尾。"
                        onChange={handleContentChange}
                    />
                    {showContentError ? <p className={errorText}>{validation.contentError}</p> : null}
                </div>

                <div className={fieldGroup}>
                    <label htmlFor="kob-template-patterns" className={fieldLabel}>
                        自动加载模型规则（可选）
                    </label>
                    <textarea
                        id="kob-template-patterns"
                        className={textarea}
                        rows={3}
                        value={draft.patternsText}
                        disabled={saveMutation.isPending}
                        placeholder={'deepseek*\ngemini-2.5-pro'}
                        onChange={handlePatternsChange}
                    />
                    <p className={hint}>一行一个模型匹配式，仅支持 * 通配；留空则仅支持在会话设置中手动启用。</p>
                    {validation.patternsError !== null ? (
                        <p className={errorText}>{validation.patternsError}</p>
                    ) : null}
                    {validation.modelPatterns.length > 0 && availableModels.length > 0 ? (
                        <div className={matchBox}>
                            <span className={hint}>
                                当前命中可用模型（{matchedModels.length} / {availableModels.length}）：
                            </span>
                            {matchedModels.length > 0 ? (
                                <div className={badgeRow}>
                                    {matchedModels.slice(0, 8).map((model) => (
                                        <Badge key={model} tone="accent">
                                            {model}
                                        </Badge>
                                    ))}
                                    {matchedModels.length > 8 ? (
                                        <span className={hint}>等 {matchedModels.length} 个</span>
                                    ) : null}
                                </div>
                            ) : (
                                <span className={hint}>暂未命中当前可用模型</span>
                            )}
                        </div>
                    ) : null}
                </div>

                <div className={fieldGroup}>
                    <span className={fieldLabel}>可见范围</span>
                    <div className={chipRow} role="radiogroup" aria-label="可见范围">
                        {VISIBILITY_OPTIONS.map((option) => (
                            <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={draft.visibility === option.value}
                                disabled={saveMutation.isPending}
                                className={joinClassNames(chip, draft.visibility === option.value && chipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setDraft((prev) => ({ ...prev, visibility: option.value }));
                                }}
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>
                </div>

                <Toggle
                    label="模板启用"
                    description="停用后任何会话都不加载，已配置的启用记录会保留"
                    checked={draft.enabled}
                    disabled={saveMutation.isPending}
                    onChange={handleEnabledChange}
                />

                <div className={fieldGroup}>
                    <label htmlFor="kob-template-sort" className={fieldLabel}>
                        组合排序
                    </label>
                    <input
                        id="kob-template-sort"
                        type="number"
                        min={0}
                        max={PROMPT_TEMPLATE_SORT_ORDER_MAX}
                        className={input}
                        value={draft.sortOrderText}
                        disabled={saveMutation.isPending}
                        onChange={handleSortOrderChange}
                    />
                    <p className={hint}>数值越小越先加载（0–{PROMPT_TEMPLATE_SORT_ORDER_MAX}）。</p>
                    {validation.sortOrderError !== null ? (
                        <p className={errorText}>{validation.sortOrderError}</p>
                    ) : null}
                </div>

                {saveError !== null ? (
                    <p role="alert" className={errorBanner}>
                        {saveError}
                    </p>
                ) : null}

                <div className={buttonRow}>
                    <Button
                        type="submit"
                        variant="primary"
                        loading={saveMutation.isPending}
                        disabled={!dirty || !validation.valid}
                    >
                        {saveMutation.isPending ? '保存中…' : template === null ? '创建模板' : '保存更改'}
                    </Button>
                    <Button variant="secondary" disabled={saveMutation.isPending} onClick={onCancel}>
                        取消
                    </Button>
                </div>
            </form>
        </Card>
    );
};
