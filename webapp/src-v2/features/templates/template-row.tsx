import { useCallback, useMemo } from 'react';
import type { PromptTemplateSummary } from '../../contracts';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Toggle } from '../../ui';
import {
    isPolicyTemplateName,
    promptTemplatePatternsLabel,
    promptTemplateVisibilityLabel,
} from './template-rules';
import {
    badgeRow,
    buttonRow,
    metaMono,
    previewText,
    rowCard,
    rowCardDisabled,
    rowCardPolicy,
    rowCardSelected,
} from './templates.module.css';

interface TemplateRowProps {
    readonly template: PromptTemplateSummary;
    readonly selected: boolean;
    readonly pending: boolean;
    readonly showCreator: boolean;
    readonly onToggleEnabled: (template: PromptTemplateSummary, enabled: boolean) => void;
    readonly onEdit: (templateId: number) => void;
    readonly onDelete: (template: PromptTemplateSummary) => void;
}

/** One prompt template card with enable switch, `/jb` policy badge, metadata, preview, and edit/delete actions. */
export const TemplateRow = ({
    template,
    selected,
    pending,
    showCreator,
    onToggleEnabled,
    onEdit,
    onDelete,
}: TemplateRowProps) => {
    const handleToggle = useCallback(
        (checked: boolean) => onToggleEnabled(template, checked),
        [onToggleEnabled, template]
    );
    const handleEdit = useCallback(() => onEdit(template.id), [onEdit, template.id]);
    const handleDelete = useCallback(() => onDelete(template), [onDelete, template]);
    const updatedAt = useMemo(() => formatDateTime(template.updatedAt), [template.updatedAt]);
    const isPolicy = useMemo(() => isPolicyTemplateName(template.name), [template.name]);

    const description = isPolicy
        ? '/jb 树级策略（不按模型规则自动加载；停用后对应 /jb 树回落默认提示词）'
        : promptTemplatePatternsLabel(template.modelPatterns);

    return (
        <li
            className={joinClassNames(
                rowCard,
                selected && rowCardSelected,
                isPolicy && rowCardPolicy,
                !template.enabled && rowCardDisabled
            )}
        >
            <Toggle
                label={template.name}
                description={description}
                checked={template.enabled}
                pending={pending}
                onChange={handleToggle}
            />

            <p className={previewText}>{template.contentPreview}</p>

            <div className={badgeRow}>
                {isPolicy ? <Badge tone="jb" mono>/jb 策略</Badge> : null}
                <Badge tone="neutral">{promptTemplateVisibilityLabel(template.visibility)}</Badge>
                {showCreator ? <Badge tone="accent">创建者 {template.createdByName}</Badge> : null}
                <Badge tone={template.chatCount > 0 ? 'success' : 'neutral'} mono>
                    {template.chatCount} 个会话启用
                </Badge>
                <span className={metaMono}>
                    {template.contentLength} 字 · 排序 {template.sortOrder} · 更新于 {updatedAt}
                </span>
            </div>

            <div className={buttonRow}>
                <Button variant="secondary" size="sm" disabled={pending} onClick={handleEdit}>
                    编辑
                </Button>
                <Button variant="danger" size="sm" disabled={pending} onClick={handleDelete}>
                    删除
                </Button>
            </div>
        </li>
    );
};
