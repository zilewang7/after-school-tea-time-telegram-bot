import type { PanelApiClient } from '../../api';
import type {
    StudioCancelResponse,
    StudioGalleryResponse,
    StudioGenerateRequest,
    StudioJobResponse,
    StudioMediaKind,
    StudioMetaResponse,
} from '../../contracts';

export type StudioGalleryKindFilter = StudioMediaKind | 'all';

export interface StudioGalleryQuery {
    readonly kind: StudioGalleryKindFilter;
    readonly mineOnly: boolean;
    readonly beforeId: number | null;
    readonly limit: number;
}

const studioBasePath = (chatId: number): string => `/api/chats/${chatId}/studio`;

/** GET /api/chats/:chatId/studio/meta */
export const getStudioMeta = (
    api: PanelApiClient,
    chatId: number,
    signal?: AbortSignal
): Promise<StudioMetaResponse> =>
    api.requestJson<StudioMetaResponse>({ method: 'GET', path: `${studioBasePath(chatId)}/meta`, signal });

/** POST /api/chats/:chatId/studio/generate (202 with the queued job) */
export const submitStudioGeneration = (
    api: PanelApiClient,
    chatId: number,
    body: StudioGenerateRequest,
    signal?: AbortSignal
): Promise<StudioJobResponse> =>
    api.requestJson<StudioJobResponse>({
        method: 'POST',
        path: `${studioBasePath(chatId)}/generate`,
        body,
        signal,
    });

/** GET /api/chats/:chatId/studio/jobs/:jobId */
export const getStudioJob = (
    api: PanelApiClient,
    chatId: number,
    jobId: string,
    signal?: AbortSignal
): Promise<StudioJobResponse> =>
    api.requestJson<StudioJobResponse>({
        method: 'GET',
        path: `${studioBasePath(chatId)}/jobs/${encodeURIComponent(jobId)}`,
        signal,
    });

/** POST /api/chats/:chatId/studio/jobs/:jobId/cancel */
export const cancelStudioJob = (
    api: PanelApiClient,
    chatId: number,
    jobId: string,
    signal?: AbortSignal
): Promise<StudioCancelResponse> =>
    api.requestJson<StudioCancelResponse>({
        method: 'POST',
        path: `${studioBasePath(chatId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
        signal,
    });

export const buildStudioGalleryPath = (chatId: number, query: StudioGalleryQuery): string => {
    const params = new URLSearchParams();
    params.set('kind', query.kind);
    if (query.mineOnly) params.set('mineOnly', '1');
    if (query.beforeId !== null) params.set('beforeId', String(query.beforeId));
    params.set('limit', String(query.limit));
    return `${studioBasePath(chatId)}/gallery?${params.toString()}`;
};

/** GET /api/chats/:chatId/studio/gallery?kind=&mineOnly=1&beforeId=&limit= */
export const getStudioGallery = (
    api: PanelApiClient,
    chatId: number,
    query: StudioGalleryQuery,
    signal?: AbortSignal
): Promise<StudioGalleryResponse> =>
    api.requestJson<StudioGalleryResponse>({
        method: 'GET',
        path: buildStudioGalleryPath(chatId, query),
        signal,
    });
