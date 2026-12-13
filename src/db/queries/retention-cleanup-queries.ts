/**
 * Retention cleanup queries isolated inside `src/db/`.
 *
 * Each helper performs a single bounded SELECT / DELETE / UPDATE so the caller
 * (`src/ingest/auto-save.ts`) can chunk writes, yield to the event loop, and
 * honor shutdown AbortSignals between batches.
 */
import { Op, QueryTypes, TransactionType } from '@sequelize/core';
import { GCS_MEDIA_RETENTION_MS } from '../../config/media-store-config.js';
import { withBusyRetry } from '../busy-retry.js';
import { sequelize } from '../config.js';
import { runInTransaction } from '../transaction.js';
import { BotResponse } from '../botResponseDTO.js';
import { CustomEmojiAsset } from '../customEmojiAssetDTO.js';
import { LinkPreviewCache } from '../linkPreviewCacheDTO.js';
import { MediaCache } from '../mediaCacheDTO.js';
import { MessageAttachment } from '../messageAttachmentDTO.js';
import { Message } from '../messageDTO.js';
import { MessageLink } from '../messageLinkDTO.js';
import { MessageMedia } from '../messageMediaDTO.js';
import { MessageRevision } from '../messageRevisionDTO.js';
import { SettingsAudit } from '../settingsAuditDTO.js';
import { TgMessageLinkCache } from '../tgMessageLinkCacheDTO.js';
import { WorkspaceFile } from '../workspaceFileDTO.js';
import { listConversationMessageIds } from './context-queries.js';
import { deleteMessageMediaForKeys } from './message-media-queries.js';
import { deleteReactionsForMessageKeys } from './reaction-queries.js';
import { deleteReplyPartsForMessageKeys } from './reply-part-queries.js';

export type RetentionMessageKey = {
    chatId: number;
    messageId: number;
};

export interface StaleMessageDeleteCounts {
    attachments: number;
    revisions: number;
    reactions: number;
    /** Delivery ledger rows of the reply parts that hung on the deleted messages */
    replyParts: number;
    media: number;
    messages: number;
}

const toMessageKey = (row: RetentionMessageKey): RetentionMessageKey => ({
    chatId: row.chatId,
    messageId: row.messageId,
});

export const listStaleMessageKeys = async (cutoff: Date): Promise<RetentionMessageKey[]> => {
    const rows = await Message.findAll({
        where: { date: { [Op.lt]: cutoff.toISOString() } },
        attributes: ['chatId', 'messageId'],
    });
    return rows.map(toMessageKey);
};

export const deleteStaleMessageChunk = async (
    candidates: readonly RetentionMessageKey[],
    cutoff: Date
): Promise<StaleMessageDeleteCounts> =>
    runInTransaction(async (transaction) => {
        const stillStale = await Message.findAll({
            where: {
                [Op.and]: [
                    { [Op.or]: [...candidates] },
                    { date: { [Op.lt]: cutoff.toISOString() } },
                ],
            },
            attributes: ['chatId', 'messageId'],
            transaction,
        });
        const keys = stillStale.map(toMessageKey);
        if (keys.length === 0) {
            return { attachments: 0, revisions: 0, reactions: 0, replyParts: 0, media: 0, messages: 0 };
        }
        const attachments = await MessageAttachment.destroy({
            where: { [Op.or]: keys },
            transaction,
        });
        const revisions = await MessageRevision.destroy({
            where: { [Op.or]: keys },
            transaction,
        });
        // Reactions live exactly as long as their message does
        const reactions = await deleteReactionsForMessageKeys(keys, transaction);
        // The delivery ledger of the reply's parts goes with its messages
        // (by the canonical id too: most parts have no row of their own)
        const replyParts = await deleteReplyPartsForMessageKeys(keys, transaction);
        // The pictures of the reply (media_cache bytes are LRU-cleaned)
        const media = await deleteMessageMediaForKeys(keys, transaction);
        const messages = await Message.destroy({
            where: {
                [Op.and]: [
                    { [Op.or]: keys },
                    { date: { [Op.lt]: cutoff.toISOString() } },
                ],
            },
            transaction,
        });
        return { attachments, revisions, reactions, replyParts, media, messages };
    });

