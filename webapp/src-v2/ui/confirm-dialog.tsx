import { useCallback, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import { Badge } from './badge';
import { Button } from './button';
import {
    confirmDanger,
    confirmPanel,
    content,
    guardBox,
    guardExpected,
    guardInput,
    guardLabel,
    levelRow,
    message as messageClass,
} from './confirm-dialog.module.css';
import { Dialog } from './dialog';

export type ConfirmRiskLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type ConfirmIntent = 'default' | 'destructive';

export interface ConfirmTypedGuard {
    /** Exact phrase the user must type before the confirm action unlocks. */
    readonly expected: string;
    readonly label: string;
    readonly placeholder?: string;
}

export interface ConfirmRequest {
    readonly title: string;
    readonly message: string;
    readonly level?: ConfirmRiskLevel;
    readonly intent?: ConfirmIntent;
    readonly confirmLabel: string;
    readonly cancelLabel?: string;
    readonly typedGuard?: ConfirmTypedGuard;
}

export interface ConfirmResult {
    readonly confirmed: boolean;
    readonly via: 'telegram-popup' | 'app-dialog' | 'aborted';
}

export interface ConfirmDialogProps extends ConfirmRequest {
    readonly open: boolean;
    readonly pending?: boolean;
    readonly onResolve: (confirmed: boolean) => void;
}

const isDangerLevel = (level: ConfirmRiskLevel, intent?: ConfirmIntent): boolean =>
    match({ level, intent })
        .with({ intent: 'destructive' }, () => true)
        .with({ level: 'L3' }, () => true)
        .otherwise(() => false);

const badgeMetaOf = (level: ConfirmRiskLevel): { tone: 'neutral' | 'warning' | 'danger'; text: string } | null =>
    match(level)
        .with('L3', () => ({ tone: 'danger' as const, text: '高危确认 · L3' }))
        .with('L2', () => ({ tone: 'warning' as const, text: '操作确认 · L2' }))
        .with('L1', () => null)
        .with('L0', () => null)
        .exhaustive();

interface ConfirmDialogContentProps extends Omit<ConfirmDialogProps, 'open'> {}

/**
 * Mounted only while open so typed-guard input and resolution lock reset
 * cleanly per session without calling setState inside an effect.
 */
const ConfirmDialogContent = ({
    title,
    message,
    level = 'L2',
    intent,
    confirmLabel,
    cancelLabel = '取消',
    typedGuard,
    pending = false,
    onResolve,
}: ConfirmDialogContentProps) => {
    const [typedValue, setTypedValue] = useState('');
    const resolvedRef = useRef(false);
    const guardInputId = useId();

    const isDanger = useMemo(() => isDangerLevel(level, intent), [level, intent]);
    const badgeMeta = useMemo(() => badgeMetaOf(level), [level]);
    const isGuardMatched = typedGuard === undefined ? true : typedValue === typedGuard.expected;
    const isConfirmDisabled = pending || !isGuardMatched;

    const resolveOnce = useCallback(
        (confirmed: boolean) => {
            if (resolvedRef.current) return;
            resolvedRef.current = true;
            onResolve(confirmed);
        },
        [onResolve]
    );

    const handleCancel = useCallback(() => {
        resolveOnce(false);
    }, [resolveOnce]);

    const handleConfirm = useCallback(() => {
        if (isConfirmDisabled) return;
        resolveOnce(true);
    }, [isConfirmDisabled, resolveOnce]);

    const handleTypedChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setTypedValue(event.target.value);
    }, []);

    const panelClasses = useMemo(
        () => joinClassNames(confirmPanel, isDanger && confirmDanger),
        [isDanger]
    );

    const footer = useMemo(
        () => (
            <>
                <Button
                    variant="secondary"
                    size="md"
                    disabled={pending}
                    autoFocus={isDanger && typedGuard === undefined}
                    onClick={handleCancel}
                >
                    {cancelLabel}
                </Button>
                <Button
                    variant={isDanger ? 'danger' : 'primary'}
                    size="md"
                    loading={pending}
                    disabled={isConfirmDisabled}
                    onClick={handleConfirm}
                >
                    {confirmLabel}
                </Button>
            </>
        ),
        [cancelLabel, confirmLabel, handleCancel, handleConfirm, isConfirmDisabled, isDanger, pending, typedGuard]
    );

    return (
        <Dialog
            open
            role="alertdialog"
            title={title}
            closeOnBackdrop={!pending}
            closeOnEscape={!pending}
            className={panelClasses}
            onClose={handleCancel}
            footer={footer}
        >
            <div className={content}>
                {badgeMeta !== null ? (
                    <div className={levelRow}>
                        <Badge tone={badgeMeta.tone}>{badgeMeta.text}</Badge>
                    </div>
                ) : null}
                <p className={messageClass}>{message}</p>
                {typedGuard !== undefined ? (
                    <div className={guardBox}>
                        <label htmlFor={guardInputId} className={guardLabel}>
                            {typedGuard.label}{' '}
                            <span className={guardExpected}>{typedGuard.expected}</span>
                        </label>
                        <input
                            id={guardInputId}
                            type="text"
                            value={typedValue}
                            placeholder={typedGuard.placeholder ?? typedGuard.expected}
                            autoComplete="off"
                            spellCheck={false}
                            autoFocus
                            disabled={pending}
                            className={guardInput}
                            onChange={handleTypedChange}
                        />
                    </div>
                ) : null}
            </div>
        </Dialog>
    );
};

export const ConfirmDialog = ({ open, ...props }: ConfirmDialogProps) => {
    if (!open) {
        return null;
    }
    return <ConfirmDialogContent {...props} />;
};
