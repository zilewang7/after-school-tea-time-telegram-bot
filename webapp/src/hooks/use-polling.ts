import { useEffect } from 'react';
import { STATUS_POLL_MS, startVisibilityPolling } from './visibility-polling';

export { MIN_RESUME_GAP_MS, STATUS_POLL_MS } from './visibility-polling';

/** Runs `refresh` serially every `intervalMs` while `enabled` and visible; pauses in background */
export const usePolling = (refresh: () => void, enabled: boolean, intervalMs = STATUS_POLL_MS): void => {
    useEffect(() => {
        if (!enabled) return;
        return startVisibilityPolling({
            intervalMs,
            immediate: false,
            run: () => refresh(),
        });
    }, [refresh, enabled, intervalMs]);
};
