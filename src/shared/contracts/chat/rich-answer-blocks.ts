/**
 * Shared block-level parser and picture mapping for a rich reply's stored
 * answer snapshot (`richAnswerMarkdown`).
 *
 * Consumed by both the SSR share/fold renderer (`src/telegram/formatters/rich-answer-html.ts`)
 * and the Mini App internal reader (`webapp/src/rich/rich-answer.ts`) so the
 * block dialect (fences, headings, nested lists, quotes, tables, dividers,
 * paragraphs, media blocks outside fences, block-level `<p>` unwrapping,
 * dangling hard breaks) and picture-id mapping stay a single source of truth.
 *
 * Pure zero-dependency contract module (no Node, no DOM, no external packages).
 */

/** Media metadata required by the snapshot picture matcher */
export interface RichAnswerBlockMedia {
    /** Inline media id referenced by `tg://photo?id=...`; attachments have none */
    readonly id?: string | null;
    /** Original caption markdown, rendered under the picture */
    readonly caption?: string | null;
    /** `inline` pictures are eligible for snapshot references */
    readonly placement?: 'inline' | 'attachment';
}

export type RichAnswerHeadingSize = 1 | 2 | 3 | 4 | 5 | 6;

export interface ParsedRichAnswerListItem {
    /** 0-based indentation level (`  - x` is depth 1) */
    readonly depth: number;
    /** Raw inline markdown for the item (multi-line items joined with `\n`) */
    readonly text: string;
}

export interface ParsedRichAnswerPhotoBlock {
    readonly kind: 'photo';
    /** Index into the version's `media[]` */
    readonly mediaIndex: number;
    /** Raw caption title captured from the markdown block, before entity decoding */
    readonly captionTitle: string | null;
    /** True when the photo block carries a Telegram spoiler overlay (`tg-spoiler`) */
    readonly spoiler?: boolean;
}

export type ParsedRichAnswerBlock =
    | { readonly kind: 'paragraph'; readonly text: string }
    | {
          readonly kind: 'heading';
          readonly size: RichAnswerHeadingSize;
          /** Original heading line including the `#` prefix, matching telegram-md-entities */
          readonly rawLine: string;
      }
    | { readonly kind: 'pre'; readonly language: string | null; readonly text: string }
    | {
          readonly kind: 'list';
          readonly ordered: boolean;
          /** Ordered lists only: first item's number when it is not 1 (`<ol start>`) */
          readonly start?: number;
          readonly items: readonly ParsedRichAnswerListItem[];
      }
    | { readonly kind: 'quote'; readonly blocks: readonly ParsedRichAnswerBlock[] }
    | {
          readonly kind: 'table';
          /** Header row cells (raw inline markdown); absent for separator-less fragments */
          readonly header?: readonly string[];
          readonly rows: readonly (readonly string[])[];
      }
    | { readonly kind: 'divider' }
    | ParsedRichAnswerPhotoBlock
    /** Fallback text: a picture whose media could not be matched keeps its decoded caption */
    | { readonly kind: 'plain'; readonly text: string };

// ---- block syntax ---------------------------------------------------------

