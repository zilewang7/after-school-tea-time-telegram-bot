/**
 * The bot's own notices: text replies sent by command handlers (/model, /help,
 * /chat help, /pic errors, ...). They have no BotResponse, and Telegram never
 * delivers the bot's own messages back to it, so without a record written here
 * they stay invisible to every context (/chat, reply trees, /context, panel).
 *
 * The record is a normal `telegram_messages` row with `fromBotSelf=1`, written
 * by the same writer AI replies use. Recording is best-effort: the user-visible
 * message has already been sent, so a failed write is logged and dropped, never
 * thrown.
 */
import type { Api, Context } from 'grammy';
import type { Message } from 'grammy/types';
import { splitMessage } from 'telegram-md-entities';
import { getBotResponse, getMessage, writeBotMessageRow } from '../db/index.js';
import { to } from '../shared/result.js';
import {
    editMarkdownVia,
    replyMarkdown,
    sendMarkdownVia,
    type MarkdownContent,
    type MarkdownEditOptions,
    type MarkdownReplyOptions,
    type MarkdownSendOptions,
} from '../telegram/markdown-message.js';
import { TELEGRAM_MAX_LENGTH } from '../telegram/formatters/message-budget.js';

/** Options `ctx.reply` accepts; chat_id/text are supplied by the helper */
type CtxReplyOptions = NonNullable<Parameters<Context['reply']>[1]>;
/** Options `api.sendMessage` accepts; chat_id/text are supplied by the helper */
type ApiSendOptions = NonNullable<Parameters<Api['sendMessage']>[2]>;

/** Telegram dates are whole seconds; an offline stub may report 0, then use now */
const dateOfSent = (unixSeconds: number): Date =>
    unixSeconds > 0 ? new Date(unixSeconds * 1000) : new Date();

/** Write the notice as the bot's own row. Never throws. */
const recordNotice = async (
    chatId: number,
    messageId: number,
    replyToId: number | null,
    text: string,
    sentAt: Date
): Promise<void> => {
    const [error] = await to(
        writeBotMessageRow({
            chatId,
            messageId,
            replyToId,
            date: sentAt,
            text,
            modelParts: null,
            file: null,
            fileMime: null,
        })
    );
    if (error) {
        console.error(
            `[bot-notice] failed to record notice ${messageId} in chat ${chatId}:`,
            error.message
        );
    }
};

/**
 * Send a notice through `ctx.reply` (keeps topic/thread behavior) and record it
 * as answering `ctx.message`. Returns whether the message went out.
 */
const splitPlainNotice = (text: string): readonly string[] => {
    if (text.length <= TELEGRAM_MAX_LENGTH) return [text];
    const chunks = splitMessage({ text, entities: [] }, { maxLength: TELEGRAM_MAX_LENGTH });
    return chunks.length > 0 ? chunks.map((chunk) => chunk.text) : [text];
};

const sendPlainChunks = async (
    chunks: readonly string[],
    sendOne: (chunk: string, meta: { readonly isFirst: boolean; readonly isLast: boolean }) => Promise<Message.TextMessage>
): Promise<Message.TextMessage | null> => {
    let firstSent: Message.TextMessage | null = null;
    for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        if (chunk === undefined) continue;
        const [sendError, sent] = await to(
            sendOne(chunk, { isFirst: index === 0, isLast: index === chunks.length - 1 })
        );
        if (sendError) {
            console.error('[bot-notice] send failed:', sendError.message);
            return firstSent;
        }
        if (firstSent === null) firstSent = sent;
    }
    return firstSent;
};

