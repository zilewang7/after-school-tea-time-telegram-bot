import {
    HARNESS_ISSUE_BODY_MAX,
    HARNESS_ISSUE_KINDS,
    HARNESS_ISSUE_NOTE_MAX,
    HARNESS_ISSUE_SEVERITIES,
    HARNESS_ISSUE_SOURCES,
    HARNESS_ISSUE_STATUSES,
    HARNESS_ISSUE_TITLE_MAX,
    ISSUE_KEYWORD_MAX,
    normalizeIssueNoteText,
    parseHarnessIssueKind,
    parseHarnessIssueSeverity,
    parseHarnessIssueStatus,
    type ChatType,
    type IssueChat,
    type IssueCreateRequest,
    type IssueKind,
    type IssueSeverity,
    type IssueSource,
    type IssueStatus,
    type IssueSummary,
} from '../../contracts';
import type { HostStorage } from '../../host';
import type { BadgeTone } from '../../ui';

export {
    HARNESS_ISSUE_BODY_MAX,
    HARNESS_ISSUE_KINDS,
    HARNESS_ISSUE_NOTE_MAX,
    HARNESS_ISSUE_SEVERITIES,
    HARNESS_ISSUE_SOURCES,
    HARNESS_ISSUE_STATUSES,
    HARNESS_ISSUE_TITLE_MAX,
    ISSUE_KEYWORD_MAX,
    normalizeIssueNoteText,
};

export interface LabeledOption<TValue> {
    readonly value: TValue;
    readonly label: string;
}

const KIND_LABELS: Readonly<Record<IssueKind, string>> = {
    bug: 'Bug',
    improvement: '改进',
    feature: '新功能',
};

const SEVERITY_LABELS: Readonly<Record<IssueSeverity, string>> = {
    high: '高',
    medium: '中',
    low: '低',
};

const STATUS_LABELS: Readonly<Record<IssueStatus, string>> = {
    open: '未处理',
    triaged: '已确认',
    fixed: '已修复',
    wontfix: '不修复',
    duplicate: '重复',
};

const SOURCE_LABELS: Readonly<Record<IssueSource, string>> = {
    user: '用户提交',
    model: '模型提交',
};

const CHAT_TYPE_LABELS: Readonly<Record<ChatType, string>> = {
    private: '私聊',
    group: '群',
    supergroup: '超级群',
    channel: '频道',
};

export const ISSUE_KIND_OPTIONS: readonly LabeledOption<IssueKind>[] = HARNESS_ISSUE_KINDS.map((value) => ({
    value,
    label: KIND_LABELS[value],
}));

export const ISSUE_SEVERITY_OPTIONS: readonly LabeledOption<IssueSeverity>[] = [
    { value: 'high', label: SEVERITY_LABELS.high },
    { value: 'medium', label: SEVERITY_LABELS.medium },
    { value: 'low', label: SEVERITY_LABELS.low },
];

export const ISSUE_STATUS_OPTIONS: readonly LabeledOption<IssueStatus>[] = HARNESS_ISSUE_STATUSES.map((value) => ({
    value,
    label: STATUS_LABELS[value],
}));

export const ISSUE_SOURCE_OPTIONS: readonly LabeledOption<IssueSource>[] = HARNESS_ISSUE_SOURCES.map((value) => ({
    value,
    label: SOURCE_LABELS[value],
}));

export const issueKindLabel = (kind: string): string => {
    const parsed = parseHarnessIssueKind(kind);
    return parsed === null ? kind : KIND_LABELS[parsed];
};

export const issueSeverityLabel = (severity: string): string => {
    const parsed = parseHarnessIssueSeverity(severity);
    return parsed === null ? severity : SEVERITY_LABELS[parsed];
};

export const issueStatusLabel = (status: string): string => {
    const parsed = parseHarnessIssueStatus(status);
    return parsed === null ? status : STATUS_LABELS[parsed];
};

