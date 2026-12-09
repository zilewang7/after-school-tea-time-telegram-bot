import { isCloudStudioEngine, type StudioGenerationItemView } from '../../contracts';
import {
    createInitialPicForm,
    createInitialVidForm,
    PIC_BATCH_RANGE,
    VID_DEFAULT_DURATION_SECONDS,
    type PicComposition,
    type PicFormState,
    type StudioReferenceItem,
    type VidFormState,
} from './studio-form-state';
import {
    isStudioAspectMode,
    isStudioRefImageSize,
    isStudioVidMode,
    PIC_SIZE_PRESETS,
    VID_ASPECT_PRESETS,
} from './studio-presets';

type StoredOptions = StudioGenerationItemView['options'];

const numberOf = (options: StoredOptions, key: string): number | null => {
    const value = options[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const numberTextOf = (options: StoredOptions, key: string): string => {
    const value = numberOf(options, key);
    return value === null ? '' : String(value);
};

const stringOf = (options: StoredOptions, key: string): string => {
    const value = options[key];
    return typeof value === 'string' ? value : '';
};

const booleanOf = (options: StoredOptions, key: string): boolean => options[key] === true;

const compositionOf = (options: StoredOptions): PicComposition => {
    const aspectMode = stringOf(options, 'aspectMode');
    if (isStudioAspectMode(aspectMode)) return { kind: 'aspect', aspectMode };
    const width = numberOf(options, 'width');
    const height = numberOf(options, 'height');
    if (width === null || height === null) return { kind: 'default' };
    const preset = PIC_SIZE_PRESETS.some((item) => item.width === width && item.height === height);
    return { kind: 'size', width: String(width), height: String(height), custom: !preset };
};

const batchSizeOf = (options: StoredOptions): number => {
    const value = numberOf(options, 'batchSize');
    const [minBatch, maxBatch] = PIC_BATCH_RANGE;
    return value !== null && Number.isSafeInteger(value) && value >= minBatch && value <= maxBatch ? value : minBatch;
};

export interface ReuseOptions {
    /** 「同 Seed 微调」 locks the stored seed so later tweaks keep it. */
    readonly lockSeed: boolean;
    /** Whether the current viewer is Owner (controls restoring paid cloud engines). */
    readonly isOwner?: boolean;
}

const referencesFromItem = (item: StudioGenerationItemView): readonly StudioReferenceItem[] =>
    (item.referenceMessages ?? []).map((ref, index) => ({
        key: `${ref.slot}-${ref.messageId}-${ref.mediaIndex ?? 0}-${index}`,
        slot: ref.slot,
        messageId: ref.messageId,
        ...(ref.mediaIndex === undefined ? {} : { mediaIndex: ref.mediaIndex }),
        thumbnailUrl: null,
        label: `消息 #${ref.messageId}`,
    }));

/**
 * Rebuild the /pic draft from a gallery recipe, restoring negative-prompt
 * override (`negativePromptOverride`/`replaceNegative`) and `referenceMessages`.
 */
export const picFormFromItem = (item: StudioGenerationItemView, reuse: ReuseOptions): PicFormState => {
    const { options } = item;
    const seed = numberTextOf(options, 'seed');
    const restoredEngine =
        item.engine !== undefined && (!isCloudStudioEngine(item.engine) || reuse.isOwner === true)
            ? item.engine
            : 'comfy';
    return {
        ...createInitialPicForm(),
        engine: restoredEngine,
        workflowId: item.workflowId,
        prompt: item.prompt,
        negativePrompt: item.negativePrompt ?? '',
        negativePromptOverride: item.negativePromptOverride === true || item.replaceNegative === true,
        composition: compositionOf(options),
        batchSize: batchSizeOf(options),
        spoiler: item.spoiler,
        steps: numberTextOf(options, 'steps'),
        cfg: numberTextOf(options, 'cfg'),
        megapixels: numberTextOf(options, 'megapixels'),
        seed,
        seedLocked: reuse.lockSeed && seed !== '',
        samplerName: stringOf(options, 'samplerName'),
        scheduler: stringOf(options, 'scheduler'),
        references: referencesFromItem(item),
    };
};

const shotsOf = (options: StoredOptions): number | null => {
    const value = numberOf(options, 'shots');
    return value !== null && Number.isSafeInteger(value) && value >= 1 && value <= 5 ? value : null;
};

export const vidFormFromItem = (item: StudioGenerationItemView, reuse: ReuseOptions): VidFormState => {
    const { options } = item;
    const seed = numberTextOf(options, 'seed');
    const mode = stringOf(options, 'mode');
    const aspectRatio = stringOf(options, 'aspectRatio');
    const refImageSize = stringOf(options, 'refImageSize');
    return {
        ...createInitialVidForm(),
        workflowId: item.workflowId,
        brief: item.prompt,
        raw: booleanOf(options, 'raw'),
        shots: shotsOf(options),
        mode: isStudioVidMode(mode) ? mode : 'auto',
        durationSeconds: numberOf(options, 'durationSeconds') ?? VID_DEFAULT_DURATION_SECONDS,
        aspectRatio,
        aspectRatioCustom: aspectRatio !== '' && !VID_ASPECT_PRESETS.includes(aspectRatio),
        width: numberTextOf(options, 'width'),
        height: numberTextOf(options, 'height'),
        steps: numberTextOf(options, 'steps'),
        megapixels: numberTextOf(options, 'megapixels'),
        loraStrength: numberTextOf(options, 'loraStrength'),
        seed,
        seedLocked: reuse.lockSeed && seed !== '',
        samplerName: stringOf(options, 'samplerName'),
        refImageSize: isStudioRefImageSize(refImageSize) ? refImageSize : '',
        lowVram: booleanOf(options, 'lowVram'),
        spoiler: item.spoiler,
        references: referencesFromItem(item),
    };
};
