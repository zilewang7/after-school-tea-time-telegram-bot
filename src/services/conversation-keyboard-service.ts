/**
 * The in-chat receipt of a panel operation (design 2026-1119-2016 §4.7): the
 * `/panel` message that opened a conversation gets the operation appended to
 * its text, so the chat shows what the panel just did.
 *
 * Phase 3 Slice 3C persists receipt mappings to SQLite (`conversation_receipts`,
 * 7-day sliding TTL) so bot restarts preserve receipt updates without dropping
 * tracked `/panel` messages. Best effort throughout: a deleted message or a
 * failing Bot API call never affects the underlying operation.
 */
import { InlineKeyboard, type Api } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';
import { concatMessages, type MessageEntity, type RenderedMessage } from 'telegram-md-entities';
import { match } from 'ts-pattern';
import { getTimeZone } from '../config/runtime.js';
import {
    CONVERSATION_RECEIPT_TTL_MS,
    deleteConversationReceipt,
    findConversationReceipt,
    hasConversationReceiptsInChat,
    purgeExpiredConversationReceipts,
    updateConversationReceiptOps,
    upsertConversationReceipt,
    type StoredConversationReceiptRow,
} from '../db/queries/conversation-receipts.js';
import { isJsonObject } from '../shared/json-object.js';
import { findRootMessage } from './context-history-service.js';
import {
    appendConversationKeyboardOperation,
    dropConversationKeyboardMessage,
    hasConversationKeyboardMessages,
    latestConversationKeyboardMessage,
    MAX_CONVERSATION_KEYBOARD_OPERATIONS,
    restoreConversationKeyboardMessage,
    setConversationKeyboardRegisterListener,
    type ConversationKeyboardInput,
    type ConversationKeyboardMessage,
} from '../state.js';
import { plainText } from '../telegram/formatters/entity-text.js';
import { editMarkdownVia } from '../telegram/markdown-message.js';

const NOT_MODIFIED = 'message is not modified';
const MESSAGE_NOT_FOUND = 'message to edit not found';

export { CONVERSATION_RECEIPT_TTL_MS };

/** HH:MM in the bot's time zone */
const clockOf = (now: number): string => {
    const timeZone = getTimeZone();
    return new Intl.DateTimeFormat('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone,
    }).format(new Date(now));
};

const lineOf = (text: string, now: number): string => `· ${text}（${clockOf(now)}）`;

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The rendered receipt after appending the tracked operation lines */
const messageWithOps = (baseMessage: RenderedMessage, ops: readonly string[]): RenderedMessage =>
    concatMessages(baseMessage, plainText(`\n${ops.join('\n')}`));

const parseStoredEntity = (raw: unknown): MessageEntity | null => {
    if (!isJsonObject(raw)) return null;
    if (typeof raw.type !== 'string' || typeof raw.offset !== 'number' || typeof raw.length !== 'number') {
        return null;
    }
    if (raw.type === 'text_link' && typeof raw.url === 'string') {
        return { type: 'text_link', offset: raw.offset, length: raw.length, url: raw.url };
    }
    if (
        raw.type === 'bold' ||
        raw.type === 'italic' ||
        raw.type === 'underline' ||
        raw.type === 'strikethrough' ||
        raw.type === 'spoiler' ||
        raw.type === 'code' ||
        raw.type === 'blockquote' ||
        raw.type === 'expandable_blockquote'
    ) {
        return { type: raw.type, offset: raw.offset, length: raw.length };
    }
    if (raw.type === 'pre') {
        return typeof raw.language === 'string'
            ? { type: 'pre', offset: raw.offset, length: raw.length, language: raw.language }
            : { type: 'pre', offset: raw.offset, length: raw.length };
    }
    return null;
};

const deserializeBaseMessage = (json: string): RenderedMessage | null => {
    try {
        const parsed: unknown = JSON.parse(json);
        if (!isJsonObject(parsed) || typeof parsed.text !== 'string') return null;
        const entities: MessageEntity[] = [];
        if (Array.isArray(parsed.entities)) {
            for (const item of parsed.entities) {
                const entity = parseStoredEntity(item);
                if (entity !== null) entities.push(entity);
            }
        }
        return { text: parsed.text, entities };
    } catch {
        return null;
    }
};

const parseStoredButton = (raw: unknown): InlineKeyboardButton | null => {
    if (!isJsonObject(raw) || typeof raw.text !== 'string') return null;
    if (typeof raw.url === 'string') {
        return { text: raw.text, url: raw.url };
    }
    if (typeof raw.callback_data === 'string') {
        return { text: raw.text, callback_data: raw.callback_data };
    }
    if (isJsonObject(raw.web_app) && typeof raw.web_app.url === 'string') {
        return { text: raw.text, web_app: { url: raw.web_app.url } };
    }
    return null;
};

