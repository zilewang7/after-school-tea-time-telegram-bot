import { match } from 'ts-pattern';
import type { ApiFailure } from '../api';

export type CursorPageKind = 'first' | 'next';

export interface CursorPageRequest<TCursor, TParams> {
    readonly kind: CursorPageKind;
    readonly params: TParams;
    readonly cursor: TCursor;
}

export interface CursorListPage<TItem, TCursor, TMeta = undefined> {
    readonly items: readonly TItem[];
    readonly nextCursor: TCursor | null;
    readonly meta: TMeta;
}

export interface CursorListData<TItem, TCursor, TParams, TMeta = undefined> {
    readonly params: TParams;
    readonly items: TItem[];
    readonly nextCursor: TCursor | null;
    readonly meta: TMeta;
}

export interface CursorListState<TItem, TCursor, TParams, TMeta = undefined> {
    readonly params: TParams;
    readonly data: CursorListData<TItem, TCursor, TParams, TMeta> | null;
    // A fresh object per request so responses to replaced requests are dropped
    readonly request: CursorPageRequest<TCursor, TParams> | null;
    readonly failure: { readonly kind: CursorPageKind; readonly failure: ApiFailure } | null;
}

export type CursorListAction<TItem, TCursor, TParams, TMeta = undefined> =
    | { readonly type: 'paramsChanged'; readonly params: TParams }
    | { readonly type: 'moreRequested' }
    | { readonly type: 'retried' }
    | { readonly type: 'reloaded' }
    | {
          readonly type: 'pageLoaded';
          readonly request: CursorPageRequest<TCursor, TParams>;
          readonly page: CursorListPage<TItem, TCursor, TMeta>;
      }
    | {
          readonly type: 'pageFailed';
          readonly request: CursorPageRequest<TCursor, TParams>;
          readonly failure: ApiFailure;
      };

const firstPageRequest = <TCursor, TParams>(
    params: TParams,
    initialCursor: TCursor
): CursorPageRequest<TCursor, TParams> => ({
    kind: 'first',
    params,
    cursor: initialCursor,
});

const nextPageRequest = <TItem, TCursor, TParams, TMeta>(
    data: CursorListData<TItem, TCursor, TParams, TMeta>
): CursorPageRequest<TCursor, TParams> | null =>
    data.nextCursor === null ? null : { kind: 'next', params: data.params, cursor: data.nextCursor };

/** Restores a snapshot without fetching; otherwise schedules the first page */
export const initialCursorListState = <TItem, TCursor, TParams, TMeta = undefined>(
    snapshot: CursorListData<TItem, TCursor, TParams, TMeta> | null,
    initialParams: TParams,
    initialCursor: TCursor
): CursorListState<TItem, TCursor, TParams, TMeta> =>
    snapshot === null
        ? {
              params: initialParams,
              data: null,
              request: firstPageRequest(initialParams, initialCursor),
              failure: null,
          }
        : {
              params: snapshot.params,
              data: snapshot,
              request: null,
              failure: null,
          };

const appendUnique = <TItem>(
    existing: readonly TItem[],
    incoming: readonly TItem[],
    itemKey: (item: TItem) => string | number
): TItem[] => {
    const seen = new Set(existing.map(itemKey));
    return [...existing, ...incoming.filter((item) => !seen.has(itemKey(item)))];
};

/** Pure reducer factory shared by Audit, Conversations, and Issues paginated lists */
export const createCursorListReducer = <TItem, TCursor, TParams, TMeta = undefined>(
    initialCursor: TCursor,
    itemKey: (item: TItem) => string | number
) => {
    const retryRequest = (
        state: CursorListState<TItem, TCursor, TParams, TMeta>
    ): CursorPageRequest<TCursor, TParams> => {
        const failedNext =
            state.failure?.kind === 'next' && state.data !== null ? nextPageRequest(state.data) : null;
        return failedNext ?? firstPageRequest(state.params, initialCursor);
    };

    const loadedData = (
        state: CursorListState<TItem, TCursor, TParams, TMeta>,
        request: CursorPageRequest<TCursor, TParams>,
        page: CursorListPage<TItem, TCursor, TMeta>
    ): CursorListData<TItem, TCursor, TParams, TMeta> => ({
        params: request.params,
        items:
            request.kind === 'next' && state.data !== null
                ? appendUnique(state.data.items, page.items, itemKey)
                : [...page.items],
        nextCursor: page.nextCursor,
        meta: page.meta,
    });

    return (
        state: CursorListState<TItem, TCursor, TParams, TMeta>,
        action: CursorListAction<TItem, TCursor, TParams, TMeta>
    ): CursorListState<TItem, TCursor, TParams, TMeta> =>
        match(action)
            .returnType<CursorListState<TItem, TCursor, TParams, TMeta>>()
            // Parameter/filter change preempts any in-flight request
            .with({ type: 'paramsChanged' }, ({ params }) => ({
                ...state,
                params,
                request: firstPageRequest(params, initialCursor),
                failure: null,
            }))
            .with({ type: 'moreRequested' }, () => {
                const request = state.request === null && state.data !== null ? nextPageRequest(state.data) : null;
                return request === null ? state : { ...state, request, failure: null };
            })
            .with({ type: 'retried' }, () =>
                state.request === null ? { ...state, request: retryRequest(state), failure: null } : state
            )
            // Background refresh of the first page while keeping existing rows visible
            .with({ type: 'reloaded' }, () =>
                state.request === null
                    ? { ...state, request: firstPageRequest(state.params, initialCursor), failure: null }
                    : state
            )
            // Drop answers to superseded requests
            .with({ type: 'pageLoaded' }, ({ request, page }) =>
                state.request === request
                    ? { ...state, data: loadedData(state, request, page), request: null, failure: null }
                    : state
            )
            .with({ type: 'pageFailed' }, ({ request, failure }) =>
                state.request === request
                    ? { ...state, request: null, failure: { kind: request.kind, failure } }
                    : state
            )
            .exhaustive();
};
