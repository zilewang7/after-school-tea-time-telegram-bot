/**
 * Context number → clickable message link.
 *
 * The numbering only exists inside one assembled context, so it is looked up
 * from the registry buildContext fills, keyed by the user message the reply
 * belongs to. A value is already the message its link should open: a bot
 * reply's number is stored as the first message carrying its body, never as
 * the long-CoT link message that may lead the reply. Resolved lazily at render
 * time: the registry is written after the chat context (and its editor)
 * already exist.
 */
import { getContextNumbering } from '../state.js';
import type { ContextLinkResolver } from './formatters/context-links.js';
import { linkText, plainText } from './formatters/entity-text.js';
import type { FinalMessageChunk } from './formatters/final-message-builder.js';

/** Only supergroups / channels have a t.me deep-link form for their messages */
const SUPERGROUP_ID_PREFIX = '-100';

/** Label shown on the original reply stub when an active interjection splits the reply to the bottom */
export const INTERJECTION_SPLIT_NOTICE_TEXT = '已被此回复插话';

/** Build a t.me/c deep-link for a message in a supergroup/channel, or undefined otherwise */
export const telegramMessageUrl = (chatId: number, messageId: number): string | undefined => {
    const rawChatId = String(chatId);
    if (!rawChatId.startsWith(SUPERGROUP_ID_PREFIX)) return undefined;
    const chatPath = rawChatId.slice(SUPERGROUP_ID_PREFIX.length);
    return `https://t.me/c/${chatPath}/${messageId}`;
};

/**
 * Resolver for one reply, or undefined when nothing can be linked (private
 * chat, plain group, or a context whose numbering is no longer known — e.g. a
 * version switch after a restart).
 */
export const buildMessageLinkResolver = (
    chatId: number,
    userMessageId: number
): ContextLinkResolver | undefined => {
    if (!String(chatId).startsWith(SUPERGROUP_ID_PREFIX)) return undefined;

    const numbering = getContextNumbering(chatId, userMessageId);
    if (!numbering) return undefined;

    return (contextNumber) => {
        const messageId = numbering.get(contextNumber);
        return messageId === undefined ? undefined : telegramMessageUrl(chatId, messageId);
    };
};

/** Build the redirect stub message pointing to the first newly sent bottom message */
export const buildInterjectionRedirectMessage = (
    chatId: number,
    targetMessageId: number
): FinalMessageChunk => {
    const url = telegramMessageUrl(chatId, targetMessageId);
    const rendered =
        url !== undefined
            ? linkText(INTERJECTION_SPLIT_NOTICE_TEXT, url)
            : plainText(INTERJECTION_SPLIT_NOTICE_TEXT);
    return {
        ...rendered,
        linkPreviewOptions: { is_disabled: true },
    };
};
