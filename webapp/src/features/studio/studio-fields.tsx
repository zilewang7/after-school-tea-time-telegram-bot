import { useCallback, useId, useState, type ChangeEvent, type ReactNode } from 'react';
import { useHostHaptics, useHostVerticalSwipeLock } from '../../host';
import { joinClassNames } from '../../shared';
import {
    field,
    fieldHint,
    fieldLabel,
    fieldLabelRow,
    input,
    inputMono,
    stepper,
    stepperButton,
    stepperValue,
    textarea,
} from './studio-form.module.css';

export interface StudioFieldShellProps {
    readonly label: string;
    readonly htmlFor?: string;
    readonly hint?: string | null;
    readonly trailing?: ReactNode;
    readonly children: ReactNode;
}

export const StudioFieldShell = ({ label, htmlFor, hint, trailing, children }: StudioFieldShellProps) => (
    <div className={field}>
        <div className={fieldLabelRow}>
            {htmlFor === undefined ? (
                <span className={fieldLabel}>{label}</span>
            ) : (
                <label className={fieldLabel} htmlFor={htmlFor}>
                    {label}
                </label>
            )}
            {trailing}
        </div>
        {children}
        {hint !== undefined && hint !== null ? <p className={fieldHint}>{hint}</p> : null}
    </div>
);

export interface StudioTextInputProps {
    readonly label: string;
    readonly value: string;
    readonly onChange: (next: string) => void;
    readonly placeholder?: string;
    readonly hint?: string | null;
    readonly numeric?: boolean;
    readonly disabled?: boolean;
}

/** Numbers stay text so an empty input can mean "workflow default". */
export const StudioTextInput = ({
    label,
    value,
    onChange,
    placeholder,
    hint,
    numeric = false,
    disabled = false,
}: StudioTextInputProps) => {
    const inputId = useId();
    const handleChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onChange(event.target.value);
        },
        [onChange]
    );
    return (
        <StudioFieldShell label={label} htmlFor={inputId} hint={hint}>
            <input
                id={inputId}
                type="text"
                inputMode={numeric ? 'decimal' : 'text'}
                className={joinClassNames(input, numeric && inputMono)}
                value={value}
                placeholder={placeholder}
                disabled={disabled}
                onChange={handleChange}
            />
        </StudioFieldShell>
    );
};

export interface StudioPromptFieldProps {
    readonly label: string;
    readonly value: string;
    readonly onChange: (next: string) => void;
    readonly placeholder: string;
    readonly rows?: number;
    readonly hint?: string | null;
}

/** Locks Telegram's swipe-to-close while typing so a downward scroll cannot dismiss the draft. */
export const StudioPromptField = ({ label, value, onChange, placeholder, rows = 4, hint }: StudioPromptFieldProps) => {
    const textareaId = useId();
    const [focused, setFocused] = useState(false);
    useHostVerticalSwipeLock(focused);

    const handleChange = useCallback(
        (event: ChangeEvent<HTMLTextAreaElement>) => {
            onChange(event.target.value);
        },
        [onChange]
    );
    const handleFocus = useCallback(() => {
        setFocused(true);
    }, []);
    const handleBlur = useCallback(() => {
        setFocused(false);
    }, []);

    return (
        <StudioFieldShell label={label} htmlFor={textareaId} hint={hint}>
            <textarea
                id={textareaId}
                className={textarea}
                rows={rows}
                value={value}
                placeholder={placeholder}
                onChange={handleChange}
                onFocus={handleFocus}
                onBlur={handleBlur}
            />
        </StudioFieldShell>
    );
};

export interface StudioStepperProps {
    readonly label: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly onChange: (next: number) => void;
}

export const StudioStepper = ({ label, value, min, max, onChange }: StudioStepperProps) => {
    const haptics = useHostHaptics();
    const handleDecrease = useCallback(() => {
        haptics.selection();
        onChange(Math.max(min, value - 1));
    }, [haptics, min, onChange, value]);
    const handleIncrease = useCallback(() => {
        haptics.selection();
        onChange(Math.min(max, value + 1));
    }, [haptics, max, onChange, value]);

    return (
        <div className={stepper} role="group" aria-label={label}>
            <span className={fieldLabel}>{label}</span>
            <button
                type="button"
                className={stepperButton}
                aria-label={`减少${label}`}
                disabled={value <= min}
                onClick={handleDecrease}
            >
                −
            </button>
            <span className={stepperValue} aria-live="polite">
                {value}
            </span>
            <button
                type="button"
                className={stepperButton}
                aria-label={`增加${label}`}
                disabled={value >= max}
                onClick={handleIncrease}
            >
                +
            </button>
        </div>
    );
};
