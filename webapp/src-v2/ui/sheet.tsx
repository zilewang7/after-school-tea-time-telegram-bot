import { useId, useMemo, type ReactNode } from 'react';
import { joinClassNames } from '../shared';
import {
    body,
    description as descriptionClass,
    footer as footerClass,
    handle,
    handleBar,
    header,
    panel,
    sheet as sheetClass,
    title as titleClass,
} from './sheet.module.css';
import { useDialogElement } from './use-dialog-element';

export interface SheetProps {
    readonly open: boolean;
    readonly onClose: () => void;
    readonly title?: string;
    readonly description?: string;
    readonly closeOnBackdrop?: boolean;
    readonly closeOnEscape?: boolean;
    readonly className?: string;
    readonly children?: ReactNode;
    readonly footer?: ReactNode;
}

export const Sheet = ({
    open,
    onClose,
    title,
    description,
    closeOnBackdrop = true,
    closeOnEscape = true,
    className,
    children,
    footer,
}: SheetProps) => {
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
            aria-modal="true"
            aria-labelledby={title !== undefined ? titleId : undefined}
            aria-describedby={description !== undefined ? descriptionId : undefined}
            className={sheetClass}
            onCancel={handleCancel}
            onKeyDown={handleKeyDown}
            onClick={handleBackdropClick}
        >
            <div className={panelClasses}>
                <div className={handleBar} aria-hidden="true">
                    <span className={handle} />
                </div>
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
