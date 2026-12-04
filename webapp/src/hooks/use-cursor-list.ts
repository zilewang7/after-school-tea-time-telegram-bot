import { useCallback, useEffect, useMemo, useReducer } from 'react';
import { getWithRetry } from '../api';
import type { ApiResult } from '../api';
import type { SnapshotStore } from '../snapshot-store';
import { createCursorListReducer, initialCursorListState } from './cursor-list-state';
import type { CursorListData, CursorListPage, CursorListState } from './cursor-list-state';

export interface CursorListSnapshotConfig<TItem, TCursor, TParams, TMeta> {
    readonly key: string;
    readonly store: SnapshotStore<CursorListData<TItem, TCursor, TParams, TMeta>>;
}

export interface UseCursorListOptions<TItem, TCursor, TParams, TMeta = undefined> {
    readonly initialParams: TParams;
    readonly initialCursor: TCursor;
    readonly fetchPage: (
        params: TParams,
        cursor: TCursor,
        signal: AbortSignal
    ) => Promise<ApiResult<CursorListPage<TItem, TCursor, TMeta>>>;
    readonly itemKey: (item: TItem) => string | number;
    readonly snapshot?: CursorListSnapshotConfig<TItem, TCursor, TParams, TMeta>;
}

export interface CursorListHandle<TItem, TCursor, TParams, TMeta = undefined> {
    readonly state: CursorListState<TItem, TCursor, TParams, TMeta>;
    readonly setParams: (params: TParams) => void;
    readonly loadMore: () => void;
    readonly retry: () => void;
    readonly reload: () => void;
}

/**
 * Shared cursor/offset pagination hook with AbortController cancellation,
 * retry-on-transient-failure, deduplication, and optional history snapshot persistence.
 */
export const useCursorList = <TItem, TCursor, TParams, TMeta = undefined>({
    initialParams,
    initialCursor,
    fetchPage,
    itemKey,
    snapshot,
}: UseCursorListOptions<TItem, TCursor, TParams, TMeta>): CursorListHandle<TItem, TCursor, TParams, TMeta> => {
    const reducer = useMemo(
        () => createCursorListReducer<TItem, TCursor, TParams, TMeta>(initialCursor, itemKey),
        [initialCursor, itemKey]
    );
    const snapshotKey = snapshot?.key ?? null;
    const snapshotStore = snapshot?.store ?? null;

    const [state, dispatch] = useReducer(reducer, undefined, () =>
        initialCursorListState(
            snapshotKey !== null && snapshotStore !== null ? snapshotStore.read(snapshotKey) : null,
            initialParams,
            initialCursor
        )
    );

    useEffect(() => {
        const request = state.request;
        if (request === null) return;
        const controller = new AbortController();
        void getWithRetry(
            (signal) => fetchPage(request.params, request.cursor, signal),
            controller.signal
        ).then((result) => {
            if (result === null) return;
            if (result.ok) dispatch({ type: 'pageLoaded', request, page: result.data });
            else dispatch({ type: 'pageFailed', request, failure: result.failure });
        });
        return () => controller.abort();
    }, [fetchPage, state.request]);

    useEffect(() => {
        if (state.data !== null && snapshotKey !== null && snapshotStore !== null) {
            snapshotStore.write(snapshotKey, state.data);
        }
    }, [snapshotKey, snapshotStore, state.data]);

    const setParams = useCallback((params: TParams) => dispatch({ type: 'paramsChanged', params }), []);
    const loadMore = useCallback(() => dispatch({ type: 'moreRequested' }), []);
    const retry = useCallback(() => dispatch({ type: 'retried' }), []);
    const reload = useCallback(() => dispatch({ type: 'reloaded' }), []);

    return useMemo(
        () => ({ state, setParams, loadMore, retry, reload }),
        [state, setParams, loadMore, retry, reload]
    );
};
