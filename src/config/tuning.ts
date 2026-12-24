/**
 * Layer 3 internal tuning constants and test hooks.
 *
 * Defaults live here in typed code rather than cluttering `.env.example`,
 * while still honoring explicit env overrides for offline tests or emergency
 * incident tuning.
 */

import { envFlag } from './env-flag.js';
import { isModelEffort, type ModelEffort } from './model-capabilities.js';

// Re-exported for the readers that import it from here; env-flag.ts is its home
export { envFlag };

const MAX_TIMER_MS = 2 ** 31 - 1;

export const TUNING_DEFAULTS = {
    mentionBatchWindowMs: 500,
    comfyFastPollMs: 2_000,
    comfyPictureJobTimeoutMs: 15 * 60 * 1000,
    comfyVideoJobTimeoutMs: 30 * 60 * 1000,
    comfyHealthTimeoutMs: 20_000,
    comfySubmitTimeoutMs: 150_000,
    comfyPollTimeoutMs: 15_000,
    comfyDownloadTimeoutMs: 300_000,
    comfyVideoDownloadTimeoutMs: 600_000,
    luoxuPreviewPollIntervalMs: 1_000,
    luoxuPreviewIvSettleMs: 4_000,
    luoxuPreviewIvRecheckCooldownMs: 10_000,
    customEmojiPerMessage: 8,
    interjectionMediaWaitMs: 6_000,
    interjectionMaxPerSession: 10,
    interjectionMaxPassivePerRound: 10,
    // Measured first-token p50 12s / p90 69s (see FIRST_TOKEN_TIMEOUT_MS in
    // gemini-platform.ts): a cut below p90 kills healthy slow replies
    geminiProxyFirstChunkTimeoutMs: 90_000,
    geminiImageProxyTimeoutMs: 60_000,
    // gs:// media needs 50s to over 5 minutes before the first token
    geminiLargeMediaProxyTimeoutMs: 300_000,
    geminiImageVertexFallbackMaxRetries: 3,
    geminiProxyRetryDelayMs: 800,
    geminiProxyMaxRetries: 1,
    geminiHubSecondaryMaxRetries: 0,
    geminiHubCbFailureThreshold: 3,
    geminiHubCbCooldownMs: 300_000,
    geminiHubCostMultiplier: 1,
    geminiHubSecondaryCostMultiplier: 1,
    geminiHubSecondaryMaxToolRounds: 1,
    geminiGroundingProxyTimeoutMs: 25_000,
} as const;

export type ComfyTimeoutEnvKey =
    | 'COMFY_HEALTH_TIMEOUT_MS'
    | 'COMFY_SUBMIT_TIMEOUT_MS'
    | 'COMFY_POLL_TIMEOUT_MS'
    | 'COMFY_DOWNLOAD_TIMEOUT_MS'
    | 'COMFY_VIDEO_DOWNLOAD_TIMEOUT_MS';

export type CustomEmojiTuningKey =
    | 'CUSTOM_EMOJI_PREVIEW_CONCURRENCY'
    | 'CUSTOM_EMOJI_ACQUISITION_CONCURRENCY'
    | 'CUSTOM_EMOJI_ACQUISITION_QUEUE'
    | 'CUSTOM_EMOJI_TELEGRAM_CONCURRENCY'
    | 'CUSTOM_EMOJI_TELEGRAM_QUEUE'
    | 'CUSTOM_EMOJI_RECOVERY_BATCH'
    | 'CUSTOM_EMOJI_RECOVERY_INTERVAL_MS'
    | 'CUSTOM_EMOJI_ACQUISITION_TIMEOUT_MS'
    | 'CUSTOM_EMOJI_ASSET_TIMEOUT_MS'
    | 'CUSTOM_EMOJI_CONTEXT_LIMIT'
    | 'CUSTOM_EMOJI_CONTEXT_BYTES'
    | 'CUSTOM_EMOJI_CONTEXT_TIMEOUT_MS';

const parsePositiveIntStrict = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const parseNonNegativeIntStrict = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