export const listStaleMessageLinkIds = async (cutoff: Date): Promise<number[]> => {
    const rows = await MessageLink.findAll({
        where: { createdAt: { [Op.lt]: cutoff } },
        attributes: ['id'],
    });
    return rows.map((row) => row.id);
};

export const deleteMessageLinksByIds = async (ids: readonly number[]): Promise<number> =>
    MessageLink.destroy({ where: { id: { [Op.in]: [...ids] } } });

export const listStaleBotResponseKeys = async (cutoff: Date): Promise<RetentionMessageKey[]> => {
    const rows = await BotResponse.findAll({
        where: { createdAt: { [Op.lt]: cutoff } },
        attributes: ['chatId', 'messageId'],
    });
    return rows.map(toMessageKey);
};

export const deleteBotResponsesByKeys = async (keys: readonly RetentionMessageKey[]): Promise<number> =>
    BotResponse.destroy({ where: { [Op.or]: [...keys] } });

export const listMessagesWithStaleFileBytes = async (cutoff: Date): Promise<RetentionMessageKey[]> => {
    const rows = await Message.findAll({
        where: {
            date: { [Op.lt]: cutoff.toISOString() },
            file: { [Op.ne]: null },
        },
        attributes: ['chatId', 'messageId'],
    });
    return rows.map(toMessageKey);
};

export const clearMessageFileBytesByKeys = async (keys: readonly RetentionMessageKey[]): Promise<void> => {
    await Message.update(
        { file: null, fileMime: null },
        { where: { [Op.or]: [...keys] } }
    );
};

export interface StaleMediaCacheRow {
    readonly fileUniqueId: string;
    readonly blobPath: string | null;
}

export interface StaleGcsMediaCacheRow {
    readonly fileUniqueId: string;
    readonly fileUri: string | null;
    readonly blobPath: string | null;
}

export interface LruBlobEvictionCandidate {
    readonly fileUniqueId: string;
    readonly blobPath: string;
    readonly sizeBytes: number;
}

/**
 * SQL form of isGcsMediaExpired (config/media-store-config.ts): a GCS row whose
 * effective expiry max(createdAt + retention, gcsRetainUntil) is before `now`.
 * A legacy NULL gcsRetainUntil leaves only the createdAt window.
 */
const expiredGcsMediaWhere = (now: Date) => ({
    fileUri: { [Op.ne]: null },
    createdAt: { [Op.lt]: new Date(now.getTime() - GCS_MEDIA_RETENTION_MS) },
    [Op.or]: [{ gcsRetainUntil: null }, { gcsRetainUntil: { [Op.lt]: now } }],
});

/** The complement among GCS rows: what the sweep at `now` would keep */
const liveGcsMediaWhere = (now: Date) => ({
    fileUri: { [Op.ne]: null },
    [Op.or]: [
        { createdAt: { [Op.gte]: new Date(now.getTime() - GCS_MEDIA_RETENTION_MS) } },
        { gcsRetainUntil: { [Op.gte]: now } },
    ],
});

/** GCS-backed rows past their effective expiry at `now` (read-only candidate list) */
export const listStaleGcsMediaCacheRows = async (
    now: Date
): Promise<StaleGcsMediaCacheRow[]> => {
    const rows = await MediaCache.findAll({
        where: expiredGcsMediaWhere(now),
        attributes: ['fileUniqueId', 'fileUri', 'blobPath'],
    });
    return rows.map((row) => ({
        fileUniqueId: row.fileUniqueId,
        fileUri: row.fileUri,
        blobPath: row.blobPath ?? null,
    }));
};

