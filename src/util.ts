/**
 * Utility functions
 */
import type { Context } from 'grammy';
import type { ReactionTypeEmoji } from 'grammy/types';
import { getBotUserIdNumber, getBotUserNameRaw } from './config/bot-identity.js';
import { isReactionEmoji, REACTION_EMOJIS } from './shared/reaction-emoji.js';

/**
 * Fetch a URL and return as Blob
 */
export const getBlob = async (url: string): Promise<Blob> => {
    const res = await fetch(url);
    return await res.blob();
};

/**
 * The standard emoji as one alternation, longest first: a composite reaction
 * (❤‍🔥, 🤷‍♀) must win over its prefix (❤, 🤷) when both start at the same
 * position. Characters are escaped so the list can never be read as a pattern.
 */
const REACTION_EMOJI_PATTERN = new RegExp(
    [...REACTION_EMOJIS]
        .sort((left, right) => Array.from(right).length - Array.from(left).length)
        .map((emoji) => emoji.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|')
);

/**
 * Match first emoji in message text
 */
export const matchFirstEmoji = (
    message: string | undefined
): ReactionTypeEmoji['emoji'] | null => {
    if (!message) return null;

    const matched = message.match(REACTION_EMOJI_PATTERN)?.[0];
    return matched !== undefined && isReactionEmoji(matched) ? matched : null;
};

/**
 * Remove specific text and bot mention from message
 */
export const removeSpecificText = (message: string, textToRemove?: string): string => {
    const regex = new RegExp(
        `${textToRemove ? textToRemove + '|' : ''}@${getBotUserNameRaw()}`,
        'g'
    );
    return message.replace(regex, '');
};

/**
 * Group chats (where a trigger is always an explicit @mention or a reply to the
 * bot) behave differently from a private chat, where every message triggers.
 */
export const isGroupChat = (ctx: Context): boolean =>
    ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup';

/**
 * Check if bot was mentioned in the message
 */
export const checkIfMentioned = (
    ctx: Context,
    mention: boolean | undefined
): boolean => {
    if (mention === false) {
        return false;
    }

    const text = ctx.message?.text || ctx.message?.caption;
    const replyUserId = ctx.message?.reply_to_message?.from?.id;

    return (
        text?.includes(`@${getBotUserNameRaw()}`) ||
        replyUserId === getBotUserIdNumber() ||
        ctx.chat?.type === 'private' ||
        Boolean(mention)
    );
};

/**
 * Convert Blob to base64 data URL
 */
export const convertBlobToBase64 = async (blob: Blob): Promise<string> => {
    const buffer = Buffer.from(await blob.arrayBuffer());
    const base64 = buffer.toString('base64');
    return `data:image/png;base64,${base64}`;
};

