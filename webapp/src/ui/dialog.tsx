import { useId, useMemo, type ReactNode } from 'react';
import { joinClassNames } from '../shared';
import {
    body,
    description as descriptionClass,
    dialog as dialogClass,
    footer as footerClass,
    header,
    panel,
    title as titleClass,
} from './dialog.module.css';
import { useDialogElement } from './use-dialog-element';

export type DialogRole = 'dialog' | 'alertdialog';

export interface DialogProps {
    readonly open: boolean;
    readonly onClose: () => void;
    readonly title?: string;
    readonly description?: string;
    readonly closeOnBackdrop?: boolean;
    readonly closeOnEscape?: boolean;
    readonly role?: DialogRole;
    readonly className?: string;
    readonly children?: ReactNode;
    readonly footer?: ReactNode;
}

export const Dialog = ({
    open,
    onClose,
    title,
    description,
    closeOnBackdrop = true,
    closeOnEscape = true,
    role = 'dialog',
    className,
    children,
    footer,
}: DialogProps) => {
    const baseId = useId();
    const titleId = `${baseId}-title`;
    const descriptionId = `${baseId}-description`;

    const { dialogRef, handleCancel, handleKeyDown, handleBackdropClick } = useDialogElement({
        open,
        onClose,
        closeOnBackdrop,
        closeOnEscape,
    });

    const panelClasses = useMemo(() => joinClassNames(panel, className), [className]);

    if (!open) {
        return null;
    }

    return (
        <dialog
            ref={dialogRef}
            role={role}
            aria-modal="true"
            aria-labelledby={title !== undefined ? titleId : undefined}
            aria-describedby={description !== undefined ? descriptionId : undefined}
            className={dialogClass}
            onCancel={handleCancel}
            onKeyDown={handleKeyDown}
            onClick={handleBackdropClick}
        >
            <div className={panelClasses}>
                {title !== undefined || description !== undefined ? (
                    <header className={header}>
                        {title !== undefined ? (
                            <h2 id={titleId} className={titleClass}>
                                {title}
                            </h2>
                        ) : null}
                        {description !== undefined ? (
                            <p id={descriptionId} className={descriptionClass}>
                                {description}
                            </p>
                        ) : null}
                    </header>
                ) : null}
                {children !== undefined ? <div className={body}>{children}</div> : null}
                {footer !== undefined ? <footer className={footerClass}>{footer}</footer> : null}
            </div>
        </dialog>
    );
};
