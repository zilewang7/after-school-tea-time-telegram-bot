import { useMemo, type ReactNode } from 'react';
import { joinClassNames } from '../shared';
import {
    action as actionClass,
    description as descriptionClass,
    emptyState,
    icon as iconClass,
    title as titleClass,
} from './empty-state.module.css';

export interface EmptyStateProps {
    readonly icon?: ReactNode;
    readonly title: string;
    readonly description?: string;
    readonly action?: ReactNode;
    readonly className?: string;
}

export const EmptyState = ({ icon, title, description, action, className }: EmptyStateProps) => {
    const classes = useMemo(() => joinClassNames(emptyState, className), [className]);

    return (
        <div className={classes}>
            {icon !== undefined ? (
                <div className={iconClass} aria-hidden="true">
                    {icon}
                </div>
            ) : null}
            <p className={titleClass}>{title}</p>
            {description !== undefined ? <p className={descriptionClass}>{description}</p> : null}
            {action !== undefined ? <div className={actionClass}>{action}</div> : null}
        </div>
    );
};
