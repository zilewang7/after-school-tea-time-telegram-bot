import { STUDIO_SIZE_RANGE, VID_SIZE_GRID } from './studio-form-state';

export type FieldCheck<T> =
    | { readonly ok: true; readonly value: T | undefined }
    | { readonly ok: false; readonly reason: string };

export interface NumberRule {
    readonly label: string;
    readonly min: number;
    readonly max: number;
    readonly integer: boolean;
}

/** Empty input means "leave it to the workflow default", so it is valid and yields undefined. */
export const checkOptionalNumber = (raw: string, rule: NumberRule): FieldCheck<number> => {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, value: undefined };
    const value = Number(trimmed);
    if (!Number.isFinite(value)) return { ok: false, reason: `${rule.label}必须是数字` };
    if (rule.integer && !Number.isSafeInteger(value)) return { ok: false, reason: `${rule.label}必须是整数` };
    if (value < rule.min || value > rule.max) {
        return { ok: false, reason: `${rule.label}必须在 ${rule.min}–${rule.max} 之间` };
    }
    return { ok: true, value };
};

const MAX_STRING_OPTION_LENGTH = 64;

export const checkOptionalShortText = (raw: string, label: string): FieldCheck<string> => {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, value: undefined };
    if (trimmed.length > MAX_STRING_OPTION_LENGTH) {
        return { ok: false, reason: `${label}不能超过 ${MAX_STRING_OPTION_LENGTH} 个字符` };
    }
    return { ok: true, value: trimmed };
};

export interface SizePair {
    readonly width: number;
    readonly height: number;
}

/** Width and height travel as a pair; video additionally needs multiples of 32. */
export const checkOptionalSize = (
    widthRaw: string,
    heightRaw: string,
    requireGrid: boolean
): FieldCheck<SizePair> => {
    const widthText = widthRaw.trim();
    const heightText = heightRaw.trim();
    if (widthText === '' && heightText === '') return { ok: true, value: undefined };
    if (widthText === '' || heightText === '') return { ok: false, reason: '宽和高必须同时填写' };
    const [minSize, maxSize] = STUDIO_SIZE_RANGE;
    const width = Number(widthText);
    const height = Number(heightText);
    const inRange = (value: number): boolean =>
        Number.isSafeInteger(value) && value >= minSize && value <= maxSize;
    if (!inRange(width) || !inRange(height)) {
        return {
            ok: false,
            reason: requireGrid
                ? `尺寸须在 ${minSize}–${maxSize} 之间且为 ${VID_SIZE_GRID} 的倍数`
                : `尺寸须是 ${minSize}–${maxSize} 之间的整数`,
        };
    }
    if (requireGrid && (width % VID_SIZE_GRID !== 0 || height % VID_SIZE_GRID !== 0)) {
        return { ok: false, reason: `尺寸须在 ${minSize}–${maxSize} 之间且为 ${VID_SIZE_GRID} 的倍数` };
    }
    return { ok: true, value: { width, height } };
};

/** Round to the nearest multiple of 32 inside the allowed range; '' stays ''. */
export const alignToSizeGrid = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed === '') return '';
    const value = Number(trimmed);
    if (!Number.isFinite(value)) return trimmed;
    const [minSize, maxSize] = STUDIO_SIZE_RANGE;
    const aligned = Math.round(value / VID_SIZE_GRID) * VID_SIZE_GRID;
    return String(Math.min(maxSize, Math.max(minSize, aligned)));
};

export const isOffSizeGrid = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (trimmed === '') return false;
    const value = Number(trimmed);
    const [minSize, maxSize] = STUDIO_SIZE_RANGE;
    return !Number.isSafeInteger(value) || value % VID_SIZE_GRID !== 0 || value < minSize || value > maxSize;
};

// The body parser accepts integer W:H up to three digits each; /vid limits the ratio to 1:4–4:1
const ASPECT_RATIO_PATTERN = /^(\d{1,3}):(\d{1,3})$/;
const MIN_ASPECT_RATIO = 1 / 4;
const MAX_ASPECT_RATIO = 4;

export const checkOptionalAspectRatio = (raw: string): FieldCheck<string> => {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, value: undefined };
    const matched = ASPECT_RATIO_PATTERN.exec(trimmed);
    const width = Number(matched?.[1]);
    const height = Number(matched?.[2]);
    if (matched === null || width < 1 || height < 1) {
        return { ok: false, reason: '宽高比须写成 宽:高 的整数形式（如 16:9）' };
    }
    const ratio = width / height;
    if (ratio < MIN_ASPECT_RATIO || ratio > MAX_ASPECT_RATIO) {
        return { ok: false, reason: '宽高比须在 1:4 到 4:1 之间' };
    }
    return { ok: true, value: trimmed };
};
