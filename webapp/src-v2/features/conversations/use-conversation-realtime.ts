import { useEffect, useMemo } from 'react';
import type { PanelApiClient } from '../../api';
import { createRealtimeManager, type RealtimeManager } from '../../realtime';

/**
 * Returns an injected RealtimeManager (for tests or a shared app-level provider)
 * or creates a local polling-ready RealtimeManager scoped to the component lifecycle.
 */
export const useConversationRealtimeManager = (
    api: PanelApiClient,
    overrideManager?: RealtimeManager
): RealtimeManager => {
    const isOwned = overrideManager === undefined;
    const manager = useMemo(
        () => overrideManager ?? createRealtimeManager({ api, sseEnabled: false }),
        [api, overrideManager]
    );

    useEffect(() => {
        if (!isOwned) return undefined;
        return () => {
            manager.dispose();
        };
    }, [isOwned, manager]);

    return manager;
};
