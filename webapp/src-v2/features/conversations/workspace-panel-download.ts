import { useCallback, useState } from 'react';
import type { WorkspaceFilePreviewResponse } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { runSignedDownload } from './native-download';
import { baseNameOf } from './workspace-panel-helpers';

export interface WorkspaceFileDownload {
    readonly pendingPath: string | null;
    readonly download: (preview: WorkspaceFilePreviewResponse) => void;
}

/**
 * Workspace file download: signed `workspace-file` ticket first (full file, native popup on
 * Telegram >= 8.0); when the ticket or host download fails, save the loaded preview text as a Blob.
 */
export const useWorkspaceFileDownload = (chatId: number, rootId: number): WorkspaceFileDownload => {
    const api = usePanelApi();
    const host = useHost();
    const [pendingPath, setPendingPath] = useState<string | null>(null);

    const downloadPreviewText = useCallback(
        async (preview: WorkspaceFilePreviewResponse): Promise<void> => {
            const fileName = baseNameOf(preview.path);
            const outcome = await host.files.download({
                kind: 'text-blob',
                text: preview.content,
                fileName,
                mimeType: preview.mimeType,
            });
            if (outcome.status === 'started') {
                host.ui.haptic.notify('success');
                host.ui.toast(
                    preview.truncated
                        ? { message: `已下载 ${fileName} 的预览部分（文件超过 512 KB）`, tone: 'warning' }
                        : { message: `已开始下载 ${fileName}`, tone: 'success' }
                );
                return;
            }
            if (outcome.status === 'failed') {
                host.ui.haptic.notify('error');
                host.ui.toast({
                    message: outcome.fallbackCopyRecommended
                        ? '当前客户端不支持直接下载，请使用「复制」保存内容'
                        : '下载失败，请稍后重试',
                    tone: 'warning',
                });
            }
        },
        [host]
    );

    const download = useCallback(
        (preview: WorkspaceFilePreviewResponse) => {
            if (pendingPath !== null) return;
            setPendingPath(preview.path);
            void (async () => {
                try {
                    const signed = await runSignedDownload(api, host, {
                        kind: 'workspace-file',
                        chatId,
                        rootId,
                        path: preview.path,
                    });
                    if (signed.kind === 'started') {
                        host.ui.haptic.notify('success');
                        host.ui.toast({ message: `已开始下载 ${signed.fileName}`, tone: 'success' });
                        return;
                    }
                    if (signed.kind === 'fallback') {
                        await downloadPreviewText(preview);
                    }
                } finally {
                    setPendingPath(null);
                }
            })();
        },
        [api, chatId, downloadPreviewText, host, pendingPath, rootId]
    );

    return { pendingPath, download };
};
