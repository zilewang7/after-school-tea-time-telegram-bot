import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import {
    parseHarnessIssueStatus,
    type IssueChatAccess,
    type IssueDetail,
    type IssuePatch,
    type IssueStatus,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, ErrorState, Spinner } from '../../ui';
import {
    HARNESS_ISSUE_NOTE_MAX,
    ISSUE_STATUS_OPTIONS,
    issueChatTitleOf,
    issueKindLabel,
    issueSeverityLabel,
    issueSeverityTone,
    issueSourceLabel,
    issueStatusLabel,
    issueStatusTone,
    normalizeIssueNoteText,
} from './issue-helpers';
import {
    badgeRow,
    bodyText,
    chip,
    chipActive,
    counterOver,
    detailTitle,
    factCell,
    factLabel,
    factValue,
    factsGrid,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    filterRow,
    headerActions,
    loadingBox,
    metaText,
    monoId,
    noticeError,
    noticeSuccess,
    scopeBadgeOwner,
    sectionTitle,
    stack,
    textarea,
} from './issues.module.css';

const OPENABLE_CHAT_ACCESS: ReadonlySet<IssueChatAccess> = new Set(['member', 'observer']);

interface IssueTriageEditorProps {
    readonly issue: IssueDetail;
    readonly onUpdated: (updated: IssueDetail) => void;
}

