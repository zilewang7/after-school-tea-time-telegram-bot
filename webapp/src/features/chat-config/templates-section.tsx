import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import {
    CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS,
    modelMatchesPattern,
    type ChatPromptTemplateSummary,
} from '../../contracts';
import { Badge, ErrorState, Spinner, Toggle, type BadgeTone } from '../../ui';
import {
    badgesRow,
    codeBlock,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    linkAction,
    loadingBox,
    templateItem,
    templateList,
} from './chat-config.module.css';

type TemplateStatus = 'disabled' | 'manual' | 'auto' | 'none';

const STATUS_META: Readonly<Record<TemplateStatus, { readonly label: string; readonly tone: BadgeTone }>> = {
    disabled: { label: '已停用', tone: 'warning' },
    manual: { label: '已手动启用', tone: 'success' },
    auto: { label: '自动匹配中', tone: 'accent' },
    none: { label: '未启用', tone: 'neutral' },
};

const patternsLabelOf = (patterns: readonly string[]): string =>
    patterns.length === 0 ? '无自动加载规则（仅手动启用）' : `规则：${patterns.join(' · ')}`;

interface TemplateRowProps {
    readonly template: ChatPromptTemplateSummary;
    readonly selected: boolean;
    readonly auto: boolean;
    readonly matchesDraftModel: boolean;
    readonly draftModelChanged: boolean;
    readonly viewerId: number;
    readonly disabled: boolean;
    readonly onToggle: (templateId: number) => void;
}

const TemplateSelectionRow = ({
    template,
    selected,
    auto,
    matchesDraftModel,
    draftModelChanged,
    viewerId,
    disabled,
    onToggle,
}: TemplateRowProps) => {
    const [expanded, setExpanded] = useState(false);

    const handleToggle = useCallback(() => {
        onToggle(template.id);
    }, [onToggle, template.id]);

    const handleToggleContent = useCallback(() => {
        setExpanded((previous) => !previous);
    }, []);

    const status = useMemo<TemplateStatus>(() => {
        if (!template.enabled) return 'disabled';
        if (selected) return 'manual';
        if (auto && matchesDraftModel) return 'auto';
        return 'none';
    }, [auto, matchesDraftModel, selected, template.enabled]);

    const creatorText =
        template.createdBy === viewerId ? null : `由 ${template.createdByName} 创建`;
    const toggleDisabled = disabled || (!template.enabled && !selected);
    const statusMeta = STATUS_META[status];
    const matchHint = !selected && template.enabled && matchesDraftModel && !auto;

    return (
        <li className={templateItem}>
            <Toggle
                checked={selected}
                onChange={handleToggle}
                disabled={toggleDisabled}
                label={creatorText === null ? template.name : `${template.name}（${creatorText}）`}
                description={patternsLabelOf(template.modelPatterns)}
            />
            <div className={badgesRow}>
                <Badge tone={statusMeta.tone}>
                    {status === 'auto' && draftModelChanged ? '自动匹配（草稿模型）' : statusMeta.label}
                </Badge>
                {matchHint ? (
                    <span className={hint}>
                        匹配{draftModelChanged ? '草稿' : '当前'}模型，打开自动加载后生效
                    </span>
                ) : null}
                {!template.enabled ? <span className={hint}>模板已停用，所有聊天均不加载</span> : null}
                <span className={hint}>已被 {template.chatCount} 个聊天启用</span>
                <button
                    type="button"
                    className={linkAction}
                    aria-expanded={expanded}
                    onClick={handleToggleContent}
                >
                    {expanded ? '收起内容' : `查看内容（${template.contentLength} 字）`}
                </button>
            </div>
            {expanded ? <pre className={codeBlock}>{template.content}</pre> : null}
        </li>
    );
};

