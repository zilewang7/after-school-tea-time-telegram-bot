/**
 * One generate_image request: a single-turn call to an image model through the
 * platform path /picbanana and /picgpt use, with the generate_image output
 * knobs on top.
 *
 * Two models are on offer: nano-banana (Gemini, the default) and the GPT image
 * model. Both take the same user turn; only the platform config differs — the
 * aspect-ratio knobs and the image-search grounding exist on the Gemini side.
 *
 * The reference images ride the user turn, ahead of the prompt: that is where
 * the model reads them, while images replayed in a model turn are ignored.
 * There is exactly one attempt on our side. Whether to retry, rephrase or give
 * up is the chat model's call, so every failure comes back classified instead.
 * (The OpenAI platform's image path still retries on its own, as /picgpt does.)
 *
 * The platform logs this request like any chat request: part sizes and the
 * prompt's first 100 characters, the same exposure the chat text it came
 * from already has. No secret travels in a prompt.
 */
import { GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL } from '../../config/models.js';
import type {
    GroundingData,
    ImageOutputOptions,
    ImageQuality,
    PlatformConfig,
    StreamChunk,
    UnifiedContentPart,
    UnifiedMessage,
} from '../types.js';
import type { UsageSink } from '../usage/usage-types.js';
import { drainImageStream, type GeneratedImage } from './drain-image-stream.js';
import {
    classifyGenerationError,
    classifyMissingImage,
    isRetryableImageFailure,
    type AbortCauses,
    type ImageGenerationFailure,
} from './image-generation-failure.js';
import { sniffImageMime, type SniffedImageMime } from './image-mime.js';

/** Wall-clock budget of one nano-banana image request, stream included */
export const IMAGE_GENERATION_TIMEOUT_MS = 120_000;
/** Wall-clock budget of one GPT image request (edit + ref upload p90 ~82s) */
export const GPT_IMAGE_GENERATION_TIMEOUT_MS = 180_000;

/** Minimum remaining deadline budget needed before spending a single self-healing retry */
export const BANANA_MIN_RETRY_BUDGET_MS = 35_000;
export const GPT_MIN_RETRY_BUDGET_MS = 75_000;

const RETRY_BACKOFF_MIN_MS = 1_500;
const RETRY_BACKOFF_MAX_MS = 3_000;
const MAX_GENERATION_ATTEMPTS = 2;

/** Stands in for the image model's default system instruction on these requests */
const IMAGE_INSTRUCTION = 'Generate the image the user describes. Always respond with an image.';

/** From scratch there is no source shape to follow */
const DEFAULT_ASPECT_RATIO = '1:1';

export interface ImageReference {
    readonly data: Buffer;
    readonly mimeType: string;
}

/** Image models generate_image can call; the GPT one only when the call asks */
export const IMAGE_MODEL_CHOICES = ['banana', 'gpt'] as const;

export type ImageModelChoice = (typeof IMAGE_MODEL_CHOICES)[number];

export const IMAGE_RESOLUTIONS = ['1K', '2K', '4K'] as const;
export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];

export const IMAGE_QUALITIES = ['low', 'medium', 'high'] as const;
export type ImageQualityChoice = (typeof IMAGE_QUALITIES)[number];

/** Nano-banana draws unless the call says otherwise */
export const DEFAULT_IMAGE_MODEL_CHOICE: ImageModelChoice = 'banana';

export const imageGenerationTimeoutOf = (choice: ImageModelChoice): number =>
    choice === 'gpt' ? GPT_IMAGE_GENERATION_TIMEOUT_MS : IMAGE_GENERATION_TIMEOUT_MS;

export const minRetryBudgetOf = (choice: ImageModelChoice): number =>
    choice === 'gpt' ? GPT_MIN_RETRY_BUDGET_MS : BANANA_MIN_RETRY_BUDGET_MS;

export interface ImageGenerationRequest {
    readonly prompt: string;
    /** Images to follow or edit, in the order the prompt describes them */
    readonly references: readonly ImageReference[];
    /** Undefined: square from scratch, the source's shape when editing */
    readonly aspectRatio?: string;
    /** Output resolution tier (1K default / 2K / 4K) */
    readonly resolution?: ImageResolution;
    /** Rendering quality (GPT Image: low / medium / high) */
    readonly quality?: ImageQualityChoice;
    /** True: request native RGBA transparent background (banana & gpt) */
    readonly transparent?: boolean;
    /** Undefined: nano-banana */
    readonly model?: ImageModelChoice;
}

