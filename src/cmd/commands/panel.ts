import type { Bot, InlineKeyboard } from "grammy";
import type { Chat } from "grammy/types";
import { concatMessages, type RenderedMessage } from "telegram-md-entities";
import { match } from "ts-pattern";
import { webLoginEnabled } from "../../config/web-login.js";
import { findConversationRootId } from "../../services/context-history-service.js";
import { upsertChatNow } from "../../db/queries/panel-registry.js";
import { isPanelRunning } from "../../panel/panel-state.js";
import { encodeStartParam } from "../../shared/contracts/start-param.js";
import { webappPublicUrl } from "../../shared/public-url.js";
import { registerConversationKeyboardMessage } from "../../state.js";
import { linkText, plainText } from "../../telegram/formatters/entity-text.js";
import { replyMarkdown } from "../../telegram/markdown-message.js";
import { miniAppConversationKeyboardForChat, miniAppDirectLink, miniAppKeyboardForChat } from "./mini-app-link.js";

const OPEN_PANEL_LABEL = "打开面板";
const OPEN_CONVERSATION_LABEL = "打开这条会话";
const BROWSER_OPEN_LABEL = "在浏览器打开";

type PanelReply =
    | { kind: 'text'; text: string }
    | { kind: 'button'; message: RenderedMessage; keyboard: InlineKeyboard; receiptRootId?: number };

const disabledReply: PanelReply = { kind: 'text', text: "面板未启用" };

const unsupportedReply: PanelReply = { kind: 'text', text: "这里不支持控制面板" };

/**
 * The browser entry of the panel (the /web login), at the same target the Mini
 * App button opens: the chat page for a group, the conversation page when the
 * command replies to one message, the home page in a private chat. Null when
 * the panel has no public origin or the browser login is switched off — a link
 * nobody could sign in to would only lead to a dead login page.
 */
const browserPanelUrlOf = (chat: Chat, rootId: number | null): string | null => {
    const origin = webLoginEnabled() ? webappPublicUrl() : '';
    if (origin === '') return null;
    if (rootId !== null) return `${origin}/c/${chat.id}/conv/${rootId}`;
    return chat.type === 'private' ? origin : `${origin}/c/${chat.id}`;
};

/**
 * The reply message: today's headline, then the browser entry as a labelled
 * text_link entity. A raw URL is deliberately not shown: the link label is
 * what the chat needs, and the Mini App button above stays the in-Telegram entry.
 */
const panelMessageOf = (headline: string, url: string | null): RenderedMessage =>
    url === null
        ? plainText(headline)
        : concatMessages(plainText(`${headline}\n网页版：`), linkText(BROWSER_OPEN_LABEL, url));

/**
 * Private chats open the Mini App in place; groups cannot carry web_app buttons,
 * so they get a Direct Link whose signed start_param `c<chatId>` lands the panel
 * on this chat.
 */
const chatPanelReplyFor = (chat: Chat): PanelReply => {
    if (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup') {
        return unsupportedReply;
    }
    const startParam = chat.type === 'private' ? undefined : encodeStartParam({ kind: 'chat', chatId: chat.id });
    const keyboard = miniAppKeyboardForChat(chat, OPEN_PANEL_LABEL, startParam);
    if (keyboard === null) return disabledReply;
    return {
        kind: 'button',
        message: panelMessageOf(
            chat.type === 'private' ? "控制面板：" : "本聊天的控制面板：",
            browserPanelUrlOf(chat, null)
        ),
        keyboard,
    };
};

/**
 * The deep link to the conversation the replied message belongs to; null when
 * the message is not part of a stored conversation (the chat-level reply then
 * applies).
 */
const conversationPanelReplyFor = async (chat: Chat, repliedMessageId: number): Promise<PanelReply | null> => {
    const rootId = await findConversationRootId(chat.id, repliedMessageId);
    if (rootId === null) return null;
    const startParam = encodeStartParam({ kind: 'conversation', chatId: chat.id, rootId });
    // Only a Direct Link carries the target: without BOT_USER_NAME the chat-level
    // reply below is what the chat gets, exactly as before this feature
    if (miniAppDirectLink(startParam) === null) return null;
    const keyboard = miniAppConversationKeyboardForChat(chat, OPEN_CONVERSATION_LABEL, startParam);
    if (keyboard === null) return null;
    // The panel appends its operations to this message (design §4.7): remember it
    return {
        kind: 'button',
        message: panelMessageOf("这条会话的控制面板：", browserPanelUrlOf(chat, rootId)),
        keyboard,
        receiptRootId: rootId,
    };
};

/** A reply to one message deep-links into its conversation; anything else stays chat-level */
const panelReplyFor = async (chat: Chat, repliedMessageId: number | undefined): Promise<PanelReply> => {
    if (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup') {
        return unsupportedReply;
    }
    if (repliedMessageId !== undefined) {
        const conversationReply = await conversationPanelReplyFor(chat, repliedMessageId);
        if (conversationReply !== null) return conversationReply;
    }
    return chatPanelReplyFor(chat);
};

/** /panel: a button that opens the control panel; not subject to pausing */
export const registerPanelCommand = (bot: Bot) => {
    bot.command("panel", async (ctx) => {
        // Unset WEBAPP_PORT (or a failed listen): there is nothing to open
        if (!isPanelRunning()) {
            await ctx.reply(disabledReply.text);
            return;
        }
        // Right away (no debounce): a chat new to the registry can be opened at once
        await upsertChatNow(ctx.chat).catch((error: unknown) => {
            console.error(`[panel] /panel could not register chat ${ctx.chat.id}:`, error);
        });
        const reply = await panelReplyFor(ctx.chat, ctx.message?.reply_to_message?.message_id);
        await match(reply)
            .with({ kind: 'text' }, (textReply) => ctx.reply(textReply.text))
            .with({ kind: 'button' }, async (buttonReply) => {
                // Entities carry the browser link; receipt edits compose on baseMessage
                const delivered = await replyMarkdown(ctx, buttonReply.message, {
                    reply_markup: buttonReply.keyboard,
                });
                const sent = delivered.messages[0];
                // The panel appends what it did to this message: the chat keeps a
                // readable receipt of the operations (design 2026-1119-2016 §4.7)
                if (buttonReply.receiptRootId !== undefined && sent !== undefined) {
                    registerConversationKeyboardMessage({
                        chatId: ctx.chat.id,
                        rootId: buttonReply.receiptRootId,
                        messageId: sent.message_id,
                        baseMessage: buttonReply.message,
                        replyMarkup: buttonReply.keyboard,
                    });
                }
            })
            .exhaustive();
    });
};
