import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { match } from 'ts-pattern';
import type { WorkspaceFileSummaryView } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { formatBytes, formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { CodeBlock } from './code-block';
import {
    conversationQueryKeys,
    deleteConversationWorkspaceFile,
    describeReadFailureMessage,
    describeWriteFailureMessage,
    fetchConversationWorkspace,
    fetchWorkspaceFilePreview,
} from './conversation-api';
import { copyTextToClipboard } from './conversation-format';
import { RichAnswerView } from './rich-answer-view';
import {
    errorMessage,
    fileButton,
    fileButtonActive,
    fileHeader,
    fileIcon,
    fileList,
    fileMeta,
    filePath,
    fileRowInner,
    fileSummary,
    fileTextCol,
    handoffBox,
    handoffHeader,
    handoffMeta,
    handoffPreview,
    handoffTitle,
    handoffTitleRow,
    htmlSandboxFrame,
    loadingBox,
    markdownPreviewBox,
    modeButton,
    modeButtonActive,
    modeToggle,
    previewActions,
    previewHeader,
    previewMeta,
    previewPane,
    previewPath,
    previewTitleGroup,
    quotaCard,
    quotaCardLabel,
    quotaCardValue,
    quotaCardsGrid,
    quotaFill,
    quotaFillDanger,
    quotaFillWarn,
    quotaTrack,
    sandboxNotice,
    scopePillTree,
    statusMessage,
    workspaceHeader,
    workspaceSplit,
    workspaceStack,
    workspaceTitle,
    workspaceTitleRow,
} from './workspace-panel.module.css';

type PreviewKind = 'markdown' | 'html' | 'code';
type PreviewMode = 'source' | 'rendered';

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
    ts: 'typescript',
    tsx: 'tsx',
    mts: 'typescript',
    js: 'javascript',
    jsx: 'jsx',
    mjs: 'javascript',
    json: 'json',
    md: 'markdown',
    markdown: 'markdown',
    html: 'html',
    htm: 'html',
    css: 'css',
    py: 'python',
    sql: 'sql',
    sh: 'bash',
    bash: 'bash',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    xml: 'xml',
    svg: 'xml',
    txt: 'text',
    csv: 'csv',
};

const extensionOf = (path: string): string => {
    const base = path.split('/').at(-1) ?? path;
    const dot = base.lastIndexOf('.');
    return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
};

const baseNameOf = (path: string): string => path.split('/').at(-1) ?? path;

const languageOfPath = (path: string): string => EXTENSION_LANGUAGE_MAP[extensionOf(path)] ?? 'text';

const previewKindOf = (path: string, mimeType: string): PreviewKind => {
    const ext = extensionOf(path);
    if (ext === 'md' || ext === 'markdown' || mimeType.startsWith('text/markdown')) return 'markdown';
    if (ext === 'html' || ext === 'htm' || mimeType.startsWith('text/html')) return 'html';
    return 'code';
};

export interface WorkspacePanelProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly member: boolean;
}

/**
 * Conversation Workspace virtual file browser (`文件` segment & `/c/:chatId/conv/:rootId/workspace`).
 *
 * Security invariants:
 * - Observers are blocked fail-closed (no API fetch issued).
 * - Markdown preview uses the safe React-element `RichAnswerView` (lazy `vendor-tgmd`, zero raw HTML).
 * - HTML files default to code source view; optional static preview uses an empty `sandbox=""` iframe
 *   (scripts, same-origin, forms, and popups completely disabled).
 * - Deletion requires Fail-Closed L2 confirmation via `HostBridge.ui.confirm`.
 */
