import type { Bot } from "grammy";
import { concatMessages, type RenderedMessage } from "telegram-md-entities";
import { getBotUserNameNormalized } from "../../config/bot-identity.js";
import { sendMarkdownNotice } from "../../services/bot-notice-service.js";
import { boldText, plainText } from "../../telegram/formatters/entity-text.js";
import { renderTelegramMarkdown } from "../../telegram/markdown-message.js";
import { handleWebLoginCommand } from "./web.js";

/** Resolve a readable mention from BOT_USER_NAME, falling back cleanly when unset */
const botMention = (): string => {
    const raw = getBotUserNameNormalized();
    return raw === "" ? "@bot" : `@${raw}`;
};

export const buildStartMessage = (): RenderedMessage => {
    const mention = plainText(botMention());
    return concatMessages(
        boldText("你好！我是群聊 AI 助手"),
        plainText("，按消息回复链理解对话上下文。\n\n"),
        boldText("触发方式"),
        plainText("\n• 群聊："),
        mention,
        plainText(" 提问、回复我的消息继续聊，或回复别人消息时带上 "),
        mention,
        plainText("\n• 私聊：直接发送消息即可\n\n"),
        renderTelegramMarkdown(
            [
                "**常用指令**",
                "- /pic — 生成或编辑图片（文生图 / 回复图片图生图）",
                "- /vid — 生成视频（说想法写分镜并出片，回复图片可作参考）",
                "- /model — 查看或切换本聊天的模型与思考等级",
                "- /chat · /add — 拼接多条消息或跨会话链接到上下文",
                "- /panel — 打开控制面板（查看会话树、管理模板与工具）",
                "- /tasks — 查看或取消本聊天的定时任务",
                "",
                "发送 /help 查看对话上下文机制与完整指令说明。",
            ].join("\n")
        )
    );
};

export const buildStartText = (): string => buildStartMessage().text;

export const registerStartCommand = (bot: Bot) => {
    bot.command("start", async (ctx) => {
        const payload = (typeof ctx.match === "string" ? ctx.match : "").trim();
        if (payload === "web") {
            await handleWebLoginCommand(ctx);
            return;
        }
        await sendMarkdownNotice(ctx, buildStartMessage());
    });
};
