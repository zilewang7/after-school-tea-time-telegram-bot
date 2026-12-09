import { useCallback, useMemo, useState } from 'react';
import type { StudioWorkflowView } from '../../contracts';
import { useHostHaptics } from '../../host';
import { Toggle } from '../../ui';
import { ReferenceSlots } from './reference-slots';
import { StudioChipGroup, type StudioChipOption } from './studio-chip-group';
import { StudioFieldShell, StudioPromptField } from './studio-fields';
import type { StudioVidMode, VidFormState } from './studio-form-state';
import { advancedToggle } from './studio-form.module.css';
import { VID_MODES, VID_SHOT_COUNTS } from './studio-presets';
import {
    planVidReferenceSlots,
    removeReferenceItem,
    workflowAccepts,
    type ReferenceSlotSpec,
} from './studio-reference';
import { StudioWorkflowPicker } from './studio-workflow-picker';
import { VidAdvancedFields } from './vid-advanced-fields';
import { VidRatioDurationFields } from './vid-ratio-duration-fields';

const AUTO_SHOTS_KEY = 'auto';

const SHOT_OPTIONS: readonly StudioChipOption<string>[] = [
    { value: AUTO_SHOTS_KEY, label: '自动' },
    ...VID_SHOT_COUNTS.map((count) => ({ value: String(count), label: String(count) })),
];

/** Frame-anchored modes need a workflow that declares first/last frame inputs. */
const modeUnsupportedReason = (mode: StudioVidMode, workflow: StudioWorkflowView | null): string | null => {
    if (workflow === null) return null;
    if ((mode === 'i2va' || mode === 'fl2va') && !workflowAccepts(workflow, 'first_frame')) {
        return '所选工作流不支持首帧锁定';
    }
    if (mode === 'fl2va' && !workflowAccepts(workflow, 'last_frame')) return '所选工作流不支持尾帧';
    return null;
};

export interface VidFormProps {
    readonly form: VidFormState;
    readonly onChange: (patch: Partial<VidFormState>) => void;
    readonly candidates: readonly StudioWorkflowView[];
    readonly workflow: StudioWorkflowView | null;
    readonly onAddReference: (spec: ReferenceSlotSpec) => void;
}

/** `/vid` parameter form (13 command params); video always runs on ComfyUI. */
export const VidForm = ({ form, onChange, candidates, workflow, onAddReference }: VidFormProps) => {
    const haptics = useHostHaptics();
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const slots = useMemo(() => planVidReferenceSlots(workflow, form.mode), [form.mode, workflow]);

    const modeOptions = useMemo<readonly StudioChipOption<StudioVidMode>[]>(
        () =>
            VID_MODES.map((mode) => {
                const reason = modeUnsupportedReason(mode.value, workflow);
                return { value: mode.value, label: mode.label, disabled: reason !== null, title: reason ?? undefined };
            }),
        [workflow]
    );

    const handleWorkflowChange = useCallback((workflowId: string) => onChange({ workflowId }), [onChange]);
    const handleBriefChange = useCallback((brief: string) => onChange({ brief }), [onChange]);
    const handleRawChange = useCallback((raw: boolean) => onChange({ raw }), [onChange]);
    const handleShotsChange = useCallback(
        (key: string) => onChange({ shots: key === AUTO_SHOTS_KEY ? null : Number(key) }),
        [onChange]
    );
    const handleModeChange = useCallback((mode: StudioVidMode) => onChange({ mode }), [onChange]);
    const handleSpoilerChange = useCallback((spoiler: boolean) => onChange({ spoiler }), [onChange]);
    const handleRemoveReference = useCallback(
        (key: string) => onChange({ references: removeReferenceItem(form.references, key) }),
        [form.references, onChange]
    );
    const handleToggleAdvanced = useCallback(() => {
        haptics.impact('light');
        setAdvancedOpen((previous) => !previous);
    }, [haptics]);

    const currentModeIssue = modeUnsupportedReason(form.mode, workflow);

    return (
        <>
            <StudioWorkflowPicker
                label="视频工作流（-w=）"
                candidates={candidates}
                requestedWorkflowId={form.workflowId}
                resolved={workflow}
                onChange={handleWorkflowChange}
            />
            <StudioPromptField
                label={form.raw ? 'H3 Prompt · 直写' : '创意简述 · 先由模型拆分镜'}
                value={form.brief}
                onChange={handleBriefChange}
                placeholder="例如：猫咪在键盘上睡着，屏幕上的部署日志一行行滚过"
            />
            <Toggle
                label="直接写 H3 Prompt（-raw=1）"
                description="跳过分镜拆解，原样发给视频模型"
                checked={form.raw}
                onChange={handleRawChange}
            />
            <StudioFieldShell label="分镜数（-shots=）" hint={form.raw ? '直写模式不使用分镜数' : null}>
                <StudioChipGroup
                    ariaLabel="分镜数"
                    options={SHOT_OPTIONS}
                    value={form.shots === null ? AUTO_SHOTS_KEY : String(form.shots)}
                    onChange={handleShotsChange}
                    disabled={form.raw}
                    mono
                    grow
                />
            </StudioFieldShell>
            <StudioFieldShell label="条件模式（-mode=）" hint={currentModeIssue}>
                <StudioChipGroup
                    ariaLabel="条件模式"
                    options={modeOptions}
                    value={form.mode}
                    onChange={handleModeChange}
                    mono
                />
            </StudioFieldShell>
            <ReferenceSlots
                slots={slots}
                references={form.references}
                onAdd={onAddReference}
                onRemove={handleRemoveReference}
            />
            <VidRatioDurationFields form={form} onChange={onChange} />
            <Toggle
                label="剧透遮罩"
                description={form.spoiler ? '发到群里时加遮罩（/vid）' : '不加遮罩（/vidunsafe）'}
                checked={form.spoiler}
                onChange={handleSpoilerChange}
            />
            <button type="button" className={advancedToggle} aria-expanded={advancedOpen} onClick={handleToggleAdvanced}>
                {advancedOpen ? '收起高级参数' : '高级参数 · 尺寸 / 步数 / LoRA / Seed / 采样器'}
            </button>
            {advancedOpen ? <VidAdvancedFields form={form} workflow={workflow} onChange={onChange} /> : null}
        </>
    );
};