const FENCE_OPEN = /^(\s*)```(.*)$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*$/;
const DIVIDER = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_LINE = /^\s{0,3}>\s?(.*)$/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const MEDIA_BLOCK = /^!\[\]\(tg:\/\/photo\?id=([A-Za-z0-9_-]+)(?:\s+"([^"]*)")?\)\s*$/;
const HTML_FIGURE_MEDIA_BLOCK =
    /^<figure><img\s+src="tg:\/\/photo\?id=([A-Za-z0-9_-]+)"(\s+tg-spoiler)?\/?><figcaption>([\s\S]*)<\/figcaption><\/figure>\s*$/;
const HTML_IMG_MEDIA_BLOCK =
    /^<img\s+src="tg:\/\/photo\?id=([A-Za-z0-9_-]+)"(\s+tg-spoiler)?\/?>\s*$/;

interface MatchedMediaBlock {
    readonly id: string;
    readonly captionTitle: string | null;
    readonly spoiler: boolean;
}

const matchRichMediaBlock = (line: string): MatchedMediaBlock | null => {
    const md = MEDIA_BLOCK.exec(line);
    if (md !== null) {
        return { id: md[1] ?? '', captionTitle: md[2] ?? null, spoiler: false };
    }
    const figure = HTML_FIGURE_MEDIA_BLOCK.exec(line);
    if (figure !== null) {
        const caption = figure[3] ?? '';
        return { id: figure[1] ?? '', captionTitle: caption === '' ? null : caption, spoiler: figure[2] !== undefined };
    }
    const img = HTML_IMG_MEDIA_BLOCK.exec(line);
    if (img !== null) {
        return { id: img[1] ?? '', captionTitle: null, spoiler: img[2] !== undefined };
    }
    return null;
};
const TABLE_SEPARATOR_CELL = /^:?-{1,}:?$/;

/** The quote markers in front of a line (`> `, `>> `, up to three spaces indentation) */
const QUOTE_PREFIX = /^\s{0,3}(?:>\s?)+/;

const headingSizeOf = (level: number): RichAnswerHeadingSize => {
    if (level >= 6) return 6;
    if (level === 5) return 5;
    if (level === 4) return 4;
    if (level === 3) return 3;
    if (level === 2) return 2;
    return 1;
};

const isOrderedMarker = (marker: string): boolean => /^\d/.test(marker);

/** Two spaces per nesting level, the indentation toRichMarkdown keeps */
const depthOfIndent = (indent: string): number =>
    Math.min(5, Math.floor(indent.replace(/\t/g, '  ').length / 2));

const splitTableRow = (line: string): string[] => {
    let trimmed = line.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map((cell) => cell.trim());
};

const isTableSeparator = (line: string): boolean => {
    const cells = splitTableRow(line);
    return cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR_CELL.test(cell));
};

const isTableStart = (lines: readonly string[], index: number): boolean => {
    const header = lines[index] ?? '';
    const separator = lines[index + 1] ?? '';
    return header.includes('|') && separator.includes('|') && isTableSeparator(separator);
};

/** Whether the line opens a block, so a paragraph cannot swallow it */
const startsBlock = (lines: readonly string[], index: number): boolean => {
    const line = lines[index] ?? '';
    return (
        matchRichMediaBlock(line) !== null
        || FENCE_OPEN.test(line)
        || HEADING.test(line)
        || DIVIDER.test(line)
        || QUOTE_LINE.test(line)
        || LIST_ITEM.test(line)
        || isTableStart(lines, index)
    );
};

/**
 * The snapshot writes a hard line break as a trailing `\` before the newline.
 * A lone trailing backslash has no next line to break: it is a marker with
 * nothing to carry, and renderMarkdown would show it literally.
 */
export const withoutDanglingHardBreak = (text: string): string => {
    if (!text.endsWith('\\')) return text;
    let backslashes = 0;
    for (let index = text.length - 1; index >= 0 && text[index] === '\\'; index -= 1) backslashes += 1;
    return backslashes % 2 === 1 ? text.slice(0, -1) : text;
};

// ---- media mapping --------------------------------------------------------

/** Decode the entity escapes a snapshot caption title carries (`&quot;`…) */
export const decodeRichMediaTitle = (title: string | null): string =>
    (title ?? '')
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

/**
 * Distinct media ids the body references, in first-appearance order. Only real
 * media blocks count: a code fence showing `tg://photo?id=…` is an example,
 * not a picture the version delivered. A picture inside a quote is a picture
 * like any other — the block parser resolves it in the quote's recursive pass —
 * so the quote markers are stripped before the block is matched.
 */
export const snapshotMediaIds = (markdown: string): string[] => {
    const ids: string[] = [];
    let inFence = false;
    for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
        if (inFence) {
            if (FENCE_CLOSE.test(line)) inFence = false;
            continue;
        }
        if (FENCE_OPEN.test(line)) {
            inFence = true;
            continue;
        }
        const id = matchRichMediaBlock(line.replace(QUOTE_PREFIX, ''))?.id;
        if (id !== undefined && !ids.includes(id)) ids.push(id);
    }
    return ids;
};

/**
 * Rich bodies mix two dialects: the answer markdown, and blocks the bot built
 * as HTML (`toRichHtml` — the L2 "pictures could not be embedded" note). A
 * block-level `<p>` is not markdown and would show as literal tags, so strip
 * the tags at line boundaries; code fences keep every character.
 */
const stripBlockParagraphTags = (lines: readonly string[]): string[] => {
    const stripped: string[] = [];
    let inFence = false;
    for (const line of lines) {
        if (inFence) {
            stripped.push(line);
            if (FENCE_CLOSE.test(line)) inFence = false;
            continue;
        }
        if (FENCE_OPEN.test(line)) {
            inFence = true;
            stripped.push(line);
            continue;
        }
        const leading = /^\s*/u.exec(line)?.[0] ?? '';
        const body = line.slice(leading.length);
        // Only a line that is one whole <p> element is unwrapped: a stray tag in
        // the answer's own text (someone explaining HTML) is text, not markup.
        const paragraph = /^<p\b[^>]*>([\s\S]*)<\/p>\s*$/iu.exec(body);
        stripped.push(`${leading}${paragraph === null ? body : (paragraph[1] ?? '')}`);
    }
    return stripped;
};

