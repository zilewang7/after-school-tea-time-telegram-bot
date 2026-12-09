import { useMemo, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import {
    banner,
    message as messageClass,
    reasonLocked,
    reasonObserver,
    reasonReadonly,
    title as titleClass,
} from './read-only-banner.module.css';

export type ReadOnlyReason = 'locked' | 'observer' | 'readonly';

export interface ReadOnlyBannerProps {
    readonly reason?: ReadOnlyReason;
    readonly title?: string;
    readonly message?: string;
    readonly className?: string;
    readonly children?: ReactNode;
}

const DEFAULT_TITLE: Readonly<Record<ReadOnlyReason, string>> = {
    locked: '机主已锁定本群设置 · 当前只读',
    observer: '观察者模式 · 当前只读',
    readonly: '当前为只读视图',
};

/** Contextual read-only banner for `settingsLocked`, `observer`, or non-editable assets. */
export const ReadOnlyBanner = ({
    reason = 'readonly',
    title,
    message,
    className,
    children,
}: ReadOnlyBannerProps) => {
    const classes = useMemo(() => {
        const reasonClass = match(reason)
            .with('locked', () => reasonLocked)
            .with('observer', () => reasonObserver)
            .with('readonly', () => reasonReadonly)
            .exhaustive();
        return joinClassNames(banner, reasonClass, className);
    }, [reason, className]);

    return (
        <div className={classes} role="status" data-readonly-reason={reason}>
            <span className={titleClass}>{title ?? DEFAULT_TITLE[reason]}</span>
            {message !== undefined ? <span className={messageClass}>{message}</span> : null}
            {children}
        </div>
    );
};
