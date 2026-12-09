import { useMemo, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import {
    badge,
    mono as monoClass,
    pulseDot,
    toneAccent,
    toneDanger,
    toneJb,
    toneNeutral,
    toneSuccess,
    toneWarning,
} from './badge.module.css';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'jb';

export interface BadgeProps {
    readonly tone?: BadgeTone;
    readonly pulse?: boolean;
    readonly mono?: boolean;
    readonly className?: string;
    readonly children: ReactNode;
}

export const Badge = ({
    tone = 'neutral',
    pulse = false,
    mono = false,
    className,
    children,
}: BadgeProps) => {
    const classes = useMemo(() => {
        const toneClass = match(tone)
            .with('neutral', () => toneNeutral)
            .with('accent', () => toneAccent)
            .with('success', () => toneSuccess)
            .with('warning', () => toneWarning)
            .with('danger', () => toneDanger)
            .with('jb', () => toneJb)
            .exhaustive();
        return joinClassNames(badge, toneClass, mono && monoClass, className);
    }, [tone, mono, className]);

    return (
        <span className={classes}>
            {pulse ? <span className={pulseDot} aria-hidden="true" /> : null}
            {children}
        </span>
    );
};