const deserializeReplyMarkup = (json: string): InlineKeyboard | null => {
    try {
        const parsed: unknown = JSON.parse(json);
        if (!isJsonObject(parsed) || !Array.isArray(parsed.inline_keyboard)) return null;
        const rows: InlineKeyboardButton[][] = [];
        for (const rawRow of parsed.inline_keyboard) {
            if (!Array.isArray(rawRow)) continue;
            const buttons: InlineKeyboardButton[] = [];
            for (const rawButton of rawRow) {
                const button = parseStoredButton(rawButton);
                if (button !== null) buttons.push(button);
            }
            if (buttons.length > 0) rows.push(buttons);
        }
        return new InlineKeyboard(rows);
    } catch {
        return null;
    }
};

const deserializeOps = (json: string): string[] => {
    try {
        const parsed: unknown = JSON.parse(json);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((item): item is string => typeof item === 'string')
            .slice(-MAX_CONVERSATION_KEYBOARD_OPERATIONS);
    } catch {
        return [];
    }
};

const entryFromStoredRow = (row: StoredConversationReceiptRow): ConversationKeyboardMessage | null => {
    const baseMessage = deserializeBaseMessage(row.baseMessageJson);
    const replyMarkup = deserializeReplyMarkup(row.replyMarkupJson);
    if (baseMessage === null || replyMarkup === null) return null;
    const parsedTime = Date.parse(row.updatedAt);
    return {
        chatId: row.chatId,
        rootId: row.rootId,
        messageId: row.messageId,
        baseMessage,
        replyMarkup,
        ops: deserializeOps(row.opsJson),
        updatedAt: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
    };
};

const persistReceiptEntry = async (
    entry: ConversationKeyboardMessage,
    ttlMs: number = CONVERSATION_RECEIPT_TTL_MS
): Promise<void> => {
    await upsertConversationReceipt({
        chatId: entry.chatId,
        rootId: entry.rootId,
        messageId: entry.messageId,
        baseMessageJson: JSON.stringify(entry.baseMessage),
        replyMarkupJson: JSON.stringify({ inline_keyboard: entry.replyMarkup.inline_keyboard }),
        opsJson: JSON.stringify(entry.ops),
        updatedAtMs: entry.updatedAt,
        ttlMs,
    });
};

// Automatically mirror every in-memory /panel receipt registration into SQLite
setConversationKeyboardRegisterListener((entry) => {
    void persistReceiptEntry(entry).catch((error: unknown) => {
        console.warn(
            `[panel] failed to persist conversation receipt ${entry.chatId}/${entry.rootId}: ${describeError(error)}`
        );
    });
});

/** Explicitly register and await SQLite persistence (for deterministic callers/tests). */
export const saveConversationReceipt = async (
    input: ConversationKeyboardInput & { readonly ttlMs?: number }
): Promise<void> => {
    const baseMessage: RenderedMessage =
        input.baseMessage ?? { text: input.baseText, entities: [] };
    const entry: ConversationKeyboardMessage = {
        chatId: input.chatId,
        rootId: input.rootId,
        messageId: input.messageId,
        baseMessage,
        replyMarkup: input.replyMarkup,
        ops: [],
        updatedAt: input.now ?? Date.now(),
    };
    restoreConversationKeyboardMessage(entry);
    await persistReceiptEntry(entry, input.ttlMs);
};

/** Sweep expired receipt rows older than their 7-day TTL. */
export const purgeExpiredReceipts = async (nowMs: number = Date.now()): Promise<number> =>
    purgeExpiredConversationReceipts(nowMs);

const ensureReceiptInMemory = async (
    chatId: number,
    rootId: number,
    now: number
): Promise<ConversationKeyboardMessage | undefined> => {
    const cached = latestConversationKeyboardMessage(chatId, rootId);
    if (cached !== undefined) return cached;
    try {
        const stored = await findConversationReceipt(chatId, rootId, now);
        if (stored === null) return undefined;
        const hydrated = entryFromStoredRow(stored);
        if (hydrated === null) return undefined;
        restoreConversationKeyboardMessage(hydrated);
        return hydrated;
    } catch (error: unknown) {
        console.warn(`[panel] failed to load persisted receipt ${chatId}/${rootId}: ${describeError(error)}`);
        return undefined;
    }
};

const hasAnyReceiptForChat = async (chatId: number, now: number): Promise<boolean> => {
    if (hasConversationKeyboardMessages(chatId)) return true;
    try {
        return await hasConversationReceiptsInChat(chatId, now);
    } catch {
        return false;
    }
};

