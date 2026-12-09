import { useCallback, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { JailbreakSessionView } from '../../contracts';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Button } from '../../ui';
import { describeReadFailureMessage } from './conversation-api';
import { fetchJailbreakSessions, jailbreakQueryKeys } from './jailbreak-api';
import {
    formatJailbreakRemaining,
    isJailbreakExpiringSoon,
    JAILBREAK_DEFAULT_TTL_HOURS,
    JAILBREAK_TEMPLATE_DISABLED_TEXT,
    jailbreakModelLabelOf,
    jailbreakPolicyLabelOf,
} from './jailbreak-format';
import {
    jbActions,
    jbError,
    jbExpiring,
    jbFactTerm,
    jbFactValue,
    jbFacts,
    jbHeader,
    jbHint,
    jbLink,
    jbMono,
    jbMuted,
    jbPanel,
    jbPanelActive,
    jbReadOnly,
    jbScopeTag,
    jbTitle,
    jbWarn,
} from './jailbreak.module.css';
import { JailbreakPolicyEditor } from './jailbreak-policy-editor';
import { useJailbreakActions } from './use-jailbreak-actions';

export interface TreeJailbreakPanelProps {
    readonly chatId: number;
    readonly rootId: number;
    /** `tree.jailbreak` from the conversation tree response (null when no session). */
    readonly jailbreak: JailbreakSessionView | null;
    readonly member: boolean;
    /** The chat's effective model, shown next to an override. */
    readonly chatModel?: string | null;
    readonly modelSuggestions?: readonly string[];
}

/**
 * Tree-level `/jb` block (Tree.dc.html): `(chatId, rootMessageId)` scope, 7-day sliding TTL.
 * Members who may manage it can enable, switch policy / model override, or close it.
 */
export const TreeJailbreakPanel = ({
    chatId,
    rootId,
    jailbreak,
    member,
    chatModel = null,
    modelSuggestions,
}: TreeJailbreakPanelProps) => {
    const api = usePanelApi();
    const actions = useJailbreakActions(chatId);
    const [editorOpen, setEditorOpen] = useState(false);

    // Observers can never manage /jb, so only members need the policy list and `canManage`
    const sessionsQuery = useQuery({
        queryKey: jailbreakQueryKeys.sessions(chatId),
        enabled: member,
        queryFn: ({ signal }) => fetchJailbreakSessions(api, chatId, signal),
    });

    const sessions = sessionsQuery.data;
    const canManage = member && sessions?.canManage === true;
    const ttlDays = Math.round((sessions?.defaultTtlHours ?? JAILBREAK_DEFAULT_TTL_HOURS) / 24);
    const active = jailbreak !== null;
    const expiringSoon = jailbreak !== null && isJailbreakExpiringSoon(jailbreak.remainingMs);

    const readOnlyText = !member
        ? '观察者只读 · 不能切换或关闭'
        : sessionsQuery.isError
          ? `无法读取可用策略：${describeReadFailureMessage(sessionsQuery.error)}`
          : sessions !== undefined && !sessions.canManage
            ? '机主已锁定本群设置 · /jb 只读'
            : null;

    const { upsert, close } = actions;
    const handleOpenEditor = useCallback(() => setEditorOpen(true), []);
    const handleCloseEditor = useCallback(() => setEditorOpen(false), []);

    const handleSubmit = useCallback(
        (profileId: number, model: string | null) => {
            void upsert({ rootId, profileId, model }).then((saved) => {
                if (saved) setEditorOpen(false);
            });
        },
        [rootId, upsert]
    );

    const handleClose = useCallback(() => {
        void close(rootId);
    }, [close, rootId]);

    // An observer can neither see policies nor act, so an inactive tree has nothing to show them
    if (!member && jailbreak === null) return null;

    return (
        <section className={joinClassNames(jbPanel, active && jbPanelActive)} aria-label="/jb 树级状态">
            <div className={jbHeader}>
                <span className={jbTitle}>{active ? '/jb 破甲策略生效中' : '/jb 未开启'}</span>
                {expiringSoon ? <Badge tone="warning">24 小时内到期</Badge> : null}
                <span className={jbScopeTag}>树级 · 只影响这棵树</span>
            </div>

            {jailbreak !== null ? (
                <dl className={jbFacts}>
                    <dt className={jbFactTerm}>策略模板</dt>
                    <dd className={joinClassNames(jbFactValue, jbMono)}>{jailbreakPolicyLabelOf(jailbreak)}</dd>
                    <dt className={jbFactTerm}>模型覆写</dt>
                    <dd className={jbFactValue}>
                        <span className={jbMono}>{jailbreakModelLabelOf(jailbreak.model)}</span>
                        {jailbreak.model !== null && chatModel !== null ? (
                            <span className={jbMuted}>（群默认 {chatModel}）</span>
                        ) : null}
                    </dd>
                    <dt className={jbFactTerm}>剩余</dt>
                    <dd className={joinClassNames(jbFactValue, expiringSoon && jbExpiring)}>
                        {formatJailbreakRemaining(jailbreak.remainingMs)} · 有回复时自动续满 {ttlDays} 天
                    </dd>
                    <dt className={jbFactTerm}>开启人</dt>
                    <dd className={jbFactValue}>{jailbreak.createdByName}</dd>
                </dl>
            ) : (
                <p className={jbHint}>
                    这棵树按群默认的系统提示词与模型回复。开启后只改变本树，兄弟树和其他群不受影响。
                </p>
            )}

            {jailbreak !== null && !jailbreak.profileEnabled ? (
                <div className={jbWarn} role="status">
                    {JAILBREAK_TEMPLATE_DISABLED_TEXT}
                </div>
            ) : null}

            {actions.errorMessage !== null ? (
                <div className={jbError} role="alert">
                    {actions.errorMessage}
                </div>
            ) : null}

            {canManage && editorOpen && sessions !== undefined ? (
                <JailbreakPolicyEditor
                    policies={sessions.availablePolicies}
                    initialProfileId={jailbreak?.profileId ?? null}
                    initialModel={jailbreak?.model ?? null}
                    modelSuggestions={modelSuggestions}
                    submitLabel={active ? '保存切换' : '开启 /jb'}
                    pending={actions.pending}
                    onSubmit={handleSubmit}
                    onCancel={handleCloseEditor}
                />
            ) : null}

            {canManage && !editorOpen ? (
                <div className={jbActions}>
                    <Button variant="secondary" size="sm" disabled={actions.pending} onClick={handleOpenEditor}>
                        {active ? '切换策略' : '选择策略开启'}
                    </Button>
                    {active ? (
                        <Button variant="danger" size="sm" loading={actions.pending} onClick={handleClose}>
                            关闭 /jb
                        </Button>
                    ) : null}
                </div>
            ) : null}

            {readOnlyText !== null ? <span className={jbReadOnly}>{readOnlyText}</span> : null}

            <Link to={`/c/${chatId}/jailbreak`} className={jbLink}>
                本群 /jb 索引 ›
            </Link>
        </section>
    );
};
