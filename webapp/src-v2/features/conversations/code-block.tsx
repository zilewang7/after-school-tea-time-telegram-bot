import { useCallback, useEffect, useRef, useState } from 'react';
import { useHost } from '../../host';
import { Button } from '../../ui';
import { copyTextToClipboard } from './conversation-format';
import { codeBlockHeader, codeBlockWrap, codePre } from './reply-detail.module.css';

export interface CodeBlockProps {
    readonly code: string;
    readonly language?: string | null;
    readonly copyable?: boolean;
}

const COPIED_RESET_MS = 1500;

/** Monospace code block with horizontal scrolling and a one-click copy button. */
export const CodeBlock = ({ code, language = null, copyable = true }: CodeBlockProps) => {
    const host = useHost();
    const [copied, setCopied] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
        () => () => {
            if (timerRef.current !== null) clearTimeout(timerRef.current);
        },
        []
    );

    const handleCopy = useCallback(() => {
        void copyTextToClipboard(code).then((ok) => {
            if (!ok) return;
            host.ui.haptic.impact('light');
            setCopied(true);
            if (timerRef.current !== null) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => {
                setCopied(false);
                timerRef.current = null;
            }, COPIED_RESET_MS);
        });
    }, [code, host]);

    return (
        <div className={codeBlockWrap}>
            {copyable || (language !== null && language !== '') ? (
                <div className={codeBlockHeader}>
                    <span>{language !== null && language !== '' ? language : 'code'}</span>
                    {copyable ? (
                        <Button variant="ghost" size="sm" onClick={handleCopy}>
                            {copied ? '已复制' : '复制'}
                        </Button>
                    ) : null}
                </div>
            ) : null}
            <pre className={codePre}>
                <code>{code}</code>
            </pre>
        </div>
    );
};