/** The platform entry point (platform-factory's sendMessage) */
export type SendImageRequest = (
    messages: UnifiedMessage[],
    config: PlatformConfig
) => Promise<AsyncIterable<StreamChunk>>;

export interface ImageGenerationOptions {
    readonly sendMessage: SendImageRequest;
    /** Aborts when the reply is stopped */
    readonly signal: AbortSignal;
    /** Defaults to imageGenerationTimeoutOf(choice) */
    readonly timeoutMs?: number;
    /**
     * Rides the platform config so the image model's round usage reaches the
     * reply metrics; absent = nobody prices this generation.
     */
    readonly usageSink?: UsageSink;
    /** Test override for retry backoff delay in ms (defaults to 1.5s-3s + jitter) */
    readonly retryDelayMs?: number;
    /** Test override for minimum remaining budget required to retry */
    readonly minRetryBudgetMs?: number;
    /** Test override for wall-clock ms */
    readonly now?: () => number;
    /** Test override for jitter RNG in [0, 1) */
    readonly random?: () => number;
}

export interface ValidatedGeneratedImage extends GeneratedImage {
    readonly mimeType: SniffedImageMime;
}

export type ImageGenerationOutcome =
    | {
          readonly ok: true;
          readonly image: ValidatedGeneratedImage;
          /** Image-search grounding of this generation, when the model reported it */
          readonly grounding: GroundingData | null;
          readonly attempt: number;
          readonly timeoutMs: number;
      }
    | {
          readonly ok: false;
          readonly failure: ImageGenerationFailure;
          readonly attempt: number;
          readonly timeoutMs: number;
      };

const buildRequestMessages = (request: ImageGenerationRequest): UnifiedMessage[] => {
    const referenceParts = request.references.map(
        (reference): UnifiedContentPart => ({
            type: 'image',
            imageData: reference.data.toString('base64'),
            mimeType: reference.mimeType,
            sizeBytes: reference.data.length,
        })
    );
    return [{ role: 'user', content: [...referenceParts, { type: 'text', text: request.prompt }] }];
};

const bananaImageOutputFor = (request: ImageGenerationRequest): ImageOutputOptions => {
    const aspectRatio =
        request.aspectRatio ?? (request.references.length === 0 ? DEFAULT_ASPECT_RATIO : undefined);
    return {
        ...(aspectRatio === undefined ? {} : { aspectRatio }),
        ...(request.transparent === true ? { background: 'transparent' } : {}),
        imageSize: request.resolution ?? '1K',
        instruction: IMAGE_INSTRUCTION,
    };
};

const gptImageOutputFor = (request: ImageGenerationRequest): ImageOutputOptions | undefined => {
    const quality: ImageQuality | undefined = request.quality;
    const output: ImageOutputOptions = {
        ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
        ...(request.resolution === undefined ? {} : { imageSize: request.resolution }),
        ...(request.transparent === true ? { background: 'transparent' } : {}),
        ...(quality === undefined ? {} : { quality }),
    };
    return Object.keys(output).length > 0 ? output : undefined;
};

/**
 * The platform config of the chosen model. Both models receive output knobs
 * (aspectRatio, resolution, transparent, and gpt quality); both take
 * maxRetries: 1 so this orchestrator owns the single bounded retry.
 */
const requestConfig = (
    choice: ImageModelChoice,
    request: ImageGenerationRequest,
    signal: AbortSignal,
    timeoutMs: number,
    usageSink: UsageSink | undefined
): PlatformConfig => {
    if (choice === 'gpt') {
        const imageOutput = gptImageOutputFor(request);
        return {
            model: OPENAI_IMAGE_MODEL,
            signal,
            maxRetries: 1,
            timeout: timeoutMs,
            ...(imageOutput === undefined ? {} : { imageOutput }),
            ...(usageSink === undefined ? {} : { usageSink }),
        };
    }
    return {
        model: GEMINI_IMAGE_MODEL,
        signal,
        maxRetries: 1,
        // The platform's per-attempt timeout must not undercut the deadline
        timeout: timeoutMs,
        imageOutput: bananaImageOutputFor(request),
        ...(usageSink === undefined ? {} : { usageSink }),
    };
};

