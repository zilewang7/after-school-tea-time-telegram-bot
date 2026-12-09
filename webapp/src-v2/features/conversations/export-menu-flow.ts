import { useCallback, useState } from 'react';
import { match } from 'ts-pattern';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import {
    describeExportFailureMessage,
    exportConversationFile,
    type ConversationExportFormat,
} from './conversation-api';
import { copyTextToClipboard } from './conversation-format';
import { runSignedDownload } from './native-download';

export interface ExportedTextFile {
    readonly format: ConversationExportFormat;
    readonly fileName: string;
    readonly text: string;
}

export interface SignedExportNotice {
    readonly format: ConversationExportFormat;
    readonly fileName: string;
    readonly native: boolean;
}

export interface ConversationExportFlow {
    readonly pendingFormat: ConversationExportFormat | null;
    readonly signedNotice: SignedExportNotice | null;
    readonly exported: ExportedTextFile | null;
    readonly failure: string | null;
    readonly copied: boolean;
    readonly copying: boolean;
    readonly exportAs: (format: ConversationExportFormat) => void;
    readonly copyFullText: () => void;
}

const COPY_FAILED_MESSAGE = '无法写入剪贴板，请稍后重试';

/**
 * Conversation export state machine:
 * signed ticket -> native/link download; on ticket or host failure fall back to the
 * text export (GET + Blob) with a "复制全文" bar. Cancelling the native popup stays quiet.
 */
export const useConversationExportFlow = (chatId: number, rootId: number): ConversationExportFlow => {
    const api = usePanelApi();
    const host = useHost();
    const [pendingFormat, setPendingFormat] = useState<ConversationExportFormat | null>(null);
    const [signedNotice, setSignedNotice] = useState<SignedExportNotice | null>(null);
    const [exported, setExported] = useState<ExportedTextFile | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const [copying, setCopying] = useState(false);

    const fetchExportText = useCallback(
        async (format: ConversationExportFormat): Promise<ExportedTextFile & { readonly mimeType: string }> => {
            const result = await exportConversationFile(api, chatId, rootId, format);
            return {
                format,
                fileName: result.fileName ?? `conversation-${rootId}.${format}`,
                text: result.text,
                mimeType:
                    result.contentType ??
                    (format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8'),
            };
        },
        [api, chatId, rootId]
    );

    const downloadAsText = useCallback(
        async (format: ConversationExportFormat): Promise<void> => {
            try {
                const file = await fetchExportText(format);
                await host.files.download({
                    kind: 'text-blob',
                    text: file.text,
                    fileName: file.fileName,
                    mimeType: file.mimeType,
                });
                setExported({ format, fileName: file.fileName, text: file.text });
                host.ui.haptic.notify('success');
            } catch (error) {
                setFailure(describeExportFailureMessage(error));
                host.ui.haptic.notify('error');
            }
        },
        [fetchExportText, host]
    );

    const exportAs = useCallback(
        (format: ConversationExportFormat) => {
            if (pendingFormat !== null) return;
            setPendingFormat(format);
            setFailure(null);
            setCopied(false);
            setSignedNotice(null);
            setExported(null);

            void (async () => {
                try {
                    const signed = await runSignedDownload(api, host, {
                        kind: 'conv-export',
                        chatId,
                        rootId,
                        format,
                    });
                    await match(signed)
                        .with({ kind: 'started' }, async (started) => {
                            setSignedNotice({ format, fileName: started.fileName, native: started.native });
                            host.ui.haptic.notify('success');
                        })
                        .with({ kind: 'cancelled' }, async () => undefined)
                        .with({ kind: 'fallback' }, () => downloadAsText(format))
                        .exhaustive();
                } finally {
                    setPendingFormat(null);
                }
            })();
        },
        [api, chatId, downloadAsText, host, pendingFormat, rootId]
    );

    const copyFullText = useCallback(() => {
        const format = exported?.format ?? signedNotice?.format ?? null;
        if (format === null || copying) return;
        setCopying(true);
        void (async () => {
            try {
                // Signed downloads never pull the text; fetch it lazily only when the user asks to copy
                const file = exported ?? (await fetchExportText(format));
                setExported({ format, fileName: file.fileName, text: file.text });
                const ok = await copyTextToClipboard(file.text);
                if (ok) {
                    host.ui.haptic.impact('light');
                    setCopied(true);
                } else {
                    setFailure(COPY_FAILED_MESSAGE);
                }
            } catch (error) {
                setFailure(describeExportFailureMessage(error));
                host.ui.haptic.notify('error');
            } finally {
                setCopying(false);
            }
        })();
    }, [copying, exported, fetchExportText, host, signedNotice]);

    return { pendingFormat, signedNotice, exported, failure, copied, copying, exportAs, copyFullText };
};
