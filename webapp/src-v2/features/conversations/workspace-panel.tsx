import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { WorkspaceFileSummaryView, WorkspaceHandoffView } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { formatBytes, formatDateTime } from '../../shared';
import { Badge, Button, EmptyState, ErrorState, Spinner } from '../../ui';
import {
    conversationQueryKeys,
    deleteConversationWorkspaceFile,
    describeReadFailureMessage,
    describeWriteFailureMessage,
    fetchConversationWorkspace,
} from './conversation-api';
import { RichAnswerView } from './rich-answer-view';
import { WorkspaceFileList } from './workspace-panel-file-list';
import { previewKindOf, type WorkspacePreviewMode } from './workspace-panel-helpers';
import { WorkspacePreviewPane } from './workspace-panel-preview';
import { WorkspaceQuotaGrid } from './workspace-panel-quota';
import {
    errorMessage,
    handoffBox,
    handoffHeader,
    handoffMeta,
    handoffPreview,
    handoffTitle,
    handoffTitleRow,
    loadingBox,
    scopePillTree,
    statusMessage,
    workspaceHeader,
    workspaceSplit,
    workspaceStack,
    workspaceTitle,
    workspaceTitleRow,
} from './workspace-panel.module.css';

export interface WorkspacePanelProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly member: boolean;
}

const WorkspaceHeader = ({ showStatus }: { readonly showStatus: boolean }) => (
    <header className={workspaceHeader}>
        <div className={workspaceTitleRow}>
            <h3 className={workspaceTitle}>对话工作区</h3>
            <span className={scopePillTree}>树级 · 仅成员</span>
        </div>
        {showStatus ? (
            <p className={statusMessage}>模型用 workspace 工具在这棵树里读写草稿；7 天未使用自动清理。</p>
        ) : null}
    </header>
);

interface HandoffCardProps {
    readonly handoff: WorkspaceHandoffView;
    readonly onOpen: () => void;
}

const HandoffCard = ({ handoff, onOpen }: HandoffCardProps) => (
    <div className={handoffBox}>
        <div className={handoffHeader}>
            <div className={handoffTitleRow}>
                <h3 className={handoffTitle}>Handoff 交接摘要</h3>
                <Badge tone="accent">handoff.md</Badge>
                {handoff.truncated ? <Badge tone="warning">已截断前 2000 字</Badge> : null}
            </div>
            <Button variant="secondary" size="sm" onClick={onOpen}>
                打开完整文件
            </Button>
        </div>
        <span className={handoffMeta}>
            {handoff.charCount} 字 · {formatBytes(handoff.sizeBytes)} · 更新于 {formatDateTime(handoff.updatedAt)}
        </span>
        <div className={handoffPreview}>
            <RichAnswerView markdown={handoff.previewText} media={[]} compact />
        </div>
    </div>
);

/**
 * Conversation Workspace virtual file browser (`文件` segment & `/c/:chatId/conv/:rootId/workspace`).
 *
 * Security invariants:
 * - Observers are blocked fail-closed (no API fetch issued).
 * - Markdown preview uses the safe React-element `RichAnswerView` (lazy `vendor-tgmd`, zero raw HTML).
 * - HTML files default to code source view; optional static preview uses an empty `sandbox=""` iframe.
 * - Downloads use a short-lived signed `/e/:token` ticket (Telegram >= 8.0 native popup).
 * - Deletion requires Fail-Closed L2 confirmation via `HostBridge.ui.confirm`.
 */
