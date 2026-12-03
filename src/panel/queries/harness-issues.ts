/**
 * The panel's reads of harness_issues: open counts for the chat list, the
 * chat an `i<issueId>` start target points into, and the issue page.
 */
import { HarnessIssue } from '../../db/harnessIssueDTO.js';
import {
    countOpenHarnessIssuesByChat,
    countPanelHarnessIssuesByStatus,
    findHarnessIssuesByIds,
    listPanelHarnessIssuePageIds,
} from '../../db/queries/harness-issues.js';
import {
    toHarnessIssueRecord,
    toHarnessIssueStats,
    type HarnessIssueKind,
    type HarnessIssueRecord,
    type HarnessIssueSeverity,
    type HarnessIssueSource,
    type HarnessIssueStats,
    type HarnessIssueStatus,
} from '../../services/harness-issue-service.js';

/** Open issues per chat; chats without any are absent */
export const countOpenIssuesByChat = (): Promise<Map<number, number>> => countOpenHarnessIssuesByChat();

/** null when the issue does not exist or belongs to no chat */
export const findIssueChatId = async (issueId: number): Promise<number | null> => {
    const issue = await HarnessIssue.findByPk(issueId, { attributes: ['id', 'chatId'] });
    return issue?.chatId ?? null;
};

export interface PanelIssueFilters {
    readonly status?: HarnessIssueStatus;
    readonly kind?: HarnessIssueKind;
    readonly severity?: HarnessIssueSeverity;
    readonly source?: HarnessIssueSource;
    readonly chatId?: number;
    /** Found literally in the title or body (LIKE with its wildcards escaped) */
    readonly keyword?: string;
}

export interface PanelIssueQuery {
    /** null = every issue, those without a chat included (the owner); otherwise only these chats' */
    readonly visibleChatIds: readonly number[] | null;
    readonly filters: PanelIssueFilters;
    readonly limit: number;
    readonly offset: number;
}

export interface PanelIssuePage {
    /** Open issues first, then newest first */
    readonly records: readonly HarnessIssueRecord[];
    /** Issues matching every filter: what the pages add up to */
    readonly matched: number;
    /** Per-status counts of the visible issues under every filter except status */
    readonly stats: HarnessIssueStats;
}

const EMPTY_PAGE: PanelIssuePage = { records: [], matched: 0, stats: toHarnessIssueStats([]) };

/**
 * The issue page of one panel user: only `visibleChatIds` (all issues when
 * null), filtered, open first then newest first. Counts come from the same
 * scope, so nobody learns how many issues other chats have.
 */
export const listHarnessIssuesForPanel = async (query: PanelIssueQuery): Promise<PanelIssuePage> => {
    if (query.visibleChatIds !== null && query.visibleChatIds.length === 0) return EMPTY_PAGE;

    const [statusCounts, ids] = await Promise.all([
        countPanelHarnessIssuesByStatus(query),
        listPanelHarnessIssuePageIds(query),
    ]);
    const stats = toHarnessIssueStats(statusCounts);
    const status = query.filters.status;
    const matched = status === undefined ? stats.total : stats.byStatus[status];
    if (ids.length === 0) return { records: [], matched, stats };

    // Rows through the model, so dates and defaults are typed; then back into page order
    const rows = await findHarnessIssuesByIds(ids);
    const recordsById = new Map(rows.map((row) => [row.id, toHarnessIssueRecord(row)]));
    const records = ids.flatMap((id) => {
        const record = recordsById.get(id);
        return record === undefined ? [] : [record];
    });
    return { records, matched, stats };
};