const IssueTriageEditor = ({ issue, onUpdated }: IssueTriageEditorProps) => {
    const host = useHost();
    const api = usePanelApi();
    const initialStatus = parseHarnessIssueStatus(issue.status) ?? 'open';
    const [status, setStatus] = useState<IssueStatus>(initialStatus);
    const [noteText, setNoteText] = useState(issue.note ?? '');
    const [savedBanner, setSavedBanner] = useState(false);

    const normalizedNote = useMemo(() => normalizeIssueNoteText(noteText), [noteText]);
    const noteLength = normalizedNote?.length ?? 0;
    const noteTooLong = noteLength > HARNESS_ISSUE_NOTE_MAX;
    const dirty = status !== initialStatus || normalizedNote !== issue.note;

    useEffect(() => (dirty ? host.lifecycle.holdClosingConfirmation() : undefined), [dirty, host]);
    useEffect(() => host.lifecycle.holdVerticalSwipeLock(), [host]);

    const patchMutation = useMutation({
        mutationFn: async (): Promise<IssueDetail> => {
            const patch: IssuePatch = {};
            if (status !== initialStatus) patch.status = status;
            if (normalizedNote !== issue.note) patch.note = normalizedNote;
            const res = await api.patchIssue(issue.id, patch);
            return res.issue;
        },
        onSuccess: (updated) => {
            host.ui.haptic.notify('success');
            setSavedBanner(true);
            onUpdated(updated);
        },
        onError: () => {
            host.ui.haptic.notify('error');
        },
    });

    const handleNoteChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setSavedBanner(false);
        setNoteText(event.target.value);
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (!dirty || noteTooLong || patchMutation.isPending) return;
            setSavedBanner(false);
            patchMutation.mutate();
        },
        [dirty, noteTooLong, patchMutation]
    );

    const errorMessage = useMemo(() => {
        if (!patchMutation.isError) return null;
        return isPanelApiError(patchMutation.error) ? describeWriteError(patchMutation.error).message : '保存失败';
    }, [patchMutation.error, patchMutation.isError]);

    return (
        <Card>
            <form className={stack} onSubmit={handleSubmit}>
                <div className={headerActions}>
                    <h3 className={sectionTitle}>机主分诊处理</h3>
                    <span className={scopeBadgeOwner}>仅机主</span>
                </div>

                <div className={fieldGroup}>
                    <span className={fieldLabel}>状态</span>
                    <div className={filterRow} role="radiogroup" aria-label="Issue 状态">
                        {ISSUE_STATUS_OPTIONS.map((opt) => (
                            <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={status === opt.value}
                                disabled={patchMutation.isPending}
                                className={joinClassNames(chip, status === opt.value && chipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setSavedBanner(false);
                                    setStatus(opt.value);
                                }}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>
                </div>

                <div className={fieldGroup}>
                    <div className={fieldLabelRow}>
                        <label htmlFor={`issue-triage-note-${issue.id}`} className={fieldLabel}>
                            处理备注
                        </label>
                        <span className={joinClassNames(metaText, noteTooLong && counterOver)}>
                            {noteLength} / {HARNESS_ISSUE_NOTE_MAX}
                        </span>
                    </div>
                    <textarea
                        id={`issue-triage-note-${issue.id}`}
                        className={textarea}
                        rows={4}
                        value={noteText}
                        disabled={patchMutation.isPending}
                        placeholder="填写处理进展或解决方案，对该 issue 可见的成员都能查看（可留空）"
                        onChange={handleNoteChange}
                    />
                </div>

                {errorMessage !== null ? (
                    <p role="alert" className={noticeError}>
                        {errorMessage}
                    </p>
                ) : null}
                {savedBanner ? <p className={noticeSuccess}>已保存分诊更新</p> : null}

                <Button
                    type="submit"
                    variant="primary"
                    loading={patchMutation.isPending}
                    disabled={!dirty || noteTooLong}
                >
                    {patchMutation.isPending ? '保存中…' : '保存处理结果'}
                </Button>
            </form>
        </Card>
    );
};

export interface IssueDetailPanelProps {
    readonly issueId: number;
    readonly onUpdated?: (issue: IssueDetail) => void;
}

/** Reusable issue detail view with metadata grid, body, and Owner triage form. */
export const IssueDetailPanel = ({ issueId, onUpdated }: IssueDetailPanelProps) => {
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.issueDetail(issueId),
        queryFn: ({ signal }) => api.getIssue(issueId, signal),
    });

    const handleRetry = useCallback(() => {
        void detailQuery.refetch();
    }, [detailQuery]);

    const handleUpdated = useCallback(
        (updated: IssueDetail) => {
            queryClient.setQueryData(panelQueryKeys.issueDetail(updated.id), { issue: updated });
            void queryClient.invalidateQueries({ queryKey: ['panel', 'issues'] });
            onUpdated?.(updated);
        },
        [onUpdated, queryClient]
    );

    if (detailQuery.isPending) {
        return (
            <Card>
                <div className={loadingBox}>
                    <Spinner size="sm" label="正在加载反馈详情" />
                    <span>正在加载反馈详情…</span>
                </div>
            </Card>
        );
    }

    if (detailQuery.isError) {
        const message = isPanelApiError(detailQuery.error) ? describeReadError(detailQuery.error) : '加载反馈详情失败';
        return <ErrorState title="无法加载反馈详情" message={message} onRetry={handleRetry} />;
    }

    const { issue } = detailQuery.data;
    const isOwner = meQuery.data?.isOwner === true;
    const canOpenChat = issue.chat !== null && issue.chatAccess !== null && OPENABLE_CHAT_ACCESS.has(issue.chatAccess);

    return (
        <div className={stack} data-testid={`issue-detail-${issue.id}`}>
            <Card>
                <div className={stack}>
                    <h2 className={detailTitle}>
                        <span className={monoId}>#{issue.id}</span> {issue.title}
                    </h2>

                    <div className={badgeRow}>
                        <Badge tone={issueStatusTone(issue.status)}>{issueStatusLabel(issue.status)}</Badge>
                        <Badge tone="neutral">{issueKindLabel(issue.kind)}</Badge>
                        {issue.severity !== null ? (
                            <Badge tone={issueSeverityTone(issue.severity)}>
                                严重度：{issueSeverityLabel(issue.severity)}
                            </Badge>
                        ) : null}
                    </div>

                    <dl className={factsGrid}>
                        <div className={factCell}>
                            <dt className={factLabel}>来源聊天</dt>
                            <dd className={factValue}>
                                {issue.chat === null ? (
                                    '无'
                                ) : canOpenChat ? (
                                    <Link to={`/c/${issue.chat.chatId}`}>{issueChatTitleOf(issue.chat)}</Link>
                                ) : (
                                    issueChatTitleOf(issue.chat)
                                )}
                            </dd>
                        </div>
                        <div className={factCell}>
                            <dt className={factLabel}>来源</dt>
                            <dd className={factValue}>{issueSourceLabel(issue.source)}</dd>
                        </div>
                        {issue.createdBy !== null ? (
                            <div className={factCell}>
                                <dt className={factLabel}>提交者</dt>
                                <dd className={factValue}>{issue.createdBy.name}</dd>
                            </div>
                        ) : null}
                        {issue.toolName !== null ? (
                            <div className={factCell}>
                                <dt className={factLabel}>相关工具</dt>
                                <dd className={`${factValue} ${monoId}`}>{issue.toolName}</dd>
                            </div>
                        ) : null}
                        <div className={factCell}>
                            <dt className={factLabel}>创建于</dt>
                            <dd className={factValue}>{formatDateTime(issue.createdAt)}</dd>
                        </div>
                        <div className={factCell}>
                            <dt className={factLabel}>更新于</dt>
                            <dd className={factValue}>{formatDateTime(issue.updatedAt)}</dd>
                        </div>
                    </dl>
                </div>
            </Card>

            <Card>
                <div className={stack}>
                    <h3 className={sectionTitle}>正文</h3>
                    <p className={bodyText}>{issue.body}</p>
                </div>
            </Card>

            {isOwner ? (
                <IssueTriageEditor key={issue.updatedAt} issue={issue} onUpdated={handleUpdated} />
            ) : issue.note !== null ? (
                <Card>
                    <div className={stack}>
                        <h3 className={sectionTitle}>处理备注</h3>
                        <p className={bodyText}>{issue.note}</p>
                    </div>
                </Card>
            ) : null}
        </div>
    );
};
