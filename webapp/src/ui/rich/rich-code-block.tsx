import { useCallback, useEffect, useRef, useState } from 'react';
import { useHost } from '../../host';
import { copyPlainText } from '../../shared';
import { Button } from '../button';
import { codeBlock, codeBlockHeader, codePre } from './rich-text.module.css';

export interface RichCodeBlockProps {
    readonly code: string;
    /** '' or null when the fence named no language */
    readonly language?: string | null;
    /** Show the copy button (off inside a tappable preview row) */
    readonly copyable?: boolean;
}

const COPIED_RESET_MS = 1500;

/** A Telegram `pre` block: language header, horizontal scrolling, one-tap copy. */
export const RichCodeBlock = ({ code, language = null, copyable = true }: RichCodeBlockProps) => {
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
        void copyPlainText(code).then((ok) => {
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

    const languageLabel = language !== null && language !== '' ? language : 'code';

    return (
        <div className={codeBlock} data-rich-block="pre">
            {copyable || languageLabel !== 'code' ? (
                <div className={codeBlockHeader}>
                    <span>{languageLabel}</span>
                    {copyable ? (
                        <Button variant="ghost" size="sm" onClick={handleCopy} aria-label={`复制${languageLabel}代码`}>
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
