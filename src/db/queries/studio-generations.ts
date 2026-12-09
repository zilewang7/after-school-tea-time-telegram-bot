/**
 * Raw SQL persistence for `studio_generations` (Phase 3 Slice 3B).
 *
 * Keeps 30-day job & gallery metadata in SQLite while generated binary media
 * lives in `MediaBlobStore` / `media_cache` (referenced by `mediaRefsJson`).
 */
import { QueryTypes } from '@sequelize/core';
import type { StudioEngine, StudioJobStatus, StudioMediaKind } from '../../shared/contracts/studio/studio.js';
import { sequelize } from '../config.js';

export const STUDIO_GENERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface StudioStoredMediaRef {
    readonly mediaKey: string;
    readonly mimeType: string;
    readonly sizeBytes: number | null;
    readonly fileName: string | null;
}

export interface StudioGenerationRow {
    readonly id: number;
    readonly jobId: string;
    readonly chatId: number;
    readonly creatorUserId: number;
    readonly kind: StudioMediaKind;
    readonly engine: StudioEngine;
    readonly workflowId: string;
    readonly workflowName: string;
    readonly prompt: string;
    readonly expandedPrompt: string | null;
    readonly negativePrompt: string | null;
    readonly negativeOverride: boolean;
    readonly referenceMessagesJson: string | null;
    readonly optionsJson: string;
    readonly spoiler: boolean;
    readonly status: StudioJobStatus;
    readonly errorMessage: string | null;
    readonly sentMessageId: number | null;
    readonly mediaRefsJson: string | null;
    readonly createdAt: string;
    readonly finishedAt: string | null;
}

export interface NewStudioGenerationInput {
    readonly jobId: string;
    readonly chatId: number;
    readonly creatorUserId: number;
    readonly kind: StudioMediaKind;
    readonly engine: StudioEngine;
    readonly workflowId: string;
    readonly workflowName: string;
    readonly prompt: string;
    readonly expandedPrompt?: string | null;
    readonly negativePrompt?: string | null;
    readonly negativeOverride?: boolean;
    readonly referenceMessagesJson?: string | null;
    readonly optionsJson: string;
    readonly spoiler: boolean;
    readonly status: StudioJobStatus;
    readonly createdAt: string;
}

export interface StudioGenerationUpdateInput {
    readonly status?: StudioJobStatus;
    readonly expandedPrompt?: string | null;
    readonly optionsJson?: string;
    readonly errorMessage?: string | null;
    readonly sentMessageId?: number | null;
    readonly mediaRefsJson?: string | null;
    readonly finishedAt?: string | null;
}

export interface StudioGalleryFilter {
    readonly chatId: number;
    readonly kind?: StudioMediaKind;
    readonly creatorUserId?: number;
    readonly beforeId?: number;
    readonly limit: number;
}

export interface StudioGalleryPage {
    readonly rows: readonly StudioGenerationRow[];
    readonly nextBeforeId: number | null;
}

interface RawStudioRow {
    id: number;
    jobId: string;
    chatId: number;
    creatorUserId: number;
    kind: string;
    engine: string;
    workflowId: string;
    workflowName: string;
    prompt: string;
    expandedPrompt: string | null;
    negativePrompt: string | null;
    negativeOverride: number;
    referenceMessagesJson: string | null;
    optionsJson: string;
    spoiler: number;
    status: string;
    errorMessage: string | null;
    sentMessageId: number | null;
    mediaRefsJson: string | null;
    createdAt: string;
    finishedAt: string | null;
}

const COLUMNS = `id, jobId, chatId, creatorUserId, kind, engine, workflowId, workflowName,
    prompt, expandedPrompt, negativePrompt, negativeOverride, referenceMessagesJson, optionsJson, spoiler,
    status, errorMessage, sentMessageId, mediaRefsJson, createdAt, finishedAt`;

const normalizeKind = (raw: string): StudioMediaKind => (raw === 'video' ? 'video' : 'image');

