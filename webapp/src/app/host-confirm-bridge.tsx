import { useCallback, useEffect, useRef, useState } from 'react';
import { useHost, type ConfirmRequest as HostConfirmRequest } from '../host';
import { ConfirmDialog } from '../ui';

interface PendingConfirmSession {
    readonly request: HostConfirmRequest;
    readonly resolve: (confirmed: boolean) => void;
}

/**
 * Bridges `host.ui.confirm(request)` to the accessible F2 `<ConfirmDialog>` primitive.
 * Enforces strict Fail-Closed semantics:
 * - Concurrent requests while one dialog is active immediately resolve `false`
 * - Unmounting while a dialog is active immediately resolves `false`
 * - Back navigation while open cancels the dialog instead of leaving the page
 */
export const HostConfirmBridge = () => {
    const host = useHost();
    const [pending, setPending] = useState<PendingConfirmSession | null>(null);
    const activeSessionRef = useRef<PendingConfirmSession | null>(null);

    const finishSession = useCallback((confirmed: boolean) => {
        const current = activeSessionRef.current;
        if (current === null) return;
        activeSessionRef.current = null;
        setPending(null);
        current.resolve(confirmed);
    }, []);

    useEffect(() => {
        const unregister = host.ui.registerConfirmRenderer(
            (request) =>
                new Promise<boolean>((resolve) => {
                    // Fail closed if another confirmation dialog is already open
                    if (activeSessionRef.current !== null) {
                        resolve(false);
                        return;
                    }
                    const session: PendingConfirmSession = { request, resolve };
                    activeSessionRef.current = session;
                    setPending(session);
                })
        );

        return () => {
            unregister();
            const dangling = activeSessionRef.current;
            if (dangling !== null) {
                activeSessionRef.current = null;
                dangling.resolve(false);
            }
        };
    }, [host]);

    useEffect(() => {
        if (pending === null) return undefined;
        return host.navigation.pushBackInterceptor(() => {
            finishSession(false);
            return true;
        });
    }, [finishSession, host, pending]);

    if (pending === null) {
        return null;
    }

    const { request } = pending;
    return (
        <ConfirmDialog
            open
            title={request.title}
            message={request.message}
            level={request.level}
            intent={request.intent}
            confirmLabel={request.confirmLabel}
            cancelLabel={request.cancelLabel}
            typedGuard={request.typedGuard}
            onResolve={finishSession}
        />
    );
};
