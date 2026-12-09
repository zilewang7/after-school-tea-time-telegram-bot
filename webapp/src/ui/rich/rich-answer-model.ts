/**
 * A rich reply's stored answer snapshot (`richAnswerMarkdown`) as display
 * blocks. Block splitting and picture-id mapping come from the shared contract
 * (the public share page parses the same way); every inline segment goes
 * through telegram-md-entities (`telegramNodesOf`), the parser that produced
 * the snapshot, so the panel shows the text the chat showed.
 *
 * Pure module (no React) so the offline tests can cover it.
 */
import {
    parseRichAnswerBlocks,
    referencedRichMediaIndexes,
    unreferencedRichMediaIndexes,
    withoutDanglingHardBreak,
    type ParsedRichAnswerBlock,
    type RichAnswerBlockMedia,
    type RichAnswerHeadingSize,
} from '../../contracts';
import { telegramNodesOf, type TelegramNode } from './telegram-nodes-model';

/** One inline segment: a paragraph, a heading, a list item, a table cell */
export type RichInline = readonly TelegramNode[];

export interface RichAnswerListItem {
    /** 0-based indentation level (`  - x` is depth 1) */
    readonly depth: number;
    readonly nodes: RichInline;
}

/** A picture block: the index into the version's `media[]` its id mapped to */
export interface RichAnswerPhotoBlock {
    readonly kind: 'photo';
    readonly mediaIndex: number;
}

export type RichAnswerBlock =
    | { readonly kind: 'paragraph'; readonly nodes: RichInline }
    | { readonly kind: 'heading'; readonly size: RichAnswerHeadingSize; readonly nodes: RichInline }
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
          readonly header?: readonly RichInline[];
          readonly rows: readonly (readonly RichInline[])[];
      }
    | { readonly kind: 'divider' }
    | RichAnswerPhotoBlock
    /** Fallback text: a picture whose media could not be matched keeps its caption */
    | { readonly kind: 'plain'; readonly text: string };

/** The media facts this parser needs; `MediaAttachment` satisfies it */
export type RichAnswerMedia = RichAnswerBlockMedia;

/** One inline segment of the snapshot (or a picture caption) as Telegram shows it */
export const richInlineOf = (text: string): RichInline => telegramNodesOf(withoutDanglingHardBreak(text));

const toDisplayBlock = (block: ParsedRichAnswerBlock): RichAnswerBlock => {
    switch (block.kind) {
        case 'paragraph':
            return { kind: 'paragraph', nodes: richInlineOf(block.text) };
        case 'heading':
            // The package reads the `###` marker and returns the text bold,
            // exactly what the chat showed for a rich heading
            return { kind: 'heading', size: block.size, nodes: richInlineOf(block.rawLine) };
        case 'pre':
            return block;
        case 'list':
            return {
                kind: 'list',
                ordered: block.ordered,
                ...(block.start === undefined ? {} : { start: block.start }),
                items: block.items.map((item) => ({ depth: item.depth, nodes: richInlineOf(item.text) })),
            };
        case 'quote':
            return { kind: 'quote', blocks: block.blocks.map(toDisplayBlock) };
        case 'table':
            return {
                kind: 'table',
                ...(block.header === undefined ? {} : { header: block.header.map(richInlineOf) }),
                rows: block.rows.map((row) => row.map(richInlineOf)),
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
 * them. A snapshot that cannot be read at all becomes one plain block, so the
 * panel never loses the text.
 */
export const parseRichAnswer = (markdown: string, media: readonly RichAnswerMedia[]): RichAnswerBlock[] => {
    if (markdown.trim() === '') return [];
    try {
        return parseRichAnswerBlocks(markdown, media).map(toDisplayBlock);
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
export const unreferencedMediaIndexes = (blocks: readonly RichAnswerBlock[], mediaCount: number): number[] =>
    unreferencedRichMediaIndexes(blocks, mediaCount);
