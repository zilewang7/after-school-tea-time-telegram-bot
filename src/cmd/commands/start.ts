import type { Bot } from "grammy";
import { getBotUserNameNormalized } from "../../config/bot-identity.js";
import { sendBotNotice } from "../../services/bot-notice-service.js";

/** Resolve a readable mention from BOT_USER_NAME, falling back cleanly when unset */
const botMention = (): string => {
    const raw = getBotUserNameNormalized();
    return raw === "" ? "@bot" : `@${raw}`;
};

export const buildStartText = (): string => {
    const mention = botMention();
    return [
        "你好！我是群聊 AI 助手，按消息回复链理解对话上下文。",
        "",
        "触发方式：",
        `- 群聊：${mention} 提问、回复我的消息继续聊，或回复别人消息并带上 ${mention}`,
        "- 私聊：直接发送消息即可",
        "",
        "常用指令：",
        "- /pic — 生成或编辑图片（直接描述文生图，回复图片图生图）",
        "- /vid — 生成视频（说想法写分镜并出片，回复图片可作参考）",
        "- /model — 查看或切换本聊天的模型与思考等级",
        "- /chat — 拼接多条连续消息或跨会话链接到上下文",
        "- /add — 把消息加入上下文但不开启新回复（回复进行中则插话）",
        "- /panel — 打开控制面板（查看会话树、管理模板与工具）",
        "",
        "发送 /help 查看对话上下文机制与完整指令说明。",
    ].join("\n");
};

export const registerStartCommand = (bot: Bot) => {
    bot.command("start", (ctx) => sendBotNotice(ctx, buildStartText()));
};