const parseBoundedPositiveSafeInt = (
    raw: string | undefined,
    fallback: number,
    maximum: number,
): number => {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
};

/** Idle connection pool timeout for SQLite (unset in production; shortened by offline harness). */
export const getDbPoolIdleMs = (): number | undefined => {
    const parsed = Number(process.env.DB_POOL_IDLE_MS);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_MS ? parsed : undefined;
};

/** Telegram edit pacing multiplier (tests only; unset in production). */
export const getEditCoordinatorTimeScaleRaw = (): string | undefined =>
    process.env.EDIT_COORDINATOR_TIME_SCALE;

/** Sliding debounce window for merging a burst of triggers (ms). */
export const getMentionBatchWindowMs = (): number => {
    const parsed = Number(process.env.MENTION_BATCH_WINDOW_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : TUNING_DEFAULTS.mentionBatchWindowMs;
};

/** Fast poll interval during the first 30s of a ComfyUI job (ms). */
export const getComfyFastPollMs = (): number => {
    const parsed = Number(process.env.COMFY_FAST_POLL_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : TUNING_DEFAULTS.comfyFastPollMs;
};

export const getComfyPictureJobTimeoutMs = (): number =>
    Number(process.env.COMFY_JOB_TIMEOUT_MS ?? TUNING_DEFAULTS.comfyPictureJobTimeoutMs);

export const getComfyVideoJobTimeoutMs = (): number =>
    Number(process.env.COMFY_VIDEO_JOB_TIMEOUT_MS ?? TUNING_DEFAULTS.comfyVideoJobTimeoutMs);

export const getComfyTimeoutMs = (name: ComfyTimeoutEnvKey, fallback: number): number => {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};

export const getLuoxuPreviewPollIntervalMs = (): number =>
    parsePositiveIntStrict(process.env.LUOXU_PREVIEW_POLL_INTERVAL_MS, TUNING_DEFAULTS.luoxuPreviewPollIntervalMs);

export const getLuoxuPreviewIvSettleMs = (): number =>
    parsePositiveIntStrict(process.env.LUOXU_PREVIEW_IV_SETTLE_MS, TUNING_DEFAULTS.luoxuPreviewIvSettleMs);

export const getLuoxuPreviewIvRecheckCooldownMs = (): number =>
    parsePositiveIntStrict(
        process.env.LUOXU_PREVIEW_IV_RECHECK_COOLDOWN_MS,
        TUNING_DEFAULTS.luoxuPreviewIvRecheckCooldownMs,
    );

/** CUSTOM_EMOJI_ENABLED: custom emoji previews, recovery and context atlases (default on) */
export const isCustomEmojiEnabled = (): boolean => envFlag('CUSTOM_EMOJI_ENABLED', true);

export const getCustomEmojiPerMessageLimit = (): number =>
    parseBoundedPositiveSafeInt(
        process.env.CUSTOM_EMOJI_PER_MESSAGE ?? String(TUNING_DEFAULTS.customEmojiPerMessage),
        TUNING_DEFAULTS.customEmojiPerMessage,
        TUNING_DEFAULTS.customEmojiPerMessage,
    );

export const getCustomEmojiTuningInt = (
    name: CustomEmojiTuningKey,
    fallback: number,
    maximum: number,
): number => parseBoundedPositiveSafeInt(process.env[name], fallback, maximum);

export const getH3PromptFile = (fallback: string): string => process.env.H3_PROMPT_FILE ?? fallback;

export const getGrokPromptModel = (fallback: string): string => process.env.GROK_PROMPT_MODEL ?? fallback;

/** Bounded wait (ms) for pending media/preview/OCR on newly interjected messages. */
export const getInterjectionMediaWaitMs = (): number =>
    parsePositiveIntStrict(process.env.INTERJECTION_MEDIA_WAIT_MS, TUNING_DEFAULTS.interjectionMediaWaitMs);

/** Maximum active trigger interjections accepted per reply session. */
export const getInterjectionMaxPerSession = (): number =>
    parsePositiveIntStrict(process.env.INTERJECTION_MAX_PER_SESSION, TUNING_DEFAULTS.interjectionMaxPerSession);

/** Maximum passive reply-tree messages absorbed in a single tool round. */
export const getInterjectionMaxPassivePerRound = (): number =>
    parsePositiveIntStrict(
        process.env.INTERJECTION_MAX_PASSIVE_PER_ROUND,
        TUNING_DEFAULTS.interjectionMaxPassivePerRound,
    );

/** Whether Hub requests fall back to the local Vertex SA (ADC) when credentials exist. */
export const isGeminiVertexFallbackEnabled = (): boolean => envFlag('GEMINI_VERTEX_FALLBACK', true);

/** First-chunk timeout (ms) for chat requests routed through a custom Hub endpoint. */
export const getGeminiProxyFirstChunkTimeoutMs = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_PROXY_FIRST_CHUNK_TIMEOUT_MS,
        TUNING_DEFAULTS.geminiProxyFirstChunkTimeoutMs,
    );

/** Timeout (ms) for image-generation requests routed through a custom Hub endpoint. */
export const getGeminiImageProxyTimeoutMs = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_IMAGE_PROXY_TIMEOUT_MS,
        TUNING_DEFAULTS.geminiImageProxyTimeoutMs,
    );

