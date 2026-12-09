import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usePanelApi } from '../../query';
import { useLiveResource, type RealtimeManager, type RealtimeMode } from '../../realtime';
import { opsQueryKeys } from './ops-api';

const STATUS_POLL_INTERVAL_MS = 5_000;
const STATUS_MAX_POLL_INTERVAL_MS = 30_000;

/**
 * `/api/status` (process state + active replies) kept live through the shared realtime manager:
 * the `ops` subscription polls it visibility-aware with backoff, the `reply` subscription only
 * listens for reply lifecycle events and refreshes the same query.
 */
export const useOpsStatusLive = (manager: RealtimeManager) => {
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const statusQuery = useQuery({
        queryKey: opsQueryKeys.status(),
        queryFn: ({ signal }) => api.getStatus(signal),
    });

    // Throws on failure so the manager backs off; the query keeps the last good data
    const handleStatusPoll = useCallback(async () => {
        await queryClient.fetchQuery({
            queryKey: opsQueryKeys.status(),
            queryFn: ({ signal }) => api.getStatus(signal),
            staleTime: 0,
        });
    }, [api, queryClient]);

    const handleStatusEvent = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: opsQueryKeys.status() });
    }, [queryClient]);

    const statusLive = useLiveResource({
        manager,
        topic: 'ops',
        enabled: true,
        pollIntervalMs: STATUS_POLL_INTERVAL_MS,
        maxPollIntervalMs: STATUS_MAX_POLL_INTERVAL_MS,
        onPoll: handleStatusPoll,
        onEvent: handleStatusEvent,
        onSyncRequired: handleStatusEvent,
    });

    useLiveResource({
        manager,
        topic: 'reply',
        enabled: true,
        pollIntervalMs: 0,
        onPoll: handleStatusPoll,
        onEvent: handleStatusEvent,
        onSyncRequired: handleStatusEvent,
    });

    const liveMode: RealtimeMode = statusLive.mode;
    return { statusQuery, liveMode };
};