const editReceipt = async (botApi: Api, chatId: number, rootId: number, line: string, now: number): Promise<void> => {
    const loaded = await ensureReceiptInMemory(chatId, rootId, now);
    if (loaded === undefined) return;
    const entry = appendConversationKeyboardOperation(chatId, rootId, line, now);
    if (entry === undefined) return;
    await updateConversationReceiptOps(chatId, rootId, JSON.stringify(entry.ops), now).catch((error: unknown) => {
        console.warn(`[panel] failed to update persisted receipt ops ${chatId}/${rootId}: ${describeError(error)}`);
    });
    try {
        // Telegram replaces the message: a keyboard the edit does not repeat is
        // dropped, so the buttons and entities are sent again with every line
        await editMarkdownVia(
            botApi,
            entry.chatId,
            entry.messageId,
            messageWithOps(entry.baseMessage, entry.ops),
            { reply_markup: entry.replyMarkup }
        );
    } catch (error) {
        const message = describeError(error);
        if (message.includes(MESSAGE_NOT_FOUND)) {
            dropConversationKeyboardMessage(chatId, rootId);
            await deleteConversationReceipt(chatId, rootId).catch(() => {});
            return;
        }
        if (message.includes(NOT_MODIFIED)) return;
        console.warn(`[panel] the conversation receipt ${entry.chatId}/${entry.messageId} was not updated: ${message}`);
    }
};

export type ConversationOperationKind = 'exclude' | 'restore' | 'splice';

const operationTextOf = (kind: ConversationOperationKind, count: number): string =>
    match(kind)
        .with('exclude', () => `已排除 ${count} 条消息`)
        .with('restore', () => `已恢复 ${count} 条消息`)
        .with('splice', () => `已拼接 ${count} 段对话`)
        .exhaustive();

export interface ExclusionReceiptInput {
    chatId: number;
    /** Canonical ids that really changed state */
    messageIds: readonly number[];
    action: 'exclude' | 'restore';
    /** The bot's own Api; null (tests, no api) disables receipts */
    botApi: Api | null;
    /**
     * The conversation the panel was operating in. A conversation's tree also
     * shows messages spliced in from other conversations (a `/chat` link, or a
     * replied-to message of another chain), and those have another root: their
     * own root has no receipt to edit. When the panel names the conversation it
     * operated in, the whole operation goes on that conversation's receipt.
     */
    rootId?: number;
    /** Clock in ms; defaults to Date.now */
    now?: () => number;
}

/**
 * Report an exclusion write on the receipt of the conversation it was made in
 * (`rootId` from the panel), or — for callers that only pass message ids — on
 * the receipts of the conversations the messages belong to. Never throws.
 */
export const reportExclusionReceipt = async (input: ExclusionReceiptInput): Promise<void> => {
    if (input.botApi === null || input.messageIds.length === 0) return;
    const now = input.now?.() ?? Date.now();
    if (!(await hasAnyReceiptForChat(input.chatId, now))) return;
    const botApi = input.botApi;
    try {
        if (input.rootId !== undefined) {
            const line = lineOf(operationTextOf(input.action, input.messageIds.length), now);
            await editReceipt(botApi, input.chatId, input.rootId, line, now);
            return;
        }
        const countsByRoot = new Map<number, number>();
        for (const messageId of input.messageIds) {
            const root = await findRootMessage(input.chatId, messageId, { recover: false });
            if (root === null) continue;
            countsByRoot.set(root.messageId, (countsByRoot.get(root.messageId) ?? 0) + 1);
        }
        for (const [rootId, count] of countsByRoot) {
            await editReceipt(botApi, input.chatId, rootId, lineOf(operationTextOf(input.action, count), now), now);
        }
    } catch (error) {
        console.warn(`[panel] the exclusion receipt of chat ${input.chatId} failed: ${describeError(error)}`);
    }
};

export interface SpliceReceiptInput {
    chatId: number;
    rootId: number;
    /** How many conversations were attached */
    attachedRoots: number;
    /** The bot's own Api; null (tests, no api) disables receipts */
    botApi: Api | null;
    /** Clock in ms; defaults to Date.now */
    now?: () => number;
}

/** Report a conversation splice on that conversation's own receipt. Never throws. */
export const reportSpliceReceipt = async (input: SpliceReceiptInput): Promise<void> => {
    if (input.botApi === null || input.attachedRoots < 1) return;
    const now = input.now?.() ?? Date.now();
    if (!(await hasAnyReceiptForChat(input.chatId, now))) return;
    try {
        await editReceipt(
            input.botApi,
            input.chatId,
            input.rootId,
            lineOf(operationTextOf('splice', input.attachedRoots), now),
            now
        );
    } catch (error) {
        console.warn(`[panel] the splice receipt of chat ${input.chatId} failed: ${describeError(error)}`);
    }
};
