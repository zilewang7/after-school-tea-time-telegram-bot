/**
 * A rich reply's stored answer snapshot (`richAnswerMarkdown`) as a block tree
 * and as safe HTML (v5.3 design 2026-1116-0310 §3.2).
 *
 * Two consumers share the block dialect: the public share page (server-rendered,
 * must stay readable without JavaScript) and the fold-length counter
 * (`rich-body-length.ts`), which measures a rich body's rendered text before
 * Telegram folds it. Block parsing and picture mapping live in the shared
 * contract (`src/shared/contracts/rich-answer-blocks.ts`); this module renders
 * each inline segment with `markdownToHtml` and serializes the blocks to HTML.
 *
 * Everything emitted is built here — the snapshot's own text is escaped by the
 * inline renderer and never concatenated as markup: a `<script>` in the answer
 * shows as text, a `javascript:` link stays plain. Pure module (no db, no IO).
 */
import { match } from 'ts-pattern';
import {
    decodeRichMediaTitle,
    parseRichAnswerBlocks,
    referencedRichMediaIndexes,
    unreferencedRichMediaIndexes,
    withoutDanglingHardBreak,
    type ParsedRichAnswerBlock,
    type RichAnswerBlockMedia,
    type RichAnswerHeadingSize,
} from '../../shared/contracts/rich-answer-blocks.js';
import { escapeHtml, markdownToHtml } from './markdown-html.js';

/** The media facts the snapshot's picture blocks need; `MediaDescriptor` satisfies it */
export type RichAnswerHtmlMedia = RichAnswerBlockMedia;

export interface RichAnswerHtmlListItem {
    /** 0-based indentation level (`  - x` is depth 1) */
    readonly depth: number;
    /** The item's inline content, already rendered */
    readonly html: string;
}

/** One picture block: the index into the version's `media[]` its id mapped to */
export interface RichAnswerHtmlPhotoBlock {
    readonly kind: 'photo';
    readonly mediaIndex: number;
    /** The picture's server-built URL (`/s/<token>/media/<id>/image?i=<index>`) */
    readonly src: string;
    /** The caption to show under it, already rendered; null when it has none */
    readonly captionHtml: string | null;
}

export type RichAnswerHtmlBlock =
    | { readonly kind: 'paragraph'; readonly html: string }
    | { readonly kind: 'heading'; readonly size: RichAnswerHeadingSize; readonly html: string }
    | { readonly kind: 'pre'; readonly language: string | null; readonly text: string }
    | {
          readonly kind: 'list';
          readonly ordered: boolean;
          /** Ordered lists only: the first item's number when it is not 1 (`<ol start>`) */
          readonly start?: number;
          readonly items: readonly RichAnswerHtmlListItem[];
      }
    | { readonly kind: 'quote'; readonly blocks: readonly RichAnswerHtmlBlock[] }
    | {
          readonly kind: 'table';
          /** The header row's cells; absent for a separator-less table fragment */
          readonly header?: readonly string[];
          readonly rows: readonly (readonly string[])[];
      }
    | { readonly kind: 'divider' }
    | RichAnswerHtmlPhotoBlock
    /** Fallback text: a picture whose media could not be matched keeps its caption */
    | { readonly kind: 'plain'; readonly text: string };

export interface RichAnswerHtmlResult {
    /** The body's HTML; empty for an empty snapshot */
    readonly html: string;
    /** The parsed blocks, for the consistency test and the leftover media */
    readonly blocks: readonly RichAnswerHtmlBlock[];
    /** The media indexes the body shows, ascending */
    readonly referencedMediaIndexes: readonly number[];
}

/** A base64-free picture URL builder over one message's media list */
export type RichAnswerPhotoUrlOf = (mediaIndex: number) => string;

/**
 * One inline segment as safe HTML. Newlines inside the rendered text are hard
 * breaks the chat showed (a trailing `\` marker line, or a multi-line list
 * item); the block serializer never emits whitespace between tags, so a `<br>`
 * keeps them without the container needing `white-space: pre-wrap`.
 */
const inlineHtml = (text: string): string =>
    markdownToHtml(withoutDanglingHardBreak(text)).replace(/\n/g, '<br>');

/** The rendered caption for a picture: the stored caption, else the block title */
const captionHtmlOf = (
    media: readonly RichAnswerHtmlMedia[],
    mediaIndex: number,
    captionTitle: string | null
): string | null => {
    const stored = media[mediaIndex]?.caption;
    if (typeof stored === 'string' && stored.trim() !== '') return inlineHtml(stored);
    const title = decodeRichMediaTitle(captionTitle);
    return title === '' ? null : escapeHtml(title);
};

