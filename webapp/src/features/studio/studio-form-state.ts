import type { StudioEngine, StudioGenerateRequest, StudioReferenceMessage } from '../../contracts';

export type StudioTab = 'pic' | 'vid' | 'gallery';
export type StudioCreationTab = 'pic' | 'vid';

export type StudioOptions = NonNullable<StudioGenerateRequest['options']>;
export type StudioVidMode = NonNullable<StudioOptions['mode']>;
export type StudioAspectMode = NonNullable<StudioOptions['aspectMode']>;
export type StudioRefImageSize = NonNullable<StudioOptions['refImageSize']>;
export type StudioReferenceSlot = StudioReferenceMessage['slot'];

export interface StudioReferenceItem {
    /** Stable React key; one message may be referenced in several slots. */
    readonly key: string;
    readonly slot: StudioReferenceSlot;
    readonly messageId: number;
    readonly mediaIndex?: number;
    readonly thumbnailUrl: string | null;
    readonly label: string;
}

/** `-ar=` aspect modes and `-size=` pairs are mutually exclusive on the form. */
export type PicComposition =
    | { readonly kind: 'default' }
    | { readonly kind: 'aspect'; readonly aspectMode: StudioAspectMode }
    | { readonly kind: 'size'; readonly width: string; readonly height: string; readonly custom: boolean };

/** Numeric fields stay strings so an empty input means "workflow default". */
export interface StudioSamplingFields {
    readonly steps: string;
    readonly megapixels: string;
    readonly seed: string;
    readonly seedLocked: boolean;
    readonly samplerName: string;
}

export interface PicFormState extends StudioSamplingFields {
    readonly engine: StudioEngine;
    readonly workflowId: string;
    readonly prompt: string;
    readonly negativePrompt: string;
    readonly negativePromptOverride: boolean;
    readonly composition: PicComposition;
    readonly batchSize: number;
    readonly spoiler: boolean;
    readonly cfg: string;
    readonly scheduler: string;
    readonly references: readonly StudioReferenceItem[];
}

export interface VidFormState extends StudioSamplingFields {
    readonly workflowId: string;
    readonly brief: string;
    readonly raw: boolean;
    /** null lets the storyboard writer decide the shot count. */
    readonly shots: number | null;
    readonly mode: StudioVidMode;
    readonly durationSeconds: number;
    /** '' follows the reference picture or the 16:9 default. */
    readonly aspectRatio: string;
    readonly aspectRatioCustom: boolean;
    readonly width: string;
    readonly height: string;
    readonly loraStrength: string;
    /** '' keeps the workflow default. */
    readonly refImageSize: StudioRefImageSize | '';
    readonly lowVram: boolean;
    readonly spoiler: boolean;
    readonly references: readonly StudioReferenceItem[];
}

export const PIC_BATCH_RANGE = [1, 8] as const;
export const VID_DURATION_RANGE = [1, 15] as const;
export const VID_DEFAULT_DURATION_SECONDS = 5;
export const VID_SIZE_GRID = 32;
export const STUDIO_SIZE_RANGE = [64, 4096] as const;

export const createInitialPicForm = (): PicFormState => ({
    engine: 'comfy',
    workflowId: '',
    prompt: '',
    negativePrompt: '',
    negativePromptOverride: false,
    composition: { kind: 'default' },
    batchSize: 1,
    spoiler: true,
    steps: '',
    cfg: '',
    megapixels: '',
    seed: '',
    seedLocked: false,
    samplerName: '',
    scheduler: '',
    references: [],
});

export const createInitialVidForm = (): VidFormState => ({
    workflowId: '',
    brief: '',
    raw: false,
    shots: null,
    mode: 'auto',
    durationSeconds: VID_DEFAULT_DURATION_SECONDS,
    aspectRatio: '',
    aspectRatioCustom: false,
    width: '',
    height: '',
    steps: '',
    megapixels: '',
    loraStrength: '',
    seed: '',
    seedLocked: false,
    samplerName: '',
    refImageSize: '',
    lowVram: false,
    spoiler: true,
    references: [],
});

/** Same range the backend's own reroll uses (`2 ** 31`). */
export const randomStudioSeed = (): number => Math.floor(Math.random() * 2 ** 31);
