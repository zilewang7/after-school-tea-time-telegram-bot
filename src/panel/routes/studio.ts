/**
 * Visual creation studio routes (Phase 3 Slice 3B):
 * - GET  /api/chats/:chatId/studio/meta
 * - POST /api/chats/:chatId/studio/generate      (202 async, member-only, Owner-only for paid cloud engines)
 * - GET  /api/chats/:chatId/studio/jobs/:jobId
 * - POST /api/chats/:chatId/studio/jobs/:jobId/cancel
 * - GET  /api/chats/:chatId/studio/gallery
 *
 * Reference images are restricted to `referenceMessages` (stored chat media in
 * the same chat) so requests stay within the 32 KB JSON body limit. Generated
 * outputs are persisted to `MediaBlobStore` via `putCachedMedia` and served
 * through `/m/:token`.
 */
import { randomUUID } from 'node:crypto';
import type { Api } from 'grammy';
import { InputFile } from 'grammy';
import type { Hono } from 'hono';
import type { ImageReference } from '../../ai/image-generation/generate-image.js';
import { sniffImageMime } from '../../ai/image-generation/image-mime.js';
import {
    countActiveStudioJobsForUser,
    findStudioGenerationByJobId,
    insertStudioGeneration,
    listStudioGenerations,
    updateStudioGeneration,
    type StudioGenerationRow,
    type StudioStoredMediaRef,
} from '../../db/queries/studio-generations.js';
import { findTelegramUsersByIds } from '../../db/queries/user-queries.js';
import { buildGenerationRequest } from '../../reply/commands/pic-request-builder.js';
import { buildVideoRequest, planVideoGeneration } from '../../reply/commands/vid-request-builder.js';
import { getChatSettings } from '../../services/chat-settings-service.js';
import {
    checkHealth,
    downloadResult,
    fetchGeneration,
    isComfyConfigured,
    listWorkflows,
    mediaKindOfWorkflow,
    resultsOf,
    submitGeneration,
    type ComfyWorkflow,
    type GenerationJob,
    type GenerationMediaKind,
    type GenerationRequest,
    type HealthReport,
} from '../../services/comfy-forward-service.js';
import {
    getCachedMediaMetadata,
    putCachedMedia,
    readCachedMediaBytes,
} from '../../services/media-cache-service.js';
import { panelEventBus, type PanelEventBus } from '../../services/panel-event-bus.js';
import type { MediaAttachment } from '../../shared/contracts/core/common.js';
import {
    isCloudStudioEngine,
    STUDIO_GALLERY_LIMIT_DEFAULT,
    STUDIO_GALLERY_LIMIT_MAX,
    type CloudStudioEngine,
    type StudioCancelResponse,
    type StudioGalleryResponse,
    type StudioGenerationItemView,
    type StudioJobResponse,
    type StudioMediaKind,
    type StudioMetaResponse,
    type StudioReferenceMessage,
    type StudioWorkflowKind,
    type StudioWorkflowView,
} from '../../shared/contracts/studio/studio.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv } from '../context.js';
import { PanelError } from '../errors.js';
import { isJsonRecord } from '../json.js';
import { resolveMessageMedia } from '../media/media-content.js';
import {
    invalid,
    parseChatId,
    parseOptionalPositiveInteger,
    readJsonObject,
} from '../request.js';
import type { SignedMediaSigner } from '../share/signed-media.js';
import { requireMember } from './conversation-params.js';
import { parseStudioGenerateBody, STUDIO_LIMITS } from './studio-body.js';
import {
    cloudEngineLabelOf,
    createDefaultStudioCloudClient,
    type StudioCloudClient,
} from './studio-cloud.js';

export type { StudioCloudClient };

const HEALTH_CACHE_TTL_MS = 5_000;
const STUDIO_RATE_LIMIT_MAX = 6;
const STUDIO_RATE_LIMIT_WINDOW_MS = 10 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLL_DURATION_MS = 15 * 60_000;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;

export interface StudioComfyClient {
    readonly isConfigured: () => boolean;
    readonly checkHealth: () => Promise<HealthReport>;
    readonly listWorkflows: () => Promise<ComfyWorkflow[]>;
    readonly submitGeneration: (request: GenerationRequest) => Promise<string>;
    readonly fetchGeneration: (remoteJobId: string) => Promise<GenerationJob>;
    readonly downloadResult: (kind: GenerationMediaKind, remoteJobId: string, index: number) => Promise<Buffer>;
}

export interface StudioRouteDeps {
    readonly mediaSigner: SignedMediaSigner;
    readonly botApi?: Api | null;
    readonly bus?: PanelEventBus;
    readonly now?: () => number;
    readonly comfy?: StudioComfyClient;
    readonly cloud?: StudioCloudClient;
    readonly rateLimit?: { readonly limit: number; readonly windowMs: number };
    readonly pollIntervalMs?: number;
    readonly maxPollDurationMs?: number;
}

interface StudioJobRuntimeProgress {
    readonly progress: number | null;
    readonly stage: string | null;
    readonly queuePosition: number | null;
}

