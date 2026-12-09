import type { StudioGenerateRequest, StudioReferenceMessage, StudioWorkflowView } from '../../contracts';
import {
    checkOptionalNumber,
    checkOptionalShortText,
    type FieldCheck,
    type NumberRule,
} from './studio-field-validation';
import type { StudioOptions, StudioReferenceItem, StudioSamplingFields } from './studio-form-state';
import type { ReferenceSlotSpec } from './studio-reference';

export type MutableStudioOptions = { -readonly [Key in keyof StudioOptions]: StudioOptions[Key] };

export type StudioBuildResult =
    | { readonly ok: true; readonly request: StudioGenerateRequest }
    | { readonly ok: false; readonly errors: readonly string[] };

export interface BuildCollector {
    readonly errors: string[];
    readonly options: MutableStudioOptions;
}

export const createBuildCollector = (): BuildCollector => ({ errors: [], options: {} });

const MAX_PROMPT_LENGTH = 10_000;

export const STEPS_RULE: NumberRule = { label: '步数', min: 1, max: 100, integer: true };
export const MEGAPIXELS_RULE: NumberRule = { label: '像素量', min: 0.1, max: 4, integer: false };
export const SEED_RULE: NumberRule = { label: 'Seed', min: 0, max: Number.MAX_SAFE_INTEGER, integer: true };

/** Push the failure reason, or hand a present value to `assign`. */
export const collectField = <T>(
    collector: BuildCollector,
    check: FieldCheck<T>,
    assign: (value: T) => void
): void => {
    if (!check.ok) {
        collector.errors.push(check.reason);
        return;
    }
    if (check.value !== undefined) assign(check.value);
};

export const collectNumber = (
    collector: BuildCollector,
    raw: string,
    rule: NumberRule,
    assign: (value: number) => void
): void => collectField(collector, checkOptionalNumber(raw, rule), assign);

export const collectPrompt = (collector: BuildCollector, raw: string, emptyReason: string): string => {
    const prompt = raw.trim();
    if (prompt === '') collector.errors.push(emptyReason);
    if (prompt.length > MAX_PROMPT_LENGTH) collector.errors.push(`提示词不能超过 ${MAX_PROMPT_LENGTH} 字`);
    return prompt;
};

export const collectWorkflow = (
    collector: BuildCollector,
    workflow: StudioWorkflowView | null,
    missingReason: string
): void => {
    if (workflow === null) collector.errors.push(missingReason);
};

/** Seed and sampler are shared by /pic and /vid. */
export const collectSamplingFields = (
    collector: BuildCollector,
    fields: StudioSamplingFields,
    includeSampler: boolean
): void => {
    collectNumber(collector, fields.megapixels, MEGAPIXELS_RULE, (value) => {
        collector.options.megapixels = value;
    });
    collectNumber(collector, fields.seed, SEED_RULE, (value) => {
        collector.options.seed = value;
    });
    if (includeSampler) {
        collectField(collector, checkOptionalShortText(fields.samplerName, '采样器'), (value) => {
            collector.options.samplerName = value;
        });
    }
};

export const collectRequiredReferences = (
    collector: BuildCollector,
    slots: readonly ReferenceSlotSpec[],
    activeReferences: readonly StudioReferenceItem[]
): void => {
    for (const spec of slots) {
        if (spec.required && !activeReferences.some((item) => item.slot === spec.slot)) {
            collector.errors.push(`请引用${spec.label}（从画廊或群消息编号选择）`);
        }
    }
};

export const toReferenceMessages = (
    references: readonly StudioReferenceItem[]
): readonly StudioReferenceMessage[] =>
    references.map((item) => ({
        slot: item.slot,
        messageId: item.messageId,
        ...(item.mediaIndex === undefined ? {} : { mediaIndex: item.mediaIndex }),
    }));

export const hasOptions = (options: MutableStudioOptions): boolean => Object.keys(options).length > 0;
