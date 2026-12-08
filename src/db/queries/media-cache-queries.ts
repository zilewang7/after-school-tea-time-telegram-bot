/**
 * Batch metadata lookups on `media_cache` and `link_preview_cache`.
 */
import { Op } from '@sequelize/core';
import { LinkPreviewCache } from '../linkPreviewCacheDTO.js';
import { MediaCache } from '../mediaCacheDTO.js';

export interface MediaCacheMetadataRow {
    readonly fileUniqueId: string;
    readonly mime: string;
    readonly sizeBytes: number | null;
}

export interface LinkPreviewMediaItemsRow {
    readonly url: string;
    readonly mediaItems: string | null;
}

export const listMediaCacheMetadataByKeys = async (
    fileUniqueIds: readonly string[]
): Promise<MediaCacheMetadataRow[]> => {
    if (fileUniqueIds.length === 0) return [];
    const rows = await MediaCache.findAll({
        where: { fileUniqueId: { [Op.in]: [...fileUniqueIds] } },
        attributes: ['fileUniqueId', 'mime', 'sizeBytes'],
    });
    return rows.map((row) => ({
        fileUniqueId: row.fileUniqueId,
        mime: row.mime,
        sizeBytes: row.sizeBytes ?? null,
    }));
};

export const listLinkPreviewMediaItemsByUrls = async (
    urls: readonly string[]
): Promise<LinkPreviewMediaItemsRow[]> => {
    if (urls.length === 0) return [];
    const rows = await LinkPreviewCache.findAll({
        where: { url: { [Op.in]: [...urls] } },
        attributes: ['url', 'mediaItems'],
    });
    return rows.map((row) => ({
        url: row.url,
        mediaItems: row.mediaItems,
    }));
};

export interface MediaCacheStorageStats {
    readonly rowCount: number;
    readonly totalBytes: number;
}

/** Global `media_cache` row count and total recorded bytes for ops storage watermarks. */
export const getMediaCacheStorageStats = async (): Promise<MediaCacheStorageStats> => {
    const [rowCount, totalBytes] = await Promise.all([
        MediaCache.count(),
        MediaCache.sum('sizeBytes'),
    ]);
    return {
        rowCount: Number(rowCount ?? 0),
        totalBytes: Number(totalBytes ?? 0),
    };
};
