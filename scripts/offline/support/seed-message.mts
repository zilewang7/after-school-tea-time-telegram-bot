/**
 * Shared message seeding helpers for offline tests.
 *
 * Accepts an explicit `OfflineDb` handle so no module-global database
 * singleton is bound here.
 */
import { OFFLINE_CHAT_ID, takeMessageId, type OfflineDb } from '../harness.mts';

export interface SeedMessageOptions {
    chatId?: number;
    messageId?: number;
    replyToId?: number | null;
    /** Messages this one pulled into the context with /chat (message_links rows) */
    links?: number[];
    /** Serialized /chat spec, i.e. "this message is a /chat summon" */
    chatCommand?: string | null;
    text?: string | null;
    userName?: string;
    fileUniqueId?: string | null;
    fromBotSelf?: boolean;
    userId?: number | null;
    viaBot?: string | null;
    ocrText?: string | null;
    forwardOrigin?: string | null;
    forwardFromId?: number | null;
    /** The `[sent …]` hint autoSave stores, e.g. 'a sticker image' */
    mediaHint?: string | null;
}

export interface SeedChatCommandOptions {
    chatId?: number;
    target: number;
    links?: number[];
    text?: string | null;
    userName?: string;
    /** The stored `/chat` mode: `a` (default), `r`, or a message count */
    messageCount?: number | 'a' | 'r';
}

/** Insert one message row directly, bypassing the Telegram-facing save path */
export const seedMessage = async (
    db: OfflineDb,
    options: SeedMessageOptions = {}
): Promise<number> => {
    const chatId = options.chatId ?? OFFLINE_CHAT_ID;
    const messageId = options.messageId ?? takeMessageId();
    await db.Message.create({
        chatId,
        messageId,
        fromBotSelf: options.fromBotSelf ?? false,
        userId: options.userId ?? null,
        date: new Date(messageId * 1000),
        userName: options.userName ?? 'tester',
        // `text: null` must stay null — a /chat summon with no words of its own
        text: 'text' in options ? options.text ?? null : `message ${messageId}`,
        quoteText: null,
        file: null,
        fileMime: null,
        fileUniqueId: options.fileUniqueId ?? null,
        replyToId: options.replyToId ?? null,
        chatCommand: options.chatCommand ?? null,
        modelParts: null,
        mediaHint: options.mediaHint ?? null,
        forwardOrigin: options.forwardOrigin ?? null,
        forwardFromId: options.forwardFromId ?? null,
        viaBot: options.viaBot ?? null,
        ocrText: options.ocrText ?? null,
    });
    if (options.links?.length) {
        await db.queries.saveMessageLinks(chatId, messageId, options.links);
    }
    return messageId;
};

/** A /chat summon: replies to `target`, pulls `links` in, optional own words */
export const seedChatCommand = async (
    db: OfflineDb,
    options: SeedChatCommandOptions
): Promise<number> =>
    seedMessage(db, {
        chatId: options.chatId,
        replyToId: options.target,
        links: options.links,
        chatCommand: JSON.stringify({
            messageCount: options.messageCount ?? 'a',
            userScope: { type: 'anyone', limit: 'a' },
        }),
        text: options.text ?? null,
        userName: options.userName,
    });

export const idsOf = (messages: ReadonlyArray<{ messageId: number }>): number[] =>
    messages.map((message) => message.messageId);