export const WorkspacePanel = ({ chatId, rootId, member }: WorkspacePanelProps) => {
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();

    const [selectedPath, setSelectedPath] = useState<string | null>(null);
    const [previewMode, setPreviewMode] = useState<PreviewMode>('source');
    const [writeError, setWriteError] = useState<string | null>(null);

    const workspaceQueryKey = useMemo(
        () => conversationQueryKeys.workspace(chatId, rootId),
        [chatId, rootId]
    );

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

    const fileQuery = useQuery({
        queryKey:
            effectiveSelectedPath === null
                ? (['panel', 'workspace-file', 'none'] as const)
                : conversationQueryKeys.workspaceFile(chatId, rootId, effectiveSelectedPath),
        enabled: member && effectiveSelectedPath !== null,
        queryFn: ({ signal }) =>
            fetchWorkspaceFilePreview(api, chatId, rootId, effectiveSelectedPath ?? '', signal),
    });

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
            void queryClient.invalidateQueries({
                queryKey: conversationQueryKeys.tree(chatId, rootId),
            });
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
            const kind = previewKindOf(file.path, file.mimeType);
            setPreviewMode(kind === 'markdown' ? 'rendered' : 'source');
        },
        [host]
    );

    const handleOpenHandoff = useCallback(() => {
        if (workspace === null) return;
        const handoffEntry = workspace.files.find((file) => file.isHandoff);
        if (handoffEntry === undefined) return;
        handleSelectFile(handoffEntry);
    }, [workspace, handleSelectFile]);

    const handleCopyContent = useCallback(() => {
        const preview = fileQuery.data;
        if (preview === undefined) return;
        void copyTextToClipboard(preview.content).then((ok) => {
            if (!ok) {
                host.ui.toast({ message: '复制失败，请手动选中复制', tone: 'warning' });
                return;
            }
            host.ui.haptic.impact('light');
            host.ui.toast({ message: `已复制 ${preview.path}`, tone: 'success' });
        });
    }, [fileQuery.data, host]);

    const handleDownloadBlob = useCallback(() => {
        const preview = fileQuery.data;
        if (preview === undefined) return;
        void host.files
            .download({
                kind: 'text-blob',
                text: preview.content,
                fileName: baseNameOf(preview.path),
                mimeType: preview.mimeType,
            })
            .then((outcome) => {
                if (outcome.status === 'started') {
                    host.ui.haptic.notify('success');
                    host.ui.toast({ message: `已开始下载 ${baseNameOf(preview.path)}`, tone: 'success' });
                    return;
                }
                if (outcome.status === 'failed') {
                    host.ui.haptic.notify('warning');
                    host.ui.toast({
                        message: outcome.fallbackCopyRecommended
                            ? '当前客户端不支持直接下载，请使用「复制」保存内容'
                            : '下载失败，请稍后重试',
                        tone: 'warning',
                    });
                }
            });
    }, [fileQuery.data, host]);

    const handleDeleteFile = useCallback(
        (targetPath: string, sizeBytes: number) => {
            if (deleteMutation.isPending) return;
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
                    if (!result.confirmed) return;
                    deleteMutation.mutate(targetPath);
                });
        },
        [deleteMutation, host]
    );

    const handleRetryWorkspace = useCallback(() => {
        void workspaceQuery.refetch();
    }, [workspaceQuery]);

    const handleRetryFile = useCallback(() => {
        void fileQuery.refetch();
    }, [fileQuery]);

    const selectedSummary = useMemo(
        () =>
            workspace?.files.find((file) => file.path === effectiveSelectedPath) ?? null,
        [workspace, effectiveSelectedPath]
    );

    const preview = fileQuery.data ?? null;
    const previewKind: PreviewKind =
        preview === null ? 'code' : previewKindOf(preview.path, preview.mimeType);

    if (!member) {
        return (
            <div className={workspaceStack} aria-label="会话工作区文件浏览器">
                <header className={workspaceHeader}>
                    <div className={workspaceTitleRow}>
                        <h3 className={workspaceTitle}>对话工作区</h3>
                        <span className={scopePillTree}>树级 · 仅成员</span>
                    </div>
                </header>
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

    const bytesRatio =
        workspace.quota.maxConversationBytes > 0
            ? Math.min(1, workspace.quota.totalBytes / workspace.quota.maxConversationBytes)
            : 0;
    const filesRatio =
        workspace.quota.maxFiles > 0
            ? Math.min(1, workspace.quota.fileCount / workspace.quota.maxFiles)
            : 0;
    const filesFillClass = joinClassNames(
        quotaFill,
        filesRatio >= 0.9 ? quotaFillDanger : filesRatio >= 0.75 ? quotaFillWarn : false
    );
    const bytesFillClass = joinClassNames(
        quotaFill,
        bytesRatio >= 0.9 ? quotaFillDanger : bytesRatio >= 0.75 ? quotaFillWarn : false
    );

    return (
        <div className={workspaceStack} aria-label="会话工作区文件浏览器">
            <header className={workspaceHeader}>
                <div className={workspaceTitleRow}>
                    <h3 className={workspaceTitle}>对话工作区</h3>
                    <span className={scopePillTree}>树级 · 仅成员</span>
                </div>
                <p className={statusMessage}>
                    模型用 workspace 工具在这棵树里读写草稿；7 天未使用自动清理。
                </p>
            </header>

            {/* 2-Card Quota Grid (Files.dc.html) */}
            <div className={quotaCardsGrid} aria-label="工作区配额">
                <div className={quotaCard}>
                    <span className={quotaCardLabel}>工作区配额 · 文件</span>
                    <span className={quotaCardValue}>
                        {workspace.quota.fileCount} / {workspace.quota.maxFiles}
                    </span>
                    <div
                        className={quotaTrack}
                        role="progressbar"
                        aria-label="工作区文件数占比"
                        aria-valuenow={Math.round(filesRatio * 100)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                    >
                        <div
                            className={filesFillClass}
                            style={{ width: `${Math.max(filesRatio > 0 ? 3 : 0, Math.round(filesRatio * 100))}%` }}
                        />
                    </div>
                </div>
                <div className={quotaCard}>
                    <span className={quotaCardLabel}>
                        本树容量 · 单文件 ≤ {formatBytes(workspace.quota.maxFileBytes)}
                    </span>
                    <span className={quotaCardValue}>
                        {formatBytes(workspace.quota.totalBytes)} /{' '}
                        {formatBytes(workspace.quota.maxConversationBytes)}
                    </span>
                    <div
                        className={quotaTrack}
                        role="progressbar"
                        aria-label="工作区容量占比"
                        aria-valuenow={Math.round(bytesRatio * 100)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                    >
                        <div
                            className={bytesFillClass}
                            style={{ width: `${Math.max(bytesRatio > 0 ? 2 : 0, Math.round(bytesRatio * 100))}%` }}
                        />
                    </div>
                </div>
            </div>

            {!workspace.canDelete ? (
                <p className={statusMessage}>
                    机主已锁定本群设置：成员不能删除工作区文件（下载与复制不受影响）。
                </p>
            ) : null}

            {/* Handoff summary card */}
            {workspace.handoff !== null ? (
                <div className={handoffBox}>
                    <div className={handoffHeader}>
                        <div className={handoffTitleRow}>
                            <h3 className={handoffTitle}>Handoff 交接摘要</h3>
                            <Badge tone="accent">handoff.md</Badge>
                            {workspace.handoff.truncated ? (
                                <Badge tone="warning">已截断前 2000 字</Badge>
                            ) : null}
                        </div>
                        <Button variant="secondary" size="sm" onClick={handleOpenHandoff}>
                            打开完整文件
                        </Button>
                    </div>
                    <span className={handoffMeta}>
                        {workspace.handoff.charCount} 字 · {formatBytes(workspace.handoff.sizeBytes)}{' '}
                        · 更新于 {formatDateTime(workspace.handoff.updatedAt)}
                    </span>
                    <div className={handoffPreview}>
                        <RichAnswerView
                            markdown={workspace.handoff.previewText}
                            media={[]}
                            compact
                        />
                    </div>
                </div>
            ) : null}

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
                    {/* File list */}
                    <ul className={fileList} aria-label="工作区文件列表">
                        {workspace.files.map((file) => {
                            const active = file.path === effectiveSelectedPath;
                            return (
                                <li key={file.path}>
                                    <button
                                        type="button"
                                        className={joinClassNames(
                                            fileButton,
                                            active && fileButtonActive
                                        )}
                                        aria-current={active ? 'true' : undefined}
                                        onClick={() => handleSelectFile(file)}
                                    >
                                        <div className={fileRowInner}>
                                            <svg
                                                className={fileIcon}
                                                viewBox="0 0 24 24"
                                                fill="none"
                                                stroke="currentColor"
                                                strokeWidth={1.8}
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                                aria-hidden="true"
                                            >
                                                <path d="M7 3h7l5 5v13H7z" />
                                                <path d="M14 3v5h5" />
                                            </svg>
                                            <div className={fileTextCol}>
                                                <div className={fileHeader}>
                                                    <span className={filePath}>{file.path}</span>
                                                    {file.isHandoff ? (
                                                        <Badge tone="accent">交接</Badge>
                                                    ) : null}
                                                </div>
                                                <div className={fileMeta}>
                                                    <span>{formatBytes(file.sizeBytes)}</span>
                                                    <span>·</span>
                                                    <span>{file.mimeType}</span>
                                                    <span>·</span>
                                                    <span>{formatDateTime(file.updatedAt)}</span>
                                                </div>
                                                {file.summary !== '' ? (
                                                    <p className={fileSummary}>{file.summary}</p>
                                                ) : null}
                                            </div>
                                        </div>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>

                    {/* Preview pane */}
                    <Card variant="default" padding="md">
                        <div className={previewPane} aria-label="工作区文件预览">
                            {effectiveSelectedPath === null ? (
                                <EmptyState title="选择一个文件以预览" />
                            ) : fileQuery.isPending ? (
                                <div className={loadingBox}>
                                    <Spinner size="sm" label="加载文件内容" />
                                    <span>正在读取 {effectiveSelectedPath}…</span>
                                </div>
                            ) : fileQuery.isError || preview === null ? (
                                <ErrorState
                                    title="无法读取文件"
                                    message={describeReadFailureMessage(fileQuery.error)}
                                    onRetry={handleRetryFile}
                                    retrying={fileQuery.isFetching}
                                />
                            ) : (
                                <>
                                    <div className={previewHeader}>
                                        <div className={previewTitleGroup}>
                                            <h3 className={previewPath}>{preview.path}</h3>
                                            <span className={previewMeta}>
                                                {formatBytes(preview.sizeBytes)} · {preview.lineCount} 行 ·{' '}
                                                {preview.mimeType} · 更新于{' '}
                                                {formatDateTime(preview.updatedAt)}
                                            </span>
                                        </div>
                                        <div className={previewActions}>
                                            {previewKind !== 'code' ? (
                                                <div
                                                    className={modeToggle}
                                                    role="group"
                                                    aria-label="预览模式"
                                                >
                                                    <button
                                                        type="button"
                                                        className={joinClassNames(
                                                            modeButton,
                                                            previewMode === 'source' &&
                                                                modeButtonActive
                                                        )}
                                                        aria-pressed={previewMode === 'source'}
                                                        onClick={() => setPreviewMode('source')}
                                                    >
                                                        源码
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className={joinClassNames(
                                                            modeButton,
                                                            previewMode === 'rendered' &&
                                                                modeButtonActive
                                                        )}
                                                        aria-pressed={previewMode === 'rendered'}
                                                        onClick={() => setPreviewMode('rendered')}
                                                    >
                                                        {previewKind === 'html'
                                                            ? '静态沙箱'
                                                            : '渲染预览'}
                                                    </button>
                                                </div>
                                            ) : null}
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                onClick={handleCopyContent}
                                            >
                                                复制
                                            </Button>
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                onClick={handleDownloadBlob}
                                            >
                                                下载
                                            </Button>
                                            {workspace.canDelete ? (
                                                <Button
                                                    variant="danger"
                                                    size="sm"
                                                    loading={deleteMutation.isPending}
                                                    disabled={deleteMutation.isPending}
                                                    onClick={() =>
                                                        handleDeleteFile(
                                                            preview.path,
                                                            selectedSummary?.sizeBytes ??
                                                                preview.sizeBytes
                                                        )
                                                    }
                                                >
                                                    删除
                                                </Button>
                                            ) : null}
                                        </div>
                                    </div>

                                    {preview.truncated ? (
                                        <div className={sandboxNotice} role="status">
                                            <span>
                                                文件超过 512 KB 内联预览上限，当前仅展示前半段内容。
                                            </span>
                                        </div>
                                    ) : null}

                                    {match({ previewKind, previewMode })
                                        .with({ previewKind: 'markdown', previewMode: 'rendered' }, () => (
                                            <div className={markdownPreviewBox}>
                                                <RichAnswerView
                                                    markdown={preview.content}
                                                    media={[]}
                                                />
                                            </div>
                                        ))
                                        .with({ previewKind: 'html', previewMode: 'rendered' }, () => (
                                            <>
                                                <div className={sandboxNotice}>
                                                    <span>
                                                        静态沙箱预览（脚本、同源访问与表单均已禁用）
                                                    </span>
                                                    <Badge tone="neutral">sandbox</Badge>
                                                </div>
                                                <iframe
                                                    title={`HTML 静态沙箱预览: ${preview.path}`}
                                                    className={htmlSandboxFrame}
                                                    sandbox=""
                                                    srcDoc={preview.content}
                                                />
                                            </>
                                        ))
                                        .otherwise(() => (
                                            <CodeBlock
                                                code={preview.content}
                                                language={languageOfPath(preview.path)}
                                                copyable
                                            />
                                        ))}
                                </>
                            )}
                        </div>
                    </Card>
                </div>
            )}
        </div>
    );
};
