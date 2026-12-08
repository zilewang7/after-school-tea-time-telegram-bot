import type { Bot } from "grammy";
import { recordBotReaction } from "../../db/queries/reaction-queries.js";
import { to } from "../../shared/result.js";
import { matchFirstEmoji } from "../../util.js";

export const registerReactCommand = (bot: Bot) => {
    bot.command("react", async (ctx) => {
        const firstEmoji = matchFirstEmoji(ctx.message?.text);
        const replyId = ctx.message?.reply_to_message?.message_id;
        const chatId = ctx.message?.chat.id;

        if (!firstEmoji) {
            await ctx.reply("请提供要回应的表情符号");
            return;
        }

        if (!replyId || !chatId) {
            await ctx.reply("请回复一条消息后再使用此命令");
            return;
        }

        const [reactionError] = await to(
            ctx.api.setMessageReaction(chatId, replyId, [
                {
                    type: "emoji",
                    emoji: firstEmoji,
                },
            ])
        );
        if (reactionError !== null) {
            console.warn('[react] failed to set the reaction:', reactionError.message);
            await to(ctx.reply("回应失败，该表情可能不支持或缺少权限"));
            return;
        }
        // Recorded locally: the Bot API never reports the bot's own reaction as
        // an update, and the next runtime block should show what it did.
        await recordBotReaction(chatId, replyId, firstEmoji);
    });
};
