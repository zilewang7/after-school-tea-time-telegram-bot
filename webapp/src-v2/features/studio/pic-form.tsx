import { useCallback, useMemo, useState } from 'react';
import {
    isCloudStudioEngine,
    type StudioCloudEngineAvailability,
    type StudioEngine,
    type StudioWorkflowView,
} from '../../contracts';
import { useHostHaptics } from '../../host';
import { Toggle } from '../../ui';
import { PicAdvancedFields } from './pic-advanced-fields';
import { PicCompositionField } from './pic-composition-field';
import { ReferenceSlots } from './reference-slots';
import { StudioEnginePicker } from './studio-engine-picker';
import { StudioPromptField, StudioStepper } from './studio-fields';
import { PIC_BATCH_RANGE, type PicComposition, type PicFormState } from './studio-form-state';
import { advancedToggle, inlineRow, rowSpacer } from './studio-form.module.css';
import { planPicReferenceSlots, removeReferenceItem, type ReferenceSlotSpec } from './studio-reference';
import { StudioWorkflowPicker } from './studio-workflow-picker';

const describeAdvancedSummary = (seed: string, seedLocked: boolean): string =>
    seed.trim() === ''
        ? '高级参数 · 负面词 / 步数 / CFG / Seed / 采样器'
        : `高级参数 · Seed ${seed.trim()}${seedLocked ? ' 🔒' : ''}`;

export interface PicFormProps {
    readonly form: PicFormState;
    readonly onChange: (patch: Partial<PicFormState>) => void;
    readonly isOwner: boolean;
    readonly cloudEngines: readonly StudioCloudEngineAvailability[];
    readonly candidates: readonly StudioWorkflowView[];
    readonly workflow: StudioWorkflowView | null;
    readonly onAddReference: (spec: ReferenceSlotSpec) => void;
}

/** `/pic` parameter form: engine, workflow, prompt, reference, composition, count and spoiler up front. */
export const PicForm = ({
    form,
    onChange,
    isOwner,
    cloudEngines,
    candidates,
    workflow,
    onAddReference,
}: PicFormProps) => {
    const haptics = useHostHaptics();
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const isCloud = isCloudStudioEngine(form.engine);
    const slots = useMemo(() => planPicReferenceSlots(workflow, form.engine), [form.engine, workflow]);

    const handleEngineChange = useCallback((engine: StudioEngine) => onChange({ engine }), [onChange]);
    const handleWorkflowChange = useCallback((workflowId: string) => onChange({ workflowId }), [onChange]);
    const handlePromptChange = useCallback((prompt: string) => onChange({ prompt }), [onChange]);
    const handleCompositionChange = useCallback(
        (composition: PicComposition) => onChange({ composition }),
        [onChange]
    );
    const handleBatchChange = useCallback((batchSize: number) => onChange({ batchSize }), [onChange]);
    const handleSpoilerChange = useCallback((spoiler: boolean) => onChange({ spoiler }), [onChange]);
    const handleRemoveReference = useCallback(
        (key: string) => onChange({ references: removeReferenceItem(form.references, key) }),
        [form.references, onChange]
    );
    const handleToggleAdvanced = useCallback(() => {
        haptics.impact('light');
        setAdvancedOpen((previous) => !previous);
    }, [haptics]);

    const [minBatch, maxBatch] = PIC_BATCH_RANGE;

    return (
        <>
            <StudioEnginePicker
                isOwner={isOwner}
                engine={form.engine}
                cloudEngines={cloudEngines}
                onChange={handleEngineChange}
            />
            {isCloud ? null : (
                <StudioWorkflowPicker
                    label="工作流（-w=）"
                    candidates={candidates}
                    requestedWorkflowId={form.workflowId}
                    resolved={workflow}
                    onChange={handleWorkflowChange}
                />
            )}
            <StudioPromptField
                label="提示词"
                value={form.prompt}
                onChange={handlePromptChange}
                placeholder="描述想要的画面，例如：放学后的轻音部活动室，夕阳从窗外照进来"
            />
            <ReferenceSlots
                slots={slots}
                references={form.references}
                onAdd={onAddReference}
                onRemove={handleRemoveReference}
            />
            {isCloud ? null : (
                <>
                    <PicCompositionField composition={form.composition} onChange={handleCompositionChange} />
                    <div className={inlineRow}>
                        <StudioStepper
                            label="张数"
                            value={form.batchSize}
                            min={minBatch}
                            max={maxBatch}
                            onChange={handleBatchChange}
                        />
                        <span className={rowSpacer} />
                    </div>
                </>
            )}
            <Toggle
                label="剧透遮罩"
                description={form.spoiler ? '发到群里时加遮罩（/pic）' : '不加遮罩（/picunsafe）'}
                checked={form.spoiler}
                onChange={handleSpoilerChange}
            />
            {isCloud ? null : (
                <>
                    <button
                        type="button"
                        className={advancedToggle}
                        aria-expanded={advancedOpen}
                        onClick={handleToggleAdvanced}
                    >
                        {advancedOpen ? '收起高级参数' : describeAdvancedSummary(form.seed, form.seedLocked)}
                    </button>
                    {advancedOpen ? <PicAdvancedFields form={form} workflow={workflow} onChange={onChange} /> : null}
                </>
            )}
        </>
    );
};
