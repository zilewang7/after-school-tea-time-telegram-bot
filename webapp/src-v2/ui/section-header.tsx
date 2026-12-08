import { useMemo, type ReactNode } from 'react';
import { joinClassNames } from '../shared';
import { action as actionClass, headingGroup, sectionHeader, subtitle as subtitleClass, title as titleClass } from './section-header.module.css';

export interface SectionHeaderProps {
    readonly title: string;
    readonly subtitle?: string;
    readonly action?: ReactNode;
    readonly className?: string;
}

export const SectionHeader = ({ title, subtitle, action, className }: SectionHeaderProps) => {
    const classes = useMemo(() => joinClassNames(sectionHeader, className), [className]);

    return (
        <header className={classes}>
            <div className={headingGroup}>
                <h2 className={titleClass}>{title}</h2>
                {subtitle !== undefined ? <p className={subtitleClass}>{subtitle}</p> : null}
            </div>
            {action !== undefined ? <div className={actionClass}>{action}</div> : null}
        </header>
    );
};