export const sendBotNotice = async (
    ctx: Context,
    text: string,
    options?: CtxReplyOptions
): Promise<boolean> => {
    if (!ctx.chat) return false;

    const chunks = splitPlainNotice(text);
    const { reply_parameters: replyParameters, reply_markup: replyMarkup, ...rest } = options ?? {};
    const sent = await sendPlainChunks(chunks, (chunk, { isFirst, isLast }) =>
        chunks.length <= 1
            ? ctx.reply(chunk, options)
            : ctx.reply(chunk, {
                  ...rest,
                  ...(isFirst && replyParameters !== undefined ? { reply_parameters: replyParameters } : {}),
                  ...(isLast && replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
              })
    );
    if (sent === null) return false;

    await recordNotice(
        ctx.chat.id,
        sent.message_id,
        ctx.message?.message_id ?? null,
        text,
        dateOfSent(sent.date)
    );
    return true;
};

/**
 * Send a notice when the caller holds only an `Api` (generation runners and
 * /vid, which answer from a detached task). `replyToMessageId` is what the
 * record says the notice answers.
 */
export const sendBotNoticeVia = async (
    api: Api,
    chatId: number,
    replyToMessageId: number,
    text: string,
    options?: ApiSendOptions
): Promise<boolean> => {
    const chunks = splitPlainNotice(text);
    const { reply_parameters: replyParameters, reply_markup: replyMarkup, ...rest } = options ?? {};
    const sent = await sendPlainChunks(chunks, (chunk, { isFirst, isLast }) =>
        chunks.length <= 1
            ? api.sendMessage(chatId, chunk, options)
            : api.sendMessage(chatId, chunk, {
                  ...rest,
                  ...(isFirst && replyParameters !== undefined ? { reply_parameters: replyParameters } : {}),
                  ...(isLast && replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
              })
    );
    if (sent === null) return false;

    await recordNotice(chatId, sent.message_id, replyToMessageId, text, dateOfSent(sent.date));
    return true;
};

/**
 * `updateBotNotice` for a caller that holds only an `Api` (the generation
 * runners and `/vid`, which answer from a detached task). The edit itself has
 * already happened; this is the database half, so `api` is here only to keep
 * the shape parallel to `sendBotNoticeVia`.
 *
 * Upserts: a message that was never recorded becomes a row. Never overwrites a
 * user's message or an AI reply — an AI reply's row is owned by the finalize
 * path.
 */
export const updateBotNoticeVia = async (
    _api: Api,
    chatId: number,
    messageId: number,
    text: string,
    replyToMessageId?: number
): Promise<void> => {
    const [readError, existing] = await to(getMessage(chatId, messageId));
    if (readError) {
        console.error('[bot-notice] failed to read notice before update:', readError.message);
        return;
    }
    if (existing && !existing.fromBotSelf) return;

    const [replyError, response] = await to(getBotResponse(chatId, messageId));
    if (replyError) {
        console.error('[bot-notice] failed to check for a reply before update:', replyError.message);
        return;
    }
    if (response) return;

    await recordNotice(
        chatId,
        messageId,
        existing?.replyToId ?? replyToMessageId ?? null,
        text,
        existing?.date ?? new Date()
    );
};

/**
 * A message the bot edits in place into a notice: the /model menu's buttons
 * (keep the stored text in step, or a context would quote a stale model state)
 * and the generation commands' "Processing..." placeholder turned into an
 * error (it was never recorded while it was transient).
 *
 * Upserts: a menu message sent before this feature existed has no row yet. An
 * AI reply is never touched — its row is owned by the finalize path.
 * `replyToMessageId` is the fallback for a row that does not exist yet.
 */
export const updateBotNotice = async (
    ctx: Context,
    messageId: number,
    text: string,
    replyToMessageId?: number
): Promise<void> => {
    if (!ctx.chat) return;
    await updateBotNoticeVia(ctx.api, ctx.chat.id, messageId, text, replyToMessageId);
};

/** Options for editing a Markdown notice in place and updating its DB row */
export type MarkdownEditNoticeOptions = MarkdownEditOptions & {
    readonly replyToMessageId?: number;
};

/**
 * Send a Markdown notice (or pre-built RenderedMessage) through `ctx.reply`
 * with Telegram entities and record its clean plain text as the bot's own row.
 * Never throws; returns whether the message went out.
 */
/**
 * Send a Markdown notice (or pre-built RenderedMessage) through `ctx.reply`
 * with Telegram entities, record its clean plain text as the bot's own row,
 * and return the sent message id (or null if sending failed). Never throws.
 */
export const sendMarkdownNoticeMessageId = async (
    ctx: Context,
    content: MarkdownContent,
    options?: MarkdownReplyOptions
): Promise<number | null> => {
    if (!ctx.chat) return null;

    const [sendError, delivered] = await to(replyMarkdown(ctx, content, options));
    if (sendError) {
        console.error('[bot-notice] send failed:', sendError.message);
        return null;
    }

    const first = delivered.messages[0];
    if (first !== undefined) {
        await recordNotice(
            ctx.chat.id,
            first.message_id,
            ctx.message?.message_id ?? null,
            delivered.text,
            dateOfSent(first.date)
        );
        return first.message_id;
    }
    return null;
};

export const sendMarkdownNotice = async (
    ctx: Context,
    content: MarkdownContent,
    options?: MarkdownReplyOptions
): Promise<boolean> => (await sendMarkdownNoticeMessageId(ctx, content, options)) !== null;

/**
 * Send a Markdown notice from an Api-only caller and record its clean plain
 * text as answering `replyToMessageId`. Never throws; returns whether it sent.
 */
export const sendMarkdownNoticeVia = async (
    api: Api,
    chatId: number,
    replyToMessageId: number,
    content: MarkdownContent,
    options?: MarkdownSendOptions
): Promise<boolean> => {
    const [sendError, delivered] = await to(sendMarkdownVia(api, chatId, content, options));
    if (sendError) {
        console.error('[bot-notice] send failed:', sendError.message);
        return false;
    }

    const first = delivered.messages[0];
    if (first !== undefined) {
        await recordNotice(
            chatId,
            first.message_id,
            replyToMessageId,
            delivered.text,
            dateOfSent(first.date)
        );
    }
    return true;
};

/**
 * Edit an existing notice via `Api` with Markdown entities and sync its clean
 * plain text into `telegram_messages`. Never throws; returns whether the edit
 * succeeded.
 */
export const editMarkdownNoticeVia = async (
    api: Api,
    chatId: number,
    messageId: number,
    content: MarkdownContent,
    options?: MarkdownEditNoticeOptions
): Promise<boolean> => {
    const { replyToMessageId, ...editOptions } = options ?? {};
    const [editError, rendered] = await to(
        editMarkdownVia(api, chatId, messageId, content, editOptions)
    );
    if (editError) {
        console.warn('[bot-notice] edit failed:', editError.message);
        return false;
    }

    await updateBotNoticeVia(api, chatId, messageId, rendered.text, replyToMessageId);
    return true;
};

/**
 * Edit an existing notice in `ctx.chat` with Markdown entities and sync its
 * clean plain text into `telegram_messages`. Never throws; returns whether the
 * edit succeeded.
 */
export const editMarkdownNotice = async (
    ctx: Context,
    messageId: number,
    content: MarkdownContent,
    options?: MarkdownEditNoticeOptions
): Promise<boolean> => {
    if (!ctx.chat) return false;
    return editMarkdownNoticeVia(ctx.api, ctx.chat.id, messageId, content, options);
};