export const WorkspacePanel = ({ chatId, rootId, member }: WorkspacePanelProps) => {
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();

    const [selectedPath, setSelectedPath] = useState<string | null>(null);
    const [previewMode, setPreviewMode] = useState<WorkspacePreviewMode>('source');
    const [writeError, setWriteError] = useState<string | null>(null);

    const workspaceQueryKey = useMemo(() => conversationQueryKeys.workspace(chatId, rootId), [chatId, rootId]);

    const workspaceQuery = useQuery({
        queryKey: workspaceQueryKey,
        enabled: member,
        queryFn: ({ signal }) => fetchConversationWorkspace(api, chatId, rootId, signal),
    });

    const workspace = workspaceQuery.data ?? null;

    const effectiveSelectedPath = useMemo(() => {
        if (workspace === null || workspace.files.length === 0) return null;
        if (selectedPath !== null && workspace.files.some((file) => file.path === selectedPath)) {
            return selectedPath;
        }
        return workspace.files[0]?.path ?? null;
    }, [workspace, selectedPath]);

    const selectedSummary = useMemo(
        () => workspace?.files.find((file) => file.path === effectiveSelectedPath) ?? null,
        [workspace, effectiveSelectedPath]
    );

    const deleteMutation = useMutation({
        mutationFn: (path: string) => deleteConversationWorkspaceFile(api, chatId, rootId, path),
        onSuccess: (result) => {
            setWriteError(null);
            host.ui.haptic.notify('success');
            host.ui.toast({
                message: `已删除 ${result.deletedPath}（释放 ${formatBytes(result.freedBytes)}）`,
                tone: 'success',
            });
            setSelectedPath((current) => (current === result.deletedPath ? null : current));
            void queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
            void queryClient.invalidateQueries({ queryKey: conversationQueryKeys.tree(chatId, rootId) });
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setWriteError(describeWriteFailureMessage(error).message);
        },
    });

    const handleSelectFile = useCallback(
        (file: WorkspaceFileSummaryView) => {
            host.ui.haptic.selection();
            setWriteError(null);
            setSelectedPath(file.path);
            setPreviewMode(previewKindOf(file.path, file.mimeType) === 'markdown' ? 'rendered' : 'source');
        },
        [host]
    );

    const handleOpenHandoff = useCallback(() => {
        const handoffEntry = workspace?.files.find((file) => file.isHandoff);
        if (handoffEntry !== undefined) handleSelectFile(handoffEntry);
    }, [workspace, handleSelectFile]);

    const { isPending: deleting, mutate: deleteFile } = deleteMutation;
    const handleDeleteFile = useCallback(
        (targetPath: string, sizeBytes: number) => {
            if (deleting) return;
            setWriteError(null);
            host.ui.haptic.notify('warning');
            void host.ui
                .confirm({
                    title: '删除工作区文件',
                    message: `确定删除《${targetPath}》（${formatBytes(sizeBytes)}）？删除后不可恢复，将立即释放工作区配额。`,
                    confirmLabel: '删除文件',
                    cancelLabel: '取消',
                    intent: 'destructive',
                    level: 'L2',
                })
                .then((result) => {
                    if (result.confirmed) deleteFile(targetPath);
                });
        },
        [deleteFile, deleting, host]
    );

    const handleRetryWorkspace = useCallback(() => {
        void workspaceQuery.refetch();
    }, [workspaceQuery]);

    if (!member) {
        return (
            <div className={workspaceStack} aria-label="会话工作区文件浏览器">
                <WorkspaceHeader showStatus={false} />
                <EmptyState
                    title="仅限本聊天成员查看"
                    description="观察者（包括未加群的机主）无法读取或删除会话工作区中的草稿文件。加入该群后再查看。"
                />
            </div>
        );
    }

    if (workspaceQuery.isPending) {
        return (
            <div className={loadingBox}>
                <Spinner size="sm" label="加载工作区文件" />
                <span>正在加载工作区文件…</span>
            </div>
        );
    }

    if (workspaceQuery.isError || workspace === null) {
        return (
            <ErrorState
                title="无法加载工作区文件"
                message={describeReadFailureMessage(workspaceQuery.error)}
                onRetry={handleRetryWorkspace}
                retrying={workspaceQuery.isFetching}
            />
        );
    }

    return (
        <div className={workspaceStack} aria-label="会话工作区文件浏览器">
            <WorkspaceHeader showStatus />

            <WorkspaceQuotaGrid quota={workspace.quota} />

            {!workspace.canDelete ? (
                <p className={statusMessage}>机主已锁定本群设置：成员不能删除工作区文件（下载与复制不受影响）。</p>
            ) : null}

            {workspace.handoff !== null ? <HandoffCard handoff={workspace.handoff} onOpen={handleOpenHandoff} /> : null}

            {writeError !== null ? (
                <p className={errorMessage} role="alert">
                    {writeError}
                </p>
            ) : null}

            {workspace.files.length === 0 ? (
                <EmptyState
                    title="本会话暂无工作区文件"
                    description="当模型在本对话中创建代码草稿、笔记或 Handoff 交接文件时，它们会显示在这里（保留 7 天）。"
                />
            ) : (
                <div className={workspaceSplit}>
                    <WorkspaceFileList
                        files={workspace.files}
                        selectedPath={effectiveSelectedPath}
                        onSelect={handleSelectFile}
                    />
                    <WorkspacePreviewPane
                        chatId={chatId}
                        rootId={rootId}
                        path={effectiveSelectedPath}
                        listedSizeBytes={selectedSummary?.sizeBytes ?? null}
                        previewMode={previewMode}
                        onPreviewModeChange={setPreviewMode}
                        canDelete={workspace.canDelete}
                        deleting={deleting}
                        onDelete={handleDeleteFile}
                    />
                </div>
            )}
        </div>
    );
};
