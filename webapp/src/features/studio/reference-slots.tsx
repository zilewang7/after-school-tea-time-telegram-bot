import { useCallback } from 'react';
import type { StudioReferenceItem } from './studio-form-state';
import {
    fieldHint,
    fieldLabel,
    referenceAdd,
    referenceRemove,
    referenceThumb,
    referenceTile,
    referenceTileLabel,
    slotGroup,
    slotRow,
} from './studio-form.module.css';
import type { ReferenceSlotSpec } from './studio-reference';

interface ReferenceTileProps {
    readonly item: StudioReferenceItem;
    readonly onRemove: (key: string) => void;
}

const ReferenceTile = ({ item, onRemove }: ReferenceTileProps) => {
    const handleRemove = useCallback(() => {
        onRemove(item.key);
    }, [item.key, onRemove]);

    return (
        <div className={referenceTile} title={`${item.label} · #${item.messageId}`}>
            {item.thumbnailUrl === null ? (
                <span className={referenceTileLabel}>#{item.messageId}</span>
            ) : (
                <img className={referenceThumb} src={item.thumbnailUrl} alt={`参考图 #${item.messageId}`} />
            )}
            <button
                type="button"
                className={referenceRemove}
                aria-label={`移除参考图 #${item.messageId}`}
                onClick={handleRemove}
            >
                ×
            </button>
        </div>
    );
};

interface SlotGroupProps {
    readonly spec: ReferenceSlotSpec;
    readonly items: readonly StudioReferenceItem[];
    readonly onAdd: (spec: ReferenceSlotSpec) => void;
    readonly onRemove: (key: string) => void;
}

const SlotGroup = ({ spec, items, onAdd, onRemove }: SlotGroupProps) => {
    const handleAdd = useCallback(() => {
        onAdd(spec);
    }, [onAdd, spec]);
    const visibleItems = items.slice(0, spec.capacity);

    return (
        <div className={slotGroup}>
            <span className={fieldLabel}>
                {spec.label} · {visibleItems.length}/{spec.capacity}
                {spec.required ? ' · 必填' : ''}
            </span>
            <div className={slotRow}>
                {visibleItems.map((item) => (
                    <ReferenceTile key={item.key} item={item} onRemove={onRemove} />
                ))}
                {visibleItems.length < spec.capacity ? (
                    <button
                        type="button"
                        className={referenceAdd}
                        aria-label={`引用${spec.label}`}
                        onClick={handleAdd}
                    >
                        + 引用
                    </button>
                ) : null}
            </div>
            {spec.hint !== null ? <p className={fieldHint}>{spec.hint}</p> : null}
        </div>
    );
};

export interface ReferenceSlotsProps {
    readonly slots: readonly ReferenceSlotSpec[];
    readonly references: readonly StudioReferenceItem[];
    readonly onAdd: (spec: ReferenceSlotSpec) => void;
    readonly onRemove: (key: string) => void;
}

/** Phase 3 references are chat messages only (no upload): picked from the gallery or by #number/link. */
export const ReferenceSlots = ({ slots, references, onAdd, onRemove }: ReferenceSlotsProps) => {
    if (slots.length === 0) return null;
    return (
        <>
            {slots.map((spec) => (
                <SlotGroup
                    key={spec.slot}
                    spec={spec}
                    items={references.filter((item) => item.slot === spec.slot)}
                    onAdd={onAdd}
                    onRemove={onRemove}
                />
            ))}
        </>
    );
};
