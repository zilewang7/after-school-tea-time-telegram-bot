/**
 * generate_image: the model draws (or edits) a picture it can look at.
 *
 * A drawing is not delivered. It is registered in the reply's media state as
 * `g1`, `g2`, … (at most MAX_GENERATED_IMAGES per reply) and handed back to the
 * model as a model-only image, so it can compare versions, keep editing one,
 * and send the one it picks with send_image — which is also the only way the
 * reply delivers an image, hence the shared one-attachment flag.
 *
 * The schema is static so the declaration stays byte-identical between
 * requests (prompt caching).
 */
import { sendMessage } from '../../ai/platform-factory.js';
import {
    generateImage,
    IMAGE_MODEL_CHOICES,
    IMAGE_QUALITIES,
    IMAGE_RESOLUTIONS,
    type ImageGenerationOptions,
    type ImageModelChoice,
    type ImageReference,
    type SendImageRequest,
} from '../../ai/image-generation/generate-image.js';
import { failureHttpStatusOf, failureLogDetail } from '../../ai/image-generation/image-generation-failure.js';
import type { ToolHandler } from '../../ai/tools/tool-types.js';
import { createUsageSink } from '../../ai/usage/index.js';
import type { RoundUsage, UsageSink } from '../../ai/usage/usage-types.js';
import { CALL_BILLED_IMAGE_MODELS, GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL } from '../../config/models.js';
import { fetchImageBytes } from '../../services/image-fetch-service.js';
import type { StickerCatalogEntry } from '../../services/sticker-catalog.js';
import {
    downloadStickerPreview,
    StickerSetError,
    type StickerSetApi,
} from '../../services/sticker-set-service.js';
import { resizeImageForUpload } from '../../services/tgs-client.js';
import type { CapabilityEvent } from '../../shared/capability-event.js';
import { loadMessageImages } from '../commands/reference-images.js';
import { loadAnimationFrame, type AnimationFrameLoader } from './animation-frame.js';
import { IMAGE_ASPECT_RATIOS, parseGenerateImageArgs, type ImageWebReferenceArg } from './image-tool-args.js';
import {
    checkTotalReferenceBytes,
    MAX_REFERENCE_IMAGES,
    optimizeReferencesForModel,
    resolveImageReferences,
    validateReferenceImageBytes,
    type ImageReferenceResizer,
    type MessageImageLoader,
} from './image-references.js';
import {
    downloadCandidateMedia,
    type ImageFetch,
} from './image-source-download.js';
import {
    describeGenerateImageArgument,
    describeImageGenerationFailure,
    describeImageGenerationFailureTrace,
    imageToolError,
    imageToolSuccess,
} from './image-tool-result.js';
import type { RecordImageGeneration, ReplyToolContext } from './reply-tool-context.js';
import {
    generatedImageIds,
    MAX_GENERATED_IMAGES,
    nextGeneratedImageId,
    ONE_ATTACHMENT_PER_REPLY,
    type GeneratedImage,
    type ReplyMediaState,
} from './reply-media-state.js';
import { padPackIndex, resolveStickerQuery } from './sticker-query.js';
import { GENERATE_IMAGE_TOOL_NAME } from './tool-names.js';

export { IMAGE_ASPECT_RATIOS } from './image-tool-args.js';

const descriptionOf = (hasSticker: boolean): string =>
    `生图/改图返回 gN（需 send_image 发送，限 ${MAX_GENERATED_IMAGES} 张）。` +
    `上下文图用 references，本轮图用 web_references（gN/imgN/sN${hasSticker ? '/贴纸' : ''}）。` +
    'banana/gpt 均支持比例/分辨率/透明底；1:4~8:1 仅 banana，quality 仅 gpt。';

const MODEL_SCHEMA = {
    type: 'string',
    enum: IMAGE_MODEL_CHOICES,
    description: 'banana（默认）/ gpt',
};

