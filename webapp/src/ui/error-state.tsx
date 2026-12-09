import { useMemo } from 'react';
import { joinClassNames } from '../shared';
import { Button } from './button';
import { actions, errorState, message as messageClass, title as titleClass } from './error-state.module.css';

export interface ErrorStateProps {
    readonly title?: string;
    readonly message: string;
    readonly retryLabel?: string;
    readonly onRetry?: () => void;
    readonly retrying?: boolean;
    readonly className?: string;
}

export const ErrorState = ({
    title = '加载失败',
    message,
    retryLabel = '重试',
    onRetry,
    retrying = false,
    className,
}: ErrorStateProps) => {
    const classes = useMemo(() => joinClassNames(errorState, className), [className]);

    return (
        <div role="alert" className={classes}>
            <p className={titleClass}>{title}</p>
            <p className={messageClass}>{message}</p>
            {onRetry !== undefined ? (
                <div className={actions}>
                    <Button variant="secondary" size="sm" loading={retrying} onClick={onRetry}>
                        {retryLabel}
                    </Button>
                </div>
            ) : null}
        </div>
    );
};
