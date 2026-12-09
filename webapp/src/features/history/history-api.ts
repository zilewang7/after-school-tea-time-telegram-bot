import type {
    HistoryAroundResponse,
    HistorySearchResponse,
    HistorySendersResponse,
    HistorySqlRequest,
    HistorySqlResponse,
    HistoryStatsResponse,
} from '../../contracts';
import {
    describeReadError,
    describeWriteError,
    isPanelApiError,
    type PanelApiClient,
} from '../../api';

export interface HistorySearchParams {
    readonly q?: string;
    readonly senderId?: number | null;
    readonly start?: number | null;
    readonly end?: number | null;
    readonly ocrOnly?: boolean;
    readonly includeDeleted?: boolean;
    readonly limit?: number;
}

export interface HistoryAroundParams {
    readonly messageId: number;
    readonly before?: number;
    readonly after?: number;
    readonly includeDeleted?: boolean;
}

export const historyQueryKeys = {
    stats: (chatId: number) => ['panel', 'chats', chatId, 'history', 'stats'] as const,
    search: (chatId: number, params: HistorySearchParams) =>
        ['panel', 'chats', chatId, 'history', 'search', params] as const,
    around: (chatId: number, params: HistoryAroundParams) =>
        ['panel', 'chats', chatId, 'history', 'around', params] as const,
    senders: (chatId: number, q: string) =>
        ['panel', 'chats', chatId, 'history', 'senders', q] as const,
} as const;

export const fetchHistoryStats = (
    api: PanelApiClient,
    chatId: number,
    signal?: AbortSignal
): Promise<HistoryStatsResponse> =>
    api.requestJson<HistoryStatsResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/history/stats`,
        signal,
    });

export const searchHistoryArchive = (
    api: PanelApiClient,
    chatId: number,
    params: HistorySearchParams,
    signal?: AbortSignal
): Promise<HistorySearchResponse> => {
    const query = new URLSearchParams();
    const trimmed = params.q?.trim() ?? '';
    if (trimmed !== '') query.set('q', trimmed);
    if (params.senderId !== undefined && params.senderId !== null) {
        query.set('senderId', String(params.senderId));
    }
    if (params.start !== undefined && params.start !== null) {
        query.set('start', String(params.start));
    }
    if (params.end !== undefined && params.end !== null) {
        query.set('end', String(params.end));
    }
    if (params.ocrOnly === true) query.set('ocrOnly', '1');
    if (params.includeDeleted === true) query.set('includeDeleted', '1');
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    const qs = query.toString();
    return api.requestJson<HistorySearchResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/history/search${qs === '' ? '' : `?${qs}`}`,
        signal,
    });
};

export const fetchHistoryAround = (
    api: PanelApiClient,
    chatId: number,
    params: HistoryAroundParams,
    signal?: AbortSignal
): Promise<HistoryAroundResponse> => {
    const query = new URLSearchParams({ messageId: String(params.messageId) });
    if (params.before !== undefined) query.set('before', String(params.before));
    if (params.after !== undefined) query.set('after', String(params.after));
    if (params.includeDeleted === true) query.set('includeDeleted', '1');
    return api.requestJson<HistoryAroundResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/history/around?${query.toString()}`,
        signal,
    });
};

export const findHistorySenders = (
    api: PanelApiClient,
    chatId: number,
    q: string,
    signal?: AbortSignal
): Promise<HistorySendersResponse> => {
    const query = new URLSearchParams({ q: q.trim() });
    return api.requestJson<HistorySendersResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/history/senders?${query.toString()}`,
        signal,
    });
};

export const runHistorySql = (
    api: PanelApiClient,
    chatId: number,
    input: HistorySqlRequest,
    signal?: AbortSignal
): Promise<HistorySqlResponse> =>
    api.requestJson<HistorySqlResponse>({
        method: 'POST',
        path: `/api/chats/${chatId}/history/sql`,
        body: input,
        signal,
    });

export const isHistoryDisabledError = (error: unknown): boolean =>
    isPanelApiError(error) &&
    error.kind === 'http' &&
    (error.detailCode === 'feature_disabled' || error.status === 403);

export const describeHistoryReadError = (error: unknown): string => {
    if (isPanelApiError(error)) return describeReadError(error);
    if (error instanceof Error && error.message !== '') return error.message;
    return '历史检索失败，请稍后重试';
};

export const describeHistorySqlError = (error: unknown): string => {
    if (isPanelApiError(error)) return describeWriteError(error).message;
    if (error instanceof Error && error.message !== '') return error.message;
    return 'SQL 查询执行失败，请稍后重试';
};
