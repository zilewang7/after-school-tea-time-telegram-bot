import { useMemo, type ReactNode } from 'react';
import { joinClassNames } from '../shared';
import { monoText, muted as mutedClass } from './mono-text.module.css';

export interface MonoTextProps {
    readonly as?: 'span' | 'code' | 'div';
    readonly muted?: boolean;
    readonly className?: string;
    readonly children: ReactNode;
}

/** Monospace text primitive (`JetBrains Mono` + tabular numerals) for IDs, model names, and metrics. */
export const MonoText = ({
    as: Element = 'span',
    muted = false,
    className,
    children,
}: MonoTextProps) => {
    const classes = useMemo(
        () => joinClassNames(monoText, muted && mutedClass, className),
        [muted, className]
    );

    return <Element className={classes}>{children}</Element>;
};
