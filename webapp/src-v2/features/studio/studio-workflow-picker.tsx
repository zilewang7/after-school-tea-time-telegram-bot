import { useMemo } from 'react';
import type { StudioWorkflowView } from '../../contracts';
import { StudioChipGroup, type StudioChipOption } from './studio-chip-group';
import { fieldHint, warningText } from './studio-form.module.css';
import { StudioFieldShell } from './studio-fields';

export interface StudioWorkflowPickerProps {
    readonly label: string;
    readonly candidates: readonly StudioWorkflowView[];
    readonly requestedWorkflowId: string;
    readonly resolved: StudioWorkflowView | null;
    readonly onChange: (workflowId: string) => void;
}

/** `-w=` equivalent: chips over the workflows the backend reports for this media kind. */
export const StudioWorkflowPicker = ({
    label,
    candidates,
    requestedWorkflowId,
    resolved,
    onChange,
}: StudioWorkflowPickerProps) => {
    const options = useMemo<readonly StudioChipOption<string>[]>(
        () =>
            candidates.map((workflow) => ({
                value: workflow.id,
                label: workflow.name,
                title: workflow.id,
            })),
        [candidates]
    );

    return (
        <StudioFieldShell label={label}>
            {candidates.length === 0 ? (
                <p className={warningText}>后端暂未提供可用的工作流，请稍后再试或联系机主检查 ComfyUI。</p>
            ) : (
                <StudioChipGroup ariaLabel={label} options={options} value={resolved?.id ?? null} onChange={onChange} />
            )}
            {resolved === null && requestedWorkflowId !== '' && candidates.length > 0 ? (
                <p className={warningText}>工作流 {requestedWorkflowId} 已不可用，请重新选择。</p>
            ) : null}
            {resolved !== null ? <p className={fieldHint}>{resolved.id}</p> : null}
        </StudioFieldShell>
    );
};