const defaultComfyClient: StudioComfyClient = {
    isConfigured: isComfyConfigured,
    checkHealth,
    listWorkflows,
    submitGeneration,
    fetchGeneration,
    downloadResult,
};

const normalizeWorkflowKind = (kind: string): StudioWorkflowKind => {
    if (
        kind === 'text-to-image' ||
        kind === 'image-edit' ||
        kind === 'text-to-video' ||
        kind === 'image-to-video' ||
        kind === 'reference-to-video'
    ) {
        return kind;
    }
    return kind.endsWith('-to-video') ? 'text-to-video' : 'text-to-image';
};

const sanitizeDefaultOptions = (raw: Record<string, unknown>): Record<string, number | string | boolean> => {
    const out: Record<string, number | string | boolean> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
            out[key] = value;
        }
    }
    return out;
};

const toWorkflowView = (workflow: ComfyWorkflow): StudioWorkflowView => ({
    id: workflow.id,
    name: workflow.name,
    kind: normalizeWorkflowKind(workflow.kind),
    mediaKind: mediaKindOfWorkflow(workflow.kind),
    inputImageRequired: workflow.input_image_required,
    acceptedInputs: workflow.accepted_inputs ?? (workflow.input_image_required ? ['input_image'] : []),
    defaultOptions: sanitizeDefaultOptions(workflow.default_options),
});

const parseStoredOptions = (json: string): Record<string, number | string | boolean> => {
    try {
        const parsed: unknown = JSON.parse(json);
        if (!isJsonRecord(parsed)) return {};
        return sanitizeDefaultOptions(parsed);
    } catch {
        return {};
    }
};

const parseStoredMediaRefs = (json: string | null): StudioStoredMediaRef[] => {
    if (json === null || json === '') return [];
    try {
        const parsed: unknown = JSON.parse(json);
        if (!Array.isArray(parsed)) return [];
        const refs: StudioStoredMediaRef[] = [];
        for (const item of parsed) {
            if (!isJsonRecord(item)) continue;
            if (typeof item.mediaKey !== 'string' || typeof item.mimeType !== 'string') continue;
            refs.push({
                mediaKey: item.mediaKey,
                mimeType: item.mimeType,
                sizeBytes: typeof item.sizeBytes === 'number' ? item.sizeBytes : null,
                fileName: typeof item.fileName === 'string' ? item.fileName : null,
            });
        }
        return refs;
    } catch {
        return [];
    }
};

const displayNameOfUser = (
    userId: number,
    usersById: ReadonlyMap<number, { readonly firstName?: string | null; readonly lastName?: string | null; readonly username?: string | null }>
): string => {
    const user = usersById.get(userId);
    if (user === undefined) return `用户 #${userId}`;
    const full = [user.firstName, user.lastName].filter((part): part is string => Boolean(part?.trim())).join(' ');
    if (full !== '') return full;
    if (user.username !== undefined && user.username !== null && user.username !== '') {
        return `@${user.username}`;
    }
    return `用户 #${userId}`;
};

const parseStoredReferenceMessages = (json: string | null): StudioReferenceMessage[] => {
    if (json === null || json === '') return [];
    try {
        const parsed: unknown = JSON.parse(json);
        if (!Array.isArray(parsed)) return [];
        const refs: StudioReferenceMessage[] = [];
        for (const item of parsed) {
            if (!isJsonRecord(item)) continue;
            const slot = item.slot;
            const messageId = item.messageId;
            if (
                (slot !== 'input_image' &&
                    slot !== 'first_frame' &&
                    slot !== 'last_frame' &&
                    slot !== 'reference_images') ||
                typeof messageId !== 'number' ||
                !Number.isSafeInteger(messageId) ||
                messageId < 1
            ) {
                continue;
            }
            const mediaIndex =
                typeof item.mediaIndex === 'number' && Number.isSafeInteger(item.mediaIndex) && item.mediaIndex >= 0
                    ? item.mediaIndex
                    : undefined;
            refs.push({
                slot,
                messageId,
                ...(mediaIndex === undefined ? {} : { mediaIndex }),
            });
        }
        return refs;
    } catch {
        return [];
    }
};

