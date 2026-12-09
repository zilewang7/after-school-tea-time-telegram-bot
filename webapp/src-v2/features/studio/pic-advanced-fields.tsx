import { useCallback } from 'react';
import type { StudioWorkflowView } from '../../contracts';
import { Toggle } from '../../ui';
import type { PicFormState } from './studio-form-state';
import { advancedGrid, advancedPanel } from './studio-form.module.css';
import { StudioPromptField, StudioTextInput } from './studio-fields';
import { StudioSeedField } from './studio-seed-field';
import { describeWorkflowDefaults } from './studio-workflows';

export interface PicAdvancedFieldsProps {
    readonly form: PicFormState;
    readonly workflow: StudioWorkflowView | null;
    readonly onChange: (patch: Partial<PicFormState>) => void;
}

const placeholderOf = (workflow: StudioWorkflowView | null, key: string): string => {
    const fallback = describeWorkflowDefaults(workflow, key);
    return fallback === null ? '默认' : `默认 ${fallback}`;
};

/** Collapsed /pic params: `-:`/`-!:` negatives, steps, cfg, mp, seed, sampler, scheduler. */
export const PicAdvancedFields = ({ form, workflow, onChange }: PicAdvancedFieldsProps) => {
    const handleNegativeChange = useCallback((value: string) => onChange({ negativePrompt: value }), [onChange]);
    const handleOverrideChange = useCallback(
        (checked: boolean) => onChange({ negativePromptOverride: checked }),
        [onChange]
    );
    const handleStepsChange = useCallback((value: string) => onChange({ steps: value }), [onChange]);
    const handleCfgChange = useCallback((value: string) => onChange({ cfg: value }), [onChange]);
    const handleMegapixelsChange = useCallback((value: string) => onChange({ megapixels: value }), [onChange]);
    const handleSamplerChange = useCallback((value: string) => onChange({ samplerName: value }), [onChange]);
    const handleSchedulerChange = useCallback((value: string) => onChange({ scheduler: value }), [onChange]);

    return (
        <div className={advancedPanel}>
            <StudioPromptField
                label="负面提示词（-:）"
                value={form.negativePrompt}
                onChange={handleNegativeChange}
                placeholder="不想出现的内容，可留空"
                rows={2}
            />
            <Toggle
                label="替换内置负面词（-!:）"
                description="仅 Z-Image 工作流生效；关闭时与内置负面词合并"
                checked={form.negativePromptOverride}
                disabled={form.negativePrompt.trim() === ''}
                onChange={handleOverrideChange}
            />
            <div className={advancedGrid}>
                <StudioTextInput
                    label="步数 1–100"
                    value={form.steps}
                    onChange={handleStepsChange}
                    placeholder={placeholderOf(workflow, 'steps')}
                    numeric
                />
                <StudioTextInput
                    label="CFG 0–100"
                    value={form.cfg}
                    onChange={handleCfgChange}
                    placeholder={placeholderOf(workflow, 'cfg')}
                    numeric
                />
                <StudioTextInput
                    label="像素量 0.1–4 MP"
                    value={form.megapixels}
                    onChange={handleMegapixelsChange}
                    placeholder={placeholderOf(workflow, 'megapixels')}
                    numeric
                />
                <StudioTextInput
                    label="采样器"
                    value={form.samplerName}
                    onChange={handleSamplerChange}
                    placeholder={placeholderOf(workflow, 'sampler_name')}
                />
                <StudioTextInput
                    label="调度器"
                    value={form.scheduler}
                    onChange={handleSchedulerChange}
                    placeholder={placeholderOf(workflow, 'scheduler')}
                />
            </div>
            <StudioSeedField seed={form.seed} locked={form.seedLocked} onChange={onChange} />
        </div>
    );
};
