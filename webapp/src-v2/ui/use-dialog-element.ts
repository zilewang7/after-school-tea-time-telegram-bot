import { useCallback, useEffect, useRef, type KeyboardEvent, type MouseEvent, type SyntheticEvent } from 'react';

export interface UseDialogElementOptions {
    readonly open: boolean;
    readonly onClose: () => void;
    readonly closeOnBackdrop?: boolean;
    readonly closeOnEscape?: boolean;
}

const openDialogSafely = (dialog: HTMLDialogElement): void => {
    if (dialog.open) return;
    if (typeof dialog.showModal === 'function') {
        try {
            dialog.showModal();
            return;
        } catch {
            // Fall back to attribute open when test DOMs reject showModal.
        }
    }
    dialog.setAttribute('open', '');
};

const closeDialogSafely = (dialog: HTMLDialogElement): void => {
    if (!dialog.open) return;
    if (typeof dialog.close === 'function') {
        try {
            dialog.close();
            return;
        } catch {
            // Fall back to removing the open attribute if close throws.
        }
    }
    dialog.removeAttribute('open');
};

/** Synchronizes a native <dialog> element with controlled React open state. */
export const useDialogElement = ({
    open,
    onClose,
    closeOnBackdrop = true,
    closeOnEscape = true,
}: UseDialogElementOptions) => {
    const dialogRef = useRef<HTMLDialogElement | null>(null);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (dialog === null) return;

        if (open) {
            openDialogSafely(dialog);
        } else {
            closeDialogSafely(dialog);
        }

        return () => {
            closeDialogSafely(dialog);
        };
    }, [open]);

    const handleCancel = useCallback(
        (event: SyntheticEvent<HTMLDialogElement>) => {
            event.preventDefault();
            if (closeOnEscape) {
                onClose();
            }
        },
        [closeOnEscape, onClose]
    );

    const handleKeyDown = useCallback(
        (event: KeyboardEvent<HTMLDialogElement>) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            if (closeOnEscape) {
                onClose();
            }
        },
        [closeOnEscape, onClose]
    );

    const handleBackdropClick = useCallback(
        (event: MouseEvent<HTMLDialogElement>) => {
            if (!closeOnBackdrop) return;
            if (event.target === event.currentTarget) {
                onClose();
            }
        },
        [closeOnBackdrop, onClose]
    );

    return {
        dialogRef,
        handleCancel,
        handleKeyDown,
        handleBackdropClick,
    };
};
