import type { Bot } from "grammy";
import { concatMessages, type RenderedMessage } from "telegram-md-entities";
import { getBotUserNameNormalized } from "../../config/bot-identity.js";
import { shareCommandEnabled } from "../../config/share-command.js";
import { sendMarkdownNotice } from "../../services/bot-notice-service.js";
import { boldText, plainText } from "../../telegram/formatters/entity-text.js";
import { renderExpandableBlock, renderTelegramMarkdown } from "../../telegram/markdown-message.js";

/** Resolve a readable mention from BOT_USER_NAME, falling back cleanly when unset */
const botMention = (): string => {
    const raw = getBotUserNameNormalized();
    return raw === "" ? "@bot" : `@${raw}`;
};

export const buildHelpMessage = (): RenderedMessage => {
    const mention = plainText(botMention());
    const commands: string[] = [
        "- /chat — 拼接多条消息或跨会话链接到上下文并触发回复（单独发 /chat 看用法）",
        "- /add — 同 /chat 将消息加入上下文，不开启新回复；回复中则插话（单独发 /add 看用法）",
        "- /model — 查看或切换当前聊天的模型与思考等级",
        "- /pic — 生成或编辑图片（文生图 / 回复图片图生图；单独发 /pic 看参数）",
        "- /vid — 生成视频（Grok 写分镜并出片，回复图片可作参考；单独发 /vid 看参数）",
        "- /panel — 打开控制面板；回复任意消息发送 /panel 直达该会话的可视化会话树",
        "- /web — 在私聊中获取网页版控制面板登录码",
        "- /tasks — 查看或取消本聊天的待执行定时任务",
    ];
    if (shareCommandEnabled()) {
        commands.push(
            "- /share — 回复一条消息，生成所在整个会话的公开分享链接（含 /chat、/add 拼入的同群消息）",
            "- /shareone — 回复 bot 的回复，只生成该条回复的公开分享链接（链接公开，拿到的人都能查看）"
        );
    }

    // Keep detailed reply-tree rules in an expandable quote so /help stays compact in groups
    const contextDetails = renderExpandableBlock(
        concatMessages(
            plainText("1. bot 的回复都基于当前消息所在的回复树上下文。\n"),
            plainText("2. 群内直接发送而不回复任何消息会开启新会话（上下文只有这条消息）；私聊可直接发消息对话。\n"),
            plainText(
                "3. 消息的回复链会自动加入上下文，可点击首条消息的「查看回复」查看 Telegram 自带消息树（不包含 /chat 或 /add 拼入的内容）。\n"
            ),
            plainText("4. 回复非 bot 消息时带上 "),
            mention,
            plainText("，可以沿用那条消息所属的上下文继续对话。\n"),
            plainText(
                "5. 想把多条没有回复关系的连续消息或另一段对话并入上下文，请使用 /chat（会触发回复）或 /add（仅加入上下文，回复进行中则插话）。\n"
            ),
            plainText("6. 想查看某条消息完整的上下文结构，请回复该消息并发送 /panel 直达可视化会话树。")
        ),
        "对话上下文机制（点击展开）"
    );

    return concatMessages(
        boldText("常规触发方式"),
        plainText("\n1. 群内直接 "),
        mention,
        plainText(" 向 bot 提问，或回复别人消息时带上 "),
        mention,
        plainText(" 帮他提问\n"),
        plainText("2. 直接回复 bot 的消息在当前会话上下文中继续聊（私聊直接发消息即可）\n\n"),
        renderTelegramMarkdown(["**常用指令**", ...commands].join("\n")),
        plainText("\n\n"),
        contextDetails
    );
};

export const buildHelpText = (): string => buildHelpMessage().text;

export const registerHelpCommand = (bot: Bot) => {
    bot.command("help", (ctx) => sendMarkdownNotice(ctx, buildHelpMessage()));
};
