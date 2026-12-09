import type { StudioWorkflowView } from '../../contracts';
import { checkOptionalAspectRatio, checkOptionalSize } from './studio-field-validation';
import { VID_DURATION_RANGE, type VidFormState } from './studio-form-state';
import { planVidReferenceSlots, selectActiveReferences, workflowAccepts } from './studio-reference';
import {
    collectField,
    collectNumber,
    collectPrompt,
    collectRequiredReferences,
    collectSamplingFields,
    collectWorkflow,
    createBuildCollector,
    STEPS_RULE,
    toReferenceMessages,
    type BuildCollector,
    type StudioBuildResult,
} from './studio-request-common';

export interface VidRequestInput {
    readonly form: VidFormState;
    readonly workflow: StudioWorkflowView | null;
    readonly deliverToChat: boolean;
}

/** Turbo LoRA workflows only run 4–8 steps and have a fixed sampler (same test as vid-request-builder). */
export const isTurboVideoWorkflow = (workflow: StudioWorkflowView): boolean =>
    workflow.defaultOptions['lora_strength'] !== undefined || !workflow.id.toLowerCase().includes('base');

export const TURBO_STEPS_RANGE = [4, 8] as const;

const collectModeCompatibility = (collector: BuildCollector, form: VidFormState, workflow: StudioWorkflowView): void => {
    const frameAnchored = form.mode === 'i2va' || form.mode === 'fl2va';
    if (frameAnchored && !workflowAccepts(workflow, 'first_frame')) {
        collector.errors.push(`${workflow.name} 不支持首帧锁定，请换用支持首帧的工作流或改用 ref2va`);
    }
    if (form.mode === 'fl2va' && !workflowAccepts(workflow, 'last_frame')) {
        collector.errors.push(`${workflow.name} 不支持尾帧，fl2va 需要同时支持首帧和尾帧的工作流`);
    }
};

const collectSteps = (collector: BuildCollector, raw: string, workflow: StudioWorkflowView | null): void => {
    collectNumber(collector, raw, STEPS_RULE, (value) => {
        const [minTurbo, maxTurbo] = TURBO_STEPS_RANGE;
        if (workflow !== null && isTurboVideoWorkflow(workflow) && (value < minTurbo || value > maxTurbo)) {
            collector.errors.push(`Turbo 工作流的步数只能是 ${minTurbo}–${maxTurbo}`);
            return;
        }
        collector.options.steps = value;
    });
};

/** Maps the /vid form (13 command params) onto `StudioGenerateRequest`; video is comfy-only. */
export const buildVidRequest = ({ form, workflow, deliverToChat }: VidRequestInput): StudioBuildResult => {
    const collector = createBuildCollector();
    const { options } = collector;

    collectWorkflow(collector, workflow, '请选择视频工作流');
    const brief = collectPrompt(collector, form.brief, form.raw ? '请填写 H3 Prompt' : '请填写创意简述');
    if (workflow !== null) collectModeCompatibility(collector, form, workflow);

    if (form.mode !== 'auto') options.mode = form.mode;
    if (form.raw) {
        options.raw = true;
    } else if (form.shots !== null) {
        options.shots = form.shots;
    }

    const [minDuration, maxDuration] = VID_DURATION_RANGE;
    if (!Number.isSafeInteger(form.durationSeconds) || form.durationSeconds < minDuration || form.durationSeconds > maxDuration) {
        collector.errors.push(`时长必须在 ${minDuration}–${maxDuration} 秒之间`);
    } else {
        options.durationSeconds = form.durationSeconds;
    }

    collectField(collector, checkOptionalAspectRatio(form.aspectRatio), (value) => {
        options.aspectRatio = value;
    });
    collectField(collector, checkOptionalSize(form.width, form.height, true), (size) => {
        options.width = size.width;
        options.height = size.height;
    });

    const turbo = workflow !== null && isTurboVideoWorkflow(workflow);
    collectSteps(collector, form.steps, workflow);
    collectSamplingFields(collector, form, !turbo);
    collectNumber(collector, form.loraStrength, { label: 'LoRA 强度', min: 0, max: 2, integer: false }, (value) => {
        options.loraStrength = value;
    });
    if (form.refImageSize !== '') options.refImageSize = form.refImageSize;
    if (form.lowVram) options.lowVram = true;

    const slots = planVidReferenceSlots(workflow, form.mode);
    const activeReferences = selectActiveReferences(form.references, slots);
    collectRequiredReferences(collector, slots, activeReferences);
    if (workflow !== null && workflow.inputImageRequired && slots.length === 0) {
        collector.errors.push(`${workflow.name} 需要参考图，请切换到可引用图片的条件模式`);
    }

    if (collector.errors.length > 0 || workflow === null) {
        return { ok: false, errors: collector.errors };
    }

    return {
        ok: true,
        request: {
            kind: 'video',
            workflowId: workflow.id,
            prompt: brief,
            spoiler: form.spoiler,
            deliverToChat,
            options,
            ...(activeReferences.length > 0 ? { referenceMessages: toReferenceMessages(activeReferences) } : {}),
        },
    };
};
