import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { describeWriteError, isPanelApiError } from '../../api';
import type { IssueDetail, IssueSeverity } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Button, Card } from '../../ui';
import {
    EMPTY_ISSUE_DRAFT,
    HARNESS_ISSUE_BODY_MAX,
    HARNESS_ISSUE_TITLE_MAX,
    ISSUE_KIND_OPTIONS,
    ISSUE_SEVERITY_OPTIONS,
    buildIssueCreateRequest,
    clearIssueDraft,
    missingIssueFieldsOf,
    readIssueDraft,
    writeIssueDraft,
    type IssueDraft,
} from './issue-helpers';
import {
    chip,
    chipActive,
    counterOver,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    filterRow,
    input,
    metaText,
    noticeError,
    noticeInfo,
    stack,
    textarea,
} from './issues.module.css';

export interface IssueCreateFormProps {
    readonly chatId: number;
    /** Group chats receive a bot notification naming the submitter. */
    readonly showGroupNotice: boolean;
    readonly onCreated: (issue: IssueDetail) => void;
}

/** Reusable issue submission form with local draft recovery, swipe/closing guards, and server validation parity. */
export const IssueCreateForm = ({ chatId, showGroupNotice, onCreated }: IssueCreateFormProps) => {
    const host = useHost();
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const [restoredDraft] = useState<IssueDraft | null>(() => readIssueDraft(host.storage, chatId));
    const [draft, setDraft] = useState<IssueDraft>(() => restoredDraft ?? EMPTY_ISSUE_DRAFT);

    const dirty = draft.title.trim() !== '' || draft.body.trim() !== '';
    const titleLength = draft.title.trim().length;
    const bodyLength = draft.body.trim().length;
    const titleOver = titleLength > HARNESS_ISSUE_TITLE_MAX;
    const bodyOver = bodyLength > HARNESS_ISSUE_BODY_MAX;
    const missingFields = useMemo(() => missingIssueFieldsOf(draft), [draft]);
    const requestBody = useMemo(() => buildIssueCreateRequest(chatId, draft), [chatId, draft]);

    useEffect(() => {
        writeIssueDraft(host.storage, chatId, draft);
    }, [chatId, draft, host.storage]);

    useEffect(() => host.lifecycle.holdVerticalSwipeLock(), [host]);
    useEffect(() => (dirty ? host.lifecycle.holdClosingConfirmation() : undefined), [dirty, host]);

    const createMutation = useMutation({
        mutationFn: async () => {
            if (requestBody === null) {
                throw new Error('表单尚未填写完整');
            }
            const res = await api.createIssue(requestBody);
            return res.issue;
        },
        onSuccess: (created) => {
            clearIssueDraft(host.storage, chatId);
            host.ui.haptic.notify('success');
            void queryClient.invalidateQueries({ queryKey: ['panel', 'issues'] });
            onCreated(created);
        },
        onError: () => {
            host.ui.haptic.notify('error');
        },
    });

    const handleTitleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setDraft((prev) => ({ ...prev, title: event.target.value }));
    }, []);

    const handleBodyChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setDraft((prev) => ({ ...prev, body: event.target.value }));
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (requestBody === null || createMutation.isPending) return;
            createMutation.mutate();
        },
        [createMutation, requestBody]
    );

    const errorMessage = useMemo(() => {
        if (!createMutation.isError) return null;
        return isPanelApiError(createMutation.error)
            ? describeWriteError(createMutation.error).message
            : '提交反馈失败，请稍后重试';
    }, [createMutation.error, createMutation.isError]);

    const severityOptions = useMemo<readonly { readonly value: IssueSeverity | null; readonly label: string }[]>(
        () => [{ value: null, label: '不指定' }, ...ISSUE_SEVERITY_OPTIONS],
        []
    );

    return (
        <Card>
            <form className={stack} onSubmit={handleSubmit} data-testid="issue-create-form">
                {restoredDraft !== null ? <p className={noticeInfo}>已恢复上次未提交的草稿</p> : null}

                <div className={fieldGroup}>
                    <span className={fieldLabel}>类型</span>
                    <div className={filterRow} role="radiogroup" aria-label="反馈类型">
                        {ISSUE_KIND_OPTIONS.map((opt) => (
                            <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={draft.kind === opt.value}
                                disabled={createMutation.isPending}
                                className={joinClassNames(chip, draft.kind === opt.value && chipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setDraft((prev) => ({ ...prev, kind: opt.value }));
                                }}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>
                </div>

                <div className={fieldGroup}>
                    <span className={fieldLabel}>严重程度（可选）</span>
                    <div className={filterRow} role="radiogroup" aria-label="严重程度">
                        {severityOptions.map((opt) => (
                            <button
                                key={opt.value ?? 'none'}
                                type="button"
                                role="radio"
                                aria-checked={draft.severity === opt.value}
                                disabled={createMutation.isPending}
                                className={joinClassNames(chip, draft.severity === opt.value && chipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setDraft((prev) => ({ ...prev, severity: opt.value }));
                                }}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>
                </div>

                <div className={fieldGroup}>
                    <div className={fieldLabelRow}>
                        <label htmlFor="kob-issue-title" className={fieldLabel}>
                            标题
                        </label>
                        <span className={joinClassNames(metaText, titleOver && counterOver)}>
                            {titleLength} / {HARNESS_ISSUE_TITLE_MAX}
                        </span>
                    </div>
                    <input
                        id="kob-issue-title"
                        type="text"
                        className={input}
                        value={draft.title}
                        disabled={createMutation.isPending}
                        placeholder="一句话说清楚问题或建议"
                        onChange={handleTitleChange}
                    />
                    {showGroupNotice ? (
                        <p className={metaText}>提交后，标题会连同你的名字以轻量通知发到本群。</p>
                    ) : null}
                </div>

                <div className={fieldGroup}>
                    <div className={fieldLabelRow}>
                        <label htmlFor="kob-issue-body" className={fieldLabel}>
                            详细描述
                        </label>
                        <span className={joinClassNames(metaText, bodyOver && counterOver)}>
                            {bodyLength} / {HARNESS_ISSUE_BODY_MAX}
                        </span>
                    </div>
                    <textarea
                        id="kob-issue-body"
                        className={textarea}
                        rows={8}
                        value={draft.body}
                        disabled={createMutation.isPending}
                        placeholder="发生了什么、期望是什么、如何复现"
                        onChange={handleBodyChange}
                    />
                </div>

                {missingFields.length > 0 ? (
                    <p className={metaText}>还需填写：{missingFields.join('、')}</p>
                ) : null}

                {errorMessage !== null ? (
                    <p role="alert" className={noticeError}>
                        {errorMessage}
                    </p>
                ) : null}

                <Button
                    type="submit"
                    variant="primary"
                    fullWidth
                    loading={createMutation.isPending}
                    disabled={requestBody === null}
                >
                    {createMutation.isPending ? '提交中…' : '提交反馈'}
                </Button>
            </form>
        </Card>
    );
};