export const issueSourceLabel = (source: IssueSource): string => SOURCE_LABELS[source];

export const issueCreatorLabel = (issue: IssueSummary): string =>
    issue.source === 'model' ? SOURCE_LABELS.model : (issue.createdBy?.name ?? SOURCE_LABELS.user);

export const issueStatusTone = (status: string): BadgeTone => {
    const parsed = parseHarnessIssueStatus(status);
    if (parsed === 'open') return 'warning';
    if (parsed === 'fixed') return 'success';
    if (parsed === 'triaged') return 'accent';
    return 'neutral';
};

export const issueSeverityTone = (severity: string | null): BadgeTone => {
    if (severity === null) return 'neutral';
    const parsed = parseHarnessIssueSeverity(severity);
    if (parsed === 'high') return 'danger';
    if (parsed === 'medium') return 'warning';
    return 'neutral';
};

export const issueChatTitleOf = (chat: IssueChat): string => {
    if (chat.title !== null && chat.title !== '') return chat.title;
    const prefix = chat.type === null ? '聊天' : CHAT_TYPE_LABELS[chat.type];
    return `${prefix} ${chat.chatId}`;
};

export interface IssueDraft {
    readonly kind: IssueKind | null;
    readonly severity: IssueSeverity | null;
    readonly title: string;
    readonly body: string;
}

export const EMPTY_ISSUE_DRAFT: IssueDraft = {
    kind: 'bug',
    severity: null,
    title: '',
    body: '',
};

const draftKeyOf = (chatId: number): string => `kob:v2:issue-draft:${chatId}`;

export const readIssueDraft = (storage: HostStorage, chatId: number): IssueDraft | null => {
    const raw = storage.readLocal(draftKeyOf(chatId));
    if (raw === null || raw === '') return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
        const kindRaw = 'kind' in parsed && typeof parsed.kind === 'string' ? parseHarnessIssueKind(parsed.kind) : null;
        const sevRaw =
            'severity' in parsed && typeof parsed.severity === 'string'
                ? parseHarnessIssueSeverity(parsed.severity)
                : null;
        const title = 'title' in parsed && typeof parsed.title === 'string' ? parsed.title : '';
        const body = 'body' in parsed && typeof parsed.body === 'string' ? parsed.body : '';
        if (title.trim() === '' && body.trim() === '') return null;
        return { kind: kindRaw ?? 'bug', severity: sevRaw, title, body };
    } catch {
        return null;
    }
};

export const writeIssueDraft = (storage: HostStorage, chatId: number, draft: IssueDraft): void => {
    if (draft.title.trim() === '' && draft.body.trim() === '') {
        storage.removeLocal(draftKeyOf(chatId));
        return;
    }
    storage.writeLocal(draftKeyOf(chatId), JSON.stringify(draft));
};

export const clearIssueDraft = (storage: HostStorage, chatId: number): void => {
    storage.removeLocal(draftKeyOf(chatId));
};

export const missingIssueFieldsOf = (draft: IssueDraft): readonly string[] => [
    ...(draft.kind === null ? ['类型'] : []),
    ...(draft.title.trim() === '' ? ['标题'] : []),
    ...(draft.body.trim() === '' ? ['正文'] : []),
];

export const buildIssueCreateRequest = (chatId: number, draft: IssueDraft): IssueCreateRequest | null => {
    const title = draft.title.trim();
    const body = draft.body.trim();
    if (draft.kind === null || title === '' || body === '') return null;
    if (title.length > HARNESS_ISSUE_TITLE_MAX || body.length > HARNESS_ISSUE_BODY_MAX) return null;
    const base: IssueCreateRequest = { chatId, kind: draft.kind, title, body };
    return draft.severity === null ? base : { ...base, severity: draft.severity };
};

export const parseRouteIntParam = (raw: string | undefined): number | null => {
    if (raw === undefined || !/^-?\d{1,15}$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};
