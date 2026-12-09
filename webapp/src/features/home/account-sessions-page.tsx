import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type { WebSessionView } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, ScopeBadge, SectionHeader, Spinner } from '../../ui';
import {
    actionRow,
    badgeRow,
    deviceIcon,
    deviceLead,
    deviceTitle,
    layout,
    loadingBox,
    metaGrid,
    metaItem,
    metaLabel,
    metaValue,
    noticeError,
    noticeSuccess,
    page,
    securityList,
    securityTitle,
    sessionCard,
    sessionCardCurrent,
    sessionHeader,
    sessionList,
    stack,
} from './account-sessions.module.css';

interface SessionCardRowProps {
    readonly session: WebSessionView;
    readonly revoking: boolean;
    readonly disabled: boolean;
    readonly onRevoke: (session: WebSessionView) => void;
}

const SessionCardRow = ({ session, revoking, disabled, onRevoke }: SessionCardRowProps) => {
    const handleRevoke = useCallback(() => {
        onRevoke(session);
    }, [onRevoke, session]);

    return (
        <li
            data-testid={`session-item-${session.sessionId}`}
            className={joinClassNames(sessionCard, session.isCurrent && sessionCardCurrent)}
        >
            <div className={sessionHeader}>
                <div className={deviceLead}>
                    <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        className={deviceIcon}
                    >
                        <rect x="3" y="4" width="18" height="12" rx="2" />
                        <path d="M8 20h8M12 16v4" />
                    </svg>
                    <h3 className={deviceTitle}>{session.deviceLabel}</h3>
                </div>
                <div className={badgeRow}>
                    {session.isCurrent ? (
                        <Badge tone="success">当前设备</Badge>
                    ) : (
                        <Badge tone="neutral">其他设备</Badge>
                    )}
                </div>
            </div>

            <dl className={metaGrid}>
                <div className={metaItem}>
                    <dt className={metaLabel}>来源网段</dt>
                    <dd className={metaValue}>{session.ipHint ?? '未知'}</dd>
                </div>
                <div className={metaItem}>
                    <dt className={metaLabel}>最近活跃</dt>
                    <dd className={metaValue}>
                        {formatRelativeTime(session.lastSeenAt)}（{formatDateTime(session.lastSeenAt)}）
                    </dd>
                </div>
                <div className={metaItem}>
                    <dt className={metaLabel}>登录时间</dt>
                    <dd className={metaValue}>{formatDateTime(session.createdAt)}</dd>
                </div>
                <div className={metaItem}>
                    <dt className={metaLabel}>到期时间</dt>
                    <dd className={metaValue}>{formatDateTime(session.expiresAt)}</dd>
                </div>
            </dl>

            <div className={actionRow}>
                <Button
                    variant={session.isCurrent ? 'secondary' : 'danger'}
                    size="sm"
                    disabled={disabled}
                    loading={revoking}
                    onClick={handleRevoke}
                >
                    {session.isCurrent ? '退出当前设备' : '下线此设备'}
                </Button>
            </div>
        </li>
    );
};

/**
 * `/account/sessions`: multi-device Web session management with current-device
 * marking and Fail-Closed L2 confirmation for single and revoke-others actions.
 */
