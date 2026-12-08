import {
    parseRichAnswerBlocks,
    referencedRichMediaIndexes,
    unreferencedRichMediaIndexes,
    withoutDanglingHardBreak,
    type ParsedRichAnswerBlock,
    type RichAnswerBlockMedia,
    type RichAnswerHeadingSize,
} from '../../contracts';

export interface RichAnswerRun {
    readonly text: string;
    readonly styles: readonly string[];
}

export type RichAnswerCell = readonly RichAnswerRun[];

export interface RichAnswerListItem {
    readonly depth: number;
    readonly runs: readonly RichAnswerRun[];
}

export interface RichAnswerPhotoBlock {
    readonly kind: 'photo';
    readonly mediaIndex: number;
}

export type RichAnswerBlock =
    | { readonly kind: 'paragraph'; readonly runs: readonly RichAnswerRun[] }
    | { readonly kind: 'heading'; readonly size: RichAnswerHeadingSize; readonly runs: readonly RichAnswerRun[] }
    | { readonly kind: 'pre'; readonly language: string | null; readonly text: string }
    | {
          readonly kind: 'list';
          readonly ordered: boolean;
          readonly start?: number;
          readonly items: readonly RichAnswerListItem[];
      }
    | { readonly kind: 'quote'; readonly blocks: readonly RichAnswerBlock[] }
    | {
          readonly kind: 'table';
          readonly header?: readonly RichAnswerCell[];
          readonly rows: readonly (readonly RichAnswerCell[])[];
      }
    | { readonly kind: 'divider' }
    | RichAnswerPhotoBlock
    | { readonly kind: 'plain'; readonly text: string };

