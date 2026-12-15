/**
 * Submit → poll → deliver, for one generation job — picture or video.
 *
 * Kept apart from the command layer because the 🎲 重掷 button re-enters here
 * with a request body it already has, skipping all the parsing.
 *
 * Pictures and videos differ only in the last step (what gets downloaded and
 * which send method carries it). Everything before that — health, placeholder,
 * submit, poll, heartbeat, cancel, failure reporting — is one code path, so
 * `kind` selects behaviour rather than there being two of these files.
 */
import { InputFile, InputMediaBuilder } from 'grammy';
import type { Api } from 'grammy';
import type { InputMediaPhoto } from 'grammy/types';
import { match } from 'ts-pattern';
import { getBotNameOrDefault, getBotUserIdNumber } from '../../config/bot-identity.js';
import {
    isMediaExternalWriteEnabled,
    MEDIA_INLINE_MAX_BYTES,
} from '../../config/media-store-config.js';
import {
    getComfyFastPollMs,
    getComfyPictureJobTimeoutMs,
    getComfyVideoJobTimeoutMs,
} from '../../config/tuning.js';
import { formatErrorForUser } from '../../shared/errors.js';
import { generatedMediaKeyOf } from '../../shared/reply-media.js';
import { to, isErr } from '../../shared/result.js';
import { saveMessage } from '../../db/index.js';
import { isGcsEnabled, uploadBytesToGcs } from '../../services/gcs-service.js';
import { putCachedMedia } from '../../services/media-cache-service.js';
import { recordGenerationMetric } from '../../services/reply-metric-record.js';
import {
    ComfyError,
    checkHealth,
    downloadResult,
    fetchGeneration,
    resultsOf,
    submitGeneration,
    type GenerationJob,
    type GenerationMediaKind,
    type GenerationRequest,
} from '../../services/comfy-forward-service.js';
import { createTypingIndicator, type TypingIndicator } from '../../telegram/index.js';
import { rememberJob, recallJob } from './generation-job-store.js';
import { rememberAction, type GenerationActionFn } from './generation-actions.js';
import { buildCancelButton, buildRerollButton, buildRetryButton } from './generation-buttons.js';
import { sendGenerationOutcome, settleGenerationOutcome } from './generation-outcome-notice.js';

const SLOW_POLL_MS = 5000;
const FAST_WINDOW_MS = 30_000;

/** A home-connection blip shouldn't kill a job that is still running */
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

/** Progress text only changes on this grid, which keeps the edits sparse */
const HEARTBEAT_MS = 15_000;

/** Read on each poll, not at import, so a test can shorten it after loading this module */
const fastPollMs = (): number => getComfyFastPollMs();

const pictureJobTimeoutMs = getComfyPictureJobTimeoutMs();
/**
 * H3 needs 1-3 minutes per clip on that box and the GPU runs one job at a
 * time, so a couple of queued videos ahead of yours already blow the picture
 * budget. Waiting longer costs nothing but a poll every 5s.
 */
const videoJobTimeoutMs = getComfyVideoJobTimeoutMs();

const botUserId = getBotUserIdNumber();
const botName = getBotNameOrDefault('bot');

