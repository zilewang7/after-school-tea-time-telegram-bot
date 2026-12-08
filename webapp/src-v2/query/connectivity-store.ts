import type { QueryClient } from '@tanstack/react-query';
import { describeReadError, isPanelApiError } from '../api';

export interface ConnectivitySnapshot {
    readonly isUnreachable: boolean;
    readonly bannerMessage: string | null;
}

const REACHABLE_SNAPSHOT: ConnectivitySnapshot = {
    isUnreachable: false,
    bannerMessage: null,
};

/**
 * Tracks queries currently failing due to network/proxy unreachability so the
 * shell can display a single global "bot unreachable" banner via useSyncExternalStore.
 */
export class ConnectivityStore {
    private readonly unreachableQueries = new Map<string, string>();
    private readonly listeners = new Set<() => void>();
    private snapshot: ConnectivitySnapshot = REACHABLE_SNAPSHOT;

    getSnapshot = (): ConnectivitySnapshot => this.snapshot;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    markUnreachable(key: string, message: string): void {
        if (this.unreachableQueries.get(key) === message) return;
        this.unreachableQueries.set(key, message);
        this.publish();
    }

    clearUnreachable(key: string): void {
        if (this.unreachableQueries.delete(key)) {
            this.publish();
        }
    }

    reset(): void {
        if (this.unreachableQueries.size === 0) return;
        this.unreachableQueries.clear();
        this.publish();
    }

    private publish(): void {
        const [firstMessage] = this.unreachableQueries.values();
        this.snapshot =
            firstMessage === undefined
                ? REACHABLE_SNAPSHOT
                : { isUnreachable: true, bannerMessage: firstMessage };
        for (const listener of this.listeners) {
            listener();
        }
    }
}

export const createConnectivityStore = (): ConnectivityStore => new ConnectivityStore();

/** Subscribe to a QueryClient's QueryCache to keep ConnectivityStore automatically synchronized. */
export const attachQueryConnectivityTracker = (
    queryClient: QueryClient,
    store: ConnectivityStore
): (() => void) =>
    queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryHash;
        if (event.type === 'removed') {
            store.clearUnreachable(key);
            return;
        }
        if (event.type !== 'updated') return;
        const { status, error, fetchFailureReason } = event.query.state;
        const activeError = fetchFailureReason ?? error;
        if (status === 'success') {
            store.clearUnreachable(key);
            return;
        }
        if (isPanelApiError(activeError) && activeError.isUnreachable()) {
            store.markUnreachable(key, describeReadError(activeError));
        } else if (activeError === null) {
            store.clearUnreachable(key);
        }
    });
