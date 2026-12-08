import { useCallback, useMemo } from 'react';
import type { PromptTemplateSummary } from '../../contracts';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Toggle } from '../../ui';
import { promptTemplatePatternsLabel, promptTemplateVisibilityLabel } from './template-rules';
import { badgeRow, buttonRow, hint, previewText, rowCard, rowCardSelected } from './templates.module.css';

interface TemplateRowProps {
    readonly template: PromptTemplateSummary;
    readonly selected: boolean;
    readonly pending: boolean;
    readonly showCreator: boolean;
    readonly onToggleEnabled: (template: PromptTemplateSummary, enabled: boolean) => void;
    readonly onEdit: (templateId: number) => void;
    readonly onDelete: (template: PromptTemplateSummary) => void;
}

/** One prompt template card with enable switch, metadata badges, preview snippet, and edit/delete actions. */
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

    return (
        <li className={joinClassNames(rowCard, selected && rowCardSelected)}>
            <Toggle
                label={template.name}
                description={promptTemplatePatternsLabel(template.modelPatterns)}
                checked={template.enabled}
                pending={pending}
                onChange={handleToggle}
            />

            <p className={previewText}>{template.contentPreview}</p>

            <div className={badgeRow}>
                <Badge tone="neutral">{promptTemplateVisibilityLabel(template.visibility)}</Badge>
                {showCreator ? <Badge tone="accent">创建者 {template.createdByName}</Badge> : null}
                <Badge tone={template.chatCount > 0 ? 'success' : 'neutral'}>{template.chatCount} 个会话启用</Badge>
                <span className={hint}>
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
