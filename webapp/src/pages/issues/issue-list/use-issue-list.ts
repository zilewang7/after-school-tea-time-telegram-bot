import { useCallback, useMemo } from 'react';
import { useLocation } from 'react-router';
import type { ApiResult, IssueSummary } from '../../../api';
import { useApi } from '../../../context/panel-context';
import type { CursorListPage, CursorListState } from '../../../hooks/cursor-list-state';
import { useCursorList } from '../../../hooks/use-cursor-list';
import { DEFAULT_ISSUE_FILTERS, issueListQueryOf } from './issue-filters';
import type { IssueFilters } from './issue-filters';
import { issueListSnapshots } from './issue-list-snapshots';
import type { IssueListMeta } from './issue-list-snapshots';

export type IssueListState = CursorListState<IssueSummary, number, IssueFilters, IssueListMeta>;

export interface IssueList {
    state: IssueListState;
    setFilters: (filters: IssueFilters) => void;
    loadMore: () => void;
    retry: () => void;
}

const issueKey = (issue: IssueSummary): number => issue.id;

/**
 * One issue list with filters and offset pages. Its rows are kept per history
 * entry, so when Back returns here they show at once (no request) and the
 * scroll position comes back with them.
 *
 * `scopeChatId` pins the list to a chat (a chat's tab); null lists every visible issue.
 */
export const useIssueList = (scopeChatId: number | null): IssueList => {
    const api = useApi();
    const { key: entryKey } = useLocation();
    const snapshot = useMemo(
        () => ({ key: `${entryKey}:${scopeChatId ?? 'home'}`, store: issueListSnapshots }),
        [entryKey, scopeChatId]
    );
    const fetchPage = useCallback(
        async (
            filters: IssueFilters,
            offset: number,
            signal: AbortSignal
        ): Promise<ApiResult<CursorListPage<IssueSummary, number, IssueListMeta>>> => {
            const result = await api.getIssues(issueListQueryOf(scopeChatId, filters, offset), signal);
            if (!result.ok) return result;
            return {
                ok: true,
                data: {
                    items: result.data.issues,
                    nextCursor: result.data.nextOffset,
                    meta: { matched: result.data.matched, stats: result.data.stats },
                },
            };
        },
        [api, scopeChatId]
    );

    const { state, setParams, loadMore, retry } = useCursorList<IssueSummary, number, IssueFilters, IssueListMeta>({
        initialParams: DEFAULT_ISSUE_FILTERS,
        initialCursor: 0,
        fetchPage,
        itemKey: issueKey,
        snapshot,
    });

    return useMemo(() => ({ state, setFilters: setParams, loadMore, retry }), [state, setParams, loadMore, retry]);
};
