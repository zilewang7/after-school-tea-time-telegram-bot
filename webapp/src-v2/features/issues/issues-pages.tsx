import { useCallback, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import type { IssueDetail } from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { Badge, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import { IssueCreateForm } from './issue-create-form';
import { IssueDetailPanel } from './issue-detail-panel';
import { parseRouteIntParam } from './issue-helpers';
import { IssueListPanel } from './issue-list-panel';
import {
    desktopDetailPane,
    loadingBox,
    masterDetail,
    page,
    pickerLink,
    pickerList,
    secondaryLink,
} from './issues.module.css';

/** `/issues`: global cross-chat issue list with desktop Master-Detail preview. */
export const IssuesPage = () => {
    const [selectedIssueId, setSelectedIssueId] = useState<number | null>(null);

    return (
        <div className={page} data-testid="issues-page">
            <div className={masterDetail}>
                <IssueListPanel
                    scope="global"
                    selectedIssueId={selectedIssueId}
                    onSelectIssue={setSelectedIssueId}
                    newIssueHref="/issues/new"
                />
                <aside className={desktopDetailPane} aria-label="反馈详情预览">
                    {selectedIssueId !== null ? (
                        <IssueDetailPanel issueId={selectedIssueId} />
                    ) : (
                        <Card variant="subtle">
                            <EmptyState
                                title="选择一条反馈查看详情"
                                description="点击列表项的「预览」即可在右侧同屏查看详情与分诊。"
                            />
                        </Card>
                    )}
                </aside>
            </div>
        </div>
    );
};

/** `/c/:chatId/issues`: chat-scoped issue list reusing IssueListPanel. */
export const ChatIssuesPage = () => {
    const { chatId: rawChatId } = useParams();
    const chatId = useMemo(() => parseRouteIntParam(rawChatId), [rawChatId]);
    const [selectedIssueId, setSelectedIssueId] = useState<number | null>(null);

    if (chatId === null) {
        return <ErrorState title="聊天 ID 无效" message="请从聊天列表重新进入本群反馈页。" />;
    }

    return (
        <div className={page} data-testid="chat-issues-page">
            <div className={masterDetail}>
                <IssueListPanel
                    scope="chat"
                    scopeChatId={chatId}
                    selectedIssueId={selectedIssueId}
                    onSelectIssue={setSelectedIssueId}
                    newIssueHref={`/c/${chatId}/issues/new`}
                />
                <aside className={desktopDetailPane} aria-label="本群反馈详情预览">
                    {selectedIssueId !== null ? (
                        <IssueDetailPanel issueId={selectedIssueId} />
                    ) : (
                        <Card variant="subtle">
                            <EmptyState
                                title="选择一条本群反馈查看详情"
                                description="点击「预览」可在右侧同屏阅读正文与处理备注。"
                            />
                        </Card>
                    )}
                </aside>
            </div>
        </div>
    );
};

/** `/issues/new` and `/c/:chatId/issues/new`: chat picker (when global) or chat-scoped submission form. */
export const IssueNewPage = () => {
    const api = usePanelApi();
    const navigate = useNavigate();
    const { chatId: rawChatId } = useParams();
    const routeChatId = useMemo(() => parseRouteIntParam(rawChatId), [rawChatId]);

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const handleCreated = useCallback(
        (issue: IssueDetail) => {
            void navigate(`/issues/${issue.id}`, { replace: true });
        },
        [navigate]
    );

    const handleRetry = useCallback(() => {
        void meQuery.refetch();
    }, [meQuery]);

    const meChats = meQuery.data?.chats;
    const selectedChat = useMemo(
        () => (routeChatId === null || meChats === undefined ? null : (meChats.find((c) => c.chatId === routeChatId) ?? null)),
        [meChats, routeChatId]
    );

    const submittableChats = useMemo(
        () => (meChats ?? []).filter((chat) => chat.access === 'member'),
        [meChats]
    );

    if (meQuery.isPending) {
        return (
            <div className={loadingBox}>
                <Spinner size="sm" label="正在加载聊天列表" />
                <span>正在加载…</span>
            </div>
        );
    }

    if (meQuery.isError) {
        const message = isPanelApiError(meQuery.error) ? describeReadError(meQuery.error) : '加载失败';
        return <ErrorState title="无法加载提交页" message={message} onRetry={handleRetry} />;
    }

    if (routeChatId !== null) {
        if (selectedChat !== null && selectedChat.access === 'observer') {
            return (
                <div className={page} data-testid="issue-new-page">
                    <Card>
                        <EmptyState
                            title="观察者权限无法提交反馈"
                            description="你当前在该聊天仅具观察者只读权限，无法代表该聊天提交反馈。"
                            action={
                                <Link to={`/c/${routeChatId}/issues`} className={secondaryLink}>
                                    返回本群反馈
                                </Link>
                            }
                        />
                    </Card>
                </div>
            );
        }

        const showGroupNotice = selectedChat !== null && selectedChat.type !== 'private';
        return (
            <div className={page} data-testid="issue-new-page">
                <SectionHeader
                    title="提交反馈"
                    subtitle={
                        selectedChat !== null
                            ? `关联聊天：${selectedChat.title ?? `聊天 ${selectedChat.chatId}`}`
                            : `关联聊天 #${routeChatId}`
                    }
                />
                <IssueCreateForm
                    chatId={routeChatId}
                    showGroupNotice={showGroupNotice}
                    onCreated={handleCreated}
                />
            </div>
        );
    }

    return (
        <div className={page} data-testid="issue-new-picker-page">
            <SectionHeader title="提交反馈" subtitle="先选择该反馈关联的聊天" />
            {submittableChats.length === 0 ? (
                <Card>
                    <EmptyState
                        title="没有可提交反馈的聊天"
                        description="只有你作为成员参与的聊天可以提交反馈。"
                        action={
                            <Link to="/issues" className={secondaryLink}>
                                返回反馈列表
                            </Link>
                        }
                    />
                </Card>
            ) : (
                <ul className={pickerList}>
                    {submittableChats.map((chat) => (
                        <li key={chat.chatId}>
                            <Link to={`/c/${chat.chatId}/issues/new`} className={pickerLink}>
                                <span>{chat.title ?? `聊天 ${chat.chatId}`}</span>
                                <Badge tone="neutral">{chat.type === 'private' ? '私聊' : '群聊'}</Badge>
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

/** `/issues/:issueId`: full-page issue detail and Owner triage view. */
export const IssueDetailPage = () => {
    const { issueId: rawIssueId } = useParams();
    const issueId = useMemo(() => {
        const parsed = parseRouteIntParam(rawIssueId);
        return parsed !== null && parsed > 0 ? parsed : null;
    }, [rawIssueId]);

    if (issueId === null) {
        return <ErrorState title="反馈 ID 无效" message="链接中的 issueId 不合法，请返回反馈列表重新打开。" />;
    }

    return (
        <div className={page} data-testid="issue-detail-page">
            <IssueDetailPanel issueId={issueId} />
        </div>
    );
};
