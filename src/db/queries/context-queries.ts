/**
 * Context-related pure database queries and DTO projections (L1).
 * Handles both Message table (user messages) and BotResponse table (bot messages).
 *
 * Conversation tree orchestration with luoxu backfill lives in
 * `src/services/context-history-service.ts`, and media-cache/multimodal part
 * assembly lives in `src/services/context-media-service.ts`.
 */
import { Op, QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { getMessage, getBotResponse, findBotResponseByMessageId, BotResponse } from '../index.js';
import { getBotName } from '../../config/bot-identity.js';
import { isRecentSummonCommand } from '../../shared/chat-command-parser.js';
import { Message } from '../messageDTO.js';
import type { StoredWidget } from '../botResponseDTO.js';
import { MessageLink } from '../messageLinkDTO.js';
import { listExcludedMessageIds } from './context-exclusions.js';
import { listMessageMedia } from './message-media-queries.js';

const botUserName = getBotName('Bot');

/**
 * Unified message interface for context building
 */
export interface ContextMessage {
    chatId: number;
    messageId: number;
    fromBotSelf: boolean;
    /** Author's Telegram user id; null on rows stored before it was recorded */
    userId: number | null;
    date: Date;
    userName: string;
    text: string | null;
    quoteText: string | null;
    file: Buffer | null;
    fileMime: string | null;
    fileUniqueId: string | null;
    replyToId: number | null;
    /** Serialized `/chat` parameters when this message is a `/chat` summon */
    chatCommand: string | null;
    modelParts: string | null;
    mediaHint: string | null;
    forwardOrigin: string | null;
    /** Original sender's user id for forwards without privacy protection */
    forwardFromId: number | null;
    /** Inline bot the message was sent via, e.g. "@gif" */
    viaBot: string | null;
    /** Text recognized in this message's images (models that can't see them) */
    ocrText: string | null;
    /**
     * Machine token of a non-text Telegram message type (poll, dice, a group
     * service event, or 'unsupported'); NULL for ordinary content and for old
     * rows. See src/db/message-kind.ts for the tokens and the mapping.
     */
    messageKind: string | null;
    /** Model-readable one-line detail of `messageKind`; NULL when the type alone says it all */
    messageDetail: string | null;
    /**
     * When Telegram no longer has the message. Only a `[deleted]` marker is
     * added for it — the text, media and previews stay exactly as stored.
     * NULL/undefined means the deletion watcher has not proven it deleted.
     */
    deletedAt: Date | null;
    /**
     * The message is in the context for its words only: its media is
     * deliberately left out (a video `/chat r` pulled in). Set while the reply
     * tree is assembled, never stored.
     */
    mediaOmitted: boolean;
    /**
     * A chat member took this message out of the model's context (panel).
     * Only set when a caller asks to keep excluded messages (the panel's tree
     * view); the reply path never sees them at all.
     */
    excludedFromContext?: boolean;
}

/**
 * Project a stored message row onto the context-building shape
 */
export const toContextMessage = (msg: Message): ContextMessage => ({
    chatId: msg.chatId,
    messageId: msg.messageId,
    fromBotSelf: msg.fromBotSelf,
    userId: msg.userId,
    date: msg.date,
    userName: msg.userName,
    text: msg.text,
    quoteText: msg.quoteText,
    file: msg.file,
    fileMime: msg.fileMime,
    fileUniqueId: msg.fileUniqueId,
    replyToId: msg.replyToId,
    chatCommand: msg.chatCommand,
    modelParts: msg.modelParts,
    mediaHint: msg.mediaHint,
    forwardOrigin: msg.forwardOrigin,
    forwardFromId: msg.forwardFromId,
    viaBot: msg.viaBot,
    ocrText: msg.ocrText,
    messageKind: msg.messageKind,
    messageDetail: msg.messageDetail,
    deletedAt: msg.deletedAt,
    mediaOmitted: false,
});

/**
 * Ids of the messages that reply to any of `parentIds`.
 *
 * `replyToId` is the source of truth for the reply tree: the child writes it
 * itself, in the same INSERT that creates the row, so it can never be lost or
 * clobbered. (A `replies` column on the parent used to mirror this, maintained
 * by a read-modify-write that raced with /chat and silently dropped messages —
 * see the reply-tree section of docs/2026-0731-1718.)
 */
export const findReplyChildIds = async (
    chatId: number,
    parentIds: number[]
): Promise<number[]> => {
    if (!parentIds.length) return [];
    const children = await Message.findAll({
        where: { chatId, replyToId: { [Op.in]: parentIds } },
        attributes: ['messageId'],
        order: [['messageId', 'ASC']],
    });
    return children.map((child) => child.messageId);
};

/**
 * The messages each of `sourceMessageIds` pulled into the context with `/chat`,
 * in one query. Sources with no links are absent from the map.
 */
export const getLinkedMessageIds = async (
    chatId: number,
    sourceMessageIds: number[]
): Promise<Map<number, number[]>> => {
    const bySource = new Map<number, number[]>();
    if (!sourceMessageIds.length) return bySource;

    const links = await MessageLink.findAll({
        where: { chatId, sourceMessageId: { [Op.in]: sourceMessageIds } },
        attributes: ['sourceMessageId', 'linkedMessageId'],
        order: [['linkedMessageId', 'ASC']],
    });

    for (const link of links) {
        const linked = bySource.get(link.sourceMessageId);
        if (linked) {
            linked.push(link.linkedMessageId);
        } else {
            bySource.set(link.sourceMessageId, [link.linkedMessageId]);
        }
    }
    return bySource;
};

/**
 * Record the messages a `/chat` command pulled into the context.
 *
 * Insert-only and idempotent: a repeated trigger for the same command hits the
 * unique index and is ignored, so no lock and no read-modify-write is involved,
 * and the target row does not even have to exist yet.
 */
export const saveMessageLinks = async (
    chatId: number,
    sourceMessageId: number,
    linkedMessageIds: number[]
): Promise<void> => {
    if (!linkedMessageIds.length) return;
    await MessageLink.bulkCreate(
        [...new Set(linkedMessageIds)].map((linkedMessageId) => ({
            chatId,
            sourceMessageId,
            linkedMessageId,
        })),
        { ignoreDuplicates: true }
    );
};

/** One level of children, plus which of them a `/chat r` attached */
export interface ChildMessages {
    /** Every child, ascending by message id */
    ids: number[];
    /**
     * Children attached through a `/chat r` summon. Their video media stays out
     * of the context — the command asked for the conversation, not its videos.
     */
    recentLinkedIds: number[];
}

/**
 * All children of the given messages, chronologically: their replies (derived
 * from the children's own `replyToId`) plus everything `/chat` pulled in. Both
 * halves are one query each, so a whole tree level costs two queries.
 *
 * `commandByMessageId` supplies the stored `/chat` spec of the parent messages,
 * which is what tells a `/chat r` link apart from the others.
 */
export const findChildMessages = async (
    chatId: number,
    parentIds: number[],
    commandByMessageId: ReadonlyMap<number, string | null> = new Map()
): Promise<ChildMessages> => {
    if (!parentIds.length) return { ids: [], recentLinkedIds: [] };
    const [replyChildren, linked] = await Promise.all([
        findReplyChildIds(chatId, parentIds),
        getLinkedMessageIds(chatId, parentIds),
    ]);
    const ids = new Set<number>(replyChildren);
    const recentLinkedIds = new Set<number>();
    for (const [sourceMessageId, linkedMessageIds] of linked) {
        const fromRecentSummon = isRecentSummonCommand(commandByMessageId.get(sourceMessageId) ?? null);
        for (const linkedMessageId of linkedMessageIds) {
            ids.add(linkedMessageId);
            if (fromRecentSummon) recentLinkedIds.add(linkedMessageId);
        }
    }
    return {
        ids: [...ids].sort((a, b) => a - b),
        recentLinkedIds: [...recentLinkedIds],
    };
};

/** Children of the given messages, ids only */
export const findChildMessageIds = async (
    chatId: number,
    parentIds: number[]
): Promise<number[]> => (await findChildMessages(chatId, parentIds)).ids;

/** Children of a single message (see findChildMessageIds) */
export const getChildMessageIds = async (
    chatId: number,
    messageId: number
): Promise<number[]> => findChildMessageIds(chatId, [messageId]);

/**
 * The stored marker of a Telegram media group's extra item: the text names the
 * first message of the album, which is the row every item replies to.
 */
export const SUB_IMAGE_TEXT_PATTERN = /sub image of \[(\w+)\]/;

/** One extra item of a Telegram media group: a row stored as `sub image of [parent]` */
export interface SubImageMessage {
    parentMessageId: number;
    messageId: number;
    file: Buffer | null;
    fileMime: string | null;
    fileUniqueId: string | null;
    mediaHint: string | null;
}

/** Which legacy `file` BLOBs a batch read of message rows loads */
export interface FileBlobReadOptions {
    /**
     * 'uncached' (default): only rows without a `fileUniqueId`; display
     * surfaces resolve the others through the media cache. 'all': every row
     * that has one, as a full row read does, so a model context keeps the
     * legacy fallback of a row whose cache entry is gone.
     */
    readonly blobs?: 'uncached' | 'all';
}

/** Load the legacy inline `file` BLOBs of these rows (rows without one are absent). */
const loadLegacyFileBlobs = async (
    chatId: number,
    messageIds: readonly number[]
): Promise<Map<number, Buffer>> => {
    const byId = new Map<number, Buffer>();
    if (messageIds.length === 0) return byId;
    const rows = await Message.findAll({
        where: {
            chatId,
            messageId: { [Op.in]: [...messageIds] },
            file: { [Op.ne]: null },
        },
        attributes: ['messageId', 'file'],
    });
    for (const row of rows) {
        if (row.file !== null) byId.set(row.messageId, row.file);
    }
    return byId;
};

/**
 * The extra items of each message's Telegram media group, ascending by message
 * id: rows whose `replyToId` is the parent and whose text is
 * `sub image of [<parent>]`. Parents without extra items are absent.
 *
 * They are left out of the reply tree on purpose (getRepliesHistory), because
 * the model side folds them into the parent's media; display surfaces read
 * them here instead.
 */
export const listSubImageMessages = async (
    chatId: number,
    parentMessageIds: readonly number[],
    options: FileBlobReadOptions = {}
): Promise<Map<number, SubImageMessage[]>> => {
    const byParentId = new Map<number, SubImageMessage[]>();
    if (parentMessageIds.length === 0) return byParentId;

    const rows = await Message.findAll({
        where: { chatId, replyToId: { [Op.in]: [...parentMessageIds] } },
        attributes: ['messageId', 'replyToId', 'text', 'fileMime', 'fileUniqueId', 'mediaHint'],
        order: [['messageId', 'ASC']],
    });

    const matchedRows: Array<{
        parentMessageId: number;
        messageId: number;
        fileMime: string | null;
        fileUniqueId: string | null;
        mediaHint: string | null;
    }> = [];
    const legacyFileIds: number[] = [];

    for (const row of rows) {
        const parentMessageId = row.replyToId;
        const text = row.text;
        if (parentMessageId === null || text === null) continue;
        // The marker must name the row this one replies to: a message merely
        // quoting another album's marker is not one of its items.
        if (SUB_IMAGE_TEXT_PATTERN.exec(text)?.[1] !== String(parentMessageId)) continue;
        matchedRows.push({
            parentMessageId,
            messageId: row.messageId,
            fileMime: row.fileMime,
            fileUniqueId: row.fileUniqueId,
            mediaHint: row.mediaHint,
        });
        if (options.blobs === 'all' || row.fileUniqueId === null) legacyFileIds.push(row.messageId);
    }

    const legacyFiles = await loadLegacyFileBlobs(chatId, legacyFileIds);
    for (const matched of matchedRows) {
        const item: SubImageMessage = {
            parentMessageId: matched.parentMessageId,
            messageId: matched.messageId,
            file: legacyFiles.get(matched.messageId) ?? null,
            fileMime: matched.fileMime,
            fileUniqueId: matched.fileUniqueId,
            mediaHint: matched.mediaHint,
        };
        const items = byParentId.get(matched.parentMessageId);
        if (items === undefined) byParentId.set(matched.parentMessageId, [item]);
        else items.push(item);
    }
    return byParentId;
};

/**
 * Get a message from either Message table or BotResponse table
 * This allows context to include bot responses
 */
export const getContextMessage = async (
    chatId: number,
    messageId: number
): Promise<ContextMessage | null> => {
    // First try Message table
    const msg = await getMessage(chatId, messageId);
    if (msg) {
        return toContextMessage(msg);
    }

    // Try BotResponse table
    const botResponse = await getBotResponse(chatId, messageId);
    if (botResponse) {
        const currentVersion = botResponse.getCurrentVersion();
        return {
            chatId: botResponse.chatId,
            messageId: botResponse.messageId,
            fromBotSelf: true,
            userId: null,
            date: new Date(currentVersion?.createdAt || Date.now()),
            userName: botUserName,
            text: currentVersion?.text || null,
            quoteText: null,
            file: null,
            fileMime: null,
            fileUniqueId: null,
            replyToId: botResponse.userMessageId,
            chatCommand: null, // the bot never issues /chat
            modelParts: currentVersion?.modelParts ? JSON.stringify(currentVersion.modelParts) : null,
            mediaHint: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
            messageKind: null,
            messageDetail: null,
            deletedAt: null,
            mediaOmitted: false,
        };
    }

    // Also search by message ID in case it's a continuation message
    const foundResponse = await findBotResponseByMessageId(chatId, messageId);
    if (foundResponse) {
        const currentVersion = foundResponse.getCurrentVersion();
        return {
            chatId: foundResponse.chatId,
            messageId: foundResponse.messageId,
            fromBotSelf: true,
            userId: null,
            date: new Date(currentVersion?.createdAt || Date.now()),
            userName: botUserName,
            text: currentVersion?.text || null,
            quoteText: null,
            file: null,
            fileMime: null,
            fileUniqueId: null,
            replyToId: foundResponse.userMessageId,
            chatCommand: null,
            modelParts: currentVersion?.modelParts ? JSON.stringify(currentVersion.modelParts) : null,
            mediaHint: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
            messageKind: null,
            messageDetail: null,
            deletedAt: null,
            mediaOmitted: false,
        };
    }

    return null;
};

/**
 * Stored message rows by id: reply targets that fall outside the panel's tree
 * (a message answering something older than the conversation), or one level
 * of a reply tree. Ids with no row are simply absent from the result, never an
 * error. With `blobs: 'all'` the rows are read whole, in one query.
 */
export const listContextMessagesByIds = async (
    chatId: number,
    messageIds: readonly number[],
    options: FileBlobReadOptions = {}
): Promise<ContextMessage[]> => {
    if (messageIds.length === 0) return [];
    if (options.blobs === 'all') {
        const fullRows = await Message.findAll({
            where: { chatId, messageId: { [Op.in]: [...messageIds] } },
        });
        return fullRows.map(toContextMessage);
    }
    const rows = await Message.findAll({
        where: { chatId, messageId: { [Op.in]: [...messageIds] } },
        attributes: { exclude: ['file'] },
    });
    const legacyIds = rows.filter((row) => row.fileUniqueId === null).map((row) => row.messageId);
    const legacyFiles = await loadLegacyFileBlobs(chatId, legacyIds);
    return rows.map((row) => ({
        ...toContextMessage(row),
        file: legacyFiles.get(row.messageId) ?? null,
    }));
};

/**
 * Reply parent ids (`messageId -> replyToId`) for stored Message rows in one
 * query, used by batched root walks without loading full row bodies.
 */
export const listReplyParentsByIds = async (
    chatId: number,
    messageIds: readonly number[]
): Promise<Map<number, number | null>> => {
    const parentById = new Map<number, number | null>();
    if (messageIds.length === 0) return parentById;
    const rows = await Message.findAll({
        where: { chatId, messageId: { [Op.in]: [...messageIds] } },
        attributes: ['messageId', 'replyToId'],
    });
    for (const row of rows) parentById.set(row.messageId, row.replyToId);
    return parentById;
};

/**
 * Every message id a reply tree contains: its replies at every depth plus the
 * `/chat` pulls hanging off any of them. Ids only — no row bodies and no media
 * bytes — so a share's media route can check membership cheaply.
 *
 * The set can name a row that no longer exists (a lost `/chat` target); callers
 * that need content still read the row and degrade on null.
 */
export const listConversationMessageIds = async (chatId: number, rootId: number): Promise<Set<number>> => {
    const visited = new Set<number>([rootId]);
    let level = [rootId];
    while (level.length > 0) {
        const childIds = await findChildMessageIds(chatId, level);
        const nextLevel = childIds.filter((childId) => !visited.has(childId));
        for (const childId of nextLevel) visited.add(childId);
        level = nextLevel;
    }
    return visited;
};

/**
 * The chat's excluded message ids (panel). A failed read must not cost the
 * reply itself, so it degrades to "nothing excluded" with a log line.
 */
export const loadContextExclusions = async (chatId: number): Promise<ReadonlySet<number>> => {
    try {
        return await listExcludedMessageIds(chatId);
    } catch (error) {
        console.error('[context-queries] context exclusions unavailable, none applied:', error);
        return new Set();
    }
};

/* ------------------------------------------------------------------ *
 * Widgets a context replays
 * ------------------------------------------------------------------ */

/** What a context replay needs of a stored widget: its mode and A2UI source */
export interface WidgetSurfaceInfo {
    readonly mode: 'a2ui' | 'html';
    /** The A2UI source the model sent, when mode is a2ui */
    readonly surface?: unknown;
}

/** Runtime guard: the versions column is JSON that can predate or outlive the type */
const isStoredWidget = (value: unknown): value is StoredWidget =>
    typeof value === 'object' &&
    value !== null &&
    'mode' in value &&
    (value.mode === 'a2ui' || value.mode === 'html');

/**
 * The widget each of these bot messages carried, keyed by the reply's first
 * message id (the row a bot reply is stored under).
 *
 * Only the widget rows of a context are asked for, and only the current version
 * is read: the versions column also carries every image and file of every
 * version as base64, so nothing is loaded for messages without a card.
 * Missing or malformed entries are skipped, never thrown.
 */
export const loadWidgetSurfaces = async (
    chatId: number,
    messageIds: readonly number[]
): Promise<Map<number, WidgetSurfaceInfo>> => {
    const byMessageId = new Map<number, WidgetSurfaceInfo>();
    if (!messageIds.length) return byMessageId;

    const responses = await BotResponse.findAll({
        where: { chatId, messageId: { [Op.in]: [...new Set(messageIds)] } },
        attributes: ['messageId', 'currentVersionIndex', 'versions'],
    });

    for (const response of responses) {
        const version = response.getVersions()[response.currentVersionIndex];
        const widget: unknown = version?.widget;
        if (!isStoredWidget(widget)) continue;
        byMessageId.set(response.messageId, {
            mode: widget.mode,
            ...(widget.surface === undefined ? {} : { surface: widget.surface }),
        });
    }

    return byMessageId;
};

const parseInterjectionMessageIds = (raw: unknown): number[] => {
    if (raw === null || raw === undefined) return [];
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(parsed)) return [];
    const unique = new Set<number>();
    for (const item of parsed) {
        const value = Number(item);
        if (Number.isSafeInteger(value) && value > 0) {
            unique.add(value);
        }
    }
    return [...unique].sort((left, right) => left - right);
};