export interface GenerationRun {
    api: Api;
    chatId: number;
    /** The message the result replies to */
    userMessageId: number;
    /** Picture or video — decided by the workflow the command picked */
    kind: GenerationMediaKind;
    request: GenerationRequest;
    spoiler: boolean;
    /** Human-readable workflow name, for the caption */
    workflowName: string;
    /** Optional Telegram user id who triggered the command (for 30-day feature metrics) */
    triggerUserId?: number | null;
    /** True when re-entered via reroll or retry buttons */
    isRetry?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const iconOf = (kind: GenerationMediaKind): string => (kind === 'video' ? '🎬' : '🎨');

const jobTimeoutOf = (kind: GenerationMediaKind): number =>
    kind === 'video' ? videoJobTimeoutMs : pictureJobTimeoutMs;

const progressText = (
    kind: GenerationMediaKind,
    status: GenerationJob['status'],
    elapsedMs: number
): string => {
    const beats = Math.floor(elapsedMs / HEARTBEAT_MS) * (HEARTBEAT_MS / 1000);
    const waited = beats > 0 ? `（已 ${beats}s）` : '';
    const icon = iconOf(kind);
    return match(status)
        .with('queued', () => `${icon} 已提交 · 排队中${waited}`)
        .with('running', () => `${icon} 生成中${waited}`)
        .otherwise(() => `${icon} 处理中`);
};

/**
 * `z-image-turbo · seed 12345` — enough to reproduce the result by hand. A
 * video adds the two knobs that decide how long it took and how it is framed.
 */
const captionOf = (run: GenerationRun): string => {
    const options = run.request.options ?? {};
    const parts = [run.request.workflow];
    if (options.seed !== undefined) parts.push(`seed ${String(options.seed)}`);
    if (run.kind === 'video') {
        if (options.duration_seconds !== undefined) parts.push(`${String(options.duration_seconds)}s`);
        if (options.aspect_ratio !== undefined) parts.push(String(options.aspect_ratio));
    }
    return parts.join(' · ');
};

interface Placeholder {
    messageId: number;
}

/**
 * Replace the placeholder with a final message (usually a failure), recording
 * it as the bot's notice: this text stays in the chat, so it must be visible to
 * later contexts and a reaction on it must resolve. Progress updates are never
 * recorded — they are transient and the success path deletes the placeholder.
 *
 * `retry` is what 🔄 will do. Nearly every failure here is worth one tap —
 * dropped connections to that box are routine, and retyping a prompt with
 * half a dozen flags because the tunnel blinked is miserable.
 */
const settlePlaceholder = async (
    run: GenerationRun,
    placeholder: Placeholder,
    text: string,
    retry?: GenerationActionFn
): Promise<void> => {
    await settleGenerationOutcome(
        {
            api: run.api,
            chatId: run.chatId,
            userMessageId: run.userMessageId,
            placeholderMessageId: placeholder.messageId,
        },
        text,
        retry ? buildRetryButton(rememberAction(retry)) : undefined
    );
};

interface PollOutcome {
    job?: GenerationJob;
    /** Set when we stopped for a reason the user needs to hear */
    stopped?: string;
    /** The user pressed ⏹ — a stop, not a failure */
    cancelled?: boolean;
}

const pollUntilDone = async (
    run: GenerationRun,
    jobId: string,
    placeholder: Placeholder
): Promise<PollOutcome> => {
    const startedAt = Date.now();
    const timeoutMs = jobTimeoutOf(run.kind);
    let lastText = '';
    let consecutiveFailures = 0;

    while (Date.now() - startedAt < timeoutMs) {
        if (recallJob(jobId)?.cancelled) {
            return {
                stopped: '已取消等待。后端仍会把它跑完，只是不再等它了。',
                cancelled: true,
            };
        }

        const elapsedMs = Date.now() - startedAt;
        await sleep(elapsedMs < FAST_WINDOW_MS ? fastPollMs() : SLOW_POLL_MS);

        const [pollError, job] = await to(fetchGeneration(jobId));

        if (pollError) {
            const retryable = pollError instanceof ComfyError && pollError.retryable;
            consecutiveFailures += 1;
            if (!retryable || consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                if (!(pollError instanceof ComfyError)) {
                    console.error('[gen] poll status failed:', pollError);
                }
                return {
                    stopped:
                        pollError instanceof ComfyError
                            ? pollError.userMessage
                            : `查询任务状态失败：${formatErrorForUser(pollError)}`,
                };
            }
            continue;
        }
        consecutiveFailures = 0;

        if (job.status === 'succeeded' || job.status === 'failed') return { job };

        const text = progressText(run.kind, job.status, Date.now() - startedAt);
        if (text !== lastText) {
            lastText = text;
            await to(
                run.api.editMessageText(run.chatId, placeholder.messageId, text, {
                    reply_markup: buildCancelButton(jobId),
                })
            );
        }
    }

    return {
        stopped: `等了 ${Math.round(timeoutMs / 60000)} 分钟还没出结果，任务可能还在跑，稍后可以再发一次。`,
    };
};

/** Store what the bot produced so it can be context — and a reference later */
const storeGeneratedMedia = async (
    run: GenerationRun,
    messageId: number,
    bytes: Buffer
): Promise<void> => {
    const label = run.kind === 'video' ? '[生成的视频]' : '[生成的图片]';
    const mime = run.kind === 'video' ? 'video/mp4' : 'image/png';
    const externalWrite = isMediaExternalWriteEnabled();

    let fileBuffer: Buffer | undefined = bytes;
    let fileUniqueId: string | undefined;

    if (externalWrite) {
        const mediaKey = generatedMediaKeyOf(bytes);
        const cacheKind = run.kind === 'video' ? 'generated-video' : 'generated-image';
        const [cacheError] = await to(
            (async () => {
                if (bytes.length > MEDIA_INLINE_MAX_BYTES) {
                    if (!isGcsEnabled()) return;
                    const fileUri = await uploadBytesToGcs(bytes, mediaKey, mime);
                    await putCachedMedia({
                        fileUniqueId: mediaKey,
                        fileUri,
                        sizeBytes: bytes.length,
                        mime,
                        kind: cacheKind,
                    });
                    return;
                }
                await putCachedMedia({
                    fileUniqueId: mediaKey,
                    data: bytes,
                    sizeBytes: bytes.length,
                    mime,
                    kind: cacheKind,
                });
            })()
        );
        if (cacheError === null && (bytes.length <= MEDIA_INLINE_MAX_BYTES || isGcsEnabled())) {
            fileUniqueId = mediaKey;
        } else if (cacheError !== null) {
            console.error(`[gen] failed to cache generated media ${messageId}:`, cacheError.message);
        }
        // Never write binary BLOB into telegram_messages.file when external writes are enabled
        fileBuffer = undefined;
    }

    const [error] = await to(
        saveMessage({
            chatId: run.chatId,
            messageId,
            userId: botUserId,
            date: new Date(),
            userName: botName,
            message: `${label} ${run.request.prompt}`.trim(),
            replyToId: run.userMessageId,
            ...(fileBuffer === undefined ? {} : { fileBuffer }),
            ...(fileUniqueId === undefined ? {} : { fileUniqueId }),
            fileMime: mime,
        })
    );
    if (error) {
        console.error(`[gen] failed to store generated media ${messageId}:`, error.message);
    }
};

const sendSingleImage = async (
    run: GenerationRun,
    jobId: string,
    image: Buffer
): Promise<number> => {
    const [sendError, sent] = await to(
        run.api.sendPhoto(run.chatId, new InputFile(image), {
            reply_parameters: { message_id: run.userMessageId },
            has_spoiler: run.spoiler,
            caption: captionOf(run),
            reply_markup: buildRerollButton(jobId),
        })
    );
    if (sendError) throw sendError;
    await storeGeneratedMedia(run, sent.message_id, image);
    return sent.message_id;
};

/**
 * A batch goes out as an album. Albums cannot carry an inline keyboard, so a
 * batch has no 🎲 button — which is fine, since asking for `-n=4` is already
 * asking for variations.
 */
const sendImageBatch = async (run: GenerationRun, images: Buffer[]): Promise<number> => {
    const media: InputMediaPhoto[] = images.map((image, index) =>
        InputMediaBuilder.photo(new InputFile(image), {
            has_spoiler: run.spoiler,
            caption: index === 0 ? captionOf(run) : undefined,
        })
    );

    const [sendError, sent] = await to(
        run.api.sendMediaGroup(run.chatId, media, {
            reply_parameters: { message_id: run.userMessageId },
        })
    );
    if (sendError) throw sendError;

    for (const [index, message] of sent.entries()) {
        const image = images[index];
        if (image) await storeGeneratedMedia(run, message.message_id, image);
    }
    return sent[0]?.message_id ?? run.userMessageId;
};

/**
 * H3 returns exactly one clip today, but the envelope is an array, so send
 * them one by one rather than silently dropping anything past the first. Only
 * the first carries 🎲 — one reroll per job, same as a picture.
 */
const sendVideos = async (run: GenerationRun, jobId: string, videos: Buffer[]): Promise<number> => {
    let firstMessageId = run.userMessageId;
    for (const [index, video] of videos.entries()) {
        const [sendError, sent] = await to(
            run.api.sendVideo(run.chatId, new InputFile(video, `generated-${index}.mp4`), {
                reply_parameters: { message_id: run.userMessageId },
                has_spoiler: run.spoiler,
                caption: index === 0 ? captionOf(run) : undefined,
                supports_streaming: true,
                reply_markup: index === 0 ? buildRerollButton(jobId) : undefined,
            })
        );
        if (sendError) throw sendError;
        if (index === 0) firstMessageId = sent.message_id;
        await storeGeneratedMedia(run, sent.message_id, video);
    }
    return firstMessageId;
};

interface DeliveryMetricSummary {
    readonly outcome: 'ok' | 'empty' | 'error';
    readonly firstMessageId: number;
    readonly deliveredCount: number;
    readonly errorSummary?: string;
}

const deliver = async (
    run: GenerationRun,
    jobId: string,
    job: GenerationJob,
    placeholder: Placeholder,
    activeTyping?: TypingIndicator
): Promise<DeliveryMetricSummary> => {
    const results = resultsOf(job, run.kind);
    if (results.length === 0) {
        await settlePlaceholder(run, placeholder, '生成成功了，但服务端没有返回结果', () =>
            runGeneration({ ...run, isRetry: true })
        );
        return { outcome: 'empty', firstMessageId: placeholder.messageId, deliveredCount: 0 };
    }

    const deliveryAction = run.kind === 'video' ? 'upload_video' : 'upload_photo';
    const ownTyping =
        activeTyping === undefined ? createTypingIndicator(run.api, run.chatId, undefined, deliveryAction) : null;
    if (ownTyping !== null) {
        ownTyping.start();
    } else {
        activeTyping?.setAction(deliveryAction);
    }

    try {
        const ordered = [...results].sort((a, b) => a.index - b.index);
        const noun = run.kind === 'video' ? '视频' : '图';

        // Worth saying out loud: the box uploads at ~66 KB/s, so fetching a
        // finished result is a visible wait, not a formality
        await to(
            run.api.editMessageText(
                run.chatId,
                placeholder.messageId,
                ordered.length === 1
                    ? `${iconOf(run.kind)} 生成好了 · 下载中…`
                    : `${iconOf(run.kind)} 生成好了 · 下载 ${ordered.length} 个${noun}中…`,
                { reply_markup: undefined }
            )
        );

        // Retrying delivery re-downloads rather than re-generating: the result is
        // already sitting on the far side, and making the GPU redo three minutes of
        // work because the transfer stalled would be daft. If the job has aged out
        // of the server by then, the 404 says so in Chinese on its own.
        const retryDelivery = async (): Promise<void> => {
            await deliver(run, jobId, job, placeholder);
        };

        const downloaded: Buffer[] = [];
        for (const result of ordered) {
            const [downloadError, bytes] = await to(downloadResult(run.kind, jobId, result.index));
            if (downloadError) {
                if (!(downloadError instanceof ComfyError)) {
                    console.error('[gen] download result failed:', downloadError);
                }
                const reason =
                    downloadError instanceof ComfyError
                        ? downloadError.userMessage
                        : formatErrorForUser(downloadError);
                await settlePlaceholder(
                    run,
                    placeholder,
                    `下载生成的${noun}失败：${reason}`,
                    retryDelivery
                );
                return {
                    outcome: 'error',
                    firstMessageId: placeholder.messageId,
                    deliveredCount: 0,
                    errorSummary: downloadError.message,
                };
            }
            downloaded.push(bytes);
        }

        const [sendError, firstSentMessageId] = await to(
            match(run.kind)
                .with('video', () => sendVideos(run, jobId, downloaded))
                .with('image', () =>
                    downloaded.length === 1
                        ? sendSingleImage(run, jobId, downloaded[0]!)
                        : sendImageBatch(run, downloaded)
                )
                .exhaustive()
        );
        if (sendError) {
            console.error('[gen] send result failed:', sendError);
            await settlePlaceholder(run, placeholder, '发送失败，请稍后重试', retryDelivery);
            return {
                outcome: 'error',
                firstMessageId: placeholder.messageId,
                deliveredCount: 0,
                errorSummary: sendError.message,
            };
        }

        await to(run.api.deleteMessage(run.chatId, placeholder.messageId));
        return {
            outcome: 'ok',
            firstMessageId: firstSentMessageId,
            deliveredCount: downloaded.length,
        };
    } finally {
        ownTyping?.stop();
    }
};

const generationCommandTypeOf = (kind: GenerationMediaKind): 'pic' | 'vid' =>
    kind === 'video' ? 'vid' : 'pic';

const generationModelOf = (run: GenerationRun): string =>
    run.workflowName.trim() !== '' ? run.workflowName : run.request.workflow;

/**
 * Run one generation end to end. Never throws: every failure ends up in the
 * placeholder message.
 */
export const runGeneration = async (run: GenerationRun): Promise<void> => {
    const startedAt = new Date();
    const recordMetric = (
        outcome: 'ok' | 'error' | 'stopped' | 'empty',
        firstMessageId: number,
        details: { deliveredCount?: number; errorSummary?: string | null } = {}
    ): Promise<void> =>
        recordGenerationMetric({
            chatId: run.chatId,
            userMessageId: run.userMessageId,
            firstMessageId,
            triggerUserId: run.triggerUserId ?? null,
            commandType: generationCommandTypeOf(run.kind),
            model: generationModelOf(run),
            isRetry: run.isRetry ?? false,
            startedAt,
            finishedAt: new Date(),
            outcome,
            errorKind: outcome === 'error' ? 'upstream' : null,
            errorSummary: details.errorSummary ?? null,
            deliveredCount: details.deliveredCount ?? 0,
        });

    const retryEverything = (): Promise<void> => runGeneration({ ...run, isRetry: true });

    const health = await checkHealth();
    if (!health.ok) {
        // The most common single failure: the box was simply off. 🔄 turns
        // "go switch it on and retype your command" into "go switch it on".
        await sendGenerationOutcome(
            { api: run.api, chatId: run.chatId, userMessageId: run.userMessageId },
            health.reason ?? '生成服务未启动',
            buildRetryButton(rememberAction(retryEverything))
        );
        await recordMetric('error', run.userMessageId, { errorSummary: health.reason ?? 'comfyui unhealthy' });
        return;
    }

    const icon = iconOf(run.kind);
    const queued = health.queue?.pending ?? 0;
    const opening = queued > 0 ? `${icon} 已提交 · 前面还有 ${queued} 个任务` : `${icon} 已提交 · 排队中`;

    // Progress lives only in this message: never recorded, deleted on success
    const placeholderResult = await to(
        run.api.sendMessage(run.chatId, opening, {
            reply_parameters: { message_id: run.userMessageId },
        })
    );
    if (isErr(placeholderResult)) {
        console.error('[gen] could not post the placeholder:', placeholderResult[0].message);
        await recordMetric('error', run.userMessageId, { errorSummary: placeholderResult[0].message });
        return;
    }
    const placeholder: Placeholder = { messageId: placeholderResult[1].message_id };
    const typing = createTypingIndicator(
        run.api,
        run.chatId,
        undefined,
        run.kind === 'video' ? 'record_video' : 'upload_photo'
    );
    typing.start();

    try {
        const submitResult = await to(submitGeneration(run.request));
        if (isErr(submitResult)) {
            const error = submitResult[0];
            if (!(error instanceof ComfyError)) {
                console.error('[gen] submit failed:', error);
            }
            await settlePlaceholder(
                run,
                placeholder,
                error instanceof ComfyError
                    ? error.userMessage
                    : `提交任务失败：${formatErrorForUser(error)}`,
                retryEverything
            );
            await recordMetric('error', placeholder.messageId, { errorSummary: error.message });
            return;
        }
        const jobId = submitResult[1];

        rememberJob(jobId, {
            kind: run.kind,
            chatId: run.chatId,
            userMessageId: run.userMessageId,
            request: run.request,
            spoiler: run.spoiler,
            workflowName: run.workflowName,
            cancelled: false,
        });

        await to(
            run.api.editMessageReplyMarkup(run.chatId, placeholder.messageId, {
                reply_markup: buildCancelButton(jobId),
            })
        );

        const outcome = await pollUntilDone(run, jobId, placeholder);

        if (outcome.stopped !== undefined) {
            // Cancelling was deliberate; offering to undo it with one tap would
            // just be a way to start a job by accident
            await settlePlaceholder(
                run,
                placeholder,
                outcome.stopped,
                outcome.cancelled ? undefined : retryEverything
            );
            await recordMetric(outcome.cancelled ? 'stopped' : 'error', placeholder.messageId, {
                errorSummary: outcome.cancelled ? null : outcome.stopped,
            });
            return;
        }
        if (!outcome.job) return;

        if (outcome.job.status === 'failed') {
            console.error('[gen] job failed:', outcome.job.error);
            const rawJobError = outcome.job.error?.trim() ?? '';
            const safeJobError =
                rawJobError === ''
                    ? '服务端没有说明原因'
                    : /[\u4e00-\u9fff]/.test(rawJobError) && !/[A-Za-z]{4,}/.test(rawJobError)
                      ? rawJobError.length > 120
                          ? `${rawJobError.slice(0, 119)}…`
                          : rawJobError
                      : '生成服务返回异常，请稍后重试';
            await settlePlaceholder(
                run,
                placeholder,
                `生成失败：${safeJobError}`,
                retryEverything
            );
            await recordMetric('error', placeholder.messageId, { errorSummary: rawJobError || 'job failed' });
            return;
        }

        const delivery = await deliver(run, jobId, outcome.job, placeholder, typing);
        await recordMetric(delivery.outcome, delivery.firstMessageId, {
            deliveredCount: delivery.deliveredCount,
            errorSummary: delivery.errorSummary ?? null,
        });
    } finally {
        typing.stop();
    }
};
