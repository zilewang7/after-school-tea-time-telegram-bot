/**
 * Retention cleanup queries isolated inside `src/db/`.
 *
 * Each helper performs a single bounded SELECT / DELETE / UPDATE so the caller
 * (`src/ingest/auto-save.ts`) can chunk writes, yield to the event loop, and
 * honor shutdown AbortSignals between batches.
 */
import { Op } from '@sequelize/core';
import { runInTransaction } from '../transaction.js';
import { BotResponse } from '../botResponseDTO.js';
import { CustomEmojiAsset } from '../customEmojiAssetDTO.js';
import { LinkPreviewCache } from '../linkPreviewCacheDTO.js';
import { MediaCache } from '../mediaCacheDTO.js';
import { MessageAttachment } from '../messageAttachmentDTO.js';
import { Message } from '../messageDTO.js';
import { MessageLink } from '../messageLinkDTO.js';
import { MessageRevision } from '../messageRevisionDTO.js';
import { SettingsAudit } from '../settingsAuditDTO.js';
import { TgMessageLinkCache } from '../tgMessageLinkCacheDTO.js';
import { WorkspaceFile } from '../workspaceFileDTO.js';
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

export const listStaleGcsMediaCacheRows = async (
    cutoff: Date
): Promise<Array<{ fileUniqueId: string; fileUri: string | null }>> => {
    const rows = await MediaCache.findAll({
        where: { fileUri: { [Op.ne]: null }, createdAt: { [Op.lt]: cutoff } },
    });
    return rows.map((row) => ({ fileUniqueId: row.fileUniqueId, fileUri: row.fileUri }));
};

export const listStaleMediaCacheIds = async (cutoff: Date): Promise<string[]> => {
    const rows = await MediaCache.findAll({
        where: { lastUsedAt: { [Op.lt]: cutoff } },
        attributes: ['fileUniqueId'],
    });
    return rows.map((row) => row.fileUniqueId);
};

export const deleteMediaCacheByIds = async (ids: readonly string[]): Promise<number> =>
    MediaCache.destroy({ where: { fileUniqueId: { [Op.in]: [...ids] } } });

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