/**
 * The mid-reply interjection message IDs each bot reply absorbed during its
 * current version's generation, keyed by the reply's first message id.
 *
 * Extracted in SQL from `versions[currentVersionIndex].interjectionMessageIds`
 * so megabytes of base64 media in the `versions` column never enter JS memory.
 * Missing or malformed entries are skipped, never thrown.
 */
export const loadAbsorbedInterjectionIds = async (
    chatId: number,
    messageIds: readonly number[]
): Promise<Map<number, number[]>> => {
    const byMessageId = new Map<number, number[]>();
    const ids = [...new Set(messageIds)].filter(
        (messageId) => Number.isSafeInteger(messageId) && messageId > 0
    );
    if (ids.length === 0) return byMessageId;

    const rows: unknown[] = await sequelize.query(
        `SELECT \`messageId\`,
                json_extract(json_extract(\`versions\`, '$'),
                     '$[' || \`currentVersionIndex\` || '].interjectionMessageIds') AS \`interjectionMessageIds\`
           FROM \`bot_responses\`
          WHERE \`chatId\` = :chatId AND \`messageId\` IN (${ids.join(', ')})`,
        { replacements: { chatId }, type: QueryTypes.SELECT }
    );

    const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null;

    for (const raw of rows) {
        if (!isRecord(raw)) continue;
        const messageId = Number(raw.messageId);
        if (!Number.isSafeInteger(messageId) || messageId <= 0) continue;
        const absorbed = parseInterjectionMessageIds(raw.interjectionMessageIds);
        if (absorbed.length > 0) {
            byMessageId.set(messageId, absorbed);
        }
    }

    return byMessageId;
};