const toHtmlBlock = (
    block: ParsedRichAnswerBlock,
    media: readonly RichAnswerHtmlMedia[],
    photoUrlOf: RichAnswerPhotoUrlOf
): RichAnswerHtmlBlock =>
    match(block)
        .returnType<RichAnswerHtmlBlock>()
        .with({ kind: 'paragraph' }, ({ text }) => ({ kind: 'paragraph', html: inlineHtml(text) }))
        .with({ kind: 'heading' }, ({ size, rawLine }) => ({
            kind: 'heading',
            size,
            // The package reads the `###` marker and returns the text bold,
            // exactly what the chat showed for a rich heading
            html: inlineHtml(rawLine),
        }))
        .with({ kind: 'pre' }, (pre) => pre)
        .with({ kind: 'list' }, (list) => ({
            kind: 'list',
            ordered: list.ordered,
            ...(list.start === undefined ? {} : { start: list.start }),
            items: list.items.map((item) => ({ depth: item.depth, html: inlineHtml(item.text) })),
        }))
        .with({ kind: 'quote' }, ({ blocks }) => ({
            kind: 'quote',
            blocks: blocks.map((child) => toHtmlBlock(child, media, photoUrlOf)),
        }))
        .with({ kind: 'table' }, (table) => ({
            kind: 'table',
            ...(table.header === undefined ? {} : { header: table.header.map(inlineHtml) }),
            rows: table.rows.map((row) => row.map(inlineHtml)),
        }))
        .with({ kind: 'divider' }, () => ({ kind: 'divider' }))
        .with({ kind: 'photo' }, ({ mediaIndex, captionTitle }) => ({
            kind: 'photo',
            mediaIndex,
            src: photoUrlOf(mediaIndex),
            captionHtml: captionHtmlOf(media, mediaIndex, captionTitle),
        }))
        .with({ kind: 'plain' }, (plain) => plain)
        .exhaustive();

// ---- HTML serialization ---------------------------------------------------

const headingTagOf = (size: RichAnswerHeadingSize): 'h3' | 'h4' | 'h5' => {
    if (size <= 2) return 'h3';
    if (size <= 4) return 'h4';
    return 'h5';
};

/** One indentation step per list depth, matching the Mini App's `depth * 16px` */
const LIST_INDENT_PX = 16;

const serializeBlock = (block: RichAnswerHtmlBlock): string =>
    match(block)
        .with({ kind: 'paragraph' }, (paragraph) => `<p>${paragraph.html}</p>`)
        .with({ kind: 'heading' }, (heading) => {
            const tag = headingTagOf(heading.size);
            return `<${tag} class="rich-heading rich-heading--${heading.size}">${heading.html}</${tag}>`;
        })
        .with({ kind: 'pre' }, (pre) => `<pre><code>${escapeHtml(pre.text)}</code></pre>`)
        .with({ kind: 'list' }, (list) => {
            const tag = list.ordered ? 'ol' : 'ul';
            const start = list.ordered && list.start !== undefined ? ` start="${list.start}"` : '';
            const items = list.items
                .map((item) => `<li style="margin-inline-start:${item.depth * LIST_INDENT_PX}px">${item.html}</li>`)
                .join('');
            return `<${tag}${start}>${items}</${tag}>`;
        })
        .with({ kind: 'quote' }, (quote) => `<blockquote>${serializeBlocks(quote.blocks)}</blockquote>`)
        .with({ kind: 'table' }, (table) => {
            const head =
                table.header === undefined
                    ? ''
                    : `<thead><tr>${table.header.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead>`;
            const body = table.rows
                .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
                .join('');
            return `<div class="rich-table"><table>${head}<tbody>${body}</tbody></table></div>`;
        })
        .with({ kind: 'divider' }, () => '<hr>')
        .with({ kind: 'photo' }, (photo) => {
            const caption = photo.captionHtml === null ? '' : `<figcaption>${photo.captionHtml}</figcaption>`;
            return `<figure class="rich-figure"><img src="${escapeHtml(photo.src)}" alt="图片" loading="lazy">${caption}</figure>`;
        })
        .with({ kind: 'plain' }, (plain) => `<p>${escapeHtml(plain.text)}</p>`)
        .exhaustive();

const serializeBlocks = (blocks: readonly RichAnswerHtmlBlock[]): string => blocks.map(serializeBlock).join('');

/**
 * The media left for the end of the body: a rich-text fallback's attachments,
 * a `send_image` album, or a picture whose block was dropped. Order preserved.
 */
export const unreferencedMediaIndexes = (
    blocks: readonly RichAnswerHtmlBlock[],
    mediaCount: number
): number[] => unreferencedRichMediaIndexes(blocks, mediaCount);

/**
 * The snapshot's display blocks as SSR HTML: pictures come back where the
 * markdown put them, captions under them. A snapshot this parser cannot read at
 * all becomes one plain block, so the page never loses the text.
 */
export const renderRichAnswerHtml = (
    markdown: string,
    media: readonly RichAnswerHtmlMedia[],
    photoUrlOf: RichAnswerPhotoUrlOf
): RichAnswerHtmlResult => {
    if (markdown.trim() === '') return { html: '', blocks: [], referencedMediaIndexes: [] };
    let blocks: RichAnswerHtmlBlock[];
    try {
        blocks = parseRichAnswerBlocks(markdown, media).map((block) => toHtmlBlock(block, media, photoUrlOf));
    } catch {
        blocks = [{ kind: 'plain', text: markdown.trim() }];
    }
    return {
        html: serializeBlocks(blocks),
        blocks,
        referencedMediaIndexes: referencedRichMediaIndexes(blocks),
    };
};
