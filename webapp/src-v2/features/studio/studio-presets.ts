import type { StudioAspectMode, StudioRefImageSize, StudioVidMode } from './studio-form-state';

export interface LabeledOption<T extends string> {
    readonly value: T;
    readonly label: string;
}

export const PIC_ASPECT_MODES: readonly LabeledOption<StudioAspectMode>[] = [
    { value: 'auto', label: '自动' },
    { value: 'input', label: '跟随原图' },
    { value: 'landscape', label: '横屏' },
];

export interface SizePreset {
    readonly width: number;
    readonly height: number;
    readonly label: string;
}

export const PIC_SIZE_PRESETS: readonly SizePreset[] = [
    { width: 1024, height: 1024, label: '1024²' },
    { width: 832, height: 1216, label: '832×1216' },
    { width: 1216, height: 832, label: '1216×832' },
];

export const VID_MODES: readonly LabeledOption<StudioVidMode>[] = [
    { value: 'auto', label: 'auto 自动' },
    { value: 't2va', label: 't2va 文生' },
    { value: 'i2va', label: 'i2va 图生' },
    { value: 'fl2va', label: 'fl2va 首尾帧' },
    { value: 'ref2va', label: 'ref2va 参考图' },
];

const VID_MODE_SET: ReadonlySet<string> = new Set(VID_MODES.map((mode) => mode.value));

export const isStudioVidMode = (value: string): value is StudioVidMode => VID_MODE_SET.has(value);

const PIC_ASPECT_MODE_SET: ReadonlySet<string> = new Set(PIC_ASPECT_MODES.map((mode) => mode.value));

export const isStudioAspectMode = (value: string): value is StudioAspectMode => PIC_ASPECT_MODE_SET.has(value);

export const isStudioRefImageSize = (value: string): value is StudioRefImageSize =>
    value === 'match' || value === 'max';

/** Integer W:H only: the panel body parser rejects decimals such as 2.39:1. */
export const VID_ASPECT_PRESETS: readonly string[] = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

export const VID_SHOT_COUNTS: readonly number[] = [1, 2, 3, 4, 5];

export const REF_IMAGE_SIZE_OPTIONS: readonly LabeledOption<StudioRefImageSize | ''>[] = [
    { value: '', label: '默认' },
    { value: 'match', label: 'match' },
    { value: 'max', label: 'max' },
];