/**
 * Delete the listed rows that are still expired at `now`, and return exactly
 * those. The re-check and the delete share one write transaction, so a reuse
 * that renewed a row after it was listed keeps both the row and its object:
 * the caller deletes GCS objects only for the rows returned here.
 */
export const deleteExpiredGcsMediaCacheRows = async (
    ids: readonly string[],
    now: Date
): Promise<StaleGcsMediaCacheRow[]> => {
    if (ids.length === 0) return [];
    return withBusyRetry(
        () =>
            sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
                const rows = await MediaCache.findAll({
                    where: { ...expiredGcsMediaWhere(now), fileUniqueId: { [Op.in]: [...ids] } },
                    attributes: ['fileUniqueId', 'fileUri', 'blobPath'],
                    transaction,
                });
                if (rows.length === 0) return [];
                await MediaCache.destroy({
                    where: { fileUniqueId: { [Op.in]: rows.map((row) => row.fileUniqueId) } },
                    transaction,
                });
                return rows.map((row) => ({
                    fileUniqueId: row.fileUniqueId,
                    fileUri: row.fileUri,
                    blobPath: row.blobPath ?? null,
                }));
            }),
        `expired GCS media rows (${ids.length})`
    );
};

/**
 * Move one GCS row's retention to `until`, only while the row is still live at
 * `now`. Returns false when the row is gone or already expired: the sweep may
 * be deleting its object, so the caller must fetch and upload the media again
 * instead of reusing the reference.
 */
export const renewGcsMediaRetention = async (
    fileUniqueId: string,
    until: Date,
    now: Date
): Promise<boolean> => {
    const [updated] = await MediaCache.update(
        { gcsRetainUntil: until },
        { where: { ...liveGcsMediaWhere(now), fileUniqueId } }
    );
    return updated > 0;
};

/** Whether any row still references a gs:// URI (an upload that re-created it after a sweep) */
export const isGcsUriReferenced = async (fileUri: string): Promise<boolean> =>
    (await MediaCache.count({ where: { fileUri } })) > 0;

/**
 * Local entries (blob or inline) unused since `cutoff`. GCS rows are never
 * listed: deleting one here would orphan its object, so only the GCS sweep,
 * which deletes the object too, removes them.
 */
export const listStaleMediaCacheRows = async (cutoff: Date): Promise<StaleMediaCacheRow[]> => {
    const rows = await MediaCache.findAll({
        where: { lastUsedAt: { [Op.lt]: cutoff }, fileUri: null },
        attributes: ['fileUniqueId', 'blobPath'],
    });
    return rows.map((row) => ({
        fileUniqueId: row.fileUniqueId,
        blobPath: row.blobPath ?? null,
    }));
};

export const listStaleMediaCacheIds = async (cutoff: Date): Promise<string[]> =>
    (await listStaleMediaCacheRows(cutoff)).map((row) => row.fileUniqueId);

export const deleteMediaCacheByIds = async (ids: readonly string[]): Promise<number> => {
    if (ids.length === 0) return 0;
    return MediaCache.destroy({ where: { fileUniqueId: { [Op.in]: [...ids] } } });
};

/** Total declared bytes of all `media_cache` entries stored on local disk. */
export const getMediaBlobTotalBytes = async (): Promise<number> => {
    const rows = await sequelize.query<{ totalBytes: number | null }>(
        'SELECT COALESCE(SUM(COALESCE(sizeBytes, 0)), 0) AS totalBytes FROM media_cache WHERE blobPath IS NOT NULL',
        { type: QueryTypes.SELECT }
    );
    const total = Number(rows[0]?.totalBytes ?? 0);
    return Number.isFinite(total) && total > 0 ? total : 0;
};

