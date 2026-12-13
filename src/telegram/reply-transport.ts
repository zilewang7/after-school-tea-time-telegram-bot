/**
 * Transport abstraction decoupling AI reply delivery from inbound `grammy.Context`.
 *
 * Interactive replies wrap `ctx` via `replyTransportFromContext`, while
 * proactive scheduled agent turns construct a detached transport from `Api`
 * plus persisted chat metadata, with optional `reply_parameters`
 * (`allow_sending_without_reply: true`) and Forum `message_thread_id`.
 */
import type { Api, Context } from 'grammy';
import type { InlineKeyboardMarkup, Message, ReplyParameters } from 'grammy/types';
import { getBotUserNameNormalized } from '../config/bot-identity.js';
import type { WidgetChatType } from './widget-link-fallback.js';

export interface ReplyTransportChat {
    readonly id: number;
    readonly type: WidgetChatType;
    readonly title?: string;
}

export interface ReplyTransport {
    readonly api: Api;
    readonly chat: ReplyTransportChat;
    /** User who triggered the turn (metrics attribution); null when unknown */
    readonly triggerUserId: number | null;
    /** Telegram message id to attach `reply_parameters` to; null sends standalone */
    readonly replyToMessageId: number | null;
    /**
     * When true, the reply's first message degrades gracefully if
     * `replyToMessageId` was deleted. Later sends always do
     * (`followUpReplyParametersOf`).
     */
    readonly allowSendingWithoutReply?: boolean;
    /** Optional Forum Supergroup topic thread id */
    readonly threadId: number | null;
    /** Bot username without `@`, used by widget Mini App link fallback */
    readonly botUsername: string | undefined;
    /**
     * Optional initial-message sender preserving inbound `ctx.reply(...)`
     * semantics (`business_connection_id`, `direct_messages_topic_id`, etc.).
     */
    readonly sendInitialMessage?: (
        text: string,
        options: {
            readonly reply_parameters?: ReplyParameters;
            readonly reply_markup?: InlineKeyboardMarkup;
        }
    ) => Promise<Message.TextMessage>;
}

export interface ProactiveReplyTransportInput {
    readonly api: Api;
    readonly chat: ReplyTransportChat;
    readonly triggerUserId?: number | null;
    readonly replyToMessageId?: number | null;
    readonly allowSendingWithoutReply?: boolean;
    readonly threadId?: number | null;
    readonly botUsername?: string | undefined;
}

/** Build `reply_parameters` for a transport; returns undefined when standalone (null or <= 0) */
export const replyParametersOf = (
    transport: Pick<ReplyTransport, 'replyToMessageId' | 'allowSendingWithoutReply'>
): ReplyParameters | undefined => {
    const messageId = transport.replyToMessageId;
    if (messageId === null || messageId <= 0) return undefined;
    return {
        message_id: messageId,
        ...(transport.allowSendingWithoutReply === true
            ? { allow_sending_without_reply: true }
            : {}),
    };
};

/**
 * `reply_parameters` for a send after the reply's first message is out
 * (continuations, overflow chunks, attachments, version-switch layouts). A
 * trigger deleted meanwhile must not cut off the rest of a reply already
 * under way, so these always fall back to a standalone message. Only the
 * first message follows the transport's own setting: a question withdrawn
 * before it went out gets no reply at all.
 */
export const followUpReplyParametersOf = (
    transport: Pick<ReplyTransport, 'replyToMessageId'>
): ReplyParameters | undefined =>
    replyParametersOf({ replyToMessageId: transport.replyToMessageId, allowSendingWithoutReply: true });

/** Optional `message_thread_id` spread for Telegram send calls */
export const threadOptionOf = (
    transport: Pick<ReplyTransport, 'threadId'>
): { readonly message_thread_id?: number } =>
    transport.threadId !== null && transport.threadId > 0
        ? { message_thread_id: transport.threadId }
        : {};

/** Display title for non-private chats; undefined for private chats */
export const transportChatTitleOf = (chat: ReplyTransportChat): string | undefined =>
    chat.type === 'private' ? undefined : chat.title;

/** Normalize an inbound grammY Context into a ReplyTransport */
export const replyTransportFromContext = (
    ctx: Context,
    override?: { readonly replyToMessageId?: number | null }
): ReplyTransport | null => {
    const chat = ctx.chat;
    if (!chat) return null;

    const replyToMessageId =
        override?.replyToMessageId !== undefined
            ? override.replyToMessageId
            : (ctx.message?.message_id ?? null);
    const botUsername =
        ctx.me?.username !== undefined && ctx.me.username.length > 0
            ? ctx.me.username
            : getBotUserNameNormalized() || undefined;

    return {
        api: ctx.api,
        chat,
        triggerUserId: ctx.from?.id ?? null,
        replyToMessageId,
        allowSendingWithoutReply: false,
        threadId: ctx.message?.message_thread_id ?? null,
        botUsername,
        sendInitialMessage: (text, options) => ctx.reply(text, options),
    };
};

/** Construct a detached transport for proactive replies (e.g. scheduled agent tasks) */
export const createProactiveReplyTransport = (
    input: ProactiveReplyTransportInput
): ReplyTransport => ({
    api: input.api,
    chat: input.chat,
    triggerUserId: input.triggerUserId ?? null,
    replyToMessageId: input.replyToMessageId ?? null,
    allowSendingWithoutReply: input.allowSendingWithoutReply ?? true,
    threadId: input.threadId ?? null,
    botUsername: input.botUsername ?? (getBotUserNameNormalized() || undefined),
});