/**
 * Map the snapshot's picture ids onto `media[]`: an exact `media[i].id` first,
 * then the remaining inline entries in snapshot-id order (older rows carry no
 * id), and `null` when nothing is left.
 */
export const createRichMediaMapping = (
    media: readonly RichAnswerBlockMedia[],
    ids: readonly string[]
): ((id: string) => number | null) => {
    const inlineIndexes = media.flatMap((item, index) =>
        (item.placement ?? 'inline') === 'attachment' ? [] : [index]
    );
    const byId = new Map<string, number>();
    for (const index of inlineIndexes) {
        const id = media[index]?.id;
        if (typeof id === 'string' && id !== '' && !byId.has(id)) byId.set(id, index);
    }

    const assigned = new Map<string, number>();
    const used = new Set<number>();
    // Exact ids first, so a fallback never takes a picture another id names
    for (const id of ids) {
        const exact = byId.get(id);
        if (exact === undefined || used.has(exact)) continue;
        assigned.set(id, exact);
        used.add(exact);
    }
    for (const id of ids) {
        if (assigned.has(id)) continue;
        const next = inlineIndexes.find((index) => !used.has(index));
        if (next === undefined) continue;
        assigned.set(id, next);
        used.add(next);
    }

    return (id) => assigned.get(id) ?? null;
};

// ---- block parsing --------------------------------------------------------

const parseLines = (
    markdown: string,
    resolveMediaIndex: (id: string) => number | null
): ParsedRichAnswerBlock[] => {
    const lines = stripBlockParagraphTags(markdown.replace(/\r\n?/g, '\n').split('\n'));
    const blocks: ParsedRichAnswerBlock[] = [];
    let index = 0;

    while (index < lines.length) {
        const line = lines[index] ?? '';
        if (line.trim() === '') {
            index += 1;
            continue;
        }

        const media = matchRichMediaBlock(line);
        if (media !== null) {
            const mediaIndex = resolveMediaIndex(media.id);
            const { captionTitle } = media;
            if (mediaIndex !== null) {
                blocks.push({
                    kind: 'photo',
                    mediaIndex,
                    captionTitle,
                    ...(media.spoiler ? { spoiler: true } : {}),
                });
            } else {
                const decoded = decodeRichMediaTitle(captionTitle);
                if (decoded !== '') blocks.push({ kind: 'plain', text: decoded });
            }
            index += 1;
            continue;
        }

        const fence = FENCE_OPEN.exec(line);
        if (fence !== null) {
            const info = (fence[2] ?? '').trim();
            const codeLines: string[] = [];
            index += 1;
            while (index < lines.length && !FENCE_CLOSE.test(lines[index] ?? '')) {
                codeLines.push(lines[index] ?? '');
                index += 1;
            }
            index += 1; // the closing fence
            blocks.push({
                kind: 'pre',
                language: info === '' ? null : (info.split(/\s+/)[0] ?? null),
                text: codeLines.join('\n'),
            });
            continue;
        }

        const heading = HEADING.exec(line);
        if (heading !== null) {
            blocks.push({
                kind: 'heading',
                size: headingSizeOf((heading[1] ?? '').length),
                rawLine: line,
            });
            index += 1;
            continue;
        }

        if (DIVIDER.test(line)) {
            blocks.push({ kind: 'divider' });
            index += 1;
            continue;
        }

        if (isTableStart(lines, index)) {
            const header = splitTableRow(line);
            const rows: string[][] = [];
            index += 2; // header + separator
            while (index < lines.length) {
                const row = lines[index] ?? '';
                if (row.trim() === '' || !row.includes('|') || isTableSeparator(row)) break;
                rows.push(splitTableRow(row));
                index += 1;
            }
            blocks.push({ kind: 'table', header, rows });
            continue;
        }

        const quote = QUOTE_LINE.exec(line);
        if (quote !== null) {
            const innerLines: string[] = [];
            let quoteMatch: RegExpExecArray | null = quote;
            while (quoteMatch !== null) {
                innerLines.push(quoteMatch[1] ?? '');
                index += 1;
                quoteMatch = index < lines.length ? QUOTE_LINE.exec(lines[index] ?? '') : null;
            }
            blocks.push({ kind: 'quote', blocks: parseLines(innerLines.join('\n'), resolveMediaIndex) });
            continue;
        }

        const listItem = LIST_ITEM.exec(line);
        if (listItem !== null) {
            const ordered = isOrderedMarker(listItem[2] ?? '');
            const items: ParsedRichAnswerListItem[] = [];
            let start: number | undefined;
            // A list item may run over several lines: toRichMarkdown writes the
            // rest as indented lines (a trailing `\` on the marker line is its
            // hard break), so they join the current item until the next marker.
            let itemLines: string[] | null = null;
            let itemDepth = 0;
            const pushItem = (): void => {
                if (itemLines === null) return;
                items.push({ depth: itemDepth, text: itemLines.join('\n') });
                itemLines = null;
            };
            while (index < lines.length) {
                const current = lines[index] ?? '';
                if (current.trim() === '') {
                    // A blank line either separates loose items of this list or ends it
                    let lookahead = index;
                    while (lookahead < lines.length && (lines[lookahead] ?? '').trim() === '') lookahead += 1;
                    const next = lookahead < lines.length ? LIST_ITEM.exec(lines[lookahead] ?? '') : null;
                    index = lookahead;
                    if (next !== null && isOrderedMarker(next[2] ?? '') === ordered) continue;
                    break;
                }
                const marker = LIST_ITEM.exec(current);
                if (marker !== null) {
                    if (isOrderedMarker(marker[2] ?? '') !== ordered) break;
                    pushItem();
                    itemDepth = depthOfIndent(marker[1] ?? '');
                    itemLines = [marker[3] ?? ''];
                    if (ordered && start === undefined) start = Number.parseInt(marker[2] ?? '', 10);
                    index += 1;
                    continue;
                }
                if (itemLines === null) break;
                // An unindented block opener ends the list instead of joining
                // the item: the markdown would have started a new block there
                if (!/^\s/u.test(current) && startsBlock(lines, index)) break;
                itemLines.push(current.replace(/^\s+/u, ''));
                index += 1;
            }
            pushItem();
            blocks.push({
                kind: 'list',
                ordered,
                ...(start === undefined || start === 1 ? {} : { start }),
                items,
            });
            continue;
        }

        const paragraphLines: string[] = [];
        while (index < lines.length) {
            const current = lines[index] ?? '';
            if (current.trim() === '') break;
            if (paragraphLines.length > 0 && startsBlock(lines, index)) break;
            paragraphLines.push(current);
            index += 1;
        }
        blocks.push({ kind: 'paragraph', text: paragraphLines.join('\n') });
    }

    return blocks;
};

