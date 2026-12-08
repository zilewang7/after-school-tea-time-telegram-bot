import { useLayoutEffect, type RefObject } from 'react';

const COLLAPSED_LINES = 3;
const FALLBACK_LINE_HEIGHT_EM = 1.3125;
const CLIP_CLASS = 'tools-quote-clip';
const MORE_BUTTON_CLASS = 'tools-quote-more';
const OVERFLOW_EPSILON = 1;

interface QuoteLabels {
    readonly expand: string;
    readonly collapse: string;
}

const lengthOf = (value: string): number => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
};

const collapsedHeightOf = (element: HTMLElement): number => {
    const style = window.getComputedStyle(element);
    const lineHeight = lengthOf(style.lineHeight) || lengthOf(style.fontSize) * FALLBACK_LINE_HEIGHT_EM;
    return COLLAPSED_LINES * lineHeight;
};

const clipOf = (quote: HTMLElement): HTMLElement => {
    const existing = quote.querySelector<HTMLElement>(`:scope > .${CLIP_CLASS}`);
    if (existing !== null) return existing;
    const clip = document.createElement('div');
    clip.className = CLIP_CLASS;
    while (quote.firstChild !== null) clip.append(quote.firstChild);
    quote.append(clip);
    return clip;
};

const setExpanded = (
    quote: HTMLElement,
    clip: HTMLElement,
    button: HTMLButtonElement,
    expanded: boolean,
    labels: QuoteLabels
): void => {
    quote.classList.toggle('is-collapsed', !expanded);
    quote.classList.toggle('is-expanded', expanded);
    clip.style.maxHeight = expanded ? '' : `${collapsedHeightOf(quote)}px`;
    button.setAttribute('aria-expanded', String(expanded));
    button.setAttribute('aria-label', expanded ? labels.collapse : labels.expand);
};

const createMoreButton = (
    quote: HTMLElement,
    clip: HTMLElement,
    labels: QuoteLabels
): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = MORE_BUTTON_CLASS;
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-label', labels.expand);
    button.addEventListener('click', () =>
        setExpanded(quote, clip, button, !quote.classList.contains('is-expanded'), labels)
    );
    return button;
};

const decorateQuote = (quote: HTMLElement, labels: QuoteLabels): void => {
    const wasExpanded = quote.classList.contains('is-expanded');
    quote.classList.remove('is-collapsed', 'is-expanded', 'is-short');
    quote.querySelector(`.${MORE_BUTTON_CLASS}`)?.remove();
    const clip = clipOf(quote);

    clip.style.maxHeight = `${collapsedHeightOf(quote)}px`;
    quote.classList.add('is-collapsed');
    if (clip.scrollHeight <= clip.clientHeight + OVERFLOW_EPSILON) {
        quote.classList.remove('is-collapsed');
        quote.classList.add('is-short');
        clip.style.maxHeight = '';
        return;
    }

    const button = createMoreButton(quote, clip, labels);
    quote.append(button);
    if (wasExpanded) setExpanded(quote, clip, button, true, labels);
};

/** Decorates expandable Telegram quotes in the preview bubble to clip at 3 lines. */
export const usePreviewQuotes = (
    container: RefObject<HTMLDivElement | null>,
    html: string,
    expandLabel: string,
    collapseLabel: string
): void => {
    useLayoutEffect(() => {
        const root = container.current;
        if (root === null) return;
        const labels: QuoteLabels = { expand: expandLabel, collapse: collapseLabel };
        const decorateAll = (): void => {
            for (const quote of root.querySelectorAll<HTMLElement>('blockquote.tg-expandable')) {
                decorateQuote(quote, labels);
            }
        };
        decorateAll();

        if (typeof ResizeObserver === 'undefined') return undefined;
        let lastWidth = root.clientWidth;
        const observer = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect.width ?? 0;
            if (width === lastWidth) return;
            lastWidth = width;
            decorateAll();
        });
        observer.observe(root);
        return () => observer.disconnect();
    }, [container, html, expandLabel, collapseLabel]);
};
