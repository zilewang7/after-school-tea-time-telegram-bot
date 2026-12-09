import { match } from 'ts-pattern';
import type {
    ConfirmDialogRenderer,
    ConfirmIntent,
    ConfirmRequest,
    ConfirmResult,
    HostHaptics,
    HostUiBridge,
    ToastRenderer,
    ToastRequest,
} from './types';

export const TELEGRAM_POPUP_MAX_TITLE_LENGTH = 64;
export const TELEGRAM_POPUP_MAX_MESSAGE_LENGTH = 256;
export const TELEGRAM_POPUP_MAX_BUTTON_LENGTH = 20;

export const fitsTelegramPopupLimits = (request: ConfirmRequest): boolean => {
    const cancelLabel = request.cancelLabel ?? '取消';
    return (
        request.title.length <= TELEGRAM_POPUP_MAX_TITLE_LENGTH &&
        request.message.length > 0 &&
        request.message.length <= TELEGRAM_POPUP_MAX_MESSAGE_LENGTH &&
        request.confirmLabel.length > 0 &&
        request.confirmLabel.length <= TELEGRAM_POPUP_MAX_BUTTON_LENGTH &&
        cancelLabel.length > 0 &&
        cancelLabel.length <= TELEGRAM_POPUP_MAX_BUTTON_LENGTH
    );
};

export const resolveConfirmIntent = (request: ConfirmRequest): ConfirmIntent => {
    if (request.intent !== undefined) return request.intent;
    return match(request.level)
        .with('L3', (): ConfirmIntent => 'destructive')
        .otherwise((): ConfirmIntent => 'default');
};

const shouldTriggerWarningHaptic = (request: ConfirmRequest, intent: ConfirmIntent): boolean =>
    intent === 'destructive' ||
    request.typedGuard !== undefined ||
    request.level === 'L2' ||
    request.level === 'L3';

const formatWindowConfirmText = (request: ConfirmRequest): string =>
    request.title.trim().length > 0 ? `${request.title}\n\n${request.message}` : request.message;

interface RendererEntry<T> {
    readonly id: symbol;
    readonly renderer: T;
}

export interface UiControllerOptions {
    readonly haptic: HostHaptics;
    readonly nativeConfirm?: (
        request: ConfirmRequest,
        intent: ConfirmIntent
    ) => Promise<ConfirmResult | 'fallback'>;
    readonly nativeAlert?: (message: string, title?: string) => Promise<boolean>;
    readonly windowConfirm: (message: string) => boolean | null;
    readonly windowAlert: (message: string) => void;
}

/**
 * Shared UI controller enforcing strict Fail-Closed confirmation semantics:
 * - Never auto-confirms (never returns `confirmed: true` when unavailable, unsupported, or throwing)
 * - Routes `typedGuard` requests strictly to registered in-app renderer; fails closed if none registered
 * - Falls back to `window.confirm` only when no custom renderer is registered and `typedGuard` is absent
 */
export const createUiController = (options: UiControllerOptions): HostUiBridge => {
    const confirmRenderers: RendererEntry<ConfirmDialogRenderer>[] = [];
    const toastRenderers: RendererEntry<ToastRenderer>[] = [];

    const activeConfirmRenderer = (): ConfirmDialogRenderer | null => {
        const top = confirmRenderers[confirmRenderers.length - 1];
        return top === undefined ? null : top.renderer;
    };

    const runAppDialogOrWindowConfirm = async (request: ConfirmRequest): Promise<ConfirmResult> => {
        const renderer = activeConfirmRenderer();
        if (renderer !== null) {
            try {
                const accepted = await renderer(request);
                if (accepted === true) {
                    if (request.level === 'L3') options.haptic.impact('heavy');
                    return { confirmed: true, via: 'app-dialog' };
                }
                return { confirmed: false, via: 'app-dialog' };
            } catch {
                // Fail closed when custom dialog renderer throws or rejects
                return { confirmed: false, via: 'aborted' };
            }
        }

        // window.confirm cannot verify typed-confirmation guards: always fail closed
        if (request.typedGuard !== undefined) {
            return { confirmed: false, via: 'aborted' };
        }

        const windowResult = options.windowConfirm(formatWindowConfirmText(request));
        if (windowResult === null) {
            return { confirmed: false, via: 'aborted' };
        }
        if (windowResult) {
            if (request.level === 'L3') options.haptic.impact('heavy');
            return { confirmed: true, via: 'window-confirm' };
        }
        return { confirmed: false, via: 'window-confirm' };
    };

    const confirm = async (request: ConfirmRequest): Promise<ConfirmResult> => {
        const intent = resolveConfirmIntent(request);
        if (shouldTriggerWarningHaptic(request, intent)) {
            options.haptic.notify('warning');
        }

        // L3 typedGuard always routes to in-app dialog renderer (never native popup or window.confirm)
        if (request.typedGuard !== undefined) {
            return runAppDialogOrWindowConfirm(request);
        }

        if (options.nativeConfirm !== undefined) {
            try {
                const nativeOutcome = await options.nativeConfirm(request, intent);
                if (nativeOutcome !== 'fallback') {
                    if (nativeOutcome.confirmed && request.level === 'L3') {
                        options.haptic.impact('heavy');
                    }
                    return nativeOutcome;
                }
            } catch {
                return { confirmed: false, via: 'aborted' };
            }
        }

        return runAppDialogOrWindowConfirm(request);
    };

    const alert = async (message: string, title?: string): Promise<void> => {
        if (options.nativeAlert !== undefined) {
            try {
                const handled = await options.nativeAlert(message, title);
                if (handled) return;
            } catch {
                // Fall through to window.alert fallback
            }
        }
        const formatted = title !== undefined && title.trim().length > 0 ? `${title}\n\n${message}` : message;
        options.windowAlert(formatted);
    };

    const toast = (request: ToastRequest | string): void => {
        const normalized: ToastRequest = typeof request === 'string' ? { message: request } : request;
        const top = toastRenderers[toastRenderers.length - 1];
        if (top === undefined) return;
        try {
            top.renderer(normalized);
        } catch {
            // Toast errors must never break user flows
        }
    };

    const registerConfirmRenderer = (renderer: ConfirmDialogRenderer): (() => void) => {
        const entry: RendererEntry<ConfirmDialogRenderer> = { id: Symbol('confirm-renderer'), renderer };
        confirmRenderers.push(entry);
        let removed = false;
        return () => {
            if (removed) return;
            removed = true;
            const index = confirmRenderers.findIndex((item) => item.id === entry.id);
            if (index !== -1) confirmRenderers.splice(index, 1);
        };
    };

    const registerToastRenderer = (renderer: ToastRenderer): (() => void) => {
        const entry: RendererEntry<ToastRenderer> = { id: Symbol('toast-renderer'), renderer };
        toastRenderers.push(entry);
        let removed = false;
        return () => {
            if (removed) return;
            removed = true;
            const index = toastRenderers.findIndex((item) => item.id === entry.id);
            if (index !== -1) toastRenderers.splice(index, 1);
        };
    };

    return {
        confirm,
        registerConfirmRenderer,
        alert,
        toast,
        registerToastRenderer,
        haptic: options.haptic,
    };
};
