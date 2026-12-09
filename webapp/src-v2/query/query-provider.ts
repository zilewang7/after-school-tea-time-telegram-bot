import {
    createContext,
    createElement,
    useContext,
    useEffect,
    useMemo,
    useSyncExternalStore,
    type ReactNode,
} from 'react';
import { QueryClientProvider, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { PanelApiClient } from '../api';
import { createRealtimeManager, type RealtimeManager } from '../realtime';
import {
    createChatSettingsMutationOptions,
    type ChatSettingsMutationCallbacks,
} from './chat-settings-mutation';
import {
    createConnectivityStore,
    type ConnectivitySnapshot,
    type ConnectivityStore,
} from './connectivity-store';

interface PanelQueryContextValue {
    readonly api: PanelApiClient;
    readonly connectivityStore: ConnectivityStore;
    readonly realtimeManager: RealtimeManager;
}

const PanelQueryContext = createContext<PanelQueryContextValue | null>(null);

export interface PanelQueryProviderProps {
    readonly queryClient: QueryClient;
    readonly api: PanelApiClient;
    readonly connectivityStore?: ConnectivityStore;
    /** App-wide single SSE/polling transport; created from `api` when omitted. */
    readonly realtimeManager?: RealtimeManager;
    readonly children: ReactNode;
}

/**
 * Provides TanStack QueryClient, PanelApiClient, ConnectivityStore and the shared
 * RealtimeManager (one `/api/events` connection per tab) to v2 feature views.
 */
export const PanelQueryProvider = ({
    queryClient,
    api,
    connectivityStore,
    realtimeManager,
    children,
}: PanelQueryProviderProps) => {
    const resolvedStore = useMemo(
        () => connectivityStore ?? createConnectivityStore(),
        [connectivityStore]
    );
    const resolvedRealtimeManager = useMemo(
        () => realtimeManager ?? createRealtimeManager({ api }),
        [api, realtimeManager]
    );
    // An idle manager holds no listeners or timers, so it is never disposed (StrictMode remounts reuse
    // it). On unmount, skip the unsubscribe grace delay once children have unsubscribed.
    useEffect(() => {
        if (realtimeManager !== undefined) return undefined;
        return () => {
            queueMicrotask(() => resolvedRealtimeManager.closeIfIdle());
        };
    }, [realtimeManager, resolvedRealtimeManager]);
    const contextValue = useMemo<PanelQueryContextValue>(
        () => ({ api, connectivityStore: resolvedStore, realtimeManager: resolvedRealtimeManager }),
        [api, resolvedStore, resolvedRealtimeManager]
    );

    return createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(PanelQueryContext.Provider, { value: contextValue }, children)
    );
};

export const usePanelApi = (): PanelApiClient => {
    const context = useContext(PanelQueryContext);
    if (context === null) {
        throw new Error('usePanelApi must be used inside PanelQueryProvider');
    }
    return context.api;
};

/** Shared app-level RealtimeManager for `useLiveResource` subscriptions. */
export const usePanelRealtime = (): RealtimeManager => {
    const context = useContext(PanelQueryContext);
    if (context === null) {
        throw new Error('usePanelRealtime must be used inside PanelQueryProvider');
    }
    return context.realtimeManager;
};

export const useConnectivitySnapshot = (): ConnectivitySnapshot => {
    const context = useContext(PanelQueryContext);
    if (context === null) {
        throw new Error('useConnectivitySnapshot must be used inside PanelQueryProvider');
    }
    return useSyncExternalStore(
        context.connectivityStore.subscribe,
        context.connectivityStore.getSnapshot,
        context.connectivityStore.getSnapshot
    );
};

export interface UsePatchChatSettingsMutationOptions extends ChatSettingsMutationCallbacks {
    /** Optional explicit API client override (defaults to PanelQueryProvider context). */
    readonly api?: PanelApiClient;
}

/**
 * Serialized optimistic-lock mutation hook for `PATCH /api/chats/:chatId/settings`.
 * Rapid concurrent calls execute strictly FIFO under `scope: { id: 'chat-settings:<chatId>' }`.
 */
export const usePatchChatSettingsMutation = (
    chatId: number,
    options: UsePatchChatSettingsMutationOptions = {}
) => {
    const queryClient = useQueryClient();
    const context = useContext(PanelQueryContext);
    const resolvedApi = options.api ?? context?.api;
    if (resolvedApi === undefined) {
        throw new Error('usePatchChatSettingsMutation requires PanelQueryProvider or an explicit api option');
    }

    const { onSuccess, onConflict, onError } = options;
    const callbacks = useMemo<ChatSettingsMutationCallbacks>(
        () => ({ onSuccess, onConflict, onError }),
        [onSuccess, onConflict, onError]
    );

    const mutationOpts = useMemo(
        () =>
            createChatSettingsMutationOptions({
                queryClient,
                api: resolvedApi,
                chatId,
                callbacks,
            }),
        [queryClient, resolvedApi, chatId, callbacks]
    );

    return useMutation(mutationOpts);
};
