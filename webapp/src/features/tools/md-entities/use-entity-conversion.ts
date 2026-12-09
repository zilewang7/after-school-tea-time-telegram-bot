import { useEffect, useMemo, useState } from 'react';
import {
    hasQuote,
    markdownToRendered,
    renderedToPreviewHtml,
    withQuoteStyle,
} from '../../../../tools-core/entity-convert';
import type { RenderedMarkdown } from '../../../../tools-core/types';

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
    | { readonly kind: 'empty' }
    | { readonly kind: 'failed' }
    | {
          readonly kind: 'ready';
          readonly rendered: RenderedMarkdown;
          readonly previewHtml: string;
          readonly hasQuote: boolean;
      };

/** Debounced Markdown -> Telegram entities & preview HTML conversion. */
export const useForwardPreview = (markdown: string, collapsedQuotes: boolean): ForwardPreview => {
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
