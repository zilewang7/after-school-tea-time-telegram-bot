/**
 * Offline unit tests for the unified cursor pagination reducer (`cursor-list-state.ts`).
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import type { ApiFailure } from '../../webapp/src/api/client.ts';
import {
    createCursorListReducer,
    initialCursorListState,
} from '../../webapp/src/hooks/cursor-list-state.ts';
import type { CursorListData } from '../../webapp/src/hooks/cursor-list-state.ts';

interface Row {
    readonly id: number;
    readonly title: string;
}

interface Filter {
    readonly openOnly: boolean;
}

const reducer = createCursorListReducer<Row, number | null, Filter, { matched: number }>(
    null,
    (row) => row.id
);

const networkFailure: ApiFailure = { kind: 'network' };

const results: CaseResult[] = [];

results.push(await runCase('initial state schedules first page when snapshot is absent and restores immediately when present', () => {
    const fresh = initialCursorListState<Row, number | null, Filter, { matched: number }>(
        null,
        { openOnly: true },
        null
    );
    expect(fresh.data === null && fresh.request?.kind === 'first' && fresh.request.cursor === null, 'fresh schedules first');

    const snapshot: CursorListData<Row, number | null, Filter, { matched: number }> = {
        params: { openOnly: false },
        items: [{ id: 1, title: 'cached' }],
        nextCursor: 1,
        meta: { matched: 2 },
    };
    const restored = initialCursorListState(snapshot, { openOnly: true }, null);
    expect(
        restored.data === snapshot && restored.request === null && restored.params.openOnly === false,
        'snapshot skips initial request and restores params'
    );
}));

results.push(await runCase('loadMore deduplicates shifted items and stops when nextCursor is null', () => {
    let state = initialCursorListState<Row, number | null, Filter, { matched: number }>(
        null,
        { openOnly: true },
        null
    );
    const firstReq = state.request!;
    state = reducer(state, {
        type: 'pageLoaded',
        request: firstReq,
        page: {
            items: [
                { id: 10, title: 'a' },
                { id: 9, title: 'b' },
            ],
            nextCursor: 9,
            meta: { matched: 3 },
        },
    });
    expect(state.data?.items.length === 2 && state.request === null, 'first page loaded');

    state = reducer(state, { type: 'moreRequested' });
    expect(state.request?.kind === 'next' && state.request.cursor === 9, 'next page uses cursor 9');
    const nextReq = state.request!;
    state = reducer(state, {
        type: 'pageLoaded',
        request: nextReq,
        page: {
            items: [
                { id: 9, title: 'b duplicate' },
                { id: 8, title: 'c' },
            ],
            nextCursor: null,
            meta: { matched: 3 },
        },
    });
    expect(
        state.data?.items.map((r) => r.id).join(',') === '10,9,8' && state.data.nextCursor === null,
        'duplicate id 9 skipped and cursor cleared'
    );

    const noMore = reducer(state, { type: 'moreRequested' });
    expect(noMore === state, 'moreRequested with null cursor is a no-op');
}));

results.push(await runCase('paramsChanged preempts in-flight request and drops stale responses', () => {
    let state = initialCursorListState<Row, number | null, Filter, { matched: number }>(
        null,
        { openOnly: true },
        null
    );
    const staleReq = state.request!;
    state = reducer(state, { type: 'paramsChanged', params: { openOnly: false } });
    const freshReq = state.request!;
    expect(freshReq !== staleReq && state.params.openOnly === false, 'new request replaces old');

    const afterStale = reducer(state, {
        type: 'pageLoaded',
        request: staleReq,
        page: { items: [{ id: 99, title: 'stale' }], nextCursor: null, meta: { matched: 1 } },
    });
    expect(afterStale === state, 'stale response ignored');

    const afterFresh = reducer(state, {
        type: 'pageLoaded',
        request: freshReq,
        page: { items: [{ id: 1, title: 'fresh' }], nextCursor: null, meta: { matched: 1 } },
    });
    expect(afterFresh.data?.items[0]?.id === 1 && afterFresh.request === null, 'fresh response applied');
}));

results.push(await runCase('reloaded keeps existing rows visible and retried retries only the failed page kind', () => {
    let state = initialCursorListState<Row, number | null, Filter, { matched: number }>(
        null,
        { openOnly: true },
        null
    );
    state = reducer(state, {
        type: 'pageLoaded',
        request: state.request!,
        page: { items: [{ id: 5, title: 'existing' }], nextCursor: 5, meta: { matched: 2 } },
    });

    // Next-page failure -> retry retries next page with cursor 5
    state = reducer(state, { type: 'moreRequested' });
    const failedNext = state.request!;
    state = reducer(state, { type: 'pageFailed', request: failedNext, failure: networkFailure });
    expect(state.failure?.kind === 'next' && state.data?.items.length === 1, 'rows stay on next failure');

    state = reducer(state, { type: 'retried' });
    expect(state.request?.kind === 'next' && state.request.cursor === 5, 'retried retries next page');
    state = reducer(state, {
        type: 'pageLoaded',
        request: state.request!,
        page: { items: [{ id: 4, title: 'older' }], nextCursor: null, meta: { matched: 2 } },
    });

    // Reload refreshes first page while keeping data on screen
    state = reducer(state, { type: 'reloaded' });
    expect(state.request?.kind === 'first' && state.data?.items.length === 2, 'reloaded keeps existing data');
}));

reportResults(results);
