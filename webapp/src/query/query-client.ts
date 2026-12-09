import { QueryClient } from '@tanstack/react-query';
import { isPanelApiError } from '../api';
import { attachQueryConnectivityTracker, type ConnectivityStore } from './connectivity-store';

export const DEFAULT_QUERY_STALE_TIME_MS = 15_000;
export const DEFAULT_QUERY_GC_TIME_MS = 5 * 60_000;
export const DEFAULT_QUERY_MAX_RETRIES = 3;
export const DEFAULT_QUERY_RETRY_BASE_MS = 1_000;
export const DEFAULT_QUERY_RETRY_MAX_MS = 5_000;

/**
 * Query retry policy:
 * - Never retry 4xx client errors (400/401/403/404/409/413/429) or aborted requests.
 * - Retry transient network, unreachable (502/503/52x/530), and 5xx errors up to maxRetries.
 */
export const shouldRetryPanelQuery = (
    failureCount: number,
    error: unknown,
    maxRetries = DEFAULT_QUERY_MAX_RETRIES
): boolean => {
    if (failureCount >= maxRetries) return false;
    if (isPanelApiError(error)) {
        return error.isRetryableRead();
    }
    if (error instanceof Error && error.name === 'AbortError') {
        return false;
    }
    return true;
};

/** Bounded exponential retry delay for read queries (1s -> 2s -> 4s -> 5s cap). */
export const panelRetryDelayMs = (
    attemptIndex: number,
    baseMs = DEFAULT_QUERY_RETRY_BASE_MS,
    maxMs = DEFAULT_QUERY_RETRY_MAX_MS
): number => Math.min(maxMs, baseMs * 2 ** Math.max(0, attemptIndex));

export interface PanelQueryClientOptions {
    readonly staleTimeMs?: number;
    readonly gcTimeMs?: number;
    readonly maxRetries?: number;
    readonly retryBaseMs?: number;
    readonly retryMaxMs?: number;
    readonly refetchOnWindowFocus?: boolean;
    /** Optional ConnectivityStore to automatically track unreachable queries. */
    readonly connectivityStore?: ConnectivityStore;
}

/** Creates the configured TanStack Query v5 client for the Mini App. */
export const createPanelQueryClient = (options: PanelQueryClientOptions = {}): QueryClient => {
    const maxRetries = options.maxRetries ?? DEFAULT_QUERY_MAX_RETRIES;
    const retryBaseMs = options.retryBaseMs ?? DEFAULT_QUERY_RETRY_BASE_MS;
    const retryMaxMs = options.retryMaxMs ?? DEFAULT_QUERY_RETRY_MAX_MS;

    const queryClient = new QueryClient({
        defaultOptions: {
            queries: {
                staleTime: options.staleTimeMs ?? DEFAULT_QUERY_STALE_TIME_MS,
                gcTime: options.gcTimeMs ?? DEFAULT_QUERY_GC_TIME_MS,
                refetchOnWindowFocus: options.refetchOnWindowFocus ?? false,
                retry: (failureCount, error) => shouldRetryPanelQuery(failureCount, error, maxRetries),
                retryDelay: (attemptIndex) => panelRetryDelayMs(attemptIndex, retryBaseMs, retryMaxMs),
            },
            mutations: {
                // Writes are never retried automatically (prevents duplicate or stale-state writes)
                retry: false,
            },
        },
    });

    if (options.connectivityStore !== undefined) {
        attachQueryConnectivityTracker(queryClient, options.connectivityStore);
    }

    return queryClient;
};

/** Backwards-compatible alias used by the Batch 0B shell stub. */
export const createPanelDefaultQueryClient = (): QueryClient => createPanelQueryClient();
