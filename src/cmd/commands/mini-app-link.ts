/**
 * The Mini App entry point of a chat, used by `/panel`.
 *
 * Private chats open the app in place (a web_app button needs WEBAPP_PUBLIC_URL);
 * groups can only carry a URL button, so they get a Direct Link (which needs
 * BOT_USER_NAME). A caller with no usable target gets null and falls back to
 * plain text.
 */
import { InlineKeyboard } from 'grammy';
import type { Chat } from 'grammy/types';
import { match } from 'ts-pattern';
import { getWebappPublicUrlRaw } from '../../config/runtime.js';
import { isPanelRunning } from '../../panel/panel-state.js';
import { encodeStartParam, type ChatSubPage } from '../../shared/contracts/start-param.js';
import { miniAppDirectLink } from '../../shared/public-url.js';

export { miniAppDirectLink };

/** The public Mini App URL, used for private-chat web_app buttons */
const miniAppPublicUrl = (): string | null => getWebappPublicUrlRaw()?.trim() || null;

/**
 * A keyboard that opens the Mini App from this chat; null when the chat kind
 * cannot carry one or the required env is missing.
 */
export const miniAppKeyboardForChat = (
    chat: Chat,
    label: string,
    startParam?: string
): InlineKeyboard | null =>
    match(chat.type)
        .returnType<InlineKeyboard | null>()
        .with('private', () => {
            const url = miniAppPublicUrl();
            return url === null ? null : new InlineKeyboard().webApp(label, url);
        })
        .with('group', 'supergroup', () => {
            const link = miniAppDirectLink(startParam);
            return link === null ? null : new InlineKeyboard().url(label, link);
        })
        .otherwise(() => null);

/**
 * A keyboard that deep-links to one conversation. Both private and group chats
 * get a URL button: only a Direct Link carries the signed start_param, while a
 * web_app button's URL is fixed. Without BOT_USER_NAME the chat-level keyboard
 * is returned instead.
 */
export const miniAppConversationKeyboardForChat = (
    chat: Chat,
    label: string,
    startParam: string
): InlineKeyboard | null =>
    match(chat.type)
        .returnType<InlineKeyboard | null>()
        .with('private', 'group', 'supergroup', () => {
            const link = miniAppDirectLink(startParam);
            return link === null ? miniAppKeyboardForChat(chat, label) : new InlineKeyboard().url(label, link);
        })
        .otherwise(() => null);

/**
 * Direct Link URL to a chat sub-page (`ct<chatId>`, `cs<chatId>`, `cl<chatId>`)
 * when the panel is running and BOT_USER_NAME is configured; null otherwise.
 */
export const chatSubPageDirectLink = (chatId: number, page: ChatSubPage): string | null => {
    if (!isPanelRunning()) return null;
    return miniAppDirectLink(encodeStartParam({ kind: 'chatSub', chatId, page }));
};
