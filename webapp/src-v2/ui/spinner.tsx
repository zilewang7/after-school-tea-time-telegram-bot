import { useMemo } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import { sizeLg, sizeMd, sizeSm, spinner } from './spinner.module.css';

export type SpinnerSize = 'sm' | 'md' | 'lg';

export interface SpinnerProps {
    readonly size?: SpinnerSize;
    readonly label?: string;
    readonly className?: string;
}

export const Spinner = ({ size = 'md', label = '加载中', className }: SpinnerProps) => {
    const classes = useMemo(() => {
        const sizeClass = match(size)
            .with('sm', () => sizeSm)
            .with('md', () => sizeMd)
            .with('lg', () => sizeLg)
            .exhaustive();
        return joinClassNames(spinner, sizeClass, className);
    }, [size, className]);

    return <span role="status" aria-label={label} className={classes} />;
};
