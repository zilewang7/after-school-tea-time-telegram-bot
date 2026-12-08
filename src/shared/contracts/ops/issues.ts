/**
 * Harness issue vocabulary, length limits, and input normalization shared by
 * the model tools, the panel API, and the Mini App issue views.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { ChatType, StartTargetAccess } from '../core/common.js';
import { normalizeLineEndings } from '../core/text.js';

export const HARNESS_ISSUE_KINDS = ['bug', 'improvement', 'feature'] as const;
export type HarnessIssueKind = (typeof HARNESS_ISSUE_KINDS)[number];

export const HARNESS_ISSUE_SEVERITIES = ['low', 'medium', 'high'] as const;
export type HarnessIssueSeverity = (typeof HARNESS_ISSUE_SEVERITIES)[number];

/** What a person triaging the list can set */
export const HARNESS_ISSUE_STATUSES = ['open', 'triaged', 'fixed', 'wontfix', 'duplicate'] as const;
export type HarnessIssueStatus = (typeof HARNESS_ISSUE_STATUSES)[number];

/** Who filed an issue: the model's tool, or a person from the panel */
export const HARNESS_ISSUE_SOURCES = ['model', 'user'] as const;
export type HarnessIssueSource = (typeof HARNESS_ISSUE_SOURCES)[number];

/** The model-facing filter: `closed` covers everything that is not open */
export const HARNESS_ISSUE_STATUS_FILTERS = ['open', 'closed', 'all'] as const;
export type HarnessIssueStatusFilter = (typeof HARNESS_ISSUE_STATUS_FILTERS)[number];

export const HARNESS_ISSUE_TITLE_MAX = 200;
export const HARNESS_ISSUE_BODY_MAX = 4000;
export const HARNESS_ISSUE_NOTE_MAX = 4000;

export const isHarnessIssueKind = (value: string): value is HarnessIssueKind =>
    HARNESS_ISSUE_KINDS.some((kind) => kind === value);

export const isHarnessIssueSeverity = (value: string): value is HarnessIssueSeverity =>
    HARNESS_ISSUE_SEVERITIES.some((severity) => severity === value);

export const isHarnessIssueStatus = (value: string): value is HarnessIssueStatus =>
    HARNESS_ISSUE_STATUSES.some((status) => status === value);

export const isHarnessIssueSource = (value: string): value is HarnessIssueSource =>
    HARNESS_ISSUE_SOURCES.some((source) => source === value);

export const parseHarnessIssueKind = (raw: string): HarnessIssueKind | null =>
    isHarnessIssueKind(raw) ? raw : null;

export const parseHarnessIssueSeverity = (raw: string): HarnessIssueSeverity | null =>
    isHarnessIssueSeverity(raw) ? raw : null;

export const parseHarnessIssueStatus = (raw: string): HarnessIssueStatus | null =>
    isHarnessIssueStatus(raw) ? raw : null;

export const parseHarnessIssueSource = (raw: string): HarnessIssueSource | null =>
    isHarnessIssueSource(raw) ? raw : null;

export interface HarnessIssueInput {
    readonly title: string;
    readonly body: string;
    readonly kind: HarnessIssueKind;
    /** null when not given */
    readonly severity: HarnessIssueSeverity | null;
}

/**
 * Why an input was refused:
 * - missing: title, body or kind is absent, blank or not a string
 * - title_too_long / body_too_long: over the limit after trimming
 * - bad_kind: not bug / improvement / feature
 * - bad_severity: given (not absent, null or blank) but not low / medium / high
 */
export type HarnessIssueInputProblem = 'missing' | 'title_too_long' | 'body_too_long' | 'bad_kind' | 'bad_severity';

export type ParsedHarnessIssueInput =
    | { readonly ok: true; readonly value: HarnessIssueInput }
    | { readonly ok: false; readonly problem: HarnessIssueInputProblem };

const refuse = (problem: HarnessIssueInputProblem): ParsedHarnessIssueInput => ({ ok: false, problem });

/** The trimmed string; null when not a string or blank */
const trimmedString = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
};

