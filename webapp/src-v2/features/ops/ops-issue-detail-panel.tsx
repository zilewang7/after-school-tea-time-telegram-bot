import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import {
    HARNESS_ISSUE_NOTE_MAX,
    HARNESS_ISSUE_STATUSES,
    normalizeIssueNoteText,
    parseHarnessIssueStatus,
    type IssueDetail,
    type IssuePatch,
    type IssueStatus,
} from '../../contracts';
import {
    useHostActionButtons,
    useHostClosingConfirmation,
    useHostHaptics,
    useHostVerticalSwipeLock,
} from '../../host';
import { usePanelApi } from '../../query';
import { formatDateTime, formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, ErrorState, SectionHeader, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import {
    formatIssueKindLabel,
    formatIssueSeverityLabel,
    formatIssueSourceLabel,
    formatIssueStatusLabel,
    formatOpsChatLabel,
    issueSeverityTone,
    issueStatusTone,
} from './ops-format';
import {
    actionBarInline,
    badgeRow,
    banner,
    bannerDanger,
    bannerSuccess,
    chip,
    chipActive,
    chipBar,
    errorText,
    facts,
    factTerm,
    factValue,
    fieldGroup,
    fieldLabel,
    hintText,
    itemLink,
    loadingCenter,
    monoText,
    preBlock,
    rowBetween,
    stack,
    textarea,
} from './ops-shared.module.css';

const codePointLength = (text: string): number => Array.from(text).length;

interface IssueTriageEditorProps {
    readonly issue: IssueDetail;
    readonly onSaved: (updated: IssueDetail) => void;
    readonly onClose?: () => void;
}

const IssueTriageEditor = ({ issue, onSaved, onClose }: IssueTriageEditorProps) => {
    const api = usePanelApi();
    const haptics = useHostHaptics();
    const initialStatus: IssueStatus = parseHarnessIssueStatus(issue.status) ?? 'open';
    const initialNote = issue.note ?? '';

    const [status, setStatus] = useState<IssueStatus>(initialStatus);
    const [noteText, setNoteText] = useState<string>(initialNote);
    const [noteFocused, setNoteFocused] = useState(false);
    const [savedFeedback, setSavedFeedback] = useState<string | null>(null);
    const [saveError, setSaveError] = useState<string | null>(null);

    const normalizedInitialNote = useMemo(() => normalizeIssueNoteText(initialNote), [initialNote]);
    const normalizedDraftNote = useMemo(() => normalizeIssueNoteText(noteText), [noteText]);
    const noteLength = useMemo(() => codePointLength(normalizedDraftNote ?? ''), [normalizedDraftNote]);
    const noteTooLong = noteLength > HARNESS_ISSUE_NOTE_MAX;

    const statusChanged = status !== initialStatus;
    const noteChanged = normalizedDraftNote !== normalizedInitialNote;
    const dirty = statusChanged || noteChanged;

    useHostVerticalSwipeLock(noteFocused);
    useHostClosingConfirmation(dirty);

    const patchMutation = useMutation({
        mutationFn: (patch: IssuePatch) => api.patchIssue(issue.id, patch),
        onSuccess: (response) => {
            haptics.notify('success');
            setSaveError(null);
            setSavedFeedback('分诊结果已保存');
            onSaved(response.issue);
        },
        onError: (error) => {
            haptics.notify('error');
            setSavedFeedback(null);
            setSaveError(isPanelApiError(error) ? describeWriteError(error).message : '保存失败，请稍后重试');
        },
    });

    const handleSelectStatus = useCallback(
        (nextStatus: IssueStatus) => {
            haptics.selection();
            setStatus(nextStatus);
            setSavedFeedback(null);
            setSaveError(null);
        },
        [haptics]
    );

    const handleNoteChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setNoteText(event.target.value);
        setSavedFeedback(null);
        setSaveError(null);
    }, []);

    const handleReset = useCallback(() => {
        haptics.impact('light');
        setStatus(initialStatus);
        setNoteText(initialNote);
        setSavedFeedback(null);
        setSaveError(null);
    }, [haptics, initialNote, initialStatus]);

    const handleSave = useCallback(() => {
        if (!dirty || noteTooLong || patchMutation.isPending) return;
        haptics.impact('medium');
        const patch: IssuePatch = {};
        if (statusChanged) patch.status = status;
        if (noteChanged) patch.note = normalizedDraftNote;
        patchMutation.mutate(patch);
    }, [dirty, haptics, normalizedDraftNote, noteChanged, noteTooLong, patchMutation, status, statusChanged]);

    const handleQuickTransition = useCallback(
        (targetStatus: IssueStatus) => {
            if (patchMutation.isPending) return;
            haptics.impact('medium');
            setStatus(targetStatus);
            const patch: IssuePatch = { status: targetStatus };
            if (noteChanged && !noteTooLong) {
                patch.note = normalizedDraftNote;
            }
            patchMutation.mutate(patch);
        },
        [haptics, normalizedDraftNote, noteChanged, noteTooLong, patchMutation]
    );

    // Pair Telegram native MainButton + SecondaryButton while edits are dirty
    const primaryAction = useMemo(
        () =>
            dirty
                ? {
                      text: '保存分诊',
                      enabled: !noteTooLong && !patchMutation.isPending,
                      loading: patchMutation.isPending,
                      tone: 'primary' as const,
                      onClick: handleSave,
                  }
                : null,
        [dirty, handleSave, noteTooLong, patchMutation.isPending]
    );

    const secondaryAction = useMemo(
        () =>
            dirty
                ? {
                      text: '重置修改',
                      enabled: !patchMutation.isPending,
                      tone: 'secondary' as const,
                      onClick: handleReset,
                  }
                : null,
        [dirty, handleReset, patchMutation.isPending]
    );

    useHostActionButtons(primaryAction, secondaryAction);

    return (
        <div className={stack}>
            <SectionHeader
                title={`#${issue.id} ${issue.title}`}
                subtitle={`${formatRelativeTime(issue.createdAt)} · 更新于 ${formatDateTime(issue.updatedAt)}`}
                action={
                    onClose !== undefined ? (
                        <Button variant="ghost" size="sm" onClick={onClose}>
                            收起
                        </Button>
                    ) : undefined
                }
            />

            <div className={badgeRow}>
                <Badge tone={issueStatusTone(issue.status)}>{formatIssueStatusLabel(issue.status)}</Badge>
                <Badge tone={issueSeverityTone(issue.severity)}>
                    严重度：{formatIssueSeverityLabel(issue.severity)}
                </Badge>
                <Badge tone="neutral">{formatIssueKindLabel(issue.kind)}</Badge>
                <Badge tone="neutral">{formatIssueSourceLabel(issue.source)}</Badge>
                {issue.toolName !== null ? (
                    <Badge tone="accent">
                        <span className={monoText}>{issue.toolName}</span>
                    </Badge>
                ) : null}
            </div>

            <dl className={facts}>
                {issue.chat !== null ? (
                    <>
                        <dt className={factTerm}>来源聊天</dt>
                        <dd className={factValue}>
                            <Link className={itemLink} to={`/c/${issue.chat.chatId}/issues`}>
                                {formatOpsChatLabel(issue.chat)} ›
                            </Link>
                        </dd>
                    </>
                ) : null}
                {issue.createdBy !== null ? (
                    <>
                        <dt className={factTerm}>提交者</dt>
                        <dd className={factValue}>
                            {issue.createdBy.name}（<span className={monoText}>#{issue.createdBy.userId}</span>）
                        </dd>
                    </>
                ) : null}
                <dt className={factTerm}>创建时间</dt>
                <dd className={factValue}>{formatDateTime(issue.createdAt)}</dd>
            </dl>

            <div className={fieldGroup}>
                <span className={fieldLabel}>详情描述</span>
                <pre className={preBlock}>{issue.body}</pre>
            </div>

            {savedFeedback !== null ? (
                <div role="status" className={`${banner} ${bannerSuccess}`}>
                    <span>{savedFeedback}</span>
                </div>
            ) : null}

            {saveError !== null ? (
                <div role="alert" className={`${banner} ${bannerDanger}`}>
                    <span>{saveError}</span>
                </div>
            ) : null}

            <div className={fieldGroup}>
                <div className={rowBetween}>
                    <span className={fieldLabel}>快捷流转</span>
                    <span className={hintText}>一键变更状态并保存</span>
                </div>
                <div className={chipBar}>
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={patchMutation.isPending || issue.status === 'triaged'}
                        onClick={() => handleQuickTransition('triaged')}
                    >
                        标为已分类
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={patchMutation.isPending || issue.status === 'fixed'}
                        onClick={() => handleQuickTransition('fixed')}
                    >
                        标为已修复
                    </Button>
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={patchMutation.isPending || issue.status === 'wontfix'}
                        onClick={() => handleQuickTransition('wontfix')}
                    >
                        不修复
                    </Button>
                </div>
            </div>

            <div className={fieldGroup}>
                <span className={fieldLabel}>分诊状态</span>
                <div className={chipBar} role="group" aria-label="分诊状态">
                    {HARNESS_ISSUE_STATUSES.map((candidate) => (
                        <button
                            key={candidate}
                            type="button"
                            disabled={patchMutation.isPending}
                            aria-pressed={status === candidate}
                            className={joinClassNames(chip, status === candidate && chipActive)}
                            onClick={() => handleSelectStatus(candidate)}
                        >
                            {formatIssueStatusLabel(candidate)}
                        </button>
                    ))}
                </div>
            </div>

            <div className={fieldGroup}>
                <div className={rowBetween}>
                    <label htmlFor={`ops-issue-note-${issue.id}`} className={fieldLabel}>
                        处理备注
                    </label>
                    <span className={noteTooLong ? errorText : hintText}>
                        {noteLength} / {HARNESS_ISSUE_NOTE_MAX}
                    </span>
                </div>
                <textarea
                    id={`ops-issue-note-${issue.id}`}
                    className={textarea}
                    value={noteText}
                    disabled={patchMutation.isPending}
                    placeholder="填写排查结论、修复 commit 或回复说明（留空则清除备注）"
                    onChange={handleNoteChange}
                    onFocus={() => setNoteFocused(true)}
                    onBlur={() => setNoteFocused(false)}
                />
                {noteTooLong ? (
                    <p className={errorText}>备注不能超过 {HARNESS_ISSUE_NOTE_MAX} 字</p>
                ) : null}
            </div>

            <div className={actionBarInline}>
                <Button
                    variant="secondary"
                    size="sm"
                    disabled={!dirty || patchMutation.isPending}
                    onClick={handleReset}
                >
                    重置修改
                </Button>
                <Button
                    variant="primary"
                    size="sm"
                    loading={patchMutation.isPending}
                    disabled={!dirty || noteTooLong}
                    onClick={handleSave}
                >
                    保存分诊
                </Button>
            </div>
        </div>
    );
};

