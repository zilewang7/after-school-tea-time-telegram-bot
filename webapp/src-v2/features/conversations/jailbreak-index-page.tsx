import { useCallback, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { describeReadFailureMessage } from './conversation-api';
import { parseChatIdParam } from './conversation-format';
import {
    breadcrumbLink,
    headerTitleGroup,
    inlineRow,
    jbPolicyList,
    jbPolicyPill,
    loadingRow,
    pageStack,
    pageTitle,
    scopeTag,
    scopeTagTree,
    topHeader,
} from './conversations.module.css';
import { fetchJailbreakSessions, jailbreakQueryKeys } from './jailbreak-api';
import { JAILBREAK_DEFAULT_TTL_HOURS } from './jailbreak-format';
import { JailbreakSessionCard } from './jailbreak-session-card';
import {
    jbError,
    jbHint,
    jbLink,
    jbMono,
    jbReadOnly,
    jbSectionHeader,
    jbSectionMeta,
    jbSectionTitle,
    jbSessionList,
} from './jailbreak.module.css';
import { useJailbreakActions } from './use-jailbreak-actions';

export interface JailbreakIndexPageProps {
    readonly chatId?: number;
}

/**
 * Per-chat `/jb` index (`/c/:chatId/jailbreak`, Jb.dc.html): every live tree-level session
 * `(chatId, rootMessageId)` with its 7-day sliding TTL, plus the `policy:*` templates usable here.
 */
export const JailbreakIndexPage = ({ chatId: chatIdProp }: JailbreakIndexPageProps = {}) => {
    const params = useParams();
    const api = usePanelApi();
    const chatId = chatIdProp ?? parseChatIdParam(params['chatId']);
    const safeChatId = chatId ?? 0;
    const actions = useJailbreakActions(safeChatId);
    const [closingRootId, setClosingRootId] = useState<number | null>(null);

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(safeChatId),
        enabled: chatId !== null,
        queryFn: ({ signal }) => api.getChatDetail(safeChatId, signal),
        retry: false,
    });

    const sessionsQuery = useQuery({
        queryKey: jailbreakQueryKeys.sessions(safeChatId),
        enabled: chatId !== null,
        queryFn: ({ signal }) => fetchJailbreakSessions(api, safeChatId, signal),
        retry: false,
    });

    const sessions = useMemo(
        () => [...(sessionsQuery.data?.sessions ?? [])].sort((left, right) => right.rootMessageId - left.rootMessageId),
        [sessionsQuery.data]
    );

    const { close } = actions;
    const handleClose = useCallback(
        (rootId: number) => {
            setClosingRootId(rootId);
            void close(rootId).finally(() => setClosingRootId(null));
        },
        [close]
    );

    const { refetch: refetchSessions } = sessionsQuery;
    const handleRetry = useCallback(() => {
        void refetchSessions();
    }, [refetchSessions]);

    if (chatId === null) {
        return <EmptyState title="无效的聊天地址" description="请从群能力中枢进入破甲会话索引。" />;
    }

    const chatTitle = detailQuery.data?.chat.title ?? `聊天 ${chatId}`;
    const data = sessionsQuery.data;
    const isObserver = detailQuery.data?.chat.access === 'observer';
    const readOnlyText =
        data === undefined || data.canManage
            ? null
            : isObserver
              ? '观察者只读 · 不能关闭 /jb'
              : '机主已锁定本群设置 · /jb 只读';

    return (
        <section className={pageStack} aria-label="破甲会话索引">
            <header className={topHeader}>
                <div className={headerTitleGroup}>
                    <Link to={`/c/${chatId}/hub`} className={breadcrumbLink}>
                        {chatTitle} › 能力
                    </Link>
                    <div className={inlineRow}>
                        <h2 className={pageTitle}>破甲会话</h2>
                        <span className={joinClassNames(scopeTag, scopeTagTree)}>树级 · 本群索引</span>
                    </div>
                </div>
            </header>

            <Card variant="default" padding="md">
                <div className={pageStack}>
                    <strong>每条 /jb 只作用于一棵对话树</strong>
                    <p className={jbHint}>
                        单独发 <code className={jbMono}>/jb [policy:名] [model:模型] 提示词</code>{' '}
                        会以这条消息为根开新树；回复某条消息发，则切换那条消息所在的树。
                        {Math.round((data?.defaultTtlHours ?? JAILBREAK_DEFAULT_TTL_HOURS) / 24)}{' '}
                        天没人用自动失效，有回复就续期。
                    </p>
                </div>
            </Card>

            {sessionsQuery.isPending ? (
                <div className={loadingRow}>
                    <Spinner size="sm" label="加载破甲会话" />
                    <span>正在加载生效中的 /jb 会话…</span>
                </div>
            ) : sessionsQuery.isError || data === undefined ? (
                <ErrorState
                    title="无法加载破甲会话"
                    message={describeReadFailureMessage(sessionsQuery.error)}
                    onRetry={handleRetry}
                    retrying={sessionsQuery.isFetching}
                />
            ) : (
                <>
                    <div className={jbSectionHeader}>
                        <h3 className={jbSectionTitle}>生效中 {sessions.length}</h3>
                        <span className={jbSectionMeta}>按根消息排序</span>
                    </div>
                    {readOnlyText !== null ? <span className={jbReadOnly}>{readOnlyText}</span> : null}
                    {actions.errorMessage !== null ? (
                        <div className={jbError} role="alert">
                            {actions.errorMessage}
                        </div>
                    ) : null}
                    {sessions.length === 0 ? (
                        <EmptyState
                            title="本群没有生效中的 /jb"
                            description="在群里发 /jb 后，对应的对话树会出现在这里。"
                        />
                    ) : (
                        <ul className={jbSessionList}>
                            {sessions.map((session) => (
                                <JailbreakSessionCard
                                    key={session.rootMessageId}
                                    session={session}
                                    ttlHours={data.defaultTtlHours}
                                    canManage={data.canManage}
                                    closing={closingRootId === session.rootMessageId}
                                    onClose={handleClose}
                                />
                            ))}
                        </ul>
                    )}

                    <div className={jbSectionHeader}>
                        <h3 className={jbSectionTitle}>可用策略模板（{data.availablePolicies.length}）</h3>
                        <Link to="/templates" className={joinClassNames(jbLink, jbSectionMeta)}>
                            管理模板 ›
                        </Link>
                    </div>
                    {data.availablePolicies.length === 0 ? (
                        <p className={jbHint}>还没有你能使用的 policy: 策略模板。</p>
                    ) : (
                        <div className={jbPolicyList}>
                            {data.availablePolicies.map((policy) => (
                                <span key={policy.id} className={jbPolicyPill}>
                                    {policy.name}
                                </span>
                            ))}
                        </div>
                    )}
                    <p className={jbHint}>
                        策略就是名字以 <code className={jbMono}>policy:</code> 开头、已启用的提示词模板；不写 policy:
                        时用第一个可用的。
                    </p>
                </>
            )}
        </section>
    );
};
