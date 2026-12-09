import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { match } from 'ts-pattern';
import type { WorkspaceFilePreviewResponse } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { formatBytes, formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { CodeBlock } from './code-block';
import { conversationQueryKeys, describeReadFailureMessage, fetchWorkspaceFilePreview } from './conversation-api';
import { copyTextToClipboard } from './conversation-format';
import { RichAnswerView } from './rich-answer-view';
import { useWorkspaceFileDownload } from './workspace-panel-download';
import {
    languageOfPath,
    previewKindOf,
    type WorkspacePreviewKind,
    type WorkspacePreviewMode,
} from './workspace-panel-helpers';
import {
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
    sandboxNotice,
} from './workspace-panel.module.css';

export interface WorkspacePreviewPaneProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly path: string | null;
    /** Size from the file list; the preview may be truncated so its own size is only a fallback. */
    readonly listedSizeBytes: number | null;
    readonly previewMode: WorkspacePreviewMode;
    readonly onPreviewModeChange: (mode: WorkspacePreviewMode) => void;
    readonly canDelete: boolean;
    readonly deleting: boolean;
    readonly onDelete: (path: string, sizeBytes: number) => void;
}

interface PreviewBodyProps {
    readonly preview: WorkspaceFilePreviewResponse;
    readonly kind: WorkspacePreviewKind;
    readonly mode: WorkspacePreviewMode;
}

/** Markdown renders through safe React elements; HTML only inside an empty `sandbox=""` iframe. */
const PreviewBody = ({ preview, kind, mode }: PreviewBodyProps) =>
    match({ kind, mode })
        .with({ kind: 'markdown', mode: 'rendered' }, () => (
            <div className={markdownPreviewBox}>
                <RichAnswerView markdown={preview.content} media={[]} />
            </div>
        ))
        .with({ kind: 'html', mode: 'rendered' }, () => (
            <>
                <div className={sandboxNotice}>
                    <span>静态沙箱预览（脚本、同源访问与表单均已禁用）</span>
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
        .otherwise(() => <CodeBlock code={preview.content} language={languageOfPath(preview.path)} copyable />);

interface ModeToggleProps {
    readonly kind: WorkspacePreviewKind;
    readonly mode: WorkspacePreviewMode;
    readonly onChange: (mode: WorkspacePreviewMode) => void;
}

const PreviewModeToggle = ({ kind, mode, onChange }: ModeToggleProps) => (
    <div className={modeToggle} role="group" aria-label="预览模式">
        <button
            type="button"
            className={joinClassNames(modeButton, mode === 'source' && modeButtonActive)}
            aria-pressed={mode === 'source'}
            onClick={() => onChange('source')}
        >
            源码
        </button>
        <button
            type="button"
            className={joinClassNames(modeButton, mode === 'rendered' && modeButtonActive)}
            aria-pressed={mode === 'rendered'}
            onClick={() => onChange('rendered')}
        >
            {kind === 'html' ? '静态沙箱' : '渲染预览'}
        </button>
    </div>
);

/** Preview card of the selected workspace file with copy / signed download / delete actions. */
export const WorkspacePreviewPane = ({
    chatId,
    rootId,
    path,
    listedSizeBytes,
    previewMode,
    onPreviewModeChange,
    canDelete,
    deleting,
    onDelete,
}: WorkspacePreviewPaneProps) => {
    const api = usePanelApi();
    const host = useHost();
    const fileDownload = useWorkspaceFileDownload(chatId, rootId);

    const fileQuery = useQuery({
        queryKey:
            path === null
                ? (['panel', 'workspace-file', 'none'] as const)
                : conversationQueryKeys.workspaceFile(chatId, rootId, path),
        enabled: path !== null,
        queryFn: ({ signal }) => fetchWorkspaceFilePreview(api, chatId, rootId, path ?? '', signal),
    });
    const preview = fileQuery.data ?? null;

    const handleCopyContent = useCallback(() => {
        if (preview === null) return;
        void copyTextToClipboard(preview.content).then((ok) => {
            if (!ok) {
                host.ui.toast({ message: '复制失败，请手动选中复制', tone: 'warning' });
                return;
            }
            host.ui.haptic.impact('light');
            host.ui.toast({ message: `已复制 ${preview.path}`, tone: 'success' });
        });
    }, [host, preview]);

    const { download } = fileDownload;
    const handleDownload = useCallback(() => {
        if (preview !== null) download(preview);
    }, [download, preview]);

    const handleDelete = useCallback(() => {
        if (preview !== null) onDelete(preview.path, listedSizeBytes ?? preview.sizeBytes);
    }, [listedSizeBytes, onDelete, preview]);

    const handleRetry = useCallback(() => {
        void fileQuery.refetch();
    }, [fileQuery]);

    const renderContent = () => {
        if (path === null) return <EmptyState title="选择一个文件以预览" />;
        if (fileQuery.isPending) {
            return (
                <div className={loadingBox}>
                    <Spinner size="sm" label="加载文件内容" />
                    <span>正在读取 {path}…</span>
                </div>
            );
        }
        if (fileQuery.isError || preview === null) {
            return (
                <ErrorState
                    title="无法读取文件"
                    message={describeReadFailureMessage(fileQuery.error)}
                    onRetry={handleRetry}
                    retrying={fileQuery.isFetching}
                />
            );
        }
        const kind = previewKindOf(preview.path, preview.mimeType);
        return (
            <>
                <div className={previewHeader}>
                    <div className={previewTitleGroup}>
                        <h3 className={previewPath}>{preview.path}</h3>
                        <span className={previewMeta}>
                            {formatBytes(preview.sizeBytes)} · {preview.lineCount} 行 · {preview.mimeType} · 更新于{' '}
                            {formatDateTime(preview.updatedAt)}
                        </span>
                    </div>
                    <div className={previewActions}>
                        {kind !== 'code' ? (
                            <PreviewModeToggle kind={kind} mode={previewMode} onChange={onPreviewModeChange} />
                        ) : null}
                        <Button variant="secondary" size="sm" onClick={handleCopyContent}>
                            复制
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            loading={fileDownload.pendingPath === preview.path}
                            onClick={handleDownload}
                        >
                            下载
                        </Button>
                        {canDelete ? (
                            <Button
                                variant="danger"
                                size="sm"
                                loading={deleting}
                                disabled={deleting}
                                onClick={handleDelete}
                            >
                                删除
                            </Button>
                        ) : null}
                    </div>
                </div>

                {preview.truncated ? (
                    <div className={sandboxNotice} role="status">
                        <span>文件超过 512 KB 内联预览上限，当前仅展示前半段内容；「下载」会保存完整文件。</span>
                    </div>
                ) : null}

                <PreviewBody preview={preview} kind={kind} mode={previewMode} />
            </>
        );
    };

    return (
        <Card variant="default" padding="md">
            <div className={previewPane} aria-label="工作区文件预览">
                {renderContent()}
            </div>
        </Card>
    );
};