const inputSchemaOf = (hasSticker: boolean) => ({
    type: 'object',
    properties: {
        prompt: {
            type: 'string',
            description: '画面描述，文字原样写出',
        },
        references: {
            type: 'array',
            description: '上下文图',
            items: {
                type: 'object',
                properties: {
                    message: { type: 'integer', minimum: 1, description: '#N' },
                    image: { type: 'integer', minimum: 1, description: '第几张' },
                },
                required: ['message'],
            },
        },
        web_references: {
            type: 'array',
            description: hasSticker ? '本轮图/贴纸' : '本轮图',
            items: {
                type: 'object',
                properties: {
                    search_id: { type: 'string', description: 'sN' },
                    image_id: { type: 'string', description: 'gN/imgN' },
                    ...(hasSticker
                        ? {
                              sticker: { type: 'string', description: 'stN/序号/名' },
                          }
                        : {}),
                },
            },
        },
        model: MODEL_SCHEMA,
        aspect_ratio: {
            type: 'string',
            enum: IMAGE_ASPECT_RATIOS,
            description: '比例',
        },
        resolution: {
            type: 'string',
            enum: IMAGE_RESOLUTIONS,
            description: '分辨率',
        },
        quality: {
            type: 'string',
            enum: IMAGE_QUALITIES,
            description: '质量(gpt)',
        },
        transparent: {
            type: 'boolean',
            description: '透明底',
        },
    },
    required: ['prompt'],
});

/** What the tool talks to; the offline tests swap all of it */
export interface GenerateImageToolDependencies {
    readonly sendMessage: SendImageRequest;
    readonly loadMessageImages: MessageImageLoader;
    readonly loadAnimationFrame: AnimationFrameLoader;
    readonly fetchImage: ImageFetch;
    /** Optional sidecar resizer for large GPT references; defaults to resizeImageForUpload */
    readonly resizeImage?: ImageReferenceResizer;
}

/** The fixed pack, when this turn has the sticker tools */
export interface StickerReferenceSource {
    readonly setName: string;
    readonly api: StickerSetApi;
}

export interface GenerateImageToolOptions {
    readonly dependencies?: GenerateImageToolDependencies;
    /** Absent: the schema has no sticker field and references to stickers are refused */
    readonly sticker?: StickerReferenceSource;
    /**
     * Where every generation outcome is reported: the image model id, its round
     * usage (null for call-billed models or failures), and optional failure info.
     * Absent = generations are not priced or tracked.
     */
    readonly recordImageGeneration?: RecordImageGeneration;
    /** Forwards capability fallback events observed on the image model's usageSink */
    readonly onCapabilityEvent?: (event: CapabilityEvent) => void;
    /** Test overrides for generateImage timeout/retry timing */
    readonly generationOptions?: Pick<
        ImageGenerationOptions,
        'timeoutMs' | 'retryDelayMs' | 'minRetryBudgetMs' | 'now' | 'random'
    >;
}

/** The image model a call picked, as the reply metrics key it */
const modelIdOf = (choice: ImageModelChoice): string =>
    choice === 'gpt' ? OPENAI_IMAGE_MODEL : GEMINI_IMAGE_MODEL;

/**
 * The sink's totals in the round shape the metrics draft adds up; null when a
 * sink was not created or the platform reported no usage at all.
 */
const roundUsageOf = (sink: UsageSink | undefined): RoundUsage | null => {
    if (sink === undefined) return null;
    const totals = sink.totals();
    const usage: RoundUsage = {
        promptTokens: totals.promptTokens,
        cachedTokens: totals.cachedTokens,
        cacheWriteTokens: totals.cacheWriteTokens,
        outputTokens: totals.outputTokens,
        thoughtsTokens: totals.thoughtsTokens,
        imageOutputTokens: totals.imageOutputTokens,
    };
    const reported =
        usage.promptTokens !== null ||
        usage.cachedTokens !== null ||
        usage.cacheWriteTokens !== null ||
        usage.outputTokens !== null ||
        usage.thoughtsTokens !== null ||
        usage.imageOutputTokens !== null;
    return reported ? usage : null;
};

/**
 * The lane that served the image call, as its sink recorded it; null without
 * a sink or before a lane opened. It keys the metrics entry, so a Hub lane's
 * generations are priced at the Hub multiplier.
 */