const hydrateStudioItemView = async (
    row: StudioGenerationRow,
    viewer: { readonly userId: number; readonly isOwner: boolean },
    creatorName: string,
    mediaSigner: SignedMediaSigner,
    runtime: StudioJobRuntimeProgress | null = null
): Promise<StudioGenerationItemView> => {
    const storedRefs = parseStoredMediaRefs(row.mediaRefsJson);
    const media: MediaAttachment[] = [];
    let expired = false;

    for (const ref of storedRefs) {
        const meta = await getCachedMediaMetadata(ref.mediaKey);
        const available = meta !== null && (meta.blobAvailable || meta.fileUri !== null || (await readCachedMediaBytes(ref.mediaKey)) !== null);
        if (!available) {
            expired = true;
            continue;
        }
        const signed = mediaSigner.sign({
            chatId: row.chatId,
            messageId: 0,
            kind: 'cache',
            mediaKey: ref.mediaKey,
        });
        media.push({
            kind: ref.mimeType.startsWith('video/') ? 'video' : 'image',
            mimeType: ref.mimeType,
            sizeBytes: meta.sizeBytes ?? ref.sizeBytes,
            fileName: ref.fileName,
            url: signed.path,
        });
    }

    const canCancel =
        (row.status === 'queued' || row.status === 'running') &&
        (viewer.isOwner || row.creatorUserId === viewer.userId);
    const isActive = row.status === 'queued' || row.status === 'running';
    const progress =
        row.status === 'succeeded' ? 100 : isActive ? (runtime?.progress ?? null) : null;
    const stage = isActive ? (runtime?.stage ?? null) : null;
    const queuePosition = row.status === 'queued' ? (runtime?.queuePosition ?? null) : null;

    return {
        id: row.id,
        jobId: row.jobId,
        chatId: row.chatId,
        creatorUserId: row.creatorUserId,
        creatorName,
        kind: row.kind,
        engine: row.engine,
        workflowId: row.workflowId,
        workflowName: row.workflowName,
        prompt: row.prompt,
        expandedPrompt: row.expandedPrompt,
        negativePrompt: row.negativePrompt,
        negativePromptOverride: row.negativeOverride,
        replaceNegative: row.negativeOverride,
        referenceMessages: parseStoredReferenceMessages(row.referenceMessagesJson),
        options: parseStoredOptions(row.optionsJson),
        spoiler: row.spoiler,
        status: row.status,
        progress,
        stage,
        queuePosition,
        errorMessage: row.errorMessage,
        media,
        mediaExpired: storedRefs.length > 0 && expired,
        sentMessageId: row.sentMessageId,
        createdAt: row.createdAt,
        finishedAt: row.finishedAt,
        canCancel,
    };
};

const loadReferenceMessageBuffers = async (
    chatId: number,
    references: readonly StudioReferenceMessage[]
): Promise<ImageReference[]> => {
    const ordered: StudioReferenceMessage[] = [
        ...references.filter((ref) => ref.slot === 'first_frame'),
        ...references.filter((ref) => ref.slot === 'last_frame'),
        ...references.filter((ref) => ref.slot === 'input_image'),
        ...references.filter((ref) => ref.slot === 'reference_images'),
    ];
    const images: ImageReference[] = [];
    for (const ref of ordered) {
        const resolved = await resolveMessageMedia(chatId, ref.messageId, ref.mediaIndex ?? 0);
        if (resolved === null || resolved.kind !== 'image') {
            throw invalid(`参考消息 #${ref.messageId} 不存在或不包含可用图片`);
        }
        let bytes = resolved.inlineData;
        if (bytes === null && resolved.cacheKey !== undefined && resolved.cacheKey !== null) {
            bytes = await readCachedMediaBytes(resolved.cacheKey);
        }
        if (bytes === null || bytes.length === 0) {
            throw invalid(`参考消息 #${ref.messageId} 的图片已过期或不可读取`);
        }
        const mimeType = sniffImageMime(bytes) ?? resolved.mimeType ?? 'image/png';
        images.push({ data: bytes, mimeType });
    }
    return images;
};

const sleepWithAbort = (ms: number, signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
        if (signal.aborted) {
            resolve(false);
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve(false);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        timer.unref();
        signal.addEventListener('abort', onAbort, { once: true });
    });

const mimeTypeOfOutput = (kind: StudioMediaKind, filename: string): string => {
    const lowered = filename.toLowerCase();
    if (kind === 'video') return lowered.endsWith('.webm') ? 'video/webm' : 'video/mp4';
    if (lowered.endsWith('.jpg') || lowered.endsWith('.jpeg')) return 'image/jpeg';
    if (lowered.endsWith('.webp')) return 'image/webp';
    return 'image/png';
};