export const AccountSessionsPage = () => {
    const host = useHost();
    const api = usePanelApi();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
    const [feedback, setFeedback] = useState<{ readonly tone: 'success' | 'error'; readonly text: string } | null>(
        null
    );

    const sessionsQuery = useQuery({
        queryKey: panelQueryKeys.webSessions(),
        queryFn: ({ signal }) => api.getWebSessions(signal),
    });

    const revokeOneMutation = useMutation({
        mutationFn: (sessionId: string) => api.revokeWebSession(sessionId),
        onSuccess: async (result) => {
            host.ui.haptic.notify('success');
            setRevokingSessionId(null);
            if (result.revokedCurrent) {
                queryClient.clear();
                void navigate('/login', { replace: true });
                return;
            }
            setFeedback({ tone: 'success', text: '该浏览器设备已远程下线，下次请求将立即失效。' });
            await queryClient.invalidateQueries({ queryKey: panelQueryKeys.webSessions() });
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setRevokingSessionId(null);
            setFeedback({
                tone: 'error',
                text: isPanelApiError(error) ? describeWriteError(error).message : '下线设备失败，请稍后重试',
            });
        },
    });

    const revokeOthersMutation = useMutation({
        mutationFn: () => api.revokeOtherWebSessions(),
        onSuccess: async (result) => {
            host.ui.haptic.notify('success');
            setFeedback({
                tone: 'success',
                text:
                    result.revokedCount > 0
                        ? `已下线其余 ${result.revokedCount} 台网页端设备。`
                        : '没有可下线的其他设备。',
            });
            await queryClient.invalidateQueries({ queryKey: panelQueryKeys.webSessions() });
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setFeedback({
                tone: 'error',
                text: isPanelApiError(error) ? describeWriteError(error).message : '批量下线失败，请稍后重试',
            });
        },
    });

    const sessions = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data?.sessions]);
    const hasCurrentSession = useMemo(() => sessions.some((item) => item.isCurrent), [sessions]);
    const otherSessionsCount = useMemo(
        () => sessions.filter((item) => !item.isCurrent).length,
        [sessions]
    );

    const handleRevokeOne = useCallback(
        (session: WebSessionView) => {
            if (revokeOneMutation.isPending || revokeOthersMutation.isPending) return;
            setFeedback(null);
            host.ui.haptic.notify('warning');
            void host.ui
                .confirm({
                    level: 'L2',
                    intent: 'destructive',
                    title: session.isCurrent ? '退出当前 Web 设备' : '远程下线该设备',
                    message: session.isCurrent
                        ? '退出后当前浏览器会立即清除登录状态，需重新向 Bot 获取身份码登录。'
                        : `确定下线「${session.deviceLabel}」（${session.ipHint ?? '未知网段'}）吗？该设备将立即失去面板访问权限。`,
                    confirmLabel: session.isCurrent ? '确认退出' : '确认下线',
                    cancelLabel: '取消',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    setRevokingSessionId(session.sessionId);
                    revokeOneMutation.mutate(session.sessionId);
                });
        },
        [host, revokeOneMutation, revokeOthersMutation.isPending]
    );

    const handleRevokeOthers = useCallback(() => {
        if (otherSessionsCount === 0 || revokeOthersMutation.isPending || revokeOneMutation.isPending) {
            return;
        }
        setFeedback(null);
        host.ui.haptic.notify('warning');
        void host.ui
            .confirm({
                level: 'L2',
                intent: 'destructive',
                title: hasCurrentSession ? '下线其余全部设备' : '下线全部 Web 设备',
                message: hasCurrentSession
                    ? `确定立即下线除当前浏览器外的其余 ${otherSessionsCount} 台已登录设备吗？`
                    : `确定立即下线全部 ${otherSessionsCount} 台已登录的网页端设备吗？（不会影响 Telegram 客户端中的 Mini App）`,
                confirmLabel: `下线 ${otherSessionsCount} 台`,
                cancelLabel: '取消',
            })
            .then((result) => {
                if (!result.confirmed) return;
                revokeOthersMutation.mutate();
            });
    }, [hasCurrentSession, host, otherSessionsCount, revokeOneMutation.isPending, revokeOthersMutation]);

    const handleRetry = useCallback(() => {
        void sessionsQuery.refetch();
    }, [sessionsQuery]);

    if (sessionsQuery.isPending) {
        return (
            <div className={loadingBox}>
                <Spinner size="sm" label="正在加载登录设备" />
                <span>正在加载已登录设备…</span>
            </div>
        );
    }

    if (sessionsQuery.isError) {
        const message = isPanelApiError(sessionsQuery.error)
            ? describeReadError(sessionsQuery.error)
            : '加载登录设备失败';
        return <ErrorState title="无法加载登录设备" message={message} onRetry={handleRetry} />;
    }

    const busy = revokeOneMutation.isPending || revokeOthersMutation.isPending;

    return (
        <div className={page} data-testid="account-sessions-page">
            <SectionHeader
                title="已登录设备"
                subtitle={`当前共 ${sessions.length} 个活跃浏览器会话 · 新设备登录会私聊提醒你`}
                action={
                    <div className={badgeRow}>
                        <ScopeBadge scope="personal" />
                        {otherSessionsCount > 0 ? (
                            <Button
                                variant="danger"
                                size="sm"
                                disabled={busy}
                                loading={revokeOthersMutation.isPending}
                                onClick={handleRevokeOthers}
                            >
                                {hasCurrentSession
                                    ? `下线其余全部 (${otherSessionsCount})`
                                    : `下线全部设备 (${otherSessionsCount})`}
                            </Button>
                        ) : null}
                    </div>
                }
            />

            {feedback !== null ? (
                <p
                    role={feedback.tone === 'error' ? 'alert' : 'status'}
                    className={feedback.tone === 'error' ? noticeError : noticeSuccess}
                >
                    {feedback.text}
                </p>
            ) : null}

            <div className={layout}>
                <div className={stack}>
                    {sessions.length === 0 ? (
                        <Card>
                            <EmptyState
                                title="当前没有活跃的网页端会话"
                                description="当你通过 /web 身份码在浏览器登录面板后，已登录设备会显示在这里并支持随时远程下线。"
                            />
                        </Card>
                    ) : (
                        <ul className={sessionList}>
                            {sessions.map((session) => (
                                <SessionCardRow
                                    key={session.sessionId}
                                    session={session}
                                    revoking={
                                        revokingSessionId === session.sessionId &&
                                        revokeOneMutation.isPending
                                    }
                                    disabled={busy}
                                    onRevoke={handleRevokeOne}
                                />
                            ))}
                        </ul>
                    )}
                </div>

                <Card variant="subtle">
                    <div className={stack}>
                        <h2 className={securityTitle}>会话与新设备安全策略</h2>
                        <ul className={securityList}>
                            <li>每次通过浏览器身份码登录成功后，Bot 会向你的私聊发送新设备登录提醒，方便第一时间发现异常登录。</li>
                            <li>服务端仅保存会话令牌摘要与脱敏设备/网段信息，绝不向客户端暴露凭证原文。</li>
                            <li>远程下线仅影响对应的浏览器会话，不会退出 Telegram 客户端内的 Mini App。</li>
                        </ul>
                    </div>
                </Card>
            </div>
        </div>
    );
};
