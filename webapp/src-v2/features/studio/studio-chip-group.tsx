import { useCallback } from 'react';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { chip, chipActive, chipGrow, chipMono, chipRow } from './studio-form.module.css';

export interface StudioChipOption<T extends string | number> {
    readonly value: T;
    readonly label: string;
    readonly disabled?: boolean;
    readonly title?: string;
}

export interface StudioChipGroupProps<T extends string | number> {
    readonly ariaLabel: string;
    readonly options: readonly StudioChipOption<T>[];
    readonly value: T | null;
    readonly onChange: (value: T) => void;
    readonly mono?: boolean;
    readonly grow?: boolean;
    readonly disabled?: boolean;
}

interface ChipButtonProps<T extends string | number> {
    readonly option: StudioChipOption<T>;
    readonly active: boolean;
    readonly mono: boolean;
    readonly grow: boolean;
    readonly disabled: boolean;
    readonly onSelect: (value: T) => void;
}

const ChipButton = <T extends string | number>({ option, active, mono, grow, disabled, onSelect }: ChipButtonProps<T>) => {
    const handleClick = useCallback(() => {
        onSelect(option.value);
    }, [onSelect, option.value]);

    return (
        <button
            type="button"
            role="radio"
            aria-checked={active}
            title={option.title}
            disabled={disabled || option.disabled === true}
            className={joinClassNames(chip, active && chipActive, mono && chipMono, grow && chipGrow)}
            onClick={handleClick}
        >
            {option.label}
        </button>
    );
};

/** Single-select chip row (radiogroup semantics) used for presets, modes and workflows. */
export const StudioChipGroup = <T extends string | number>({
    ariaLabel,
    options,
    value,
    onChange,
    mono = false,
    grow = false,
    disabled = false,
}: StudioChipGroupProps<T>) => {
    const haptics = useHostHaptics();
    const handleSelect = useCallback(
        (next: T) => {
            haptics.selection();
            onChange(next);
        },
        [haptics, onChange]
    );

    return (
        <div className={chipRow} role="radiogroup" aria-label={ariaLabel}>
            {options.map((option) => (
                <ChipButton
                    key={String(option.value)}
                    option={option}
                    active={option.value === value}
                    mono={mono}
                    grow={grow}
                    disabled={disabled}
                    onSelect={handleSelect}
                />
            ))}
        </div>
    );
};
