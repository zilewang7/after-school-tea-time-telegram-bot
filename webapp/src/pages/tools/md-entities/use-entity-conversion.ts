import { useEffect, useMemo, useState } from 'react';
import { hasQuote, markdownToRendered, renderedToPreviewHtml, withQuoteStyle } from '../../../../tools-core/entity-convert';
import type { RenderedMarkdown } from '../../../../tools-core/types';

/** Live-preview debounce: renderMarkdown costs ~11ms per 4 KB, typing must not wait for it */
const PREVIEW_DEBOUNCE_MS = 250;

const useDebouncedValue = <TValue,>(value: TValue, delayMs: number): TValue => {
    const [debounced, setDebounced] = useState(value);
    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(value), delayMs);
        return () => window.clearTimeout(timer);
    }, [value, delayMs]);
    return debounced;
};

export type ForwardPreview =
    | { kind: 'empty' }
    | { kind: 'failed' }
    | { kind: 'ready'; rendered: RenderedMarkdown; previewHtml: string; hasQuote: boolean };

/**
 * Markdown -> entities + preview HTML, debounced so the editor stays
 * responsive on long input. Copy actions convert the current value directly.
 *
 * The collapse toggle makes every quote collapsible; unchecked keeps the
 * source styles, so a <details> block stays an expandable quote on its own.
 */
export const useForwardPreview = (
    markdown: string,
    collapsedQuotes: boolean
): ForwardPreview => {
    const debounced = useDebouncedValue(markdown, PREVIEW_DEBOUNCE_MS);
    return useMemo<ForwardPreview>(() => {
        if (debounced.trim() === '') return { kind: 'empty' };
        try {
            const base = markdownToRendered(debounced);
            const rendered = collapsedQuotes ? withQuoteStyle(base, true) : base;
            return {
                kind: 'ready',
                rendered,
                previewHtml: renderedToPreviewHtml(rendered),
                hasQuote: hasQuote(base),
            };
        } catch {
            return { kind: 'failed' };
        }
    }, [debounced, collapsedQuotes]);
};