/** Collect media keys referenced by a BotResponse's stored versions. */
const collectVersionMediaKeys = (response: BotResponse, target: Set<string>): void => {
    for (const version of response.getVersions()) {
        for (const item of version.media ?? []) {
            if (typeof item.mediaKey === 'string' && item.mediaKey !== '') {
                target.add(item.mediaKey);
            }
        }
        if (typeof version.fileMediaKey === 'string' && version.fileMediaKey !== '') {
            target.add(version.fileMediaKey);
        }
        const widgetKey = version.widget?.imageMediaKey;
        if (typeof widgetKey === 'string' && widgetKey !== '') {
            target.add(widgetKey);
        }
    }
};

/**
 * Media cache keys referenced by active (non-revoked) `share_links`.
 * Used by byte-budget LRU eviction so shared pages keep their media intact.
 */
export const listProtectedShareMediaKeys = async (): Promise<Set<string>> => {
    const protectedKeys = new Set<string>();
    const tables = await sequelize.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'share_links'",
        { type: QueryTypes.SELECT }
    );
    if (tables.length === 0) return protectedKeys;

    const activeShares = await sequelize.query<{
        kind: string;
        chatId: number;
        firstMessageId: number | null;
        rootId: number | null;
    }>(
        'SELECT kind, chatId, firstMessageId, rootId FROM share_links WHERE revokedAt IS NULL',
        { type: QueryTypes.SELECT }
    );
    if (activeShares.length === 0) return protectedKeys;

    const messageIdsByChat = new Map<number, Set<number>>();
    const addTarget = (chatId: number, messageId: number): void => {
        const set = messageIdsByChat.get(chatId);
        if (set === undefined) messageIdsByChat.set(chatId, new Set([messageId]));
        else set.add(messageId);
    };

    for (const share of activeShares) {
        if (share.kind === 'reply' && share.firstMessageId !== null) {
            addTarget(share.chatId, share.firstMessageId);
        } else if (share.kind === 'conversation' && share.rootId !== null) {
            const treeIds = await listConversationMessageIds(share.chatId, share.rootId);
            for (const messageId of treeIds) addTarget(share.chatId, messageId);
        }
    }

    for (const [chatId, messageIdSet] of messageIdsByChat) {
        const messageIds = [...messageIdSet];
        if (messageIds.length === 0) continue;

        const [responses, messageMediaRows, messages] = await Promise.all([
            BotResponse.findAll({
                where: { chatId, messageId: { [Op.in]: messageIds } },
                attributes: ['chatId', 'messageId', 'versions'],
            }),
            MessageMedia.findAll({
                where: { chatId, messageId: { [Op.in]: messageIds } },
                attributes: ['mediaKey'],
            }),
            Message.findAll({
                where: { chatId, messageId: { [Op.in]: messageIds }, fileUniqueId: { [Op.ne]: null } },
                attributes: ['fileUniqueId'],
            }),
        ]);

        for (const response of responses) collectVersionMediaKeys(response, protectedKeys);
        for (const row of messageMediaRows) {
            if (row.mediaKey !== '') protectedKeys.add(row.mediaKey);
        }
        for (const message of messages) {
            if (message.fileUniqueId !== null && message.fileUniqueId !== '') {
                protectedKeys.add(message.fileUniqueId);
            }
        }
    }

    return protectedKeys;
};

/**
 * Oldest on-disk `media_cache` entries eligible for byte-budget LRU eviction,
 * ordered by `lastUsedAt ASC` while protecting media created/used after
 * `protectedAfter` and media referenced by active `share_links`.
 */
