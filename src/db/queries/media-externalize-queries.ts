/**
 * Database queries supporting throttled, idempotent background externalization
 * of legacy inline SQLite media rows (`media_cache.data`, `bot_responses.versions`
 * base64 fields, and `telegram_messages.file`).
 *
 * Kept under `src/db/queries/` so upper layers never import `@sequelize/core`.
 */
import { Op, QueryTypes } from '@sequelize/core';
import { BotResponse } from '../botResponseDTO.js';
import { sequelize } from '../config.js';
import { MediaCache } from '../mediaCacheDTO.js';
import { Message } from '../messageDTO.js';
import { withBusyRetry } from '../busy-retry.js';

export interface LegacyInlineMediaCacheRow {
    readonly fileUniqueId: string;
    readonly data: Buffer;
    readonly sizeBytes: number | null;
}

export interface LegacyInlineMessageFileRow {
    readonly chatId: number;
    readonly messageId: number;
    readonly file: Buffer;
    readonly fileMime: string | null;
    readonly fileUniqueId: string | null;
}

export interface ChatMessageCursor {
    readonly chatId: number;
    readonly messageId: number;
}

export type BotResponseCursor = ChatMessageCursor;

export interface UpsertExternalizedMediaCacheInput {
    readonly fileUniqueId: string;
    readonly blobPath: string;
    readonly sizeBytes: number;
    readonly mime: string;
    readonly kind: string;
}

/** List a small batch of `media_cache` rows still carrying an inline BLOB without `blobPath`. */
export const listLegacyInlineMediaCacheBatch = async (
    limit: number,
    afterFileUniqueId?: string
): Promise<LegacyInlineMediaCacheRow[]> => {
    const rows = await MediaCache.findAll({
        where: {
            ...(afterFileUniqueId === undefined ? {} : { fileUniqueId: { [Op.gt]: afterFileUniqueId } }),
            data: { [Op.ne]: null },
            fileUri: null,
            [Op.or]: [{ blobPath: null }, { blobPath: '' }],
        },
        attributes: ['fileUniqueId', 'data', 'sizeBytes'],
        order: [['fileUniqueId', 'ASC']],
        limit,
    });
    const result: LegacyInlineMediaCacheRow[] = [];
    for (const row of rows) {
        if (row.data === null) continue;
        result.push({
            fileUniqueId: row.fileUniqueId,
            data: row.data,
            sizeBytes: row.sizeBytes ?? null,
        });
    }
    return result;
};

/**
 * Upsert an externalized `media_cache` row pointing at an already-written and
 * size-verified disk blob without rewriting the blob file.
 */
export const upsertExternalizedMediaCacheRow = async (
    input: UpsertExternalizedMediaCacheInput
): Promise<void> => {
    await withBusyRetry(
        () =>
            MediaCache.upsert({
                fileUniqueId: input.fileUniqueId,
                data: null,
                blobPath: input.blobPath,
                fileUri: null,
                sizeBytes: input.sizeBytes,
                durationSeconds: null,
                mime: input.mime,
                kind: input.kind,
                lastUsedAt: new Date(),
            }),
        'media-externalize:media_cache_upsert'
    );
};

/**
 * Single-row conditional UPDATE after bytes are safely written and verified on disk.
 * Returns `true` when the row transitioned from inline to externalized.
 */
export const markMediaCacheRowExternalized = async (
    fileUniqueId: string,
    blobPath: string,
    sizeBytes: number
): Promise<boolean> => {
    const [updated] = await withBusyRetry(
        () =>
            MediaCache.update(
                { blobPath, data: null, sizeBytes },
                {
                    where: {
                        fileUniqueId,
                        [Op.or]: [{ blobPath: null }, { blobPath: '' }],
                    },
                }
            ),
        'media-externalize:media_cache'
    );
    return updated > 0;
};

/**
 * List a small batch of `bot_responses` rows whose `versions` JSON text still
 * contains inline base64 media (`imageBase64` or `fileBase64`).
 */
export const listLegacyBotResponsesWithBase64Batch = async (
    limit: number,
    after?: BotResponseCursor
): Promise<BotResponse[]> => {
    const rows = await sequelize.query<{ chatId: number; messageId: number }>(
        after === undefined
            ? `SELECT chatId, messageId FROM bot_responses
                WHERE versions LIKE '%imageBase64%' OR versions LIKE '%fileBase64%'
                ORDER BY chatId ASC, messageId ASC
                LIMIT :limit`
            : `SELECT chatId, messageId FROM bot_responses
                WHERE (versions LIKE '%imageBase64%' OR versions LIKE '%fileBase64%')
                  AND (chatId > :afterChatId OR (chatId = :afterChatId AND messageId > :afterMessageId))
                ORDER BY chatId ASC, messageId ASC
                LIMIT :limit`,
        {
            replacements:
                after === undefined
                    ? { limit }
                    : { limit, afterChatId: after.chatId, afterMessageId: after.messageId },
            type: QueryTypes.SELECT,
        }
    );
    if (rows.length === 0) return [];
    return BotResponse.findAll({
        where: {
            [Op.or]: rows.map((row) => ({ chatId: row.chatId, messageId: row.messageId })),
        },
        order: [
            ['chatId', 'ASC'],
            ['messageId', 'ASC'],
        ],
    });
};

/** Persist an updated `BotResponse` after stripping inline base64 payloads. */
export const saveExternalizedBotResponse = async (response: BotResponse): Promise<void> => {
    await withBusyRetry(() => response.save(), 'media-externalize:bot_responses');
};

/** List a small batch of `telegram_messages` rows still storing a binary `file` BLOB. */
export const listLegacyMessagesWithFileBatch = async (
    limit: number,
    after?: ChatMessageCursor
): Promise<LegacyInlineMessageFileRow[]> => {
    const rows = await Message.findAll({
        where:
            after === undefined
                ? { file: { [Op.ne]: null } }
                : {
                      file: { [Op.ne]: null },
                      [Op.or]: [
                          { chatId: { [Op.gt]: after.chatId } },
                          { chatId: after.chatId, messageId: { [Op.gt]: after.messageId } },
                      ],
                  },
        attributes: ['chatId', 'messageId', 'file', 'fileMime', 'fileUniqueId'],
        order: [
            ['chatId', 'ASC'],
            ['messageId', 'ASC'],
        ],
        limit,
    });
    const result: LegacyInlineMessageFileRow[] = [];
    for (const row of rows) {
        if (row.file === null) continue;
        result.push({
            chatId: row.chatId,
            messageId: row.messageId,
            file: row.file,
            fileMime: row.fileMime ?? null,
            fileUniqueId: row.fileUniqueId ?? null,
        });
    }
    return result;
};

/** Single-row UPDATE replacing a legacy `telegram_messages.file` BLOB with `fileUniqueId`. */
export const markMessageFileExternalized = async (
    chatId: number,
    messageId: number,
    fileUniqueId: string,
    fileMime: string | null
): Promise<boolean> => {
    const [updated] = await withBusyRetry(
        () =>
            Message.update(
                { file: null, fileUniqueId, ...(fileMime === null ? {} : { fileMime }) },
                { where: { chatId, messageId, file: { [Op.ne]: null } } }
            ),
        'media-externalize:telegram_messages'
    );
    return updated > 0;
};
