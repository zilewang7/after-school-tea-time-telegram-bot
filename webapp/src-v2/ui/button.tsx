import { useMemo, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import {
    button,
    content,
    fullWidth as fullWidthClass,
    sizeMd,
    sizeSm,
    variantDanger,
    variantGhost,
    variantPrimary,
    variantSecondary,
} from './button.module.css';
import { Spinner } from './spinner';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> {
    readonly variant?: ButtonVariant;
    readonly size?: ButtonSize;
    readonly loading?: boolean;
    readonly fullWidth?: boolean;
    readonly className?: string;
    readonly children: ReactNode;
}

export const Button = ({
    variant = 'primary',
    size = 'md',
    loading = false,
    fullWidth = false,
    disabled = false,
    type = 'button',
    className,
    children,
    ...rest
}: ButtonProps) => {
    const classes = useMemo(() => {
        const variantClass = match(variant)
            .with('primary', () => variantPrimary)
            .with('secondary', () => variantSecondary)
            .with('ghost', () => variantGhost)
            .with('danger', () => variantDanger)
            .exhaustive();
        const sizeClass = match(size)
            .with('sm', () => sizeSm)
            .with('md', () => sizeMd)
            .exhaustive();
        return joinClassNames(button, variantClass, sizeClass, fullWidth && fullWidthClass, className);
    }, [variant, size, fullWidth, className]);

    return (
        <button
            {...rest}
            type={type}
            disabled={disabled || loading}
            aria-busy={loading || undefined}
            className={classes}
        >
            {loading ? <Spinner size="sm" label="处理中" /> : null}
            <span className={content}>{children}</span>
        </button>
    );
};
