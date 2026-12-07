import type { Bot } from "grammy";
import type { BotCommand } from "grammy/types";
import { isTestInstance, getAllowedChatIds } from "../config/instance.js";
import { shareCommandEnabled } from "../config/share-command.js";
import { getToolConfig } from "../config/tool-config.js";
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
} from "./commands/index.js";

const COMMANDS: BotCommand[] = [
    { command: "start", description: "开始使用与核心功能速览" },
    { command: "help", description: "对话机制与常用指令说明" },
    { command: "chat", description: "拼接连续消息或跨会话链接到上下文" },
    { command: "model", description: "查看或切换当前聊天的模型与思考等级" },
    { command: "pic", description: "生成或编辑图片（文生图 / 回复图生图）" },
    { command: "vid", description: "生成视频（Grok 分镜 + 出片）" },
    { command: "panel", description: "打开控制面板（看会话树、改模板与工具）" },
    { command: "web", description: "获取网页版面板登录码（私聊）" },
];

/** Offered only while the share command is enabled */
const SHARE_COMMANDS: BotCommand[] = [
    { command: "share", description: "分享会话：回复一条消息，生成公开分享链接" },
    { command: "shareone", description: "分享单条回复：回复 bot 的消息，生成公开分享链接" },
];

/** Offered only while SCHEDULER_ENABLE=1 */
const SCHEDULE_COMMANDS: BotCommand[] = [
    { command: "tasks", description: "查看或取消本聊天的待执行定时任务" },
];

/** The command menu; the test instance registers this same list per chat */
const commandMenuOf = (): BotCommand[] => [
    ...COMMANDS,
    ...(shareCommandEnabled() ? SHARE_COMMANDS : []),
    ...(getToolConfig().schedulerEnabled ? SCHEDULE_COMMANDS : []),
];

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
    // Always registered so `/tasks` answers a clear disabled hint when SCHEDULER_ENABLE=0
    registerScheduleCommand(bot);
};