/** Parse a stored rich answer snapshot into raw display blocks with resolved media indexes */
export const parseRichAnswerBlocks = (
    markdown: string,
    media: readonly RichAnswerBlockMedia[]
): ParsedRichAnswerBlock[] => {
    if (markdown.trim() === '') return [];
    const resolveMediaIndex = createRichMediaMapping(media, snapshotMediaIds(markdown));
    return parseLines(markdown, resolveMediaIndex);
};

/** Structural subset of any rich block tree needed to collect referenced media indexes */
export type RichMediaBlockNode =
    | { readonly kind: 'photo'; readonly mediaIndex: number }
    | { readonly kind: 'quote'; readonly blocks: readonly RichMediaBlockNode[] }
    | { readonly kind: 'paragraph' | 'heading' | 'pre' | 'list' | 'table' | 'divider' | 'plain' };

const collectPhotoIndexes = (blocks: readonly RichMediaBlockNode[], into: Set<number>): void => {
    for (const block of blocks) {
        if (block.kind === 'photo') into.add(block.mediaIndex);
        else if (block.kind === 'quote') collectPhotoIndexes(block.blocks, into);
    }
};

/** The media indexes a block tree's picture blocks show, ascending */
export const referencedRichMediaIndexes = (blocks: readonly RichMediaBlockNode[]): number[] => {
    const indexes = new Set<number>();
    collectPhotoIndexes(blocks, indexes);
    return [...indexes].sort((left, right) => left - right);
};

/**
 * The media left for the end of the body: a rich-text fallback's attachments,
 * a `send_image` album, or a picture whose block was dropped. Order preserved.
 */
export const unreferencedRichMediaIndexes = (
    blocks: readonly RichMediaBlockNode[],
    mediaCount: number
): number[] => {
    const referenced = new Set(referencedRichMediaIndexes(blocks));
    return Array.from({ length: mediaCount }, (_unused, index) => index).filter((index) => !referenced.has(index));
};