export const listLruBlobEvictionCandidates = async (options: {
    readonly protectedAfter: Date;
    readonly excludedKeys?: ReadonlySet<string>;
    readonly limit: number;
}): Promise<LruBlobEvictionCandidate[]> => {
    const excluded = options.excludedKeys ?? new Set<string>();
    const where: Record<string, unknown> = {
        blobPath: { [Op.ne]: null },
        createdAt: { [Op.lt]: options.protectedAfter },
        lastUsedAt: { [Op.lt]: options.protectedAfter },
    };
    if (excluded.size > 0) {
        where.fileUniqueId = { [Op.notIn]: [...excluded] };
    }
    const rows = await MediaCache.findAll({
        where,
        attributes: ['fileUniqueId', 'blobPath', 'sizeBytes'],
        order: [['lastUsedAt', 'ASC']],
        limit: options.limit,
    });
    const candidates: LruBlobEvictionCandidate[] = [];
    for (const row of rows) {
        if (row.blobPath === null || row.blobPath === '') continue;
        candidates.push({
            fileUniqueId: row.fileUniqueId,
            blobPath: row.blobPath,
            sizeBytes: row.sizeBytes ?? 0,
        });
    }
    return candidates;
};

/** Every non-null `blobPath` currently referenced in `media_cache` (for orphan sweeping). */
export const listAllActiveBlobPaths = async (): Promise<Set<string>> => {
    const rows = await MediaCache.findAll({
        where: { blobPath: { [Op.ne]: null } },
        attributes: ['blobPath'],
    });
    const active = new Set<string>();
    for (const row of rows) {
        if (row.blobPath !== null && row.blobPath !== '') {
            active.add(row.blobPath);
        }
    }
    return active;
};

export const listStaleCustomEmojiAssetIds = async (cutoff: Date): Promise<string[]> => {
    const rows = await CustomEmojiAsset.findAll({
        where: { lastUsedAt: { [Op.lt]: cutoff } },
        attributes: ['customEmojiId'],
    });
    return rows.map((row) => row.customEmojiId);
};

export const deleteCustomEmojiAssetsByIds = async (ids: readonly string[]): Promise<number> =>
    CustomEmojiAsset.destroy({ where: { customEmojiId: { [Op.in]: [...ids] } } });

export const listStaleLinkPreviewUrls = async (cutoff: Date): Promise<string[]> => {
    const rows = await LinkPreviewCache.findAll({
        where: { lastUsedAt: { [Op.lt]: cutoff } },
        attributes: ['url'],
    });
    return rows.map((row) => row.url);
};

export const deleteLinkPreviewsByUrls = async (urls: readonly string[]): Promise<number> =>
    LinkPreviewCache.destroy({ where: { url: { [Op.in]: [...urls] } } });

export const listStaleTgMessageLinkUrls = async (cutoff: Date): Promise<string[]> => {
    const rows = await TgMessageLinkCache.findAll({
        where: { lastUsedAt: { [Op.lt]: cutoff } },
        attributes: ['url'],
    });
    return rows.map((row) => row.url);
};

export const deleteTgMessageLinksByUrls = async (urls: readonly string[]): Promise<number> =>
    TgMessageLinkCache.destroy({ where: { url: { [Op.in]: [...urls] } } });

export const listStaleWorkspaceFileIds = async (cutoff: Date): Promise<number[]> => {
    const rows = await WorkspaceFile.findAll({
        where: { lastUsedAt: { [Op.lt]: cutoff } },
        attributes: ['id'],
    });
    return rows.map((row) => row.id);
};

export const deleteStaleWorkspaceFilesByIds = async (
    ids: readonly number[],
    cutoff: Date
): Promise<number> =>
    WorkspaceFile.destroy({
        where: { id: { [Op.in]: [...ids] }, lastUsedAt: { [Op.lt]: cutoff } },
    });

export const listStaleSettingsAuditIds = async (cutoff: Date): Promise<number[]> => {
    const rows = await SettingsAudit.findAll({
        where: { createdAt: { [Op.lt]: cutoff } },
        attributes: ['id'],
    });
    return rows.map((row) => row.id);
};

export const deleteSettingsAuditByIds = async (ids: readonly number[]): Promise<number> =>
    SettingsAudit.destroy({ where: { id: { [Op.in]: [...ids] } } });
