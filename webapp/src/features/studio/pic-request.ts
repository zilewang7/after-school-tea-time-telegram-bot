import { match } from 'ts-pattern';
import { isCloudStudioEngine, type StudioWorkflowView } from '../../contracts';
import { checkOptionalShortText, checkOptionalSize } from './studio-field-validation';
import { PIC_BATCH_RANGE, type PicFormState } from './studio-form-state';
import { planPicReferenceSlots, selectActiveReferences } from './studio-reference';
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
    type StudioBuildResult,
} from './studio-request-common';

export interface PicRequestInput {
    readonly form: PicFormState;
    readonly workflow: StudioWorkflowView | null;
    readonly deliverToChat: boolean;
}

const MAX_NEGATIVE_LENGTH = 10_000;

/** Maps the /pic form (10 command params + negatives) onto `StudioGenerateRequest`. */
export const buildPicRequest = ({ form, workflow, deliverToChat }: PicRequestInput): StudioBuildResult => {
    const collector = createBuildCollector();
    const { options } = collector;
    const isCloud = isCloudStudioEngine(form.engine);

    if (!isCloud) {
        collectWorkflow(collector, workflow, '请选择画图工作流');
    }
    const prompt = collectPrompt(collector, form.prompt, '请填写提示词');

    if (isCloud) {
        const slots = planPicReferenceSlots(workflow, form.engine);
        const activeReferences = selectActiveReferences(form.references, slots);
        if (collector.errors.length > 0) {
            return { ok: false, errors: collector.errors };
        }
        return {
            ok: true,
            request: {
                kind: 'image',
                engine: form.engine,
                workflowId: form.engine,
                prompt,
                spoiler: form.spoiler,
                deliverToChat,
                ...(activeReferences.length > 0 ? { referenceMessages: toReferenceMessages(activeReferences) } : {}),
            },
        };
    }

    const negativePrompt = form.negativePrompt.trim();
    if (negativePrompt.length > MAX_NEGATIVE_LENGTH) {
        collector.errors.push(`负面提示词不能超过 ${MAX_NEGATIVE_LENGTH} 字`);
    }

    match(form.composition)
        .with({ kind: 'default' }, () => undefined)
        .with({ kind: 'aspect' }, ({ aspectMode }) => {
            options.aspectMode = aspectMode;
        })
        .with({ kind: 'size' }, ({ width, height }) => {
            const check = checkOptionalSize(width, height, false);
            if (check.ok && check.value === undefined) {
                collector.errors.push('请填写自定义尺寸的宽和高');
                return;
            }
            collectField(collector, check, (size) => {
                options.width = size.width;
                options.height = size.height;
            });
        })
        .exhaustive();

    const [minBatch, maxBatch] = PIC_BATCH_RANGE;
    if (!Number.isSafeInteger(form.batchSize) || form.batchSize < minBatch || form.batchSize > maxBatch) {
        collector.errors.push(`张数必须在 ${minBatch}–${maxBatch} 之间`);
    } else {
        options.batchSize = form.batchSize;
    }

    collectNumber(collector, form.steps, STEPS_RULE, (value) => {
        options.steps = value;
    });
    collectNumber(collector, form.cfg, { label: 'CFG', min: 0, max: 100, integer: false }, (value) => {
        options.cfg = value;
    });
    collectSamplingFields(collector, form, true);
    collectField(collector, checkOptionalShortText(form.scheduler, '调度器'), (value) => {
        options.scheduler = value;
    });

    const slots = planPicReferenceSlots(workflow, form.engine);
    const activeReferences = selectActiveReferences(form.references, slots);
    collectRequiredReferences(collector, slots, activeReferences);

    if (collector.errors.length > 0 || workflow === null) {
        return { ok: false, errors: collector.errors };
    }

    return {
        ok: true,
        request: {
            kind: 'image',
            engine: form.engine,
            workflowId: workflow.id,
            prompt,
            ...(negativePrompt === ''
                ? {}
                : {
                      negativePrompt,
                      ...(form.negativePromptOverride ? { negativePromptOverride: true } : {}),
                  }),
            spoiler: form.spoiler,
            deliverToChat,
            options,
            ...(activeReferences.length > 0 ? { referenceMessages: toReferenceMessages(activeReferences) } : {}),
        },
    };
};
