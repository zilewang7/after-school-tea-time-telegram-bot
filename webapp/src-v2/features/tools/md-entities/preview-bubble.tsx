import { useRef } from 'react';
import { previewSurface } from '../tools.module.css';
import { usePreviewQuotes } from './use-preview-quotes';

interface PreviewBubbleProps {
    /** Complete sanitized HTML fragment produced locally by renderedToPreviewHtml. */
    readonly html: string;
}

/** Telegram-style preview bubble with collapsible 3-line quote decoration. */
export const PreviewBubble = ({ html }: PreviewBubbleProps) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    usePreviewQuotes(containerRef, html, '展开引用', '收起引用');
    return <div className={previewSurface} ref={containerRef} dangerouslySetInnerHTML={{ __html: html }} />;
};