const routeOf = (sink: UsageSink | undefined): string | null => sink?.totals().route ?? null;

const defaultResizeImage: ImageReferenceResizer = (data, signal) =>
    resizeImageForUpload(data, { signal });

const PRODUCTION_DEPENDENCIES: GenerateImageToolDependencies = {
    sendMessage,
    loadMessageImages,
    loadAnimationFrame,
    fetchImage: fetchImageBytes,
    resizeImage: defaultResizeImage,
};

const totalReferenceKB = (references: readonly ImageReference[]): number =>
    Math.round(references.reduce((sum, ref) => sum + ref.data.length, 0) / 1024);

type ResolvedWebReferences =
    | { readonly ok: true; readonly images: readonly ImageReference[] }
    | { readonly ok: false; readonly error: string };

const NON_VISION_REFERENCE =
    '这张图不能作为参考：不是 PNG/JPEG/WebP，或下载失败。换一张，或用上下文里的图。';

/** One sticker reference → the pack's original webp, never the 320px preview */
const loadStickerReference = async (
    entry: StickerCatalogEntry,
    source: StickerReferenceSource,
    signal: AbortSignal
): Promise<ImageReference> => {
    const preview = await downloadStickerPreview(source.api, source.setName, entry, 'original', signal);
    return { data: preview.data, mimeType: preview.mimeType };
};

/** Extra pictures → bytes the image model takes, in the order the model listed them */
const resolveWebReferences = async (
    references: readonly ImageWebReferenceArg[],
    state: ReplyMediaState,
    dependencies: GenerateImageToolDependencies,
    signal: AbortSignal,
    sticker: StickerReferenceSource | undefined
): Promise<ResolvedWebReferences> => {
    const images: ImageReference[] = [];
    const problems: string[] = [];
    const seenStickers = new Set<number>();

    for (const reference of references) {
        if (reference.sticker !== undefined) {
            if (!sticker) {
                problems.push('这一轮不能引用贴纸（没有配置贴纸包）。');
                continue;
            }
            const resolved = resolveStickerQuery(reference.sticker, state, sticker.setName);
            if (!resolved.ok) {
                problems.push(resolved.error);
                continue;
            }
            const entry = resolved.entry;
            if (seenStickers.has(entry.packIndex)) continue;
            seenStickers.add(entry.packIndex);
            try {
                const loaded = await loadStickerReference(entry, sticker, signal);
                const checked = validateReferenceImageBytes(
                    loaded.data,
                    `${padPackIndex(entry.packIndex)} ${entry.label}`
                );
                if (!checked.ok) {
                    problems.push(checked.problem);
                    continue;
                }
                images.push(checked.image);
            } catch (error) {
                problems.push(
                    error instanceof StickerSetError
                        ? error.message
                        : `${padPackIndex(entry.packIndex)} ${entry.label} 读不出来：` +
                              (error instanceof Error ? error.message : String(error))
                );
            }
            continue;
        }

        if (reference.imageId !== undefined) {
            const generated = state.generated.get(reference.imageId);
            if (generated) {
                const checked = validateReferenceImageBytes(generated.data, reference.imageId, {
                    unsupportedMessage: `${reference.imageId} ${NON_VISION_REFERENCE}`,
                });
                if (!checked.ok) {
                    problems.push(checked.problem);
                    continue;
                }
                images.push(checked.image);
                continue;
            }
            const fetched = state.fetched.get(reference.imageId);
            if (!fetched) {
                problems.push(`${reference.imageId} 没有读过；先用 fetch_image 读取，或用本次生成的 g1`);
                continue;
            }
            // A GIF is stored with its still frame: the image model takes no GIF
            const checked = validateReferenceImageBytes(fetched.still.data, reference.imageId, {
                unsupportedMessage: `${reference.imageId} ${NON_VISION_REFERENCE}`,
            });
            if (!checked.ok) {
                problems.push(checked.problem);
                continue;
            }
            images.push(checked.image);
            continue;
        }

        const searchId = reference.searchId ?? '';
        const candidate = state.candidates.get(searchId);
        if (!candidate) {
            problems.push(`${searchId} 不是本次的搜索结果编号`);
            continue;
        }

        const downloaded = await downloadCandidateMedia(candidate, { fetchImage: dependencies.fetchImage, signal });
        if (!downloaded.ok) {
            problems.push(`${searchId} 取不到图：${downloaded.error}`);
            continue;
        }
        const checked = validateReferenceImageBytes(downloaded.media.still.data, searchId, {
            unsupportedMessage: `${searchId} ${NON_VISION_REFERENCE}`,
        });
        if (!checked.ok) {
            problems.push(checked.problem);
            continue;
        }
        images.push(checked.image);
    }

    if (problems.length > 0) return { ok: false, error: `参数有误：\n${problems.map((p) => `- ${p}`).join('\n')}` };
    return { ok: true, images };
};

