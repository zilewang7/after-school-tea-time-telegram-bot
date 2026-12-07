/**
 * Callback handler for mid-reply interjection `[单独回复]` buttons (`itj:solo:<entryId>`).
 * Wired in `menuLoad` with its L3 handler injected by `replyLoad` to avoid L3 cycles.
 */
import type { Bot, Context } from 'grammy';
import {
    INTERJECTION_CALLBACK_PREFIX,
    parseInterjectionCallback,
} from '../../telegram/interjection-buttons.js';
import { to } from '../../shared/result.js';

type InterjectionSoloHandler = (ctx: Context, entryId: string) => Promise<void>;

let soloHandler: InterjectionSoloHandler | null = null;

/** Inject the L3 handler that promotes a pending interjection to a standalone reply */
export const setInterjectionSoloHandler = (handler: InterjectionSoloHandler | null): void => {
    soloHandler = handler;
};

/** Register `itj:` callback_query listener on the bot */
export const registerInterjectionCallbacks = (bot: Bot): void => {
    bot.on('callback_query:data', async (ctx, next) => {
        const data = ctx.callbackQuery.data;
        if (!data.startsWith(INTERJECTION_CALLBACK_PREFIX)) {
            return next();
        }

        const parsed = parseInterjectionCallback(data);
        if (parsed === null) {
            await ctx.answerCallbackQuery({ text: '无效的操作按钮' });
            return;
        }

        const handler = soloHandler;
        if (handler === null) {
            await ctx.answerCallbackQuery({ text: '插话功能未配置' });
            return;
        }

        const [error] = await to(handler(ctx, parsed.entryId));
        if (error !== null) {
            console.error('[interjection-menu] callback failed:', error);
        }
    });
};
