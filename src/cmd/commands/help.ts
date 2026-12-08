import type { Bot } from "grammy";
import { getBotUserNameNormalized } from "../../config/bot-identity.js";
import { shareCommandEnabled } from "../../config/share-command.js";
import { sendBotNotice } from "../../services/bot-notice-service.js";

/** Resolve a readable mention from BOT_USER_NAME, falling back cleanly when unset */
const botMention = (): string => {
    const raw = getBotUserNameNormalized();
    return raw === "" ? "@bot" : `@${raw}`;
};

export const buildHelpText = (): string => {
    const mention = botMention();
    const commands: string[] = [
        "- /chat — 拼接多条连续消息到上下文（/chat r 收最近一波聊天；/chat <消息链接> 拼入另一段对话）",
        "- /add — 像 /chat 一样将消息加入上下文，但不开启新回复（回复进行中则作为插话注入）",
        "- /model — 查看或切换当前聊天的模型与思考等级",
        "- /pic — 生成或编辑图片（直接描述文生图，回复图片图生图）",
        "- /vid — 生成视频（Grok 写分镜并出片，回复图片可作参考）",
        "- /panel — 打开控制面板；回复任意消息发送 /panel 可直达该条会话的可视化会话树",
        "- /web — 在私聊中获取网页版控制面板登录码",
    ];
    if (shareCommandEnabled()) {
        commands.push(
            "- /share — 回复一条消息，生成它所在整个会话的公开分享链接（含 /chat 拼入的同群消息）",
            "- /shareone — 回复 bot 的回复，只生成该条回复的公开分享链接（链接公开，拿到的人都能查看）"
        );
    }

    return [
        "对话上下文机制：",
        "1. bot 的回复都基于当前消息所在的回复树上下文。",
        "2. 群内直接发送而不回复任何消息会开启新会话（上下文只有这条消息）；私聊可直接发消息对话。",
        "3. 消息的回复链会自动加入上下文，可点击首条消息的「查看回复」查看 Telegram 自带消息树（不包含 /chat 或 /add 拼入的内容）。",
        `4. 回复非 bot 消息时带上 ${mention}，可以沿用那条消息所属的上下文继续对话。`,
        "5. 想把多条没有回复关系的连续消息或另一段对话并入上下文，请使用 /chat（会触发回复）或 /add（仅加入上下文，回复进行中则插话）。",
        "6. 想查看某条消息完整的上下文结构，请回复该消息并发送 /panel 直达可视化会话树。",
        "",
        "常规触发方式：",
        `1. 群内直接 ${mention} 向 bot 提问`,
        `2. 回复别人消息时带上 ${mention} 帮他提问`,
        "3. 直接回复 bot 的消息在当前会话上下文中继续聊（私聊直接发消息即可）",
        "",
        "常用指令：",
        ...commands,
    ].join("\n");
};

export const registerHelpCommand = (bot: Bot) => {
    bot.command("help", (ctx) => sendBotNotice(ctx, buildHelpText()));
};
