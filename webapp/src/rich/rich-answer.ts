/**
 * A rich reply's stored answer snapshot (`richAnswerMarkdown`) as display
 * blocks (v5.1 design 2026-1115-2355 §三).
 *
 * Block splitting and picture-id mapping come from the shared contract
 * (`src/shared/contracts/rich-answer-blocks.ts`); every inline run comes from
 * telegram-md-entities' `renderMarkdown` + `styleSegments`, the same parser
 * that produced the snapshot, so the Mini App shows the text the chat showed.
 *
 * Pure module (no React) so the offline tests can cover it.
 */
import { renderMarkdown, styleSegments } from 'telegram-md-entities';
import {
    parseRichAnswerBlocks,
    referencedRichMediaIndexes,
    unreferencedRichMediaIndexes,
    withoutDanglingHardBreak,
    type ParsedRichAnswerBlock,
    type RichAnswerBlockMedia,
    type RichAnswerHeadingSize,
} from '../../../src/shared/contracts/rich-answer-blocks.js';

/** One styled text run; `styles` are telegram-md-entities' style keys */
export interface RichAnswerRun {
    readonly text: string;
    /** e.g. `bold`, `code`, `spoiler`, `text_link:<url>`, `blockquote` */
    readonly styles: readonly string[];
}

/** One table cell: its inline runs */
export type RichAnswerCell = readonly RichAnswerRun[];

export interface RichAnswerListItem {
    /** 0-based indentation level (`  - x` is depth 1) */
    readonly depth: number;
    readonly runs: readonly RichAnswerRun[];
}

/** A picture block: the index into the version's `media[]` its id mapped to */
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
          /** Ordered lists only: the first item's number when it is not 1 (`<ol start>`) */
          readonly start?: number;
          readonly items: readonly RichAnswerListItem[];
      }
    | { readonly kind: 'quote'; readonly blocks: readonly RichAnswerBlock[] }
    | {
          readonly kind: 'table';
          /** The header row's cells; absent for a separator-less table fragment */
          readonly header?: readonly RichAnswerCell[];
          readonly rows: readonly (readonly RichAnswerCell[])[];
      }
    | { readonly kind: 'divider' }
    | RichAnswerPhotoBlock
    /** Fallback text: a picture whose media could not be matched keeps its caption */
    | { readonly kind: 'plain'; readonly text: string };

/** The media facts this parser needs; `MediaAttachment` satisfies it */
export type RichAnswerMedia = RichAnswerBlockMedia;

const LINK_STYLE = 'text_link:';

/** Only links a reader can safely follow: http(s) and tg, never the internal media refs */
const SAFE_LINK = /^(?:https?:\/\/|tg:)[^\s<>"']*$/i;
const INTERNAL_MEDIA_LINK = /^tg:\/\/photo\?/i;

export const isSafeLinkUrl = (url: string): boolean => SAFE_LINK.test(url) && !INTERNAL_MEDIA_LINK.test(url);

/** Inline style keys renderMarkdown/rich snapshots can carry */
const INLINE_STYLE_NAMES: ReadonlySet<string> = new Set([
    'bold',
    'italic',
    'underline',
    'strikethrough',
    'spoiler',
    'code',
    'pre',
    'blockquote',
    'expandable_blockquote',
]);

const isKeptStyle = (style: string): boolean => {
    if (style.startsWith(LINK_STYLE)) return isSafeLinkUrl(style.slice(LINK_STYLE.length));
    if (style.startsWith('pre:')) return true;
    return INLINE_STYLE_NAMES.has(style);
};

const sameStyles = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((style, index) => style === right[index]);

/** `renderMarkdown` + `styleSegments`: the package's view of one line of inline markdown */
export const inlineRuns = (text: string): RichAnswerRun[] => {
    const source = withoutDanglingHardBreak(text);
    if (source === '') return [];
    const runs: RichAnswerRun[] = [];
    for (const segment of styleSegments(renderMarkdown(source))) {
        const styles = segment.styles.filter(isKeptStyle);
        const previous = runs[runs.length - 1];
        if (previous !== undefined && sameStyles(previous.styles, styles)) {
            runs[runs.length - 1] = { text: previous.text + segment.text, styles };
            continue;
        }
        runs.push({ text: segment.text, styles });
    }
    return runs;
};

const toRunBlock = (block: ParsedRichAnswerBlock): RichAnswerBlock => {
    switch (block.kind) {
        case 'paragraph':
            return { kind: 'paragraph', runs: inlineRuns(block.text) };
        case 'heading':
            // The package reads the `###` marker and returns the text bold,
            // exactly what the chat showed for a rich heading
            return { kind: 'heading', size: block.size, runs: inlineRuns(block.rawLine) };
        case 'pre':
            return block;
        case 'list':
            return {
                kind: 'list',
                ordered: block.ordered,
                ...(block.start === undefined ? {} : { start: block.start }),
                items: block.items.map((item) => ({ depth: item.depth, runs: inlineRuns(item.text) })),
            };
        case 'quote':
            return { kind: 'quote', blocks: block.blocks.map(toRunBlock) };
        case 'table':
            return {
                kind: 'table',
                ...(block.header === undefined ? {} : { header: block.header.map(inlineRuns) }),
                rows: block.rows.map((row) => row.map(inlineRuns)),
            };
        case 'divider':
            return { kind: 'divider' };
        case 'photo':
            return { kind: 'photo', mediaIndex: block.mediaIndex };
        case 'plain':
            return block;
    }
};

/**
 * The snapshot's display blocks: pictures come back where the markdown put
 * them. A snapshot this module cannot read at all becomes one plain block, so
 * the page never loses the text.
 */
export const parseRichAnswer = (
    markdown: string,
    media: readonly RichAnswerMedia[]
): RichAnswerBlock[] => {
    if (markdown.trim() === '') return [];
    try {
        return parseRichAnswerBlocks(markdown, media).map(toRunBlock);
    } catch {
        return [{ kind: 'plain', text: markdown.trim() }];
    }
};

/** The media indexes the snapshot's picture blocks show, ascending */
export const referencedMediaIndexes = (blocks: readonly RichAnswerBlock[]): number[] =>
    referencedRichMediaIndexes(blocks);

/**
 * The media left for the end of the body: a rich-text fallback's attachments,
 * a `send_image` album, or a picture whose block was dropped. Order preserved.
 */
export const unreferencedMediaIndexes = (
    blocks: readonly RichAnswerBlock[],
    mediaCount: number
): number[] => unreferencedRichMediaIndexes(blocks, mediaCount);
