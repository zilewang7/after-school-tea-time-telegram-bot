import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { QueryClientProvider, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { PanelApiClient } from '../api';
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
}

const PanelQueryContext = createContext<PanelQueryContextValue | null>(null);

export interface PanelQueryProviderProps {
    readonly queryClient: QueryClient;
    readonly api: PanelApiClient;
    readonly connectivityStore?: ConnectivityStore;
    readonly children: ReactNode;
}

/** Provides TanStack QueryClient, PanelApiClient, and ConnectivityStore to v2 feature views. */
export const PanelQueryProvider = ({
    queryClient,
    api,
    connectivityStore,
    children,
}: PanelQueryProviderProps) => {
    const resolvedStore = useMemo(
        () => connectivityStore ?? createConnectivityStore(),
        [connectivityStore]
    );
    const contextValue = useMemo<PanelQueryContextValue>(
        () => ({ api, connectivityStore: resolvedStore }),
        [api, resolvedStore]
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