const normalizeEngine = (raw: string): StudioEngine => {
    if (raw === 'picbanana' || raw === 'picgpt' || raw === 'picgrok') return raw;
    return 'comfy';
};

const normalizeStatus = (raw: string): StudioJobStatus => {
    if (raw === 'queued' || raw === 'running' || raw === 'succeeded' || raw === 'failed' || raw === 'cancelled') {
        return raw;
    }
    return 'failed';
};

const toRow = (raw: RawStudioRow): StudioGenerationRow => ({
    id: raw.id,
    jobId: raw.jobId,
    chatId: raw.chatId,
    creatorUserId: raw.creatorUserId,
    kind: normalizeKind(raw.kind),
    engine: normalizeEngine(raw.engine),
    workflowId: raw.workflowId,
    workflowName: raw.workflowName,
    prompt: raw.prompt,
    expandedPrompt: raw.expandedPrompt ?? null,
    negativePrompt: raw.negativePrompt ?? null,
    negativeOverride: raw.negativeOverride !== 0,
    referenceMessagesJson: raw.referenceMessagesJson ?? null,
    optionsJson: raw.optionsJson,
    spoiler: raw.spoiler !== 0,
    status: normalizeStatus(raw.status),
    errorMessage: raw.errorMessage ?? null,
    sentMessageId: raw.sentMessageId ?? null,
    mediaRefsJson: raw.mediaRefsJson ?? null,
    createdAt: raw.createdAt,
    finishedAt: raw.finishedAt ?? null,
});

export const insertStudioGeneration = async (
    input: NewStudioGenerationInput
): Promise<StudioGenerationRow> => {
    await sequelize.query(
        `INSERT INTO studio_generations (
            jobId, chatId, creatorUserId, kind, engine, workflowId, workflowName,
            prompt, expandedPrompt, negativePrompt, negativeOverride, referenceMessagesJson, optionsJson,
            spoiler, status, errorMessage, sentMessageId, mediaRefsJson, createdAt, finishedAt
        ) VALUES (
            :jobId, :chatId, :creatorUserId, :kind, :engine, :workflowId, :workflowName,
            :prompt, :expandedPrompt, :negativePrompt, :negativeOverride, :referenceMessagesJson, :optionsJson,
            :spoiler, :status, NULL, NULL, NULL, :createdAt, NULL
        )`,
        {
            replacements: {
                jobId: input.jobId,
                chatId: input.chatId,
                creatorUserId: input.creatorUserId,
                kind: input.kind,
                engine: input.engine,
                workflowId: input.workflowId,
                workflowName: input.workflowName,
                prompt: input.prompt,
                expandedPrompt: input.expandedPrompt ?? null,
                negativePrompt: input.negativePrompt ?? null,
                negativeOverride: input.negativeOverride === true ? 1 : 0,
                referenceMessagesJson: input.referenceMessagesJson ?? null,
                optionsJson: input.optionsJson,
                spoiler: input.spoiler ? 1 : 0,
                status: input.status,
                createdAt: input.createdAt,
            },
        }
    );
    const created = await findStudioGenerationByJobId(input.chatId, input.jobId);
    if (created === null) {
        throw new Error(`Failed to read back inserted studio generation ${input.jobId}`);
    }
    return created;
};

export const findStudioGenerationByJobId = async (
    chatId: number,
    jobId: string
): Promise<StudioGenerationRow | null> => {
    const rows = await sequelize.query<RawStudioRow>(
        `SELECT ${COLUMNS} FROM studio_generations WHERE chatId = :chatId AND jobId = :jobId LIMIT 1`,
        {
            type: QueryTypes.SELECT,
            replacements: { chatId, jobId },
        }
    );
    const row = rows[0];
    return row === undefined ? null : toRow(row);
};

