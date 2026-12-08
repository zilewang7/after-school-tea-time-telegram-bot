import { useMemo, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import {
    card,
    paddingMd,
    paddingNone,
    paddingSm,
    variantDefault,
    variantElevated,
    variantOutlined,
    variantSubtle,
} from './card.module.css';

export type CardVariant = 'default' | 'elevated' | 'outlined' | 'subtle';
export type CardPadding = 'none' | 'sm' | 'md';

export interface CardProps {
    readonly variant?: CardVariant;
    readonly padding?: CardPadding;
    readonly className?: string;
    readonly children: ReactNode;
}

export const Card = ({ variant = 'default', padding = 'md', className, children }: CardProps) => {
    const classes = useMemo(() => {
        const variantClass = match(variant)
            .with('default', () => variantDefault)
            .with('elevated', () => variantElevated)
            .with('outlined', () => variantOutlined)
            .with('subtle', () => variantSubtle)
            .exhaustive();
        const paddingClass = match(padding)
            .with('none', () => paddingNone)
            .with('sm', () => paddingSm)
            .with('md', () => paddingMd)
            .exhaustive();
        return joinClassNames(card, variantClass, paddingClass, className);
    }, [variant, padding, className]);

    return <section className={classes}>{children}</section>;
};
