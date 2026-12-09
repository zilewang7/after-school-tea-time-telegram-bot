import type { QueryClient } from '@tanstack/react-query';
import { describeWriteError, isPanelApiError, type PanelApiClient } from '../../api';
import type {
    ModelCatalogEntryView,
    ModelCatalogPatchRequest,
    ModelCatalogPatchResponse,
    ModelCatalogResponse,
} from '../../contracts';
import { opsQueryKeys } from './ops-api';

/** `PATCH /api/model-catalog/:id` (owner-only; the id is URL-encoded). */
export const patchModelCatalogEntry = (
    api: PanelApiClient,
    modelId: string,
    request: ModelCatalogPatchRequest
): Promise<ModelCatalogPatchResponse> =>
    api.requestJson<ModelCatalogPatchResponse>({
        method: 'PATCH',
        path: `/api/model-catalog/${encodeURIComponent(modelId)}`,
        body: request,
    });

/** Replace one model row in a cached catalog response (no-op when the list is not cached). */
export const withCatalogModel = (
    catalog: ModelCatalogResponse | undefined,
    model: ModelCatalogEntryView,
    catalogVersion?: string
): ModelCatalogResponse | undefined =>
    catalog === undefined
        ? undefined
        : {
              ...catalog,
              catalogVersion: catalogVersion ?? catalog.catalogVersion,
              models: catalog.models.map((entry) => (entry.id === model.id ? model : entry)),
          };

/**
 * Write the server's row into the full catalog cache right away, then refetch every catalog view
 * (enabled-only list, reconciliation) and `/api/me` (menu models depend on `enabled`).
 */
export const applyCatalogPatchResponse = (queryClient: QueryClient, response: ModelCatalogPatchResponse): void => {
    queryClient.setQueryData<ModelCatalogResponse>(opsQueryKeys.modelCatalog(true), (current) =>
        withCatalogModel(current, response.model, response.catalogVersion)
    );
    void queryClient.invalidateQueries({ queryKey: ['panel', 'model-catalog'] });
    void queryClient.invalidateQueries({ queryKey: opsQueryKeys.me() });
};

export const describeCatalogPatchFailure = (error: unknown): string => {
    if (!isPanelApiError(error)) return error instanceof Error ? error.message : '保存失败';
    if (error.code === 'invalid' && error.serverMessage !== null) return error.serverMessage;
    if (error.code === 'not_found') return '模型目录中找不到该模型，请重载目录';
    return describeWriteError(error).message;
};