/* ------------------------------------------------------------------ *
 * Bot replies of a chat, for the panel
 * ------------------------------------------------------------------ */

/**
 * A reply without its versions: the versions column carries every image and
 * file of every version as base64, so listings read only these columns.
 */
export interface ReplyHead {
    /** First message id */
    messageId: number;
    userMessageId: number;
    createdAt: Date;
    /** Last write: finalize, version switch, button state */
    updatedAt: Date;
}

const REPLY_HEAD_ATTRIBUTES: Array<'messageId' | 'userMessageId' | 'createdAt' | 'updatedAt'> = [
    'messageId',
    'userMessageId',
    'createdAt',
    'updatedAt',
];

const toReplyHead = (response: BotResponse): ReplyHead => {
    const createdAt = response.createdAt ?? new Date(0);
    return {
        messageId: response.messageId,
        userMessageId: response.userMessageId,
        createdAt,
        updatedAt: response.updatedAt ?? createdAt,
    };
};

/** Every reply of a chat created at or after `since`, oldest first, without versions */
export const listReplyHeadsSince = async (chatId: number, since: Date): Promise<ReplyHead[]> =>
    (
        await BotResponse.findAll({
            where: { chatId, createdAt: { [Op.gte]: since } },
            attributes: REPLY_HEAD_ATTRIBUTES,
            order: [['messageId', 'ASC']],
        })
    ).map(toReplyHead);

