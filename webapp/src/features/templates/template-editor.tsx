import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { describeReadError, isPanelApiError } from '../../api';
import type { PromptTemplateDetail } from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { Card, ErrorState, Spinner } from '../../ui';
import { TemplateForm } from './template-form';
import { loadingBox } from './templates.module.css';

interface TemplateEditorProps {
    readonly templateId: number | null;
    readonly availableModels: readonly string[];
    readonly onSaved: (saved: PromptTemplateDetail) => void;
    readonly onCancel: () => void;
}

const TemplateDetailLoader = ({
    templateId,
    availableModels,
    onSaved,
    onCancel,
}: {
    readonly templateId: number;
    readonly availableModels: readonly string[];
    readonly onSaved: (saved: PromptTemplateDetail) => void;
    readonly onCancel: () => void;
}) => {
    const api = usePanelApi();
    const detailQuery = useQuery({
        queryKey: panelQueryKeys.promptTemplateDetail(templateId),
        queryFn: ({ signal }) => api.getPromptTemplate(templateId, signal),
    });

    const handleRetry = useCallback(() => {
        void detailQuery.refetch();
    }, [detailQuery]);

    if (detailQuery.isPending) {
        return (
            <Card>
                <div className={loadingBox}>
                    <Spinner size="sm" label="正在加载模板详情" />
                    <span>正在加载模板详情…</span>
                </div>
            </Card>
        );
    }

    if (detailQuery.isError) {
        const message = isPanelApiError(detailQuery.error) ? describeReadError(detailQuery.error) : '加载模板详情失败';
        return <ErrorState title="无法加载模板详情" message={message} onRetry={handleRetry} />;
    }

    return (
        <TemplateForm
            key={detailQuery.data.template.updatedAt}
            template={detailQuery.data.template}
            availableModels={availableModels}
            onSaved={onSaved}
            onCancel={onCancel}
        />
    );
};

/** Renders either a fresh create form or loads the existing template's full content for editing. */
export const TemplateEditor = ({ templateId, availableModels, onSaved, onCancel }: TemplateEditorProps) =>
    templateId === null ? (
        <TemplateForm template={null} availableModels={availableModels} onSaved={onSaved} onCancel={onCancel} />
    ) : (
        <TemplateDetailLoader
            templateId={templateId}
            availableModels={availableModels}
            onSaved={onSaved}
            onCancel={onCancel}
        />
    );
