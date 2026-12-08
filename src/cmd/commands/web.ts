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

const loginMessage = (code: string): RenderedMessage => {
    const publicUrl = webLoginPublicUrl();
    const miniAppUrl = webLoginMiniAppLink();
    const parts: Array<RenderedMessage | string> = [
        boldText('网页版登录码：'),
        codeText(formatWebLoginCode(code)),
        plainText(`（${CODE_TTL_MINUTES} 分钟内有效，一次性）\n\n浏览器打开 `),
        plainText(publicUrl === '' ? '控制面板' : publicUrl),
        plainText(' 输入它即可登录。'),
    ];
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