/** The replies answering any of `userMessageIds`, oldest first, without versions */
export const listReplyHeadsForUserMessages = async (
    chatId: number,
    userMessageIds: readonly number[]
): Promise<ReplyHead[]> => {
    if (!userMessageIds.length) return [];
    return (
        await BotResponse.findAll({
            where: { chatId, userMessageId: { [Op.in]: [...userMessageIds] } },
            attributes: REPLY_HEAD_ATTRIBUTES,
            order: [['messageId', 'ASC']],
        })
    ).map(toReplyHead);
};

/**
 * One reply by its first message id, only when it belongs to `chatId`: a
 * Telegram message id is unique only inside its chat, so another chat's reply
 * can carry the same id and must not be served instead (the primary key is
 * (chatId, messageId) for exactly that reason).
 */
export const findBotResponseInChat = async (chatId: number, firstMessageId: number): Promise<BotResponse | null> => {
    return BotResponse.findOne({ where: { chatId, messageId: firstMessageId } });
};

/** The stored replies with these first message ids, oldest first */
export const listBotResponsesByIds = async (
    chatId: number,
    firstMessageIds: readonly number[]
): Promise<BotResponse[]> => {
    if (!firstMessageIds.length) return [];
    return BotResponse.findAll({
        where: { chatId, messageId: { [Op.in]: [...firstMessageIds] } },
        order: [['messageId', 'ASC']],
    });
};

/** True if the message references a file (cached or legacy BLOB) */
export const hasMessageFileRef = (msg: Message): boolean => Boolean(msg.file || msg.fileUniqueId);

/**
 * Check if a message has any associated files
 */
export const messageHasFiles = async (
    chatId: number,
    messageId: number
): Promise<boolean> => {
    const message = await getMessage(chatId, messageId);
    if (!message) return false;

    if (hasMessageFileRef(message)) return true;
    if ((await listMessageMedia(chatId, messageId)).length > 0) return true;

    const childIds = await getChildMessageIds(chatId, messageId);
    for (const replyId of childIds) {
        const msg = await getMessage(chatId, replyId);
        if (
            msg &&
            hasMessageFileRef(msg) &&
            msg.text?.match(SUB_IMAGE_TEXT_PATTERN)?.[1] === String(messageId)
        ) {
            return true;
        }
    }

    return false;
};
