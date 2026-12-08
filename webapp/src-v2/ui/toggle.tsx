import { useCallback, useId, useMemo } from 'react';
import { joinClassNames } from '../shared';
import { Spinner } from './spinner';
import {
    checked as checkedClass,
    control,
    description as descriptionClass,
    disabled as disabledClass,
    label as labelClass,
    textGroup,
    thumb,
    toggleRow,
} from './toggle.module.css';

export interface ToggleProps {
    readonly checked: boolean;
    readonly onChange: (checked: boolean) => void;
    readonly label: string;
    readonly description?: string;
    readonly disabled?: boolean;
    readonly pending?: boolean;
    readonly id?: string;
    readonly className?: string;
}

export const Toggle = ({
    checked,
    onChange,
    label,
    description,
    disabled = false,
    pending = false,
    id,
    className,
}: ToggleProps) => {
    const generatedId = useId();
    const switchId = id ?? generatedId;
    const labelId = `${switchId}-label`;
    const descriptionId = `${switchId}-description`;
    const isDisabled = disabled || pending;

    const handleClick = useCallback(() => {
        if (isDisabled) return;
        onChange(!checked);
    }, [checked, isDisabled, onChange]);

    const rowClasses = useMemo(
        () => joinClassNames(toggleRow, isDisabled && disabledClass, className),
        [isDisabled, className]
    );
    const controlClasses = useMemo(
        () => joinClassNames(control, checked && checkedClass),
        [checked]
    );

    return (
        <div className={rowClasses}>
            <div className={textGroup}>
                <label id={labelId} htmlFor={switchId} className={labelClass}>
                    {label}
                </label>
                {description !== undefined ? (
                    <p id={descriptionId} className={descriptionClass}>
                        {description}
                    </p>
                ) : null}
            </div>
            <button
                id={switchId}
                type="button"
                role="switch"
                aria-checked={checked}
                aria-labelledby={labelId}
                aria-describedby={description !== undefined ? descriptionId : undefined}
                aria-busy={pending || undefined}
                disabled={isDisabled}
                className={controlClasses}
                onClick={handleClick}
            >
                <span className={thumb} aria-hidden="true">
                    {pending ? <Spinner size="sm" label="更新中" /> : null}
                </span>
            </button>
        </div>
    );
};