export const createGenerateImageTool = (
    context: ReplyToolContext,
    state: ReplyMediaState,
    options: GenerateImageToolOptions = {}
): ToolHandler => {
    const dependencies = options.dependencies ?? PRODUCTION_DEPENDENCIES;
    const resizeImage = dependencies.resizeImage ?? defaultResizeImage;
    const hasSticker = options.sticker !== undefined;
    const recordImageGeneration = options.recordImageGeneration;
    const onCapabilityEvent = options.onCapabilityEvent;

    return {
        definition: {
            name: GENERATE_IMAGE_TOOL_NAME,
            description: descriptionOf(hasSticker),
            inputSchema: inputSchemaOf(hasSticker),
        },
        statusText: '🎨 正在画图…',
        chatAction: 'upload_photo',
        execute: async (rawArgs, signal) => {
            const startedAt = Date.now();
            const logPrecheckFailure = (
                kind: string,
                model: string = 'unknown',
                refs = 0,
                refKB = 0
            ): void => {
                console.log(
                    `[generate_image] model=${model} refs=${refs} refKB=${refKB} attempt=0 ` +
                        `durMs=${Date.now() - startedAt} outcome=precheck_failed kind=${kind}`
                );
            };

            // Pictures may already be on the reply: a drawn picture is only a
            // candidate until send_image adds it, so drawing after sending is fine.
            // A sticker, file, or widget, though, still excludes pictures.
            if (state.hasReplySticker || state.hasReplyFile || state.hasReplyWidget) {
                logPrecheckFailure('attachment_mutex');
                return imageToolError(ONE_ATTACHMENT_PER_REPLY);
            }
            if (state.generated.size >= MAX_GENERATED_IMAGES) {
                logPrecheckFailure('max_generated');
                return imageToolError(
                    `本条回复已经画了 ${MAX_GENERATED_IMAGES} 张（${generatedImageIds(state).join(' ')}），不能再画。` +
                        "用 send_image(image_id='gN') 把要发的发出去，可以多次 send_image 一起发（最多 10 张）。"
                );
            }

            const parsed = parseGenerateImageArgs(rawArgs);
            if (!parsed.ok) {
                logPrecheckFailure('invalid_args');
                return imageToolError(parsed.error);
            }
            const { args } = parsed;
            const combinedSignal = AbortSignal.any([signal, context.signal]);

            const references = await resolveImageReferences(args.references, {
                chatId: context.chatId,
                contextIndex: context.contextIndex,
                loadMessageImages: dependencies.loadMessageImages,
                loadAnimationFrame: dependencies.loadAnimationFrame,
            });
            if (!references.ok) {
                logPrecheckFailure('invalid_references', args.model);
                return imageToolError(references.error);
            }

            const web = await resolveWebReferences(
                args.webReferences,
                state,
                dependencies,
                combinedSignal,
                options.sticker
            );
            if (!web.ok) {
                logPrecheckFailure('invalid_web_references', args.model, references.images.length, totalReferenceKB(references.images));
                return imageToolError(web.error);
            }

            const rawReferences = [...references.images, ...web.images];
            if (rawReferences.length > MAX_REFERENCE_IMAGES) {
                logPrecheckFailure('too_many_references', args.model, rawReferences.length, totalReferenceKB(rawReferences));
                return imageToolError(
                    `参考图最多 ${MAX_REFERENCE_IMAGES} 张（现在 ${rawReferences.length} 张）。` +
                        '去掉几张再试：references 和 web_references 合计不能超。'
                );
            }

            const referenceImages = await optimizeReferencesForModel(
                rawReferences,
                args.model,
                resizeImage,
                combinedSignal
            );
            const refKB = totalReferenceKB(referenceImages);
            const budget = checkTotalReferenceBytes(referenceImages, args.model);
            if (!budget.ok) {
                logPrecheckFailure('reference_bytes_exceeded', args.model, referenceImages.length, refKB);
                return imageToolError(budget.error);
            }

            const modelId = modelIdOf(args.model);
            // A call-billed model has no token usage to price: only its count
            // reaches the metrics, so no sink rides its request.
            const usageSink =
                CALL_BILLED_IMAGE_MODELS.has(modelId) ||
                (recordImageGeneration === undefined && onCapabilityEvent === undefined)
                    ? undefined
                    : createUsageSink(
                          onCapabilityEvent === undefined ? undefined : { onCapabilityEvent }
                      );
            const outcome = await generateImage(
                {
                    prompt: args.prompt,
                    references: referenceImages,
                    aspectRatio: args.aspectRatio,
                    resolution: args.resolution,
                    quality: args.quality,
                    transparent: args.transparent,
                    model: args.model,
                },
                {
                    sendMessage: dependencies.sendMessage,
                    signal: combinedSignal,
                    ...(usageSink === undefined ? {} : { usageSink }),
                    ...options.generationOptions,
                }
            );
            const aspectNote =
                ` aspect=${args.aspectRatio ?? 'auto'}` +
                (args.resolution === undefined ? '' : ` res=${args.resolution}`) +
                (args.quality === undefined ? '' : ` quality=${args.quality}`) +
                (args.transparent ? ' transparent=true' : '');
            const durMs = Date.now() - startedAt;
            if (!outcome.ok) {
                const httpStatus = failureHttpStatusOf(outcome.failure);
                const statusNote = httpStatus === null ? '' : ` httpStatus=${httpStatus}`;
                console.log(
                    `[generate_image] model=${args.model}${aspectNote} refs=${referenceImages.length} refKB=${refKB} ` +
                        `attempt=${outcome.attempt} durMs=${durMs} outcome=failed kind=${outcome.failure.kind}${statusNote}: ` +
                        failureLogDetail(outcome.failure)
                );
                // Record failed upstream attempt per model without counting as successful generation
                recordImageGeneration?.(modelId, null, {
                    failureKind: outcome.failure.kind,
                    route: routeOf(usageSink),
                });
                return imageToolError(
                    describeImageGenerationFailure(outcome.failure, args.model, outcome.timeoutMs),
                    {
                        argument: describeGenerateImageArgument(args, referenceImages.length),
                        result: describeImageGenerationFailureTrace(outcome.failure),
                    }
                );
            }

            const id = nextGeneratedImageId(state);
            const drawn: GeneratedImage = {
                id,
                data: outcome.image.data,
                mimeType: outcome.image.mimeType,
            };
            state.generated.set(id, drawn);
            console.log(
                `[generate_image] ${id} model=${args.model}${aspectNote} refs=${referenceImages.length} refKB=${refKB} ` +
                    `attempt=${outcome.attempt} durMs=${durMs} outcome=ok out=${outcome.image.mimeType} ${outcome.image.data.length}B ` +
                    `(${state.generated.size}/${MAX_GENERATED_IMAGES} for this reply, not sent)`
            );
            // After the picture is kept: only successful generations are billed
            recordImageGeneration?.(modelId, roundUsageOf(usageSink), { route: routeOf(usageSink) });
            return imageToolSuccess(
                drawn,
                args,
                MAX_GENERATED_IMAGES - state.generated.size,
                outcome.grounding,
                referenceImages.length
            );
        },
    };
};
