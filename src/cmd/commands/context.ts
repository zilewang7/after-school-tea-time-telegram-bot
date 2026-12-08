import type { Bot } from "grammy";
import { concatMessages, type RenderedMessage } from "telegram-md-entities";
import { getRepliesHistory } from "../../reply/index.js";
import { messageSummaryTextOf } from "../../shared/message-kind-category.js";
import { boldText, codeText, linkText, plainText } from "../../telegram/formatters/entity-text.js";
import { renderExpandableBlock, replyMarkdown } from "../../telegram/markdown-message.js";

export const registerContextCommand = (bot: Bot) => {
    bot.command("context", async (ctx) => {
        try {
            if (!ctx.message || !ctx.chat) {
                return;
            }

            if (!ctx.message.reply_to_message) {
                await ctx.reply("请回复要查看的消息");
                return;
            }

            const originalMessages = await getRepliesHistory(
                ctx.chat.id,
                ctx.message.reply_to_message.message_id,
                { excludeSelf: false }
            );

            const firstMsg = originalMessages[0];
            if (firstMsg) {
                const isSupergroup = ctx.chat.type === "supergroup";
                const headerParts: Array<RenderedMessage | string> = [boldText("当前会话上下文：")];
                if (isSupergroup) {
                    const firstChatPart = String(firstMsg.chatId).slice(4);
                    headerParts.push(
                        plainText(" "),
                        linkText("初始消息", `https://t.me/c/${firstChatPart}/${firstMsg.messageId}`)
                    );
                }

                const bodyParts: Array<RenderedMessage | string> = [];
                originalMessages.forEach((msg, index) => {
                    // A /chat summon, a media-only message and a non-text
                    // Telegram type carry no words of their own; show what they
                    // are instead of a blank line. The stored detail stays out of
                    // this public-ish summary: a neutral category is enough.
                    let shortMsg = messageSummaryTextOf({
                        text: msg.text,
                        chatCommand: msg.chatCommand,
                        mediaHint: msg.mediaHint,
                        messageKind: msg.messageKind,
                    });
                    if (shortMsg.length > 12) {
                        shortMsg = Array.from(shortMsg).slice(0, 10).join("") + "...";
                    }

                    if (index > 0) {
                        bodyParts.push(plainText("\n"));
                    }
                    // Entity-built code spans keep backticks and backslashes verbatim
                    bodyParts.push(codeText(`${msg.userName}:${shortMsg}`));
                    if (isSupergroup) {
                        const chatId = String(msg.chatId).slice(4);
                        bodyParts.push(
                            plainText(" "),
                            linkText("前往", `https://t.me/c/${chatId}/${msg.messageId}`)
                        );
                    }
                });

                const replyMessage = concatMessages(
                    ...headerParts,
                    plainText("\n\n"),
                    renderExpandableBlock(concatMessages(...bodyParts))
                );

                await replyMarkdown(ctx, replyMessage);
            } else {
                await ctx.reply("没有找到上下文");
            }
        } catch (error) {
            console.error(error);
            await ctx.reply("获取上下文失败，请稍后重试");
        }
    });
};