/** First-chunk timeout (ms) for gs:// large-media requests routed through a custom Hub endpoint. */
export const getGeminiLargeMediaProxyTimeoutMs = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_LARGE_MEDIA_PROXY_TIMEOUT_MS,
        TUNING_DEFAULTS.geminiLargeMediaProxyTimeoutMs,
    );

/**
 * Retry budget of the own-Vertex fallback for image models. /picbanana asks
 * for 50 attempts to ride out Hub congestion; once the Hub has failed, that
 * budget must not move wholesale to the operator's own project.
 */
export const getGeminiImageVertexFallbackMaxRetries = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_IMAGE_VERTEX_FALLBACK_MAX_RETRIES,
        TUNING_DEFAULTS.geminiImageVertexFallbackMaxRetries,
    );

/** Short backoff (ms) before retrying once on the Hub to trigger upstream channel failover. */
export const getGeminiProxyRetryDelayMs = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_PROXY_RETRY_DELAY_MS,
        TUNING_DEFAULTS.geminiProxyRetryDelayMs,
    );

export const getGeminiProxyMaxRetries = (): number =>
    parseNonNegativeIntStrict(
        process.env.GEMINI_PROXY_MAX_RETRIES,
        TUNING_DEFAULTS.geminiProxyMaxRetries,
    );

export const getGeminiHubSecondaryMaxRetries = (): number =>
    parseNonNegativeIntStrict(
        process.env.GEMINI_HUB_SECONDARY_MAX_RETRIES,
        TUNING_DEFAULTS.geminiHubSecondaryMaxRetries,
    );

/** Consecutive Hub failures required to trip the Hub circuit breaker. */
export const getGeminiHubCbFailureThreshold = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_HUB_CB_FAILURE_THRESHOLD,
        TUNING_DEFAULTS.geminiHubCbFailureThreshold,
    );

/** Cooldown duration (ms) before an open Hub circuit breaker allows one half-open probe. */
export const getGeminiHubCbCooldownMs = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_HUB_CB_COOLDOWN_MS,
        TUNING_DEFAULTS.geminiHubCbCooldownMs,
    );

/**
 * Cost multiplier of the primary Hub key over list prices: the token part of
 * the `hub` cost class (lanes `hub`, `large-media` and `image-hub` while images
 * ride the primary Hub; lane-cost-class.ts is the source of that mapping). A
 * dedicated image endpoint is priced by its own GEMINI_IMAGE_COST_MULTIPLIER.
 *
 * From schema v55 the multiplier is snapshotted into reply_metrics when a row
 * is written, so changing it re-prices only lane-split rows written before v55;
 * rows without lane usage (before v54) stay at list price.
 */
