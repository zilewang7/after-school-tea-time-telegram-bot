import type { StudioMediaKind, StudioWorkflowView } from '../../contracts';

export const workflowsOfKind = (
    workflows: readonly StudioWorkflowView[],
    mediaKind: StudioMediaKind
): readonly StudioWorkflowView[] => workflows.filter((workflow) => workflow.mediaKind === mediaKind);

/** Prefer a workflow that needs no reference so a fresh draft is submittable from text alone. */
export const defaultWorkflowOf = (candidates: readonly StudioWorkflowView[]): StudioWorkflowView | null =>
    candidates.find((workflow) => !workflow.inputImageRequired) ?? candidates[0] ?? null;

/** '' means "not chosen yet"; an unknown id (e.g. reused from an old recipe) resolves to null. */
export const resolveWorkflow = (
    candidates: readonly StudioWorkflowView[],
    workflowId: string
): StudioWorkflowView | null =>
    workflowId === ''
        ? defaultWorkflowOf(candidates)
        : (candidates.find((workflow) => workflow.id === workflowId) ?? null);

export const describeWorkflowDefaults = (workflow: StudioWorkflowView | null, key: string): string | null => {
    if (workflow === null) return null;
    const value = workflow.defaultOptions[key];
    return value === undefined ? null : String(value);
};
