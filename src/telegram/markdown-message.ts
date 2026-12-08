/**
 * Unified Telegram Markdown rendering and delivery via `telegram-md-entities`.
 *
 * Replaces ad-hoc `parse_mode: 'Markdown' | 'MarkdownV2' | 'HTML'` calls for
 * bot help, prompts, and notices:
 * - Static Markdown (including `<details>...</details>` for Telegram
 *   `expandable_blockquote`) is rendered to `{ text, entities }` with zero
 *   manual escaping.
 * - Dynamic/untrusted runtime values can be composed via `entity-text.ts` +
 *   `concatMessages` + `renderExpandableBlock` and passed as a `RenderedMessage`.
 * - Sends split cleanly on Telegram's length/entity budgets, disable noisy link
 *   previews by default, and retry once as plain text on a 400 entity refusal.
 */
import { GrammyError } from 'grammy';
import type { Api, Context } from 'grammy';
import type { Message } from 'grammy/types';
import {
    concatMessages,
    renderMarkdown,
    splitMessage,
    wrapInBlockquote,
    type RenderedMessage,
} from 'telegram-md-entities';
import { to } from '../shared/result.js';
import { toApiEntities } from './api-entities.js';
import { boldText } from './formatters/entity-text.js';
import { TELEGRAM_MAX_ENTITIES, TELEGRAM_MAX_LENGTH } from './formatters/message-budget.js';
import { disabledLinkPreview } from './link-preview.js';

const MESSAGE_NOT_MODIFIED = 'message is not modified';
const TRUNCATION_MARK = '…';

/** Static Markdown string or a pre-composed RenderedMessage */
export type MarkdownContent = string | RenderedMessage;

/** Reply options without `parse_mode` or `entities` (both are managed here) */
export type MarkdownReplyOptions = Omit<
    NonNullable<Parameters<Context['reply']>[1]>,
    'parse_mode' | 'entities'
>;

/** Send options without `parse_mode` or `entities` (both are managed here) */
export type MarkdownSendOptions = Omit<
    NonNullable<Parameters<Api['sendMessage']>[2]>,
    'parse_mode' | 'entities'
>;

/** Edit options without `parse_mode` or `entities` (both are managed here) */
export type MarkdownEditOptions = Omit<
    NonNullable<Parameters<Api['editMessageText']>[3]>,
    'parse_mode' | 'entities'
>;

/** Result of sending a Markdown message (possibly split into multiple chunks) */
export interface DeliveredMarkdown {
    readonly messages: readonly Message.TextMessage[];
    /** Clean rendered plain text (no raw markup), suitable for DB recording */
    readonly text: string;
}

/** Type guard distinguishing a pre-built RenderedMessage from raw Markdown */
export const isRenderedMessage = (content: MarkdownContent): content is RenderedMessage =>
    typeof content !== 'string';

/** Render raw Markdown or pass an already-built RenderedMessage through unchanged */
export const renderTelegramMarkdown = (content: MarkdownContent): RenderedMessage =>
    isRenderedMessage(content) ? content : renderMarkdown(content);

/**
 * Wrap a body (Markdown or pre-composed RenderedMessage) in an expandable
 * blockquote, optionally prefixed by a bold title on the first line.
 */
export const renderExpandableBlock = (
    body: MarkdownContent,
    title?: string
): RenderedMessage => {
    const renderedBody = renderTelegramMarkdown(body);
    if (!title) return wrapInBlockquote(renderedBody, true);
    const inner = renderedBody.text
        ? concatMessages(boldText(title), '\n', renderedBody)
        : boldText(title);
    return wrapInBlockquote(inner, true);
};

const splitForSend = (rendered: RenderedMessage): readonly RenderedMessage[] => {
    const chunks = splitMessage(rendered, {
        maxLength: TELEGRAM_MAX_LENGTH,
        maxEntities: TELEGRAM_MAX_ENTITIES,
    });
    return chunks.length > 0 ? chunks : [rendered];
};

/** Fit an edit into a single Telegram message, clamping with an ellipsis on overflow */
const fitForEdit = (rendered: RenderedMessage): RenderedMessage => {
    const chunks = splitMessage(rendered, {
        maxLength: TELEGRAM_MAX_LENGTH,
        maxEntities: TELEGRAM_MAX_ENTITIES,
    });
    if (chunks.length <= 1) return chunks[0] ?? rendered;

    const [head] = splitMessage(rendered, {
        maxLength: TELEGRAM_MAX_LENGTH - TRUNCATION_MARK.length,
        maxEntities: TELEGRAM_MAX_ENTITIES,
    });
    return head ? concatMessages(head, TRUNCATION_MARK) : rendered;
};

const isEntityRefusalError = (error: unknown): boolean =>
    error instanceof GrammyError &&
    error.error_code === 400 &&
    !error.description.toLowerCase().includes(MESSAGE_NOT_MODIFIED);

const sendChunkWithFallback = async <T>(
    chunk: RenderedMessage,
    actionLabel: string,
    callWithEntities: (entities: ReturnType<typeof toApiEntities>) => Promise<T>,
    callPlain: () => Promise<T>
): Promise<T> => {
    const apiEntities = toApiEntities(chunk.entities);
    if (apiEntities.length === 0) {
        return callPlain();
    }

    const [error, result] = await to(callWithEntities(apiEntities));
    if (error === null) return result;
    if (!isEntityRefusalError(error)) throw error;

    console.warn(
        `[markdown-message] ${actionLabel} with entities rejected (400), retrying as plain text:`,
        error.message
    );
    return callPlain();
};

