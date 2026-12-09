/**
 * /web: hand the caller a one-time code for the browser login (design §4.1).
 *
 * Private chats only — a code posted into a group is a code anyone can spend.
 * The message itself is never written to the message table (unlike
 * sendBotNotice): it contains a live credential, and /chat context must not
 * replay it into the model.
 */
import type { Bot, CommandContext, Context } from 'grammy';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { webLoginBotChatLink, webLoginEnabled, webLoginMiniAppLink, webLoginPublicUrl } from '../../config/web-login.js';
import { isPanelRunning } from '../../panel/panel-state.js';
import { getWebAuthRuntime } from '../../panel/auth/web-auth-runtime.js';
import { formatWebLoginCode } from '../../panel/auth/web-login-code.js';
import { boldText, codeText, plainText } from '../../telegram/formatters/entity-text.js';
import { disabledLinkPreview } from '../../telegram/link-preview.js';
import { replyMarkdown } from '../../telegram/markdown-message.js';

const CODE_TTL_MINUTES = 5;

/**
 * `<public>/login?code=<CODE>`: the login page reads the code, strips it from
 * the address bar and signs in. Null when WEBAPP_PUBLIC_URL is not configured.
 */
export const webLoginUrlOf = (publicUrl: string, code: string): string | null =>
    publicUrl === '' ? null : `${publicUrl}/login?code=${encodeURIComponent(code)}`;

const loginMessage = (code: string): RenderedMessage => {
    const publicUrl = webLoginPublicUrl();
    const miniAppUrl = webLoginMiniAppLink();
    const loginUrl = webLoginUrlOf(publicUrl, code);
    const parts: Array<RenderedMessage | string> = [
        boldText('网页版登录码：'),
        codeText(formatWebLoginCode(code)),
        plainText(`（${CODE_TTL_MINUTES} 分钟内有效，一次性）\n\n`),
    ];
    if (loginUrl === null) {
        parts.push(plainText('浏览器打开控制面板，输入它即可登录。'));
    } else {
        // Monospace so a tap copies the whole URL; pasting it into a browser signs in
        parts.push(
            plainText('点按复制下面的登录链接，粘贴到浏览器打开即可直接登录：\n'),
            codeText(loginUrl),
            plainText(`\n\n也可以浏览器打开 ${publicUrl} 手动输入登录码。`)
        );
    }
    if (miniAppUrl !== null) {
        parts.push(plainText(`\n\n也可以直接在 Telegram 里打开面板：${miniAppUrl}`));
    }
    return concatMessages(...parts);
};

const groupText = (): string => {
    const botChatLink = webLoginBotChatLink();
    return botChatLink === null
        ? '登录码只能在和我的私聊里获取。'
        : `登录码只能在私聊里获取：${botChatLink}`;
};

/** Issue a one-time browser login code in private chats; shared by `/web` and `/start web`. */
export const handleWebLoginCommand = async (context: CommandContext<Context>): Promise<void> => {
    if (!webLoginEnabled() || !isPanelRunning()) {
        await context.reply('网页版登录未启用');
        return;
    }
    if (context.chat.type !== 'private') {
        await context.reply(groupText(), { link_preview_options: disabledLinkPreview });
        return;
    }
    const userId = context.from?.id;
    if (userId === undefined) {
        await context.reply('无法识别你的账号，请稍后再试');
        return;
    }
    const issued = getWebAuthRuntime().codes.issue(userId);
    if (!issued.ok) {
        await context.reply(`获取太频繁了，${issued.retryAfterSeconds} 秒后再试`);
        return;
    }
    console.log(`[web-login] code issued user=${userId}`);
    await replyMarkdown(context, loginMessage(issued.code));
};

export const registerWebCommand = (bot: Bot) => {
    bot.command('web', handleWebLoginCommand);
};
