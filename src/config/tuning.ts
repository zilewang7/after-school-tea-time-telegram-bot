/**
 * Layer 3 internal tuning constants and test hooks.
 *
 * Defaults live here in typed code rather than cluttering `.env.example`,
 * while still honoring explicit env overrides for offline tests or emergency
 * incident tuning.
 */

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

export const isCustomEmojiEnabled = (): boolean => process.env.CUSTOM_EMOJI_ENABLED !== '0';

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

/** Mid-turn interjection / steering feature flag (default off: requires explicit '1'). */
export const isInterjectionEnabled = (): boolean => process.env.INTERJECTION_ENABLE === '1';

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