const deliveredTextOf = (
    rendered: RenderedMessage,
    chunks: readonly RenderedMessage[]
): string => (chunks.length <= 1 ? rendered.text : chunks.map((chunk) => chunk.text).join('\n\n'));

/**
 * Reply to an inbound Context with Markdown rendered to Telegram entities.
 * Splits long messages across Telegram's budget (reply_parameters on first
 * chunk, reply_markup on last), disables link previews by default, and retries
 * a 400 entity refusal once as plain text.
 */
export const replyMarkdown = async (
    ctx: Context,
    content: MarkdownContent,
    options?: MarkdownReplyOptions
): Promise<DeliveredMarkdown> => {
    const rendered = renderTelegramMarkdown(content);
    const chunks = splitForSend(rendered);
    const {
        reply_parameters: replyParameters,
        reply_markup: replyMarkup,
        link_preview_options: linkPreviewOptions,
        ...rest
    } = options ?? {};
    const effectiveLinkPreview = linkPreviewOptions ?? disabledLinkPreview;

    const messages: Message.TextMessage[] = [];
    for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        if (chunk === undefined) continue;
        const baseOptions: MarkdownReplyOptions = {
            ...rest,
            link_preview_options: effectiveLinkPreview,
            ...(index === 0 && replyParameters !== undefined
                ? { reply_parameters: replyParameters }
                : {}),
            ...(index === chunks.length - 1 && replyMarkup !== undefined
                ? { reply_markup: replyMarkup }
                : {}),
        };
        const sent = await sendChunkWithFallback(
            chunk,
            'reply',
            (entities) => ctx.reply(chunk.text, { ...baseOptions, entities }),
            () => ctx.reply(chunk.text, baseOptions)
        );
        messages.push(sent);
    }

    return { messages, text: deliveredTextOf(rendered, chunks) };
};

/**
 * Send Markdown via a detached `Api` (async runners, proactive notices, etc.).
 * Splits long messages across Telegram's budget (reply_parameters on first
 * chunk, reply_markup on last), disables link previews by default, and retries
 * a 400 entity refusal once as plain text.
 */
export const sendMarkdownVia = async (
    api: Api,
    chatId: number,
    content: MarkdownContent,
    options?: MarkdownSendOptions
): Promise<DeliveredMarkdown> => {
    const rendered = renderTelegramMarkdown(content);
    const chunks = splitForSend(rendered);
    const {
        reply_parameters: replyParameters,
        reply_markup: replyMarkup,
        link_preview_options: linkPreviewOptions,
        ...rest
    } = options ?? {};
    const effectiveLinkPreview = linkPreviewOptions ?? disabledLinkPreview;

    const messages: Message.TextMessage[] = [];
    for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        if (chunk === undefined) continue;
        const baseOptions: MarkdownSendOptions = {
            ...rest,
            link_preview_options: effectiveLinkPreview,
            ...(index === 0 && replyParameters !== undefined
                ? { reply_parameters: replyParameters }
                : {}),
            ...(index === chunks.length - 1 && replyMarkup !== undefined
                ? { reply_markup: replyMarkup }
                : {}),
        };
        const sent = await sendChunkWithFallback(
            chunk,
            'sendMessage',
            (entities) => api.sendMessage(chatId, chunk.text, { ...baseOptions, entities }),
            () => api.sendMessage(chatId, chunk.text, baseOptions)
        );
        messages.push(sent);
    }

    return { messages, text: deliveredTextOf(rendered, chunks) };
};

/**
 * Edit the current callback/context message with Markdown rendered to entities.
 * Rethrows "message is not modified" directly without retrying; falls back to
 * plain text once on other 400 entity refusals.
 */
export const editMarkdown = async (
    ctx: Context,
    content: MarkdownContent,
    options?: MarkdownEditOptions
): Promise<RenderedMessage> => {
    const fitted = fitForEdit(renderTelegramMarkdown(content));
    const { link_preview_options: linkPreviewOptions, ...rest } = options ?? {};
    const baseOptions: MarkdownEditOptions = {
        ...rest,
        link_preview_options: linkPreviewOptions ?? disabledLinkPreview,
    };

    await sendChunkWithFallback(
        fitted,
        'editMessageText',
        (entities) => ctx.editMessageText(fitted.text, { ...baseOptions, entities }),
        () => ctx.editMessageText(fitted.text, baseOptions)
    );
    return fitted;
};

/**
 * Edit a specific message via `Api` with Markdown rendered to entities.
 * Rethrows "message is not modified" directly without retrying; falls back to
 * plain text once on other 400 entity refusals.
 */
export const editMarkdownVia = async (
    api: Api,
    chatId: number,
    messageId: number,
    content: MarkdownContent,
    options?: MarkdownEditOptions
): Promise<RenderedMessage> => {
    const fitted = fitForEdit(renderTelegramMarkdown(content));
    const { link_preview_options: linkPreviewOptions, ...rest } = options ?? {};
    const baseOptions: MarkdownEditOptions = {
        ...rest,
        link_preview_options: linkPreviewOptions ?? disabledLinkPreview,
    };

    await sendChunkWithFallback(
        fitted,
        'editMessageText',
        (entities) =>
            api.editMessageText(chatId, messageId, fitted.text, { ...baseOptions, entities }),
        () => api.editMessageText(chatId, messageId, fitted.text, baseOptions)
    );
    return fitted;
};