export interface OpsIssueDetailPanelProps {
    readonly issueId: number;
    readonly onIssueUpdated: (issue: IssueDetail) => void;
    readonly onClose?: () => void;
}

/** Loads and renders one issue's detail & owner triage controls. */
export const OpsIssueDetailPanel = ({ issueId, onIssueUpdated, onClose }: OpsIssueDetailPanelProps) => {
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const detailQuery = useQuery({
        queryKey: opsQueryKeys.issueDetail(issueId),
        queryFn: ({ signal }) => api.getIssue(issueId, signal),
    });

    const handleSaved = useCallback(
        (updated: IssueDetail) => {
            queryClient.setQueryData(opsQueryKeys.issueDetail(updated.id), { issue: updated });
            onIssueUpdated(updated);
        },
        [onIssueUpdated, queryClient]
    );

    const handleRetry = useCallback(() => {
        void detailQuery.refetch();
    }, [detailQuery]);

    // Ensure pending query clears error cleanly if issueId switches
    useEffect(() => {
        // React Query key change handles refetch automatically
    }, [issueId]);

    if (detailQuery.isPending) {
        return (
            <Card>
                <div className={loadingCenter}>
                    <Spinner size="sm" label="正在加载问题详情" />
                    <span>正在加载 #{issueId}…</span>
                </div>
            </Card>
        );
    }

    if (detailQuery.isError) {
        const message = isPanelApiError(detailQuery.error)
            ? describeReadError(detailQuery.error)
            : '无法加载问题详情';
        return (
            <Card>
                <ErrorState
                    title={`无法加载 #${issueId}`}
                    message={message}
                    retrying={detailQuery.isFetching}
                    onRetry={handleRetry}
                />
            </Card>
        );
    }

    const issue = detailQuery.data.issue;
    return (
        <Card>
            <IssueTriageEditor
                key={`${issue.id}:${issue.status}:${issue.note ?? ''}:${issue.updatedAt}`}
                issue={issue}
                onSaved={handleSaved}
                onClose={onClose}
            />
        </Card>
    );
};
