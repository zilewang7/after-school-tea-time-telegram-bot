/**
 * Markdown → the node tree Telegram shows, through telegram-md-entities'
 * `renderMarkdown`: the same parser that turned the bot's reply into the
 * `{ text, entities }` the chat received, so the panel reads the reply the way
 * the chat did (headings become bold lines, lists `•` lines, `__x__`
 * underline, `||x||` spoilers, `<details>` an expandable quote).
 *
 * Pure module (no React). Nothing here produces HTML: the React layer maps each
 * whitelisted entity type to an element and every text stays a text node.
 */
import { renderMarkdown, type EntityType, type MessageEntity } from 'telegram-md-entities';

/** Block entities: rendered as their own boxes, never inline */
export const TELEGRAM_BLOCK_ENTITY_TYPES: ReadonlySet<EntityType> = new Set<EntityType>([
    'pre',
    'blockquote',
    'expandable_blockquote',
]);

export interface TelegramTextNode {
    readonly kind: 'text';
    readonly text: string;
}

export interface TelegramEntityNode {
    readonly kind: 'entity';
    readonly type: EntityType;
    /** text_link only; always a safe URL (unsafe links are dropped to their text) */
    readonly url?: string;
    /** pre only; '' when the fence had no language */
    readonly language?: string;
    readonly children: readonly TelegramNode[];
}

export type TelegramNode = TelegramTextNode | TelegramEntityNode;

/** Only links a reader can safely follow: http(s) and tg, never the internal media refs */
const SAFE_LINK = /^(?:https?:\/\/|tg:)[^\s<>"']*$/i;
const INTERNAL_MEDIA_LINK = /^tg:\/\/photo\?/i;

export const isSafeRichLinkUrl = (url: string): boolean => SAFE_LINK.test(url) && !INTERNAL_MEDIA_LINK.test(url);

const KNOWN_ENTITY_TYPES: ReadonlySet<string> = new Set<EntityType>([
    'bold',
    'italic',
    'underline',
    'strikethrough',
    'spoiler',
    'code',
    'pre',
    'text_link',
    'blockquote',
    'expandable_blockquote',
]);

interface EntitySpan {
    readonly start: number;
    end: number;
    readonly entity: MessageEntity;
    readonly children: EntitySpan[];
}

const spanOf = (entity: MessageEntity, textLength: number): EntitySpan | null => {
    const start = entity.offset;
    const end = entity.offset + entity.length;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    if (start < 0 || end <= start || end > textLength) return null;
    if (!KNOWN_ENTITY_TYPES.has(entity.type)) return null;
    return { start, end, entity, children: [] };
};

/**
 * Rebuild the nesting of the entities (outermost first). renderMarkdown emits
 * properly nested ranges; a range that overlaps its parent is clipped to it.
 */
const nestSpans = (entities: readonly MessageEntity[], textLength: number): EntitySpan[] => {
    const spans = entities
        .flatMap((entity) => {
            const span = spanOf(entity, textLength);
            return span === null ? [] : [span];
        })
        .sort((left, right) => left.start - right.start || right.end - left.end);
    const roots: EntitySpan[] = [];
    const stack: EntitySpan[] = [];
    for (const span of spans) {
        while (stack.length > 0) {
            const top = stack[stack.length - 1];
            if (top === undefined || span.start < top.end) break;
            stack.pop();
        }
        const parent = stack[stack.length - 1];
        if (parent === undefined) {
            roots.push(span);
        } else {
            if (span.end > parent.end) span.end = parent.end;
            parent.children.push(span);
        }
        stack.push(span);
    }
    return roots;
};

const nodesOfRange = (text: string, from: number, to: number, spans: readonly EntitySpan[]): TelegramNode[] => {
    const nodes: TelegramNode[] = [];
    let cursor = from;
    for (const span of spans) {
        if (span.start > cursor) nodes.push({ kind: 'text', text: text.slice(cursor, span.start) });
        nodes.push(...nodesOfSpan(text, span));
        cursor = span.end;
    }
    if (cursor < to) nodes.push({ kind: 'text', text: text.slice(cursor, to) });
    return nodes;
};

const nodesOfSpan = (text: string, span: EntitySpan): TelegramNode[] => {
    const { entity } = span;
    // pre / code contain nothing: their text is taken verbatim
    const children =
        entity.type === 'pre' || entity.type === 'code'
            ? [{ kind: 'text' as const, text: text.slice(span.start, span.end) }]
            : nodesOfRange(text, span.start, span.end, span.children);
    if (entity.type === 'text_link') {
        const url = entity.url?.trim() ?? '';
        return isSafeRichLinkUrl(url) ? [{ kind: 'entity', type: 'text_link', url, children }] : children;
    }
    if (entity.type === 'pre') {
        return [{ kind: 'entity', type: 'pre', language: entity.language ?? '', children }];
    }
    return [{ kind: 'entity', type: entity.type, children }];
};

const isBlockNode = (node: TelegramNode | undefined): boolean =>
    node?.kind === 'entity' && TELEGRAM_BLOCK_ENTITY_TYPES.has(node.type);

/**
 * A block box already starts and ends a line, so the line breaks the rendered
 * text keeps around it would show as extra blank lines: drop them.
 */
const trimBreaksAroundBlocks = (nodes: readonly TelegramNode[]): TelegramNode[] =>
    nodes.flatMap((node, index): TelegramNode[] => {
        if (node.kind === 'entity') {
            return [{ ...node, children: trimBreaksAroundBlocks(node.children) }];
        }
        let text = node.text;
        if (isBlockNode(nodes[index - 1])) text = text.replace(/^\n+/, '');
        if (isBlockNode(nodes[index + 1])) text = text.replace(/\n+$/, '');
        return text === '' ? [] : [{ kind: 'text', text }];
    });

/** Rendered text plus entities → the node tree */
export const telegramNodesOfRendered = (text: string, entities: readonly MessageEntity[]): TelegramNode[] =>
    trimBreaksAroundBlocks(nodesOfRange(text, 0, text.length, nestSpans(entities, text.length)));

/** Stored markdown (a bot reply, a thinking section, a rich-answer segment) → the node tree */
export const telegramNodesOf = (markdown: string): TelegramNode[] => {
    if (markdown.trim() === '') return [];
    const rendered = renderMarkdown(markdown);
    return telegramNodesOfRendered(rendered.text, rendered.entities);
};

/** The text a reader sees, without markup (tests, accessibility labels) */
export const plainTextOfNodes = (nodes: readonly TelegramNode[]): string =>
    nodes.map((node) => (node.kind === 'text' ? node.text : plainTextOfNodes(node.children))).join('');

/** Every followable link, in reading order */
export const linkUrlsOfNodes = (nodes: readonly TelegramNode[]): string[] =>
    nodes.flatMap((node) => {
        if (node.kind === 'text') return [];
        const inner = linkUrlsOfNodes(node.children);
        return node.type === 'text_link' && node.url !== undefined ? [node.url, ...inner] : inner;
    });
