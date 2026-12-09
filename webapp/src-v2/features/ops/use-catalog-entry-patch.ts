import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
    ModelCatalogEntryView,
    ModelCatalogPatchResponse,
    ModelCatalogPriceOverrideInput,
    ModelCatalogResponse,
} from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { opsQueryKeys } from './ops-api';
import {
    applyCatalogPatchResponse,
    describeCatalogPatchFailure,
    patchModelCatalogEntry,
    withCatalogModel,
} from './ops-catalog-patch';

interface ToggleContext {
    readonly previous: ModelCatalogResponse | undefined;
}

export interface CatalogEntryPatchState {
    readonly togglePending: boolean;
    readonly pricePending: boolean;
    readonly errorMessage: string | null;
    readonly lastResult: ModelCatalogPatchResponse | null;
    readonly clearError: () => void;
    /** Disabling asks an L2 confirmation first; the list flips optimistically and rolls back on failure. */
    readonly setEnabled: (enabled: boolean) => Promise<void>;
    readonly savePriceOverride: (priceOverride: ModelCatalogPriceOverrideInput) => Promise<boolean>;
}

/** Owner-only inline writes for one model catalog row (`enabled` toggle and manual price override). */
export const useCatalogEntryPatch = (entry: ModelCatalogEntryView): CatalogEntryPatchState => {
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [lastResult, setLastResult] = useState<ModelCatalogPatchResponse | null>(null);
    const catalogKey = opsQueryKeys.modelCatalog(true);

    const handleSuccess = useCallback(
        (response: ModelCatalogPatchResponse) => {
            host.ui.haptic.notify('success');
            setErrorMessage(null);
            setLastResult(response);
            applyCatalogPatchResponse(queryClient, response);
        },
        [host, queryClient]
    );

    const toggleMutation = useMutation<ModelCatalogPatchResponse, unknown, boolean, ToggleContext>({
        mutationFn: (enabled) => patchModelCatalogEntry(api, entry.id, { enabled }),
        onMutate: async (enabled) => {
            await queryClient.cancelQueries({ queryKey: catalogKey });
            const previous = queryClient.getQueryData<ModelCatalogResponse>(catalogKey);
            queryClient.setQueryData<ModelCatalogResponse>(catalogKey, withCatalogModel(previous, { ...entry, enabled }));
            return { previous };
        },
        onError: (error, _enabled, context) => {
            if (context?.previous !== undefined) queryClient.setQueryData(catalogKey, context.previous);
            host.ui.haptic.notify('error');
            setErrorMessage(describeCatalogPatchFailure(error));
        },
        onSuccess: handleSuccess,
    });

    const priceMutation = useMutation({
        mutationFn: (priceOverride: ModelCatalogPriceOverrideInput) =>
            patchModelCatalogEntry(api, entry.id, { priceOverride }),
        onError: (error) => {
            host.ui.haptic.notify('error');
            setErrorMessage(describeCatalogPatchFailure(error));
        },
        onSuccess: handleSuccess,
    });

    const { mutateAsync: mutateToggle, isPending: togglePending } = toggleMutation;
    const { mutateAsync: mutatePrice, isPending: pricePending } = priceMutation;

    const setEnabled = useCallback(
        async (enabled: boolean) => {
            if (togglePending) return;
            if (!enabled) {
                const confirmation = await host.ui.confirm({
                    title: `停用 ${entry.label}`,
                    message: `停用后 ${entry.id} 不再出现在模型菜单里（目录保留为参考行，可随时重新启用）。`,
                    confirmLabel: '停用模型',
                    cancelLabel: '取消',
                    intent: 'destructive',
                    level: 'L2',
                });
                if (!confirmation.confirmed) return;
            } else {
                host.ui.haptic.impact('light');
            }
            // Failure is surfaced through `errorMessage` by the mutation's onError.
            await mutateToggle(enabled).catch(() => undefined);
        },
        [entry.id, entry.label, host, mutateToggle, togglePending]
    );

    const savePriceOverride = useCallback(
        async (priceOverride: ModelCatalogPriceOverrideInput): Promise<boolean> => {
            try {
                await mutatePrice(priceOverride);
                return true;
            } catch {
                return false;
            }
        },
        [mutatePrice]
    );

    const clearError = useCallback(() => setErrorMessage(null), []);

    return useMemo(
        () => ({
            togglePending,
            pricePending,
            errorMessage,
            lastResult,
            clearError,
            setEnabled,
            savePriceOverride,
        }),
        [
            togglePending,
            pricePending,
            errorMessage,
            lastResult,
            clearError,
            setEnabled,
            savePriceOverride,
        ]
    );
};
