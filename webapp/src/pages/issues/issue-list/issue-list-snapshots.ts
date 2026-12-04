import type { IssueDetail, IssueStats, IssueSummary } from '../../../api';
import type { CursorListData } from '../../../hooks/cursor-list-state';
import { createSnapshotStore } from '../../../snapshot-store';
import type { IssueFilters } from './issue-filters';

export interface IssueListMeta {
    readonly matched: number;
    readonly stats: IssueStats;
}

/** Rows on screen, with the filters and stats they were loaded for */
export type IssueListData = CursorListData<IssueSummary, number, IssueFilters, IssueListMeta>;

const SNAPSHOT_CAPACITY = 20;

// One store for both issue lists (home and per chat); the detail and new-issue pages edit it too
export const issueListSnapshots = createSnapshotStore<IssueListData>(SNAPSHOT_CAPACITY);

/** The list row of a loaded issue */
export const summaryOfIssue = (issue: IssueDetail): IssueSummary => ({
    id: issue.id,
    status: issue.status,
    kind: issue.kind,
    severity: issue.severity,
    title: issue.title,
    source: issue.source,
    toolName: issue.toolName,
    chat: issue.chat,
    createdBy: issue.createdBy,
    hasNote: issue.hasNote,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
});

/** Shows an edit made on the detail page in every list that Back may return to */
export const patchIssueInListSnapshots = (issue: IssueSummary): void =>
    issueListSnapshots.updateAll((data) => ({
        ...data,
        items: data.items.map((row) => (row.id === issue.id ? issue : row)),
    }));

/** A new issue changes every list; they load fresh the next time they are shown */
export const clearIssueListSnapshots = (): void => issueListSnapshots.clear();