export const getGeminiHubCostMultiplier = (): number => {
    const raw = process.env.GEMINI_HUB_COST_MULTIPLIER;
    if (raw === undefined || raw.trim() === '') return TUNING_DEFAULTS.geminiHubCostMultiplier;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : TUNING_DEFAULTS.geminiHubCostMultiplier;
};

/**
 * Cost multiplier of the secondary Hub key (`hub-secondary` lane and cost
 * class) over list prices. Snapshotted into reply_metrics from schema v55 like
 * GEMINI_HUB_COST_MULTIPLIER, so a change re-prices only rows written before.
 */
export const getGeminiHubSecondaryCostMultiplier = (): number => {
    const raw = process.env.GEMINI_HUB_SECONDARY_COST_MULTIPLIER;
    if (raw === undefined || raw.trim() === '') return TUNING_DEFAULTS.geminiHubSecondaryCostMultiplier;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : TUNING_DEFAULTS.geminiHubSecondaryCostMultiplier;
};

/** Optional secondary Hub API key (e.g. 1.0x AI Studio lane for single-round fallback). */
export const getGeminiHubSecondaryApiKey = (): string | null => {
    const raw = process.env.GEMINI_HUB_SECONDARY_API_KEY?.trim();
    return raw ? raw : null;
};

/** Optional base URL override for the secondary Hub key (defaults to GEMINI_API_URL). */
export const getGeminiHubSecondaryApiUrl = (): string | null => {
    const raw = process.env.GEMINI_HUB_SECONDARY_API_URL?.trim();
    return raw ? raw : null;
};

/**
 * Maximum prior tool rounds eligible for the secondary Hub key (default 1 = Round 1 only).
 * Once a reply enters Round 2+, skipping a no-cache 1.0x secondary channel in favor of own
 * Vertex preserves implicit prefix caching across the remaining tool loop.
 */
export const getGeminiHubSecondaryMaxToolRounds = (): number => {
    const raw = process.env.GEMINI_HUB_SECONDARY_MAX_TOOL_ROUNDS;
    if (raw === undefined || raw.trim() === '') return TUNING_DEFAULTS.geminiHubSecondaryMaxToolRounds;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : TUNING_DEFAULTS.geminiHubSecondaryMaxToolRounds;
};

/** Ordered primary-Hub Flash models backing google_search/url_context proxy tools on hub-secondary (comma-separated). */
export const getGeminiGroundingProxyModels = (): readonly string[] => {
    const raw = process.env.GEMINI_GROUNDING_PROXY_MODEL;
    if (!raw) return [];
    const seen = new Set<string>();
    const models: string[] = [];
    for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            models.push(trimmed);
        }
    }
    return models;
};

/** First configured primary-Hub Flash model backing google_search/url_context proxy tools on hub-secondary. */
export const getGeminiGroundingProxyModel = (): string | null =>
    getGeminiGroundingProxyModels()[0] ?? null;

/** Timeout (ms) for a single grounding proxy sub-call. */
export const getGeminiGroundingProxyTimeoutMs = (): number =>
    parsePositiveIntStrict(
        process.env.GEMINI_GROUNDING_PROXY_TIMEOUT_MS,
        TUNING_DEFAULTS.geminiGroundingProxyTimeoutMs,
    );

/**
 * Operator default thinking effort for a Gemini chat without its own setting.
 * It applies only to Gemini text (non-image-output) models whose efforts offer
 * the value; thinking-effort.ts geminiDefaultEffortOverrideOf decides that.
 */
export const getGeminiDefaultThinkingEffort = (): ModelEffort | null => {
    const raw = process.env.GEMINI_DEFAULT_THINKING_EFFORT?.trim().toLowerCase();
    if (raw === undefined || raw === '') return null;
    return isModelEffort(raw) ? raw : null;
};

/**
 * When true and GEMINI_IMAGE_API_URL/KEY are unset, route image generation
 * models (e.g. gemini-nano-banana-3) directly to own Vertex SA instead of Hub.
 */
export const getGeminiImageUseVertex = (): boolean => envFlag('GEMINI_IMAGE_USE_VERTEX', false);