const sleepAbortable = (ms: number, signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
        if (signal.aborted) {
            resolve(false);
            return;
        }
        if (ms <= 0) {
            resolve(true);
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
        signal.addEventListener('abort', onAbort, { once: true });
    });

const retryBackoffMsOf = (options: ImageGenerationOptions): number => {
    if (options.retryDelayMs !== undefined) return Math.max(0, options.retryDelayMs);
    const random = options.random ?? Math.random;
    return Math.round(RETRY_BACKOFF_MIN_MS + random() * (RETRY_BACKOFF_MAX_MS - RETRY_BACKOFF_MIN_MS));
};

export const generateImage = async (
    request: ImageGenerationRequest,
    options: ImageGenerationOptions
): Promise<ImageGenerationOutcome> => {
    const choice = request.model ?? DEFAULT_IMAGE_MODEL_CHOICE;
    const timeoutMs = options.timeoutMs ?? imageGenerationTimeoutOf(choice);
    const minRetryBudget = options.minRetryBudgetMs ?? minRetryBudgetOf(choice);
    const now = options.now ?? Date.now;
    const startedAt = now();
    const deadlineAt = startedAt + timeoutMs;
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => {
        deadlineController.abort(new Error('Image generation timed out'));
    }, timeoutMs);
    const deadline = deadlineController.signal;
    const abortCauses = (): AbortCauses => ({ stopped: options.signal.aborted, timedOut: deadline.aborted });
    const messages = buildRequestMessages(request);

    try {
        for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt += 1) {
            const attemptStartedAt = now();
            const attemptTimeoutMs = attempt === 1 ? timeoutMs : Math.max(1, deadlineAt - attemptStartedAt);
            const combinedSignal = AbortSignal.any([options.signal, deadline]);
            let failure: ImageGenerationFailure;

            try {
                const stream = await options.sendMessage(
                    messages,
                    requestConfig(choice, request, combinedSignal, attemptTimeoutMs, options.usageSink)
                );
                const drained = await drainImageStream(stream);

                // A stream cut short by an abort can end quietly, without an image
                const { stopped, timedOut } = abortCauses();
                if (stopped) return { ok: false, failure: { kind: 'stopped' }, attempt, timeoutMs };
                if (!drained.image) {
                    failure = timedOut ? { kind: 'timeout' } : classifyMissingImage(drained);
                } else {
                    const { data } = drained.image;
                    const mimeType = data.length > 0 ? sniffImageMime(data) : null;
                    if (mimeType !== null) {
                        return {
                            ok: true,
                            image: { data, mimeType },
                            grounding: drained.grounding,
                            attempt,
                            timeoutMs,
                        };
                    }
                    // Reject empty or non-PNG/JPEG/WebP output bytes rather than silently labeling as PNG
                    failure = {
                        kind: 'transient',
                        reason: 'invalid-image',
                        message:
                            data.length === 0
                                ? 'Empty or invalid image bytes returned'
                                : 'Empty or invalid image bytes returned (not PNG/JPEG/WebP)',
                    };
                }
            } catch (error) {
                failure = classifyGenerationError(error, abortCauses(), {
                    elapsedMs: Math.max(0, now() - attemptStartedAt),
                });
            }

            const remainingMs = deadlineAt - now();
            const canRetry =
                attempt < MAX_GENERATION_ATTEMPTS &&
                !options.signal.aborted &&
                !deadline.aborted &&
                remainingMs >= minRetryBudget &&
                isRetryableImageFailure(failure);
            if (!canRetry) {
                return { ok: false, failure, attempt, timeoutMs };
            }

            const backoffMs = retryBackoffMsOf(options);
            if (remainingMs - backoffMs < minRetryBudget) {
                return { ok: false, failure, attempt, timeoutMs };
            }
            const waited = await sleepAbortable(backoffMs, combinedSignal);
            if (!waited) {
                const { stopped } = abortCauses();
                return {
                    ok: false,
                    failure: stopped ? { kind: 'stopped' } : { kind: 'timeout' },
                    attempt,
                    timeoutMs,
                };
            }
        }

        return { ok: false, failure: { kind: 'error', message: 'Image generation attempts exhausted' }, attempt: MAX_GENERATION_ATTEMPTS, timeoutMs };
    } finally {
        clearTimeout(deadlineTimer);
    }
};
