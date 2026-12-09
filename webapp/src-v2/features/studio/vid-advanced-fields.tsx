import { useCallback } from 'react';
import type { StudioWorkflowView } from '../../contracts';
import { Toggle } from '../../ui';
import { StudioChipGroup } from './studio-chip-group';
import type { StudioRefImageSize, VidFormState } from './studio-form-state';
import { advancedGrid, advancedPanel } from './studio-form.module.css';
import { StudioFieldShell, StudioTextInput } from './studio-fields';
import { REF_IMAGE_SIZE_OPTIONS } from './studio-presets';
import { StudioSeedField } from './studio-seed-field';
import { describeWorkflowDefaults } from './studio-workflows';
import { isTurboVideoWorkflow, TURBO_STEPS_RANGE } from './vid-request';
import { VidSizeField } from './vid-size-field';

export interface VidAdvancedFieldsProps {
    readonly form: VidFormState;
    readonly workflow: StudioWorkflowView | null;
    readonly onChange: (patch: Partial<VidFormState>) => void;
}

const placeholderOf = (workflow: StudioWorkflowView | null, key: string): string => {
    const fallback = describeWorkflowDefaults(workflow, key);
    return fallback === null ? '默认' : `默认 ${fallback}`;
};

/** Collapsed /vid params: size, steps, mp, lora, seed, sampler (Base only), ref size, low VRAM. */
export const VidAdvancedFields = ({ form, workflow, onChange }: VidAdvancedFieldsProps) => {
    const turbo = workflow !== null && isTurboVideoWorkflow(workflow);
    const [minTurboSteps, maxTurboSteps] = TURBO_STEPS_RANGE;

    const handleStepsChange = useCallback((value: string) => onChange({ steps: value }), [onChange]);
    const handleMegapixelsChange = useCallback((value: string) => onChange({ megapixels: value }), [onChange]);
    const handleLoraChange = useCallback((value: string) => onChange({ loraStrength: value }), [onChange]);
    const handleSamplerChange = useCallback((value: string) => onChange({ samplerName: value }), [onChange]);
    const handleRefSizeChange = useCallback(
        (value: StudioRefImageSize | '') => onChange({ refImageSize: value }),
        [onChange]
    );
    const handleLowVramChange = useCallback((checked: boolean) => onChange({ lowVram: checked }), [onChange]);

    return (
        <div className={advancedPanel}>
            <VidSizeField width={form.width} height={form.height} onChange={onChange} />
            <div className={advancedGrid}>
                <StudioTextInput
                    label={turbo ? `步数 ${minTurboSteps}–${maxTurboSteps}（Turbo）` : '步数 1–100'}
                    value={form.steps}
                    onChange={handleStepsChange}
                    placeholder={placeholderOf(workflow, 'steps')}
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
                    label="LoRA 强度 0–2"
                    value={form.loraStrength}
                    onChange={handleLoraChange}
                    placeholder={placeholderOf(workflow, 'lora_strength')}
                    numeric
                />
                <StudioTextInput
                    label="采样器"
                    value={turbo ? '' : form.samplerName}
                    onChange={handleSamplerChange}
                    placeholder={turbo ? 'Turbo 固定采样器' : placeholderOf(workflow, 'sampler_name')}
                    hint={turbo ? '仅 Base 工作流可改采样器' : null}
                    disabled={turbo}
                />
            </div>
            <StudioSeedField seed={form.seed} locked={form.seedLocked} onChange={onChange} />
            <StudioFieldShell label="参考图尺寸（-ref=）">
                <StudioChipGroup
                    ariaLabel="参考图尺寸"
                    options={REF_IMAGE_SIZE_OPTIONS}
                    value={form.refImageSize}
                    onChange={handleRefSizeChange}
                    mono
                />
            </StudioFieldShell>
            <Toggle
                label="低显存模式（-lowvram=1）"
                description="显存紧张时使用，速度更慢"
                checked={form.lowVram}
                onChange={handleLowVramChange}
            />
        </div>
    );
};