const SAFE_LINK = /^(?:https?:\/\/|tg:)[^\s<>"']*$/i;
const INTERNAL_MEDIA_LINK = /^tg:\/\/photo\?/i;
const HEADING_PREFIX = /^#{1,6}\s+/;

export const isSafeRichLinkUrl = (url: string): boolean =>
    SAFE_LINK.test(url) && !INTERNAL_MEDIA_LINK.test(url);

const sameStyles = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((style, index) => style === right[index]);

const pushRun = (runs: RichAnswerRun[], text: string, styles: readonly string[]): void => {
    if (text === '') return;
    const previous = runs[runs.length - 1];
    if (previous !== undefined && sameStyles(previous.styles, styles)) {
        runs[runs.length - 1] = { text: previous.text + text, styles };
        return;
    }
    runs.push({ text, styles });
};

interface DelimiterRule {
    readonly marker: string;
    readonly style: string;
}

const DELIMITERS: readonly DelimiterRule[] = [
    { marker: '**', style: 'bold' },
    { marker: '__', style: 'underline' },
    { marker: '~~', style: 'strikethrough' },
    { marker: '||', style: 'spoiler' },
    { marker: '*', style: 'italic' },
];

const findClosingDelimiter = (source: string, marker: string, from: number): number => {
    for (let index = from; index < source.length; index += 1) {
        if (source[index] === '\\') {
            index += 1;
            continue;
        }
        if (source.startsWith(marker, index)) {
            return index;
        }
    }
    return -1;
};

const parseMarkdownLinkAt = (
    source: string,
    start: number
): { readonly label: string; readonly url: string; readonly end: number } | null => {
    if (source[start] !== '[') return null;
    let closeBracket = -1;
    for (let index = start + 1; index < source.length; index += 1) {
        if (source[index] === '\\') {
            index += 1;
            continue;
        }
        if (source[index] === ']') {
            closeBracket = index;
            break;
        }
    }
    if (closeBracket < 0 || source[closeBracket + 1] !== '(') return null;
    const closeParen = source.indexOf(')', closeBracket + 2);
    if (closeParen < 0) return null;
    const label = source.slice(start + 1, closeBracket);
    const url = source.slice(closeBracket + 2, closeParen).trim();
    return { label, url, end: closeParen + 1 };
};

const AUTO_URL_PATTERN = /^https?:\/\/[^\s<>()]+/i;

/**
 * Lightweight zero-dependency inline markdown tokenizer for rich answer snapshots,
 * keeping `telegram-md-entities` strictly isolated inside `features/tools/`.
 */
const parseInlineSegment = (
    source: string,
    activeStyles: readonly string[],
    into: RichAnswerRun[]
): void => {
    let cursor = 0;
    while (cursor < source.length) {
        const ch = source[cursor] ?? '';

        // Backslash escape
        if (ch === '\\' && cursor + 1 < source.length) {
            pushRun(into, source[cursor + 1] ?? '', activeStyles);
            cursor += 2;
            continue;
        }

        // Inline code span
        if (ch === '`') {
            const close = source.indexOf('`', cursor + 1);
            if (close > cursor + 1) {
                pushRun(into, source.slice(cursor + 1, close), [...activeStyles, 'code']);
                cursor = close + 1;
                continue;
            }
        }

        // Markdown link [label](url)
        if (ch === '[') {
            const parsedLink = parseMarkdownLinkAt(source, cursor);
            if (parsedLink !== null) {
                const linkStyles = isSafeRichLinkUrl(parsedLink.url)
                    ? [...activeStyles, `text_link:${parsedLink.url}`]
                    : activeStyles;
                parseInlineSegment(parsedLink.label, linkStyles, into);
                cursor = parsedLink.end;
                continue;
            }
        }

        // Paired formatting delimiters (**bold**, __underline__, ~~strike~~, ||spoiler||, *italic*)
        let matchedDelimiter = false;
        for (const rule of DELIMITERS) {
            if (!source.startsWith(rule.marker, cursor)) continue;
            const innerStart = cursor + rule.marker.length;
            const closeIndex = findClosingDelimiter(source, rule.marker, innerStart);
            if (closeIndex > innerStart) {
                parseInlineSegment(
                    source.slice(innerStart, closeIndex),
                    [...activeStyles, rule.style],
                    into
                );
                cursor = closeIndex + rule.marker.length;
                matchedDelimiter = true;
                break;
            }
        }
        if (matchedDelimiter) continue;

        // Bare https:// autolinks
        if (ch === 'h' || ch === 'H') {
            const urlMatch = AUTO_URL_PATTERN.exec(source.slice(cursor));
            const matchedUrl = urlMatch?.[0];
            if (matchedUrl !== undefined && isSafeRichLinkUrl(matchedUrl)) {
                pushRun(into, matchedUrl, [...activeStyles, `text_link:${matchedUrl}`]);
                cursor += matchedUrl.length;
                continue;
            }
        }

        pushRun(into, ch, activeStyles);
        cursor += 1;
    }
};

/** Parses inline rich markdown into styled runs without external parser dependencies. */
export const inlineRichRuns = (text: string): RichAnswerRun[] => {
    const source = withoutDanglingHardBreak(text);
    if (source === '') return [];
    const runs: RichAnswerRun[] = [];
    parseInlineSegment(source, [], runs);
    return runs;
};

const toRunBlock = (block: ParsedRichAnswerBlock): RichAnswerBlock => {
    switch (block.kind) {
        case 'paragraph':
            return { kind: 'paragraph', runs: inlineRichRuns(block.text) };
        case 'heading': {
            const headingText = block.rawLine.replace(HEADING_PREFIX, '').trim();
            const runs: RichAnswerRun[] = [];
            parseInlineSegment(headingText, ['bold'], runs);
            return { kind: 'heading', size: block.size, runs };
        }
        case 'pre':
            return block;
        case 'list':
            return {
                kind: 'list',
                ordered: block.ordered,
                ...(block.start === undefined ? {} : { start: block.start }),
                items: block.items.map((item) => ({ depth: item.depth, runs: inlineRichRuns(item.text) })),
            };
        case 'quote':
            return { kind: 'quote', blocks: block.blocks.map(toRunBlock) };
        case 'table':
            return {
                kind: 'table',
                ...(block.header === undefined ? {} : { header: block.header.map(inlineRichRuns) }),
                rows: block.rows.map((row) => row.map(inlineRichRuns)),
            };
        case 'divider':
            return { kind: 'divider' };
        case 'photo':
            return { kind: 'photo', mediaIndex: block.mediaIndex };
        case 'plain':
            return block;
    }
};

export const parseRichAnswerSnapshot = (
    markdown: string,
    media: readonly RichAnswerBlockMedia[]
): RichAnswerBlock[] => {
    if (markdown.trim() === '') return [];
    try {
        return parseRichAnswerBlocks(markdown, media).map(toRunBlock);
    } catch {
        return [{ kind: 'plain', text: markdown.trim() }];
    }
};

export const referencedSnapshotMediaIndexes = (blocks: readonly RichAnswerBlock[]): number[] =>
    referencedRichMediaIndexes(blocks);

export const unreferencedSnapshotMediaIndexes = (
    blocks: readonly RichAnswerBlock[],
    mediaCount: number
): number[] => unreferencedRichMediaIndexes(blocks, mediaCount);