type ParsedSeverity = { ok: true; value: HarnessIssueSeverity | null } | { ok: false };

/** Absent, null and blank mean "no severity"; anything else must be on the list */
const parseSeverity = (value: unknown): ParsedSeverity => {
    if (value === undefined || value === null) return { ok: true, value: null };
    if (typeof value !== 'string') return { ok: false };
    const trimmed = value.trim();
    if (trimmed.length === 0) return { ok: true, value: null };
    return isHarnessIssueSeverity(trimmed) ? { ok: true, value: trimmed } : { ok: false };
};

/** Problems are checked in this order: required fields, title, body, kind, severity */
export const parseHarnessIssueInput = (raw: Readonly<Record<string, unknown>>): ParsedHarnessIssueInput => {
    const title = trimmedString(raw['title']);
    const body = trimmedString(raw['body']);
    const kind = trimmedString(raw['kind']);
    if (title === null || body === null || kind === null) return refuse('missing');
    if (title.length > HARNESS_ISSUE_TITLE_MAX) return refuse('title_too_long');
    if (body.length > HARNESS_ISSUE_BODY_MAX) return refuse('body_too_long');
    if (!isHarnessIssueKind(kind)) return refuse('bad_kind');
    const severity = parseSeverity(raw['severity']);
    if (!severity.ok) return refuse('bad_severity');
    return { ok: true, value: { title, body, kind, severity: severity.value } };
};

export type NormalizedHarnessIssueNote =
    | { readonly ok: true; readonly value: string | null }
    | { readonly ok: false; readonly message: string };

/** Normalize note text for storage: CRLF -> LF, trimmed, blank -> null */
export const normalizeIssueNoteText = (text: string): string | null => {
    const normalized = normalizeLineEndings(text).trim();
    return normalized === '' ? null : normalized;
};

/**
 * The owner's handling note: CRLF becomes LF, surrounding whitespace goes,
 * blank means none. Over 4000 characters is refused, never cut.
 */
export const normalizeHarnessIssueNote = (raw: unknown): NormalizedHarnessIssueNote => {
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: '处理备注必须是字符串或 null' };
    const normalized = normalizeIssueNoteText(raw);
    if (normalized === null) return { ok: true, value: null };
    if (normalized.length > HARNESS_ISSUE_NOTE_MAX) {
        return { ok: false, message: `处理备注不能超过 ${HARNESS_ISSUE_NOTE_MAX} 字（当前 ${normalized.length} 字）` };
    }
    return { ok: true, value: normalized };
};

// ---- Issue API DTOs -------------------------------------------------------

export type IssueKind = HarnessIssueKind;
export type IssueSeverity = HarnessIssueSeverity;
export type IssueStatus = HarnessIssueStatus;
export type IssueSource = HarnessIssueSource;
export type IssueChatAccess = StartTargetAccess;

export interface IssueChat {
    chatId: number;
    type: ChatType | null;
    title: string | null;
    username: string | null;
}

export interface IssueCreator {
    userId: number;
    name: string;
}

export interface IssueSummary {
    id: number;
    status: string;
    kind: string;
    severity: string | null;
    title: string;
    source: IssueSource;
    toolName: string | null;
    chat: IssueChat | null;
    createdBy: IssueCreator | null;
    hasNote: boolean;
    createdAt: string;
    updatedAt: string;
}

export interface IssueDetail extends IssueSummary {
    body: string;
    note: string | null;
    chatAccess: IssueChatAccess | null;
}

export interface IssueStats {
    total: number;
    byStatus: Record<IssueStatus, number>;
}

export interface IssueListResponse {
    issues: IssueSummary[];
    matched: number;
    nextOffset: number | null;
    stats: IssueStats;
}

export interface IssueResponse {
    issue: IssueDetail;
}

export interface IssueCreateRequest {
    chatId: number;
    kind: IssueKind;
    severity?: IssueSeverity;
    title: string;
    body: string;
}

export interface IssuePatch {
    status?: IssueStatus;
    note?: string | null;
}
