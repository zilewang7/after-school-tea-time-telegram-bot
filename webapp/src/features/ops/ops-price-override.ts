import type {
    ModelCatalogPriceOverrideInput,
    ModelCatalogPricingView,
    ModelCatalogTierPriceView,
} from '../../contracts';

/** Mirrors the backend `priceOverride.note` / catalog note limit. */
export const PRICE_OVERRIDE_NOTE_MAX_LENGTH = 500;

export type PriceTierChoice = 'standard' | 'priority';

export const PRICE_NUMBER_FIELDS = [
    'inputPerM',
    'outputPerM',
    'cachedInputPerM',
    'cacheWritePerM',
    'imageOutputPerM',
    'perImageUsd',
] as const;

export type PriceNumberField = (typeof PRICE_NUMBER_FIELDS)[number];

export const PRICE_FIELD_LABELS: Readonly<Record<PriceNumberField, string>> = {
    inputPerM: '输入 $/M（必填）',
    outputPerM: '输出 $/M（必填）',
    cachedInputPerM: '缓存读 $/M（留空=输入价）',
    cacheWritePerM: '缓存写 $/M',
    imageOutputPerM: '图片输出 $/M',
    perImageUsd: '每张图 $',
};

export interface PriceOverrideDraft {
    readonly tier: PriceTierChoice;
    readonly numbers: Readonly<Record<PriceNumberField, string>>;
    readonly note: string;
}

export const EMPTY_PRICE_OVERRIDE_DRAFT: PriceOverrideDraft = {
    tier: 'standard',
    numbers: {
        inputPerM: '',
        outputPerM: '',
        cachedInputPerM: '',
        cacheWritePerM: '',
        imageOutputPerM: '',
        perImageUsd: '',
    },
    note: '',
};

const formatOptionalNumber = (value: number | null | undefined): string =>
    typeof value === 'number' && Number.isFinite(value) ? String(value) : '';

const draftFromTierPrice = (
    tier: PriceTierChoice,
    tierPrice: ModelCatalogTierPriceView | null | undefined
): PriceOverrideDraft => {
    if (tierPrice === undefined || tierPrice === null) {
        return { ...EMPTY_PRICE_OVERRIDE_DRAFT, tier };
    }
    return {
        tier,
        numbers: {
            inputPerM: formatOptionalNumber(tierPrice.inputPerM),
            outputPerM: formatOptionalNumber(tierPrice.outputPerM),
            cachedInputPerM: formatOptionalNumber(tierPrice.cachedInputPerM),
            cacheWritePerM: formatOptionalNumber(tierPrice.cacheWritePerM),
            imageOutputPerM: formatOptionalNumber(tierPrice.imageOutputPerM),
            perImageUsd: formatOptionalNumber(tierPrice.perImageUsd),
        },
        note: tierPrice.note ?? '',
    };
};

/** Pre-fill the price override editor from the model's current effective pricing. */
export const priceOverrideDraftFromPricing = (
    pricing: ModelCatalogPricingView | null | undefined,
    tier: PriceTierChoice = 'standard'
): PriceOverrideDraft => draftFromTierPrice(tier, pricing?.[tier]);

export type PriceOverrideValidation =
    | { readonly ok: true; readonly value: ModelCatalogPriceOverrideInput }
    | { readonly ok: false; readonly errors: Readonly<Partial<Record<PriceNumberField | 'note', string>>> };

const REQUIRED_FIELDS: ReadonlySet<PriceNumberField> = new Set(['inputPerM', 'outputPerM']);

const parseNonNegative = (text: string): number | null => {
    const trimmed = text.trim();
    if (trimmed === '') return null;
    const value = Number(trimmed);
    return Number.isFinite(value) && value >= 0 ? value : Number.NaN;
};

/**
 * Client mirror of `parsePriceOverride` in `src/panel/routes/model-catalog.ts`: input/output
 * required and non-negative, the rest optional (blank fields are left out), note ≤ 500 chars.
 */
export const validatePriceOverrideDraft = (draft: PriceOverrideDraft): PriceOverrideValidation => {
    const errors: Partial<Record<PriceNumberField | 'note', string>> = {};
    const parsed: Partial<Record<PriceNumberField, number>> = {};
    for (const field of PRICE_NUMBER_FIELDS) {
        const value = parseNonNegative(draft.numbers[field]);
        if (value === null) {
            if (REQUIRED_FIELDS.has(field)) errors[field] = '必填';
        } else if (Number.isNaN(value)) {
            errors[field] = '需为非负数字';
        } else {
            parsed[field] = value;
        }
    }
    const note = draft.note.trim();
    if (note.length > PRICE_OVERRIDE_NOTE_MAX_LENGTH) {
        errors.note = `备注不能超过 ${PRICE_OVERRIDE_NOTE_MAX_LENGTH} 字`;
    }
    const { inputPerM, outputPerM } = parsed;
    if (Object.keys(errors).length > 0 || inputPerM === undefined || outputPerM === undefined) {
        return { ok: false, errors };
    }
    return {
        ok: true,
        value: {
            tier: draft.tier,
            inputPerM,
            outputPerM,
            ...(parsed.cachedInputPerM === undefined ? {} : { cachedInputPerM: parsed.cachedInputPerM }),
            ...(parsed.cacheWritePerM === undefined ? {} : { cacheWritePerM: parsed.cacheWritePerM }),
            ...(parsed.imageOutputPerM === undefined ? {} : { imageOutputPerM: parsed.imageOutputPerM }),
            ...(parsed.perImageUsd === undefined ? {} : { perImageUsd: parsed.perImageUsd }),
            ...(note === '' ? {} : { note }),
        },
    };
};