export const updateStudioGeneration = async (
    chatId: number,
    jobId: string,
    patch: StudioGenerationUpdateInput
): Promise<StudioGenerationRow | null> => {
    const sets: string[] = [];
    const replacements: Record<string, unknown> = { chatId, jobId };

    if (patch.status !== undefined) {
        sets.push('status = :status');
        replacements.status = patch.status;
    }
    if (patch.expandedPrompt !== undefined) {
        sets.push('expandedPrompt = :expandedPrompt');
        replacements.expandedPrompt = patch.expandedPrompt;
    }
    if (patch.optionsJson !== undefined) {
        sets.push('optionsJson = :optionsJson');
        replacements.optionsJson = patch.optionsJson;
    }
    if (patch.errorMessage !== undefined) {
        sets.push('errorMessage = :errorMessage');
        replacements.errorMessage = patch.errorMessage;
    }
    if (patch.sentMessageId !== undefined) {
        sets.push('sentMessageId = :sentMessageId');
        replacements.sentMessageId = patch.sentMessageId;
    }
    if (patch.mediaRefsJson !== undefined) {
        sets.push('mediaRefsJson = :mediaRefsJson');
        replacements.mediaRefsJson = patch.mediaRefsJson;
    }
    if (patch.finishedAt !== undefined) {
        sets.push('finishedAt = :finishedAt');
        replacements.finishedAt = patch.finishedAt;
    }

    if (sets.length > 0) {
        await sequelize.query(
            `UPDATE studio_generations SET ${sets.join(', ')} WHERE chatId = :chatId AND jobId = :jobId`,
            { replacements }
        );
    }
    return findStudioGenerationByJobId(chatId, jobId);
};

export const countActiveStudioJobsForUser = async (creatorUserId: number): Promise<number> => {
    const rows = await sequelize.query<{ count: number }>(
        `SELECT COUNT(*) AS count FROM studio_generations
          WHERE creatorUserId = :creatorUserId AND status IN ('queued', 'running')`,
        {
            type: QueryTypes.SELECT,
            replacements: { creatorUserId },
        }
    );
    return Number(rows[0]?.count ?? 0);
};

export const listStudioGenerations = async (filter: StudioGalleryFilter): Promise<StudioGalleryPage> => {
    const where: string[] = ['chatId = :chatId'];
    const replacements: Record<string, unknown> = {
        chatId: filter.chatId,
        limit: filter.limit + 1,
    };
    if (filter.kind !== undefined) {
        where.push('kind = :kind');
        replacements.kind = filter.kind;
    }
    if (filter.creatorUserId !== undefined) {
        where.push('creatorUserId = :creatorUserId');
        replacements.creatorUserId = filter.creatorUserId;
    }
    if (filter.beforeId !== undefined) {
        where.push('id < :beforeId');
        replacements.beforeId = filter.beforeId;
    }

    const rows = await sequelize.query<RawStudioRow>(
        `SELECT ${COLUMNS}
           FROM studio_generations
          WHERE ${where.join(' AND ')}
          ORDER BY id DESC
          LIMIT :limit`,
        {
            type: QueryTypes.SELECT,
            replacements,
        }
    );

    const hasMore = rows.length > filter.limit;
    const pageRows = (hasMore ? rows.slice(0, filter.limit) : rows).map(toRow);
    const last = pageRows.at(-1);
    return {
        rows: pageRows,
        nextBeforeId: hasMore && last !== undefined ? last.id : null,
    };
};

/** Purge studio metadata rows older than the 30-day retention window. */
export const purgeExpiredStudioGenerations = async (nowMs: number = Date.now()): Promise<number> => {
    const cutoff = new Date(nowMs - STUDIO_GENERATION_RETENTION_MS).toISOString();
    const rows = await sequelize.query<{ count: number }>(
        'SELECT COUNT(*) AS count FROM studio_generations WHERE createdAt < :cutoff',
        { type: QueryTypes.SELECT, replacements: { cutoff } }
    );
    const count = Number(rows[0]?.count ?? 0);
    if (count === 0) return 0;
    await sequelize.query('DELETE FROM studio_generations WHERE createdAt < :cutoff', {
        replacements: { cutoff },
    });
    return count;
};
