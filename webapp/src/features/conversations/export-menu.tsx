import { useCallback } from 'react';
import { Button, Card, SectionHeader } from '../../ui';
import { errorText, hintText, inlineRow, noticeBox, pageStack } from './conversations.module.css';
import { useConversationExportFlow } from './export-menu-flow';

export interface ExportMenuProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly onClose: () => void;
}

const sizeLabelOf = (text: string): string => `${Math.max(1, Math.round(text.length / 1024))} KB`;

/**
 * Conversation export panel (Markdown / JSON): signed `/e/:token` download through
 * HostBridge.files.download (Telegram >= 8.0 native popup), text Blob + copy fallback otherwise.
 */
export const ExportMenu = ({ chatId, rootId, onClose }: ExportMenuProps) => {
    const flow = useConversationExportFlow(chatId, rootId);
    const { exportAs } = flow;

    const handleExportMarkdown = useCallback(() => exportAs('md'), [exportAs]);
    const handleExportJson = useCallback(() => exportAs('json'), [exportAs]);

    const copyButton = (
        <div>
            <Button variant="secondary" size="sm" loading={flow.copying} onClick={flow.copyFullText}>
                {flow.copied ? '已复制全文' : '复制全文'}
            </Button>
        </div>
    );

    return (
        <Card>
            <div className={pageStack}>
                <SectionHeader title="导出会话" subtitle="支持 Markdown 与结构化 JSON（5 MB 上限）" />
                <div className={inlineRow}>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={flow.pendingFormat === 'md'}
                        disabled={flow.pendingFormat !== null}
                        onClick={handleExportMarkdown}
                    >
                        导出 Markdown
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={flow.pendingFormat === 'json'}
                        disabled={flow.pendingFormat !== null}
                        onClick={handleExportJson}
                    >
                        导出 JSON
                    </Button>
                    <Button variant="ghost" size="sm" onClick={onClose}>
                        关闭
                    </Button>
                </div>

                {flow.failure !== null ? <p className={errorText}>{flow.failure}</p> : null}

                {flow.exported !== null ? (
                    <div className={noticeBox} role="status">
                        <span>
                            已生成 {flow.exported.fileName}（{sizeLabelOf(flow.exported.text)}）
                        </span>
                        <p className={hintText}>如果没有弹出保存对话框，可一键复制全文自行保存。</p>
                        {copyButton}
                    </div>
                ) : flow.signedNotice !== null ? (
                    <div className={noticeBox} role="status" data-download-method={flow.signedNotice.native ? 'native' : 'link'}>
                        <span>已开始下载 {flow.signedNotice.fileName}</span>
                        <p className={hintText}>
                            {flow.signedNotice.native
                                ? '已交给 Telegram 下载；下载链接 2 分钟内有效，过期请重新导出。'
                                : '如果没有开始下载，可一键复制全文自行保存。'}
                        </p>
                        {copyButton}
                    </div>
                ) : null}
            </div>
        </Card>
    );
};