export const registerStudioRoutes = (app: Hono<PanelEnv>, deps: StudioRouteDeps): void => {
    const comfy = deps.comfy ?? defaultComfyClient;
    const cloud = deps.cloud ?? createDefaultStudioCloudClient();
    const bus = deps.bus ?? panelEventBus;
    const now = deps.now ?? Date.now;
    const rateLimitMax = deps.rateLimit?.limit ?? STUDIO_RATE_LIMIT_MAX;
    const rateLimitWindowMs = deps.rateLimit?.windowMs ?? STUDIO_RATE_LIMIT_WINDOW_MS;
    const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxPollDurationMs = deps.maxPollDurationMs ?? DEFAULT_MAX_POLL_DURATION_MS;

    let cachedHealth: { readonly atMs: number; readonly report: HealthReport } | null = null;
    const submitTimestampsByUser = new Map<number, number[]>();
    const activeJobControllers = new Map<string, AbortController>();
    const activeJobRuntime = new Map<string, StudioJobRuntimeProgress>();

    const getDebouncedHealth = async (): Promise<{ readonly report: HealthReport; readonly checkedAt: string }> => {
        const atMs = now();
        if (cachedHealth !== null && atMs - cachedHealth.atMs < HEALTH_CACHE_TTL_MS) {
            return { report: cachedHealth.report, checkedAt: new Date(cachedHealth.atMs).toISOString() };
        }
        const report = comfy.isConfigured()
            ? await comfy.checkHealth()
            : { ok: false, reason: '生成服务未配置' };
        cachedHealth = { atMs, report };
        return { report, checkedAt: new Date(atMs).toISOString() };
    };

    const enforceSubmitRateLimit = (userId: number): void => {
        const atMs = now();
        const cutoff = atMs - rateLimitWindowMs;
        const recent = (submitTimestampsByUser.get(userId) ?? []).filter((ts) => ts > cutoff);
        if (recent.length >= rateLimitMax) {
            const oldest = recent[0] ?? atMs;
            const retryAfterSeconds = Math.max(1, Math.ceil((oldest + rateLimitWindowMs - atMs) / 1000));
            throw new PanelError('rate_limited', '提交生成过于频繁，请稍后再试', { retryAfterSeconds });
        }
        recent.push(atMs);
        submitTimestampsByUser.set(userId, recent);
    };

    const emitJobStatus = (
        chatId: number,
        jobId: string,
        kind: StudioMediaKind,
        status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled',
        extra: {
            readonly progress?: number | null;
            readonly stage?: string | null;
            readonly queuePosition?: number | null;
            readonly errorMessage?: string | null;
            readonly mediaCount?: number;
        } = {}
    ): void => {
        bus.emit({
            topic: 'studio',
            type: 'studio.job',
            chatId,
            payload: {
                chatId,
                jobId,
                kind,
                status,
                ...(extra.progress !== undefined ? { progress: extra.progress } : {}),
                ...(extra.stage !== undefined ? { stage: extra.stage } : {}),
                ...(extra.queuePosition !== undefined ? { queuePosition: extra.queuePosition } : {}),
                ...(extra.errorMessage !== undefined ? { errorMessage: extra.errorMessage } : {}),
                ...(extra.mediaCount !== undefined ? { mediaCount: extra.mediaCount } : {}),
            },
        });
    };

    const runBackgroundJob = async (input: {
        readonly chatId: number;
        readonly jobId: string;
        readonly kind: StudioMediaKind;
        readonly request: GenerationRequest;
        readonly spoiler: boolean;
        readonly deliverToChat: boolean;
        readonly controller: AbortController;
    }): Promise<void> => {
        const { chatId, jobId, kind, request, spoiler, deliverToChat, controller } = input;
        const deadlineMs = now() + maxPollDurationMs;

        try {
            if (controller.signal.aborted) return;

            const remoteJobId = await comfy.submitGeneration(request);
            if (controller.signal.aborted) return;

            let currentStatus: 'queued' | 'running' = 'queued';
            let finishedJob: GenerationJob | null = null;

            while (!controller.signal.aborted) {
                const polled = await comfy.fetchGeneration(remoteJobId);
                if (controller.signal.aborted) return;

                const previousRuntime = activeJobRuntime.get(jobId) ?? {
                    progress: null,
                    stage: null,
                    queuePosition: null,
                };

                if (polled.status === 'queued') {
                    const nextQueuePosition = polled.queuePosition ?? previousRuntime.queuePosition;
                    const nextStage = polled.stage ?? previousRuntime.stage ?? 'queued';
                    const changed =
                        nextQueuePosition !== previousRuntime.queuePosition ||
                        nextStage !== previousRuntime.stage;
                    if (changed) {
                        const nextRuntime: StudioJobRuntimeProgress = {
                            progress: null,
                            stage: nextStage,
                            queuePosition: nextQueuePosition,
                        };
                        activeJobRuntime.set(jobId, nextRuntime);
                        emitJobStatus(chatId, jobId, kind, 'queued', nextRuntime);
                    }
                } else if (polled.status === 'running') {
                    const transitioned = currentStatus !== 'running';
                    if (transitioned) {
                        currentStatus = 'running';
                        await updateStudioGeneration(chatId, jobId, { status: 'running' });
                    }
                    const nextProgress = polled.progress ?? previousRuntime.progress;
                    const nextStage = polled.stage ?? (transitioned ? null : previousRuntime.stage);
                    const changed =
                        transitioned ||
                        nextProgress !== previousRuntime.progress ||
                        nextStage !== previousRuntime.stage ||
                        previousRuntime.queuePosition !== null;
                    if (changed) {
                        const nextRuntime: StudioJobRuntimeProgress = {
                            progress: nextProgress,
                            stage: nextStage,
                            queuePosition: null,
                        };
                        activeJobRuntime.set(jobId, nextRuntime);
                        emitJobStatus(chatId, jobId, kind, 'running', nextRuntime);
                    }
                } else if (polled.status === 'succeeded') {
                    if (currentStatus !== 'running') {
                        currentStatus = 'running';
                        await updateStudioGeneration(chatId, jobId, { status: 'running' });
                        const downloadingRuntime: StudioJobRuntimeProgress = {
                            progress: polled.progress ?? null,
                            stage: 'downloading',
                            queuePosition: null,
                        };
                        activeJobRuntime.set(jobId, downloadingRuntime);
                        emitJobStatus(chatId, jobId, kind, 'running', downloadingRuntime);
                    }
                    finishedJob = polled;
                    break;
                } else if (polled.status === 'failed') {
                    throw new Error(polled.error ?? '生成任务失败');
                }

                if (now() >= deadlineMs) {
                    throw new Error('生成任务超时');
                }
                const slept = await sleepWithAbort(pollIntervalMs, controller.signal);
                if (!slept) return;
            }

            if (finishedJob === null || controller.signal.aborted) return;

            const outputs = resultsOf(finishedJob, kind);
            if (outputs.length === 0) {
                throw new Error('生成任务未返回任何媒体结果');
            }

            const storedRefs: StudioStoredMediaRef[] = [];
            let firstBytes: Buffer | null = null;
            let firstFileName = kind === 'video' ? 'studio.mp4' : 'studio.png';

            for (const output of outputs) {
                if (controller.signal.aborted) return;
                const bytes = await comfy.downloadResult(kind, remoteJobId, output.index);
                const mimeType = mimeTypeOfOutput(kind, output.filename);
                const mediaKey = `studio:${jobId}:${output.index}`;
                await putCachedMedia({
                    fileUniqueId: mediaKey,
                    mime: mimeType,
                    kind: kind === 'video' ? 'video' : 'photo',
                    data: bytes,
                    sizeBytes: bytes.length,
                });
                storedRefs.push({
                    mediaKey,
                    mimeType,
                    sizeBytes: bytes.length,
                    fileName: output.filename,
                });
                if (firstBytes === null) {
                    firstBytes = bytes;
                    firstFileName = output.filename;
                }
            }

            let sentMessageId: number | null = null;
            if (deliverToChat && deps.botApi !== undefined && deps.botApi !== null && firstBytes !== null) {
                try {
                    const sent =
                        kind === 'video'
                            ? await deps.botApi.sendVideo(chatId, new InputFile(firstBytes, firstFileName), {
                                  has_spoiler: spoiler,
                              })
                            : await deps.botApi.sendPhoto(chatId, new InputFile(firstBytes, firstFileName), {
                                  has_spoiler: spoiler,
                              });
                    sentMessageId = sent.message_id;
                } catch (sendError: unknown) {
                    console.warn(`[studio] failed to deliver ${jobId} to chat ${chatId}:`, sendError);
                }
            }

            if (controller.signal.aborted) return;

            await updateStudioGeneration(chatId, jobId, {
                status: 'succeeded',
                mediaRefsJson: JSON.stringify(storedRefs),
                sentMessageId,
                finishedAt: new Date(now()).toISOString(),
            });
            emitJobStatus(chatId, jobId, kind, 'succeeded', {
                progress: 100,
                stage: null,
                queuePosition: null,
                mediaCount: storedRefs.length,
            });
        } catch (error: unknown) {
            if (controller.signal.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            await updateStudioGeneration(chatId, jobId, {
                status: 'failed',
                errorMessage: message,
                finishedAt: new Date(now()).toISOString(),
            }).catch((updateError: unknown) => {
                console.warn(`[studio] failed to persist failure for ${jobId}:`, updateError);
            });
            emitJobStatus(chatId, jobId, kind, 'failed', {
                progress: null,
                stage: null,
                queuePosition: null,
                errorMessage: message,
            });
        } finally {
            activeJobControllers.delete(jobId);
            activeJobRuntime.delete(jobId);
        }
    };

    const runCloudBackgroundJob = async (input: {
        readonly chatId: number;
        readonly jobId: string;
        readonly engine: CloudStudioEngine;
        readonly prompt: string;
        readonly references: readonly ImageReference[];
        readonly aspectRatio?: string;
        readonly spoiler: boolean;
        readonly deliverToChat: boolean;
        readonly controller: AbortController;
    }): Promise<void> => {
        const { chatId, jobId, engine, prompt, references, aspectRatio, spoiler, deliverToChat, controller } = input;
        try {
            if (controller.signal.aborted) return;

            await updateStudioGeneration(chatId, jobId, { status: 'running' });
            const runningRuntime: StudioJobRuntimeProgress = {
                progress: null,
                stage: 'generating',
                queuePosition: null,
            };
            activeJobRuntime.set(jobId, runningRuntime);
            emitJobStatus(chatId, jobId, 'image', 'running', runningRuntime);

            const generated = await cloud.generate({
                engine,
                prompt,
                references,
                ...(aspectRatio === undefined ? {} : { aspectRatio }),
                signal: controller.signal,
            });
            if (controller.signal.aborted) return;

            const mediaKey = `studio:${jobId}:0`;
            await putCachedMedia({
                fileUniqueId: mediaKey,
                mime: generated.mimeType,
                kind: 'photo',
                data: generated.bytes,
                sizeBytes: generated.bytes.length,
            });
            const storedRefs: StudioStoredMediaRef[] = [
                {
                    mediaKey,
                    mimeType: generated.mimeType,
                    sizeBytes: generated.bytes.length,
                    fileName: generated.fileName,
                },
            ];

            let sentMessageId: number | null = null;
            if (deliverToChat && deps.botApi !== undefined && deps.botApi !== null) {
                try {
                    const sent = await deps.botApi.sendPhoto(
                        chatId,
                        new InputFile(generated.bytes, generated.fileName),
                        { has_spoiler: spoiler }
                    );
                    sentMessageId = sent.message_id;
                } catch (sendError: unknown) {
                    console.warn(`[studio] failed to deliver cloud job ${jobId} to chat ${chatId}:`, sendError);
                }
            }

            if (controller.signal.aborted) return;

            await updateStudioGeneration(chatId, jobId, {
                status: 'succeeded',
                mediaRefsJson: JSON.stringify(storedRefs),
                sentMessageId,
                finishedAt: new Date(now()).toISOString(),
            });
            emitJobStatus(chatId, jobId, 'image', 'succeeded', {
                progress: 100,
                stage: null,
                queuePosition: null,
                mediaCount: storedRefs.length,
            });
        } catch (error: unknown) {
            if (controller.signal.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            await updateStudioGeneration(chatId, jobId, {
                status: 'failed',
                errorMessage: message,
                finishedAt: new Date(now()).toISOString(),
            }).catch((updateError: unknown) => {
                console.warn(`[studio] failed to persist cloud failure for ${jobId}:`, updateError);
            });
            emitJobStatus(chatId, jobId, 'image', 'failed', {
                progress: null,
                stage: null,
                queuePosition: null,
                errorMessage: message,
            });
        } finally {
            activeJobControllers.delete(jobId);
            activeJobRuntime.delete(jobId);
        }
    };

    app.get('/api/chats/:chatId/studio/meta', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const configured = comfy.isConfigured();
        const [{ report, checkedAt }, workflows] = await Promise.all([
            getDebouncedHealth(),
            configured ? comfy.listWorkflows() : Promise.resolve([]),
        ]);

        const response: StudioMetaResponse = {
            configured,
            health: {
                ok: report.ok,
                reason: report.reason ?? null,
                queue: report.queue ?? null,
                checkedAt,
            },
            workflows: workflows.map(toWorkflowView),
            ...(auth.user.isOwner ? { cloudEngines: cloud.availability() } : {}),
            limits: STUDIO_LIMITS,
        };
        return context.json(response);
    });

    app.post('/api/chats/:chatId/studio/generate', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const body = await readJsonObject(context);
        const parsed = parseStudioGenerateBody(body);

        // Decision 3A: paid cloud image engines are strictly Owner-only
        if (isCloudStudioEngine(parsed.engine) && !auth.user.isOwner) {
            throw new PanelError('forbidden', '云端付费生图仅限机主使用');
        }

        // Respect chat-level image tool override for regular members
        const chatSettings = getChatSettings(chatId);
        if (!auth.user.isOwner && chatSettings?.toolOverrides?.image === false) {
            throw new PanelError('forbidden', '本聊天已关闭生图能力，请在工具开关中启用', {
                detailCode: 'feature_disabled',
            });
        }

        const referenceMessagesJson =
            parsed.referenceMessages.length > 0 ? JSON.stringify(parsed.referenceMessages) : null;

        if (parsed.engine !== 'comfy') {
            const cloudEngine: CloudStudioEngine = parsed.engine;
            if (!cloud.isConfigured(cloudEngine)) {
                throw new PanelError(
                    'internal',
                    `云端引擎 ${cloudEngineLabelOf(cloudEngine)} 未配置，请检查对应环境变量`,
                    {
                        status: 503,
                        detailCode: 'upstream_unavailable',
                    }
                );
            }

            enforceSubmitRateLimit(auth.user.id);
            const referenceBuffers = await loadReferenceMessageBuffers(chatId, parsed.referenceMessages);
            const aspectRatio =
                typeof parsed.storedOptions.aspectRatio === 'string'
                    ? parsed.storedOptions.aspectRatio
                    : undefined;

            const jobId = `studio_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
            const row = await insertStudioGeneration({
                jobId,
                chatId,
                creatorUserId: auth.user.id,
                kind: 'image',
                engine: cloudEngine,
                workflowId: cloudEngine,
                workflowName: cloudEngineLabelOf(cloudEngine),
                prompt: parsed.prompt,
                expandedPrompt: null,
                negativePrompt: parsed.negativePrompt,
                negativeOverride: parsed.negativePromptOverride,
                referenceMessagesJson,
                optionsJson: JSON.stringify(parsed.storedOptions),
                spoiler: parsed.spoiler,
                status: 'queued',
                createdAt: new Date(now()).toISOString(),
            });

            const initialRuntime: StudioJobRuntimeProgress = {
                progress: null,
                stage: 'queued',
                queuePosition: null,
            };
            activeJobRuntime.set(jobId, initialRuntime);
            emitJobStatus(chatId, jobId, 'image', 'queued', initialRuntime);

            const controller = new AbortController();
            activeJobControllers.set(jobId, controller);
            void runCloudBackgroundJob({
                chatId,
                jobId,
                engine: cloudEngine,
                prompt: parsed.prompt,
                references: referenceBuffers,
                ...(aspectRatio === undefined ? {} : { aspectRatio }),
                spoiler: parsed.spoiler,
                deliverToChat: parsed.deliverToChat,
                controller,
            });

            const userRows = await findTelegramUsersByIds([auth.user.id]);
            const users = new Map(userRows.map((user) => [user.userId, user]));
            const job = await hydrateStudioItemView(
                row,
                { userId: auth.user.id, isOwner: auth.user.isOwner },
                displayNameOfUser(auth.user.id, users),
                deps.mediaSigner,
                activeJobRuntime.get(jobId) ?? null
            );
            const response: StudioJobResponse = { job };
            return context.json(response, 202);
        }

        if (!comfy.isConfigured()) {
            throw new PanelError('internal', '视觉创作服务未配置', {
                status: 503,
                detailCode: 'upstream_unavailable',
            });
        }

        // Single concurrent active job per non-owner user (Decision 3A)
        if (!auth.user.isOwner) {
            const activeCount = await countActiveStudioJobsForUser(auth.user.id);
            if (activeCount >= 1) {
                throw new PanelError('conflict', '你当前已有正在生成的工坊任务，请等待完成或先取消', {
                    detailCode: 'quota_exceeded',
                });
            }
        }

        enforceSubmitRateLimit(auth.user.id);

        const workflows = await comfy.listWorkflows();
        const referenceBuffers = await loadReferenceMessageBuffers(chatId, parsed.referenceMessages);
        const referenceImages = referenceBuffers.map((ref) => ref.data.toString('base64'));

        let generationRequest: GenerationRequest;
        let resolvedWorkflow: ComfyWorkflow;
        if (parsed.kind === 'image') {
            const built = buildGenerationRequest({
                spec: {
                    workflowQuery: parsed.workflowId,
                    options: parsed.comfyOptions,
                    prompt: parsed.prompt,
                    negativePrompt: parsed.negativePrompt,
                    negativePromptOverride: parsed.negativePromptOverride,
                    spoiler: parsed.spoiler,
                },
                workflows,
                referenceImages,
            });
            if (!built.ok) throw invalid(built.reason);
            generationRequest = built.request;
            resolvedWorkflow = built.workflow;
        } else {
            const vidSpec = {
                workflowQuery: parsed.workflowId,
                options: parsed.comfyOptions,
                brief: parsed.prompt,
                mode: parsed.vidMode,
                shots: parsed.vidShots,
                raw: parsed.vidRaw,
                spoiler: parsed.spoiler,
                negativeIgnored: parsed.negativePrompt !== null,
            };
            const planned = planVideoGeneration({
                spec: vidSpec,
                workflows,
                referenceImages,
            });
            if (!planned.ok) throw invalid(planned.reason);
            generationRequest = buildVideoRequest(planned.plan, vidSpec, parsed.prompt);
            resolvedWorkflow = planned.plan.workflow;
        }

        const resolvedSeed = generationRequest.options?.seed;
        const storedOptions: Record<string, number | string | boolean> = {
            ...parsed.storedOptions,
            ...(typeof resolvedSeed === 'number' ? { seed: resolvedSeed } : {}),
        };

        const jobId = `studio_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const row = await insertStudioGeneration({
            jobId,
            chatId,
            creatorUserId: auth.user.id,
            kind: parsed.kind,
            engine: parsed.engine,
            workflowId: resolvedWorkflow.id,
            workflowName: resolvedWorkflow.name,
            prompt: parsed.prompt,
            expandedPrompt: null,
            negativePrompt: parsed.negativePrompt,
            negativeOverride: parsed.negativePromptOverride,
            referenceMessagesJson,
            optionsJson: JSON.stringify(storedOptions),
            spoiler: parsed.spoiler,
            status: 'queued',
            createdAt: new Date(now()).toISOString(),
        });

        const healthQueue = cachedHealth?.report.queue;
        const initialQueuePosition =
            healthQueue !== undefined && (healthQueue.running > 0 || healthQueue.pending > 0)
                ? healthQueue.pending + 1
                : null;
        const initialRuntime: StudioJobRuntimeProgress = {
            progress: null,
            stage: 'queued',
            queuePosition: initialQueuePosition,
        };
        activeJobRuntime.set(jobId, initialRuntime);
        emitJobStatus(chatId, jobId, parsed.kind, 'queued', initialRuntime);

        const controller = new AbortController();
        activeJobControllers.set(jobId, controller);
        void runBackgroundJob({
            chatId,
            jobId,
            kind: parsed.kind,
            request: generationRequest,
            spoiler: parsed.spoiler,
            deliverToChat: parsed.deliverToChat,
            controller,
        });

        const userRows = await findTelegramUsersByIds([auth.user.id]);
        const users = new Map(userRows.map((user) => [user.userId, user]));
        const job = await hydrateStudioItemView(
            row,
            { userId: auth.user.id, isOwner: auth.user.isOwner },
            displayNameOfUser(auth.user.id, users),
            deps.mediaSigner,
            activeJobRuntime.get(jobId) ?? null
        );
        const response: StudioJobResponse = { job };
        return context.json(response, 202);
    });

    app.get('/api/chats/:chatId/studio/jobs/:jobId', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const jobId = context.req.param('jobId');
        if (!JOB_ID_PATTERN.test(jobId)) throw invalid('jobId 格式不正确');

        const row = await findStudioGenerationByJobId(chatId, jobId);
        if (row === null) throw new PanelError('not_found', '找不到该生成任务');

        const userRows = await findTelegramUsersByIds([row.creatorUserId]);
        const users = new Map(userRows.map((user) => [user.userId, user]));
        const job = await hydrateStudioItemView(
            row,
            { userId: auth.user.id, isOwner: auth.user.isOwner },
            displayNameOfUser(row.creatorUserId, users),
            deps.mediaSigner,
            activeJobRuntime.get(row.jobId) ?? null
        );
        const response: StudioJobResponse = { job };
        return context.json(response);
    });

    app.post('/api/chats/:chatId/studio/jobs/:jobId/cancel', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const jobId = context.req.param('jobId');
        if (!JOB_ID_PATTERN.test(jobId)) throw invalid('jobId 格式不正确');

        const existing = await findStudioGenerationByJobId(chatId, jobId);
        if (existing === null) throw new PanelError('not_found', '找不到该生成任务');
        if (!auth.user.isOwner && existing.creatorUserId !== auth.user.id) {
            throw new PanelError('forbidden', '只有任务创建者或机主可以取消该任务');
        }

        const isActive = existing.status === 'queued' || existing.status === 'running';
        let updatedRow = existing;
        if (isActive) {
            const controller = activeJobControllers.get(jobId);
            if (controller !== undefined) {
                controller.abort();
                activeJobControllers.delete(jobId);
            }
            activeJobRuntime.delete(jobId);
            const next = await updateStudioGeneration(chatId, jobId, {
                status: 'cancelled',
                finishedAt: new Date(now()).toISOString(),
            });
            if (next !== null) updatedRow = next;
            emitJobStatus(chatId, jobId, existing.kind, 'cancelled', {
                progress: null,
                stage: null,
                queuePosition: null,
            });
        }

        const userRows = await findTelegramUsersByIds([updatedRow.creatorUserId]);
        const users = new Map(userRows.map((user) => [user.userId, user]));
        const job = await hydrateStudioItemView(
            updatedRow,
            { userId: auth.user.id, isOwner: auth.user.isOwner },
            displayNameOfUser(updatedRow.creatorUserId, users),
            deps.mediaSigner,
            null
        );
        const response: StudioCancelResponse = { job, cancelled: isActive };
        return context.json(response);
    });

    app.get('/api/chats/:chatId/studio/gallery', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const rawKind = context.req.query('kind');
        let kind: StudioMediaKind | undefined;
        if (rawKind !== undefined && rawKind !== '' && rawKind !== 'all') {
            if (rawKind !== 'image' && rawKind !== 'video') {
                throw invalid('kind 必须是 image、video 或 all');
            }
            kind = rawKind;
        }
        const mineOnly = context.req.query('mineOnly') === '1' || context.req.query('mineOnly') === 'true';
        const beforeId = parseOptionalPositiveInteger(context.req.query('beforeId'), 'beforeId');
        const limit =
            parseOptionalPositiveInteger(context.req.query('limit'), 'limit', STUDIO_GALLERY_LIMIT_MAX) ??
            STUDIO_GALLERY_LIMIT_DEFAULT;

        const page = await listStudioGenerations({
            chatId,
            ...(kind === undefined ? {} : { kind }),
            ...(mineOnly ? { creatorUserId: auth.user.id } : {}),
            ...(beforeId === undefined ? {} : { beforeId }),
            limit,
        });

        const creatorIds = [...new Set(page.rows.map((row) => row.creatorUserId))];
        const userRows = await findTelegramUsersByIds(creatorIds);
        const users = new Map(userRows.map((user) => [user.userId, user]));
        const viewer = { userId: auth.user.id, isOwner: auth.user.isOwner };
        const items = await Promise.all(
            page.rows.map((row) =>
                hydrateStudioItemView(
                    row,
                    viewer,
                    displayNameOfUser(row.creatorUserId, users),
                    deps.mediaSigner,
                    activeJobRuntime.get(row.jobId) ?? null
                )
            )
        );

        const response: StudioGalleryResponse = {
            items,
            nextBeforeId: page.nextBeforeId,
        };
        return context.json(response);
    });
};
