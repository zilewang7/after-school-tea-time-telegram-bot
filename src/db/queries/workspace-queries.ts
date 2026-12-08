/**
 * Query helpers for `workspace_files`, isolated inside `src/db/`.
 */
import { Op } from '@sequelize/core';
import type { DbTransaction } from '../transaction.js';
import { WorkspaceFile } from '../workspaceFileDTO.js';

export const listWorkspaceRowsByConversationRoots = async (
    chatId: number,
    conversationRootIds: readonly number[]
): Promise<WorkspaceFile[]> => {
    if (conversationRootIds.length === 0) return [];
    return WorkspaceFile.findAll({
        where: { chatId, conversationRootId: { [Op.in]: [...conversationRootIds] } },
        attributes: ['conversationRootId', 'path', 'sizeBytes', 'summary', 'mimeType', 'updatedAt'],
        order: [['updatedAt', 'DESC'], ['path', 'ASC']],
    });
};

export const listWorkspaceContentRowsByPaths = async (
    chatId: number,
    conversationRootId: number,
    paths: readonly string[]
): Promise<WorkspaceFile[]> => {
    if (paths.length === 0) return [];
    return WorkspaceFile.findAll({
        where: { chatId, conversationRootId, path: { [Op.in]: [...paths] } },
        attributes: ['path', 'content'],
    });
};

export const touchWorkspaceFileRowIfStale = async (
    id: number,
    now: Date,
    staleBefore: Date
): Promise<void> => {
    await WorkspaceFile.update(
        { lastUsedAt: now },
        { where: { id, lastUsedAt: { [Op.lt]: staleBefore } } }
    );
};

export const computeWorkspaceUsageExcluding = async (
    chatId: number,
    conversationRootId: number,
    excludeId: number | null,
    transaction: DbTransaction
): Promise<{ fileCount: number; totalBytes: number; globalBytes: number }> => {
    const exclude = excludeId === null ? {} : { id: { [Op.ne]: excludeId } };
    const [fileCount, totalBytes, globalBytes] = await Promise.all([
        WorkspaceFile.count({ where: { chatId, conversationRootId, ...exclude }, transaction }),
        WorkspaceFile.sum('sizeBytes', { where: { chatId, conversationRootId, ...exclude }, transaction }),
        WorkspaceFile.sum('sizeBytes', { where: exclude, transaction }),
    ]);
    return {
        fileCount: Number(fileCount ?? 0),
        totalBytes: Number(totalBytes ?? 0),
        globalBytes: Number(globalBytes ?? 0),
    };
};

export interface WorkspaceStorageStats {
    readonly fileCount: number;
    readonly totalBytes: number;
}

/** Global `workspace_files` row count and total stored bytes for ops storage watermarks. */
export const getGlobalWorkspaceStorageStats = async (): Promise<WorkspaceStorageStats> => {
    const [fileCount, totalBytes] = await Promise.all([
        WorkspaceFile.count(),
        WorkspaceFile.sum('sizeBytes'),
    ]);
    return {
        fileCount: Number(fileCount ?? 0),
        totalBytes: Number(totalBytes ?? 0),
    };
};
