import { useCallback, useState, type ChangeEvent, type FormEvent } from 'react';
import { joinClassNames } from '../../shared';
import { Button } from '../../ui';
import type { ModelCatalogPriceOverrideInput, ModelCatalogPricingView } from '../../contracts';
import {
    editorBox,
    priceField,
    priceFieldError,
    priceFieldWide,
    priceGrid,
} from './ops-catalog-editor.module.css';
import {
    PRICE_FIELD_LABELS,
    PRICE_NUMBER_FIELDS,
    PRICE_OVERRIDE_NOTE_MAX_LENGTH,
    priceOverrideDraftFromPricing,
    validatePriceOverrideDraft,
    type PriceNumberField,
    type PriceOverrideDraft,
    type PriceOverrideValidation,
} from './ops-price-override';
import { actionBarInline, hintText, input, select } from './ops-shared.module.css';

export interface OpsPriceOverrideEditorProps {
    readonly modelId: string;
    readonly pricing?: ModelCatalogPricingView | null;
    readonly pending: boolean;
    readonly onSave: (priceOverride: ModelCatalogPriceOverrideInput) => void;
    readonly onCancel: () => void;
}

const isPriceTier = (value: string): value is PriceOverrideDraft['tier'] =>
    value === 'standard' || value === 'priority';

/** Manual price override form for one model (writes a `source: manual` price entry). */
export const OpsPriceOverrideEditor = ({
    modelId,
    pricing,
    pending,
    onSave,
    onCancel,
}: OpsPriceOverrideEditorProps) => {
    const [draft, setDraft] = useState<PriceOverrideDraft>(() => priceOverrideDraftFromPricing(pricing, 'standard'));
    const [validation, setValidation] = useState<PriceOverrideValidation | null>(null);
    const errors = validation !== null && !validation.ok ? validation.errors : {};

    const handleTierChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const next = event.target.value;
            if (!isPriceTier(next)) return;
            setValidation(null);
            setDraft(priceOverrideDraftFromPricing(pricing, next));
        },
        [pricing]
    );

    const handleNumberChange = useCallback((field: PriceNumberField, value: string) => {
        setDraft((current) => ({ ...current, numbers: { ...current.numbers, [field]: value } }));
    }, []);

    const handleNoteChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        const next = event.target.value;
        setDraft((current) => ({ ...current, note: next }));
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const result = validatePriceOverrideDraft(draft);
            setValidation(result);
            if (result.ok && !pending) onSave(result.value);
        },
        [draft, onSave, pending]
    );

    return (
        <form className={editorBox} onSubmit={handleSubmit} aria-label={`${modelId} 手工改价`} noValidate>
            <p className={hintText}>手工价立即覆盖上游价格表（来源记为 manual），之后的刷新不会覆盖手工值。</p>
            <div className={priceGrid}>
                <label className={priceField}>
                    价格档
                    <select className={select} value={draft.tier} onChange={handleTierChange}>
                        <option value="standard">标准档 standard</option>
                        <option value="priority">优先档 priority</option>
                    </select>
                </label>
                {PRICE_NUMBER_FIELDS.map((field) => (
                    <label key={field} className={joinClassNames(priceField, errors[field] !== undefined && priceFieldError)}>
                        {errors[field] === undefined ? PRICE_FIELD_LABELS[field] : `${PRICE_FIELD_LABELS[field]} · ${errors[field]}`}
                        <input
                            className={input}
                            inputMode="decimal"
                            name={field}
                            value={draft.numbers[field]}
                            aria-invalid={errors[field] !== undefined}
                            onChange={(event) => handleNumberChange(field, event.target.value)}
                        />
                    </label>
                ))}
                <label className={joinClassNames(priceField, priceFieldWide, errors.note !== undefined && priceFieldError)}>
                    {errors.note ?? '备注（可选）'}
                    <input
                        className={input}
                        name="note"
                        value={draft.note}
                        maxLength={PRICE_OVERRIDE_NOTE_MAX_LENGTH + 1}
                        onChange={handleNoteChange}
                    />
                </label>
            </div>
            <div className={actionBarInline}>
                <Button variant="secondary" size="sm" disabled={pending} onClick={onCancel}>
                    取消
                </Button>
                <Button type="submit" variant="primary" size="sm" loading={pending}>
                    保存手工价
                </Button>
            </div>
        </form>
    );
};