export interface TemplatesSectionProps {
    readonly status: 'loading' | 'error' | 'success';
    readonly errorMessage: string | null;
    readonly templates: readonly ChatPromptTemplateSummary[];
    readonly selectedIds: readonly number[];
    readonly auto: boolean;
    readonly templateContentLength: number;
    readonly addendumLength: number;
    readonly draftEffectiveModel: string;
    readonly savedEffectiveModel: string;
    readonly viewerId: number;
    readonly disabled: boolean;
    readonly onAutoChange: (auto: boolean) => void;
    readonly onToggleTemplate: (templateId: number) => void;
    readonly onRetry: () => void;
}

/** Per-chat prompt templates section with live draft-model wildcard matching. */
export const TemplatesSection = ({
    status,
    errorMessage,
    templates,
    selectedIds,
    auto,
    templateContentLength,
    addendumLength,
    draftEffectiveModel,
    savedEffectiveModel,
    viewerId,
    disabled,
    onAutoChange,
    onToggleTemplate,
    onRetry,
}: TemplatesSectionProps) => {
    const composedLength = templateContentLength + addendumLength;
    const overLimit = composedLength > CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS;
    const draftModelChanged = draftEffectiveModel !== savedEffectiveModel;

    const matchByTemplateId = useMemo(() => {
        const result = new Map<number, boolean>();
        for (const template of templates) {
            const matched =
                template.enabled &&
                template.modelPatterns.some((pattern) => modelMatchesPattern(pattern, draftEffectiveModel));
            result.set(template.id, matched);
        }
        return result;
    }, [draftEffectiveModel, templates]);

    const autoMatchedCount = useMemo(() => {
        if (!auto) return 0;
        let count = 0;
        for (const template of templates) {
            if (!selectedIds.includes(template.id) && matchByTemplateId.get(template.id) === true) {
                count += 1;
            }
        }
        return count;
    }, [auto, matchByTemplateId, selectedIds, templates]);

    return (
        <div className={fieldGroup}>
            <div className={fieldLabelRow}>
                <span className={fieldLabel}>提示词模板</span>
                <Link className={linkAction} to="/templates">
                    管理我的模板 ›
                </Link>
            </div>

            <Toggle
                checked={auto}
                onChange={onAutoChange}
                disabled={disabled}
                label="按模型匹配自动加载"
                description={`打开后，自动加载与「${draftEffectiveModel}」${draftModelChanged ? '（草稿模型）' : ''}匹配的可见模板${auto && autoMatchedCount > 0 ? `（预计自动命中 ${autoMatchedCount} 个）` : ''}`}
            />

            {match(status)
                .with('loading', () => (
                    <div className={loadingBox}>
                        <Spinner size="sm" label="加载模板" />
                        <span>正在加载可见模板…</span>
                    </div>
                ))
                .with('error', () => (
                    <ErrorState
                        title="模板加载失败"
                        message={errorMessage ?? '无法加载可见模板'}
                        onRetry={onRetry}
                    />
                ))
                .with('success', () =>
                    templates.length === 0 ? (
                        <p className={hint}>还没有对你可见的模板，可在模板页创建。</p>
                    ) : (
                        <ul className={templateList}>
                            {templates.map((template) => (
                                <TemplateSelectionRow
                                    key={template.id}
                                    template={template}
                                    selected={selectedIds.includes(template.id)}
                                    auto={auto}
                                    matchesDraftModel={matchByTemplateId.get(template.id) === true}
                                    draftModelChanged={draftModelChanged}
                                    viewerId={viewerId}
                                    disabled={disabled}
                                    onToggle={onToggleTemplate}
                                />
                            ))}
                        </ul>
                    )
                )
                .exhaustive()}

            <p className={overLimit ? errorText : hint}>
                {`手动启用 ${templateContentLength} 字 + 自定义 ${addendumLength} 字 = ${composedLength}/${CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS} 字`}
            </p>
            {overLimit ? (
                <p className={errorText}>合计超过 {CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS} 字上限，无法保存</p>
            ) : null}
        </div>
    );
};
