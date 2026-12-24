import type { Bot } from "grammy";
import type { BotCommand } from "grammy/types";
import { isTestInstance, getAllowedChatIds } from "../config/instance.js";
import { shareCommandEnabled } from "../config/share-command.js";
import { webappPublicUrl } from "../shared/public-url.js";
import {
    registerStartCommand,
    registerHelpCommand,
    registerReactCommand,
    registerModelCommand,
    registerContextCommand,
    registerPanelCommand,
    registerWidgetCommands,
    registerWebCommand,
    registerShareCommand,
    registerPricingCommand,
    registerScheduleCommand,
    registerHubTokenCommand,
} from "./commands/index.js";

const COMMANDS: BotCommand[] = [
    { command: "start", description: "开始使用与核心功能速览" },
    { command: "help", description: "对话机制与常用指令说明" },
    { command: "chat", description: "拼接连续消息或跨会话链接到上下文" },
    { command: "add", description: "把消息加入上下文（不触发新回复；回复中则插话）" },
    { command: "model", description: "查看或切换当前聊天的模型与思考等级" },
    { command: "pic", description: "生成或编辑图片（文生图 / 回复图生图）" },
    { command: "vid", description: "生成视频（Grok 分镜 + 出片）" },
    { command: "panel", description: "打开控制面板（看会话树、改模板与工具）" },
    { command: "web", description: "获取网页版面板登录码（私聊）" },
    { command: "tasks", description: "查看或取消本聊天的待执行定时任务" },
];

/** Offered only while the share command is enabled */
const SHARE_COMMANDS: BotCommand[] = [
    { command: "share", description: "分享会话：回复一条消息，生成公开分享链接" },
    { command: "shareone", description: "分享单条回复：回复 bot 的消息，生成公开分享链接" },
];

const PRIVATE_MENU_BUTTON_TEXT = "控制面板";

/** The command menu; the test instance registers this same list per chat */
const commandMenuOf = (): BotCommand[] => [
    ...COMMANDS,
    ...(shareCommandEnabled() ? SHARE_COMMANDS : []),
];

/**
 * Attach a persistent Mini App entry to private-chat menu buttons when
 * WEBAPP_PUBLIC_URL is configured. Test instances only register per allowlisted
 * private chat (chat_id > 0), never setting the global default.
 */
const registerPrivateMenuButton = async (bot: Bot): Promise<void> => {
    const publicUrl = webappPublicUrl();
    if (publicUrl === "") return;

    const menuButton = {
        type: "web_app" as const,
        text: PRIVATE_MENU_BUTTON_TEXT,
        web_app: { url: publicUrl },
    };

    if (isTestInstance()) {
        const privateChatIds = getAllowedChatIds().filter((chatId) => chatId > 0);
        for (const chatId of privateChatIds) {
            try {
                await bot.api.setChatMenuButton({ chat_id: chatId, menu_button: menuButton });
            } catch (error) {
                console.warn(`[cmd] setChatMenuButton failed for chat=${chatId}:`, error);
            }
        }
        return;
    }

    try {
        await bot.api.setChatMenuButton({ menu_button: menuButton });
    } catch (error) {
        console.warn("[cmd] setChatMenuButton failed:", error);
    }
};

export const cmdLoad = async (bot: Bot) => {
    const commands = commandMenuOf();
    if (isTestInstance()) {
        // Register only inside the allowed test chats: members of shared
        // groups never see the test bot's commands when they type "/"
        for (const chatId of getAllowedChatIds()) {
            bot.api.setMyCommands(commands, {
                scope: { type: 'chat', chat_id: chatId },
            });
        }
    } else {
        bot.api.setMyCommands(commands);
    }

    registerStartCommand(bot);
    registerHelpCommand(bot);
    registerReactCommand(bot);
    registerModelCommand(bot);
    registerContextCommand(bot);
    registerPanelCommand(bot);
    registerWebCommand(bot);
    // Always registered so a disabled command answers OFF_TEXT instead of
    // falling through to the AI reply path; only the menu entry is gated.
    registerShareCommand(bot);
    // Owner-only, hidden from the command menu: widget readiness and probe
    registerWidgetCommands(bot);
    // Owner-only, hidden from the command menu: refresh prices and capabilities on demand
    registerPricingCommand(bot);
    registerHubTokenCommand(bot);
    registerScheduleCommand(bot);

    // Run after synchronous handler registration so startup ordering with replyLoad never races
    await registerPrivateMenuButton(bot);
};
