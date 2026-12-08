import { useCallback, useState } from 'react';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { Button, Card, SectionHeader } from '../../ui';
import {
    describeExportFailureMessage,
    exportConversationFile,
    type ConversationExportFormat,
} from './conversation-api';
import { copyTextToClipboard } from './conversation-format';
import {
    errorText,
    hintText,
    inlineRow,
    noticeBox,
    pageStack,
} from './conversations.module.css';

interface ExportedFile {
    readonly format: ConversationExportFormat;
    readonly fileName: string;
    readonly text: string;
}

export interface ExportMenuProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly onClose: () => void;
}

/** Conversation export panel (Markdown / JSON) using HostBridge.files.download + copy fallback. */
export const ExportMenu = ({ chatId, rootId, onClose }: ExportMenuProps) => {
    const api = usePanelApi();
    const host = useHost();
    const [pendingFormat, setPendingFormat] = useState<ConversationExportFormat | null>(null);
    const [exported, setExported] = useState<ExportedFile | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);

    const exportAs = useCallback(
        (format: ConversationExportFormat) => {
            if (pendingFormat !== null) return;
            setPendingFormat(format);
            setFailure(null);
            setCopied(false);

            void (async () => {
                try {
                    const result = await exportConversationFile(api, chatId, rootId, format);
                    const fileName = result.fileName ?? `conversation-${rootId}.${format}`;
                    const mimeType =
                        result.contentType ??
                        (format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8');
                    await host.files.download({
                        kind: 'text-blob',
                        text: result.text,
                        fileName,
                        mimeType,
                    });
                    setExported({ format, fileName, text: result.text });
                    host.ui.haptic.notify('success');
                } catch (error) {
                    setFailure(describeExportFailureMessage(error));
                    host.ui.haptic.notify('error');
                } finally {
                    setPendingFormat(null);
                }
            })();
        },
        [api, chatId, rootId, pendingFormat, host]
    );

    const handleCopy = useCallback(() => {
        if (exported === null) return;
        void copyTextToClipboard(exported.text).then((ok) => {
            if (!ok) return;
            host.ui.haptic.impact('light');
            setCopied(true);
        });
    }, [exported, host]);

    return (
        <Card>
            <div className={pageStack}>
                <SectionHeader title="导出会话" subtitle="支持 Markdown 与结构化 JSON（5 MB 上限）" />
                <div className={inlineRow}>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={pendingFormat === 'md'}
                        disabled={pendingFormat !== null}
                        onClick={() => exportAs('md')}
                    >
                        导出 Markdown
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={pendingFormat === 'json'}
                        disabled={pendingFormat !== null}
                        onClick={() => exportAs('json')}
                    >
                        导出 JSON
                    </Button>
                    <Button variant="ghost" size="sm" onClick={onClose}>
                        关闭
                    </Button>
                </div>

                {failure !== null ? <p className={errorText}>{failure}</p> : null}

                {exported !== null ? (
                    <div className={noticeBox} role="status">
                        <span>
                            已生成 {exported.fileName}（{Math.max(1, Math.round(exported.text.length / 1024))} KB）
                        </span>
                        <p className={hintText}>如果没有弹出保存对话框，可一键复制全文自行保存。</p>
                        <div>
                            <Button variant="secondary" size="sm" onClick={handleCopy}>
                                {copied ? '已复制全文' : '复制全文'}
                            </Button>
                        </div>
                    </div>
                ) : null}
            </div>
        </Card>
    );
};
