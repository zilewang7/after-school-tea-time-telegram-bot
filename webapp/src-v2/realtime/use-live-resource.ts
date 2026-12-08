import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { PanelSseEnvelope, PanelSseTopic } from '../contracts';
import type { RealtimeManager } from './realtime-manager';
import type { RealtimeConnectionState, RealtimeMode, RealtimeSnapshot } from './realtime-types';

export interface UseLiveResourceOptions {
    readonly manager: RealtimeManager;
    readonly topic: PanelSseTopic;
    readonly chatId?: number | null;
    readonly enabled: boolean;
    readonly pollIntervalMs: number;
    readonly maxPollIntervalMs?: number;
    readonly immediatePoll?: boolean;
    readonly filter?: (envelope: PanelSseEnvelope) => boolean;
    readonly onEvent?: (envelope: PanelSseEnvelope) => void;
    readonly onPoll: (signal: AbortSignal) => void | Promise<void>;
    readonly onSyncRequired?: () => void;
}

export interface LiveResourceHandle {
    readonly state: RealtimeConnectionState;
    readonly mode: RealtimeMode;
    readonly snapshot: RealtimeSnapshot;
    readonly refreshNow: () => void;
}

/**
 * Subscribe a feature view to live updates (SSE in Phase 3, automatic
 * visibility-aware polling fallback in Phase 1-2 or on SSE failure).
 */
export const useLiveResource = (options: UseLiveResourceOptions): LiveResourceHandle => {
    const {
        manager,
        topic,
        chatId = null,
        enabled,
        pollIntervalMs,
        maxPollIntervalMs,
        immediatePoll = false,
        filter,
        onEvent,
        onPoll,
        onSyncRequired,
    } = options;

    const callbacksRef = useRef({ filter, onEvent, onPoll, onSyncRequired });
    useEffect(() => {
        callbacksRef.current = { filter, onEvent, onPoll, onSyncRequired };
    }, [filter, onEvent, onPoll, onSyncRequired]);

    const snapshot = useSyncExternalStore(manager.subscribeState, manager.getSnapshot, manager.getSnapshot);

    useEffect(() => {
        if (!enabled) return;
        return manager.subscribe({
            topic,
            chatId,
            pollIntervalMs,
            maxPollIntervalMs,
            immediatePoll,
            filter: (envelope) => {
                const currentFilter = callbacksRef.current.filter;
                return currentFilter === undefined ? true : currentFilter(envelope);
            },
            onEvent: (envelope) => {
                callbacksRef.current.onEvent?.(envelope);
            },
            onPoll: (signal) => callbacksRef.current.onPoll(signal),
            onSyncRequired: () => {
                const syncHandler = callbacksRef.current.onSyncRequired;
                if (syncHandler !== undefined) {
                    syncHandler();
                } else {
                    manager.refreshNow();
                }
            },
        });
    }, [manager, topic, chatId, enabled, pollIntervalMs, maxPollIntervalMs, immediatePoll]);

    const refreshNow = useCallback(() => {
        manager.refreshNow();
    }, [manager]);

    return {
        state: snapshot.state,
        mode: snapshot.mode,
        snapshot,
        refreshNow,
    };
};
