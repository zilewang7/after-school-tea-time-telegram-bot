import type { WriteFailureView } from '../api';
import { useWebApp } from '../context/panel-context';
import { useSaveMainButton } from '../hooks/use-save-main-button';
import { useClosingConfirmation } from '../hooks/use-telegram-guards';

export type SaveStatus = { kind: 'idle' } | { kind: 'saving' } | { kind: 'failed'; view: WriteFailureView };

const DEFAULT_ACTION_LABEL = '保存';

interface SaveBarProps {
    writable: boolean;
    dirty: boolean;
    valid: boolean;
    status: SaveStatus;
    // Set by the page after a successful save; the form itself is re-created from the new server state
    justSaved: boolean;
    savedMessage: string;
    // What saving will do, shown while there are unsaved changes
    pendingHint: string | null;
    // Button and MainButton text; 「保存」 unless given
    actionLabel?: string;
    onSave: () => void;
    // Re-reads the server state after a failure that may have saved anyway; null offers no refresh button
    onRefresh: (() => void) | null;
}

/**
 * Save control and outcome bar.
 * Inside Telegram Mini App (`initData !== ''`), the native MainButton owns the
 * primary Save trigger so we hide the duplicate in-page primary button and show
 * only status hints / failure feedback; browser Web sessions keep the in-page button.
 */
export const SaveBar = ({
    writable,
    dirty,
    valid,
    status,
    justSaved,
    savedMessage,
    pendingHint,
    actionLabel = DEFAULT_ACTION_LABEL,
    onSave,
    onRefresh,
}: SaveBarProps) => {
    const webApp = useWebApp();
    const insideTelegram = webApp.initData !== '';
    const saving = status.kind === 'saving';
    useSaveMainButton({ writable, dirty, valid, saving, label: actionLabel, onSave });
    useClosingConfirmation(writable && dirty);

    if (!writable) return null;

    const showFailure = status.kind === 'failed';
    const showPendingHint = status.kind === 'idle' && dirty && pendingHint !== null;
    const showSaved = status.kind === 'idle' && !dirty && justSaved;
    const showInPageButton = !insideTelegram;

    if (!showInPageButton && !showFailure && !showPendingHint && !showSaved) return null;

    return (
        <div className="save-bar">
            {showInPageButton && (
                <button
                    type="button"
                    className="button primary"
                    disabled={!dirty || !valid || saving}
                    onClick={onSave}
                >
                    {saving ? `${actionLabel}中…` : actionLabel}
                </button>
            )}
            {showFailure && (
                <div className="save-failure">
                    <p className="error-text">{status.view.message}</p>
                    {status.view.suggestRefresh && onRefresh !== null && (
                        <button type="button" className="button secondary" onClick={onRefresh}>
                            刷新
                        </button>
                    )}
                </div>
            )}
            {showPendingHint && <p className="hint">{pendingHint}</p>}
            {showSaved && <p className="success-text">{savedMessage}</p>}
        </div>
    );
};
