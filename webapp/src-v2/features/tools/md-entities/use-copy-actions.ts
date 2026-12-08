import { useCallback, useState } from 'react';
import { match } from 'ts-pattern';
import { useHost } from '../../../host';
import { copyRichText, copyText, type CopyRichResult } from '../clipboard';
import type { CopyStatus } from './channel-status';

const successStatus = (message: string): CopyStatus => ({ tone: 'success', message });
const errorStatus = (message: string): CopyStatus => ({ tone: 'error', message });
const COPY_FAILED_MESSAGE = '复制失败：请手动全选文本复制';

const richStatusOf = (result: CopyRichResult): CopyStatus =>
    match(result.channel)
        .with('clipboard-item', () => successStatus('已复制富文本（HTML），到 Telegram 输入框粘贴即可'))
        .with('copy-event', () => successStatus('已复制富文本（兼容模式），到 Telegram 输入框粘贴即可'))
        .with('plain-text', () => successStatus('当前客户端不支持富文本剪贴板，已复制纯文本'))
        .with('failed', () => errorStatus(COPY_FAILED_MESSAGE))
        .exhaustive();

export interface CopyActions {
    readonly status: CopyStatus | null;
    readonly copyRich: (html: string, plainText: string) => void;
    readonly copyPlainText: (text: string, label: string) => void;
    readonly reportFailure: (message: string) => void;
    readonly clearStatus: () => void;
}

/** Clipboard write actions backed by HostBridge haptic feedback. */
export const useCopyActions = (): CopyActions => {
    const host = useHost();
    const [status, setStatus] = useState<CopyStatus | null>(null);

    const copyRich = useCallback(
        (html: string, plainText: string) => {
            void copyRichText(html, plainText).then((result) => {
                host.ui.haptic.notify(result.ok ? 'success' : 'error');
                setStatus(richStatusOf(result));
            });
        },
        [host]
    );

    const copyPlainText = useCallback(
        (text: string, label: string) => {
            void copyText(text).then((ok) => {
                host.ui.haptic.notify(ok ? 'success' : 'error');
                setStatus(ok ? successStatus(`已复制${label}`) : errorStatus(COPY_FAILED_MESSAGE));
            });
        },
        [host]
    );

    const reportFailure = useCallback(
        (message: string) => {
            host.ui.haptic.notify('error');
            setStatus(errorStatus(message));
        },
        [host]
    );

    const clearStatus = useCallback(() => setStatus(null), []);

    return { status, copyRich, copyPlainText, reportFailure, clearStatus };
};
