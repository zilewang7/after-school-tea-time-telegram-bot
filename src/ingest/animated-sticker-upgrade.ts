/**
 * Background upgrade of animated stickers cached as a single still frame
 * (audit P2-16).
 *
 * When the converter cannot render the full clip of a .tgs sticker, autoSave
 * caches one PNG frame instead (kind 'animated_sticker_still'). A later
 * message that sends the same sticker reuses that row, keeps the still hint,
 * and asks this module to retry the clip render in the background:
 *
 * - one attempt at a time, and attempts start at least MIN_ATTEMPT_GAP_MS
 *   apart across all stickers, so a converter outage never turns into a burst;
 * - per sticker, a transient failure (converter down, timeout, 5xx) backs off
 *   from FIRST_RETRY_BACKOFF_MS, doubling up to MAX_RETRY_BACKOFF_MS; a
 *   permanent one (the converter rejected the document with a 4xx) is never
 *   retried in this process;
 * - nothing is scheduled while the converter is unconfigured.
 *
 * The state lives in memory, bounded to MAX_TRACKED_STICKERS entries: a
 * restart allows one more attempt per sticker.
 */
import { isTgsConverterConfigured, type TgsRenderFailure } from '../services/tgs-client.js';

/** media_cache kind of a sticker cached as one still frame */
export const ANIMATED_STICKER_STILL_KIND = 'animated_sticker_still';

const MIN_ATTEMPT_GAP_MS = 60 * 1000;
const FIRST_RETRY_BACKOFF_MS = 15 * 60 * 1000;
const MAX_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
const MAX_TRACKED_STICKERS = 1000;

/** What one upgrade attempt ended with */
export type StillUpgradeOutcome =
    | { readonly status: 'upgraded' }
    | { readonly status: 'failed'; readonly failure: TgsRenderFailure };

/** One sticker to upgrade; `attempt` downloads the .tgs again and writes the clip on success */
export interface StillUpgradeTask {
    readonly fileUniqueId: string;
    readonly attempt: () => Promise<StillUpgradeOutcome>;
}

/** Seams for the offline cases; production uses the defaults */
export interface StillUpgradeOptions {
    readonly isConverterConfigured?: () => boolean;
    readonly nowMs?: () => number;
}

type StickerRetryState =
    | { readonly kind: 'permanent' }
    | { readonly kind: 'backoff'; readonly failures: number; readonly retryAtMs: number };

const retryStates = new Map<string, StickerRetryState>();
let inflightAttempt: Promise<void> | null = null;
let lastAttemptStartedAtMs = Number.NEGATIVE_INFINITY;

/**
 * The acquire status of a cache hit. A still row keeps reporting the still,
 * so the stored hint never claims a clip the model will not get.
 */
export const cacheHitStatusOf = (cachedKind: string): 'cached' | 'cached_still' =>
    cachedKind === ANIMATED_STICKER_STILL_KIND ? 'cached_still' : 'cached';

/** Keep the map bounded: the oldest entry goes first */
const rememberRetryState = (fileUniqueId: string, state: StickerRetryState): void => {
    retryStates.delete(fileUniqueId);
    retryStates.set(fileUniqueId, state);
    if (retryStates.size <= MAX_TRACKED_STICKERS) return;
    const oldest = retryStates.keys().next().value;
    if (oldest !== undefined) retryStates.delete(oldest);
};

/**
 * Record a failed clip render, from the first render at ingest or from an
 * upgrade attempt. A transient one doubles the sticker's backoff.
 */
export const noteTgsRenderFailure = (
    fileUniqueId: string,
    failure: TgsRenderFailure,
    nowMs: number = Date.now()
): void => {
    if (failure === 'permanent') {
        rememberRetryState(fileUniqueId, { kind: 'permanent' });
        return;
    }
    const previous = retryStates.get(fileUniqueId);
    const failures = previous?.kind === 'backoff' ? previous.failures + 1 : 1;
    const backoffMs = Math.min(MAX_RETRY_BACKOFF_MS, FIRST_RETRY_BACKOFF_MS * 2 ** (failures - 1));
    rememberRetryState(fileUniqueId, { kind: 'backoff', failures, retryAtMs: nowMs + backoffMs });
};

/** A rendered clip ends the sticker's retry bookkeeping */
export const noteTgsRenderSuccess = (fileUniqueId: string): void => {
    retryStates.delete(fileUniqueId);
};

const isStickerRetryDue = (fileUniqueId: string, nowMs: number): boolean => {
    const state = retryStates.get(fileUniqueId);
    if (state === undefined) return true;
    return state.kind === 'backoff' && nowMs >= state.retryAtMs;
};

const runUpgradeAttempt = async (task: StillUpgradeTask, nowMs: () => number): Promise<void> => {
    try {
        const outcome = await task.attempt();
        if (outcome.status === 'upgraded') {
            noteTgsRenderSuccess(task.fileUniqueId);
            console.log(`[animated-sticker] upgraded still ${task.fileUniqueId} to the full clip`);
            return;
        }
        noteTgsRenderFailure(task.fileUniqueId, outcome.failure, nowMs());
        console.warn(`[animated-sticker] clip render still failing for ${task.fileUniqueId} (${outcome.failure})`);
    } catch (error) {
        noteTgsRenderFailure(task.fileUniqueId, 'transient', nowMs());
        console.error(
            `[animated-sticker] upgrade attempt failed for ${task.fileUniqueId}:`,
            error instanceof Error ? error.message : error
        );
    }
};

/**
 * Start a background upgrade when the limits allow one now. Never throws and
 * never waits for the attempt. Returns whether an attempt was started.
 */
export const scheduleStillUpgrade = (task: StillUpgradeTask, options: StillUpgradeOptions = {}): boolean => {
    const isConverterConfigured = options.isConverterConfigured ?? isTgsConverterConfigured;
    const nowMs = options.nowMs ?? Date.now;
    if (!isConverterConfigured()) return false;
    if (inflightAttempt !== null) return false;
    const startedAtMs = nowMs();
    if (startedAtMs - lastAttemptStartedAtMs < MIN_ATTEMPT_GAP_MS) return false;
    if (!isStickerRetryDue(task.fileUniqueId, startedAtMs)) return false;

    lastAttemptStartedAtMs = startedAtMs;
    const attempt = runUpgradeAttempt(task, nowMs).finally(() => {
        inflightAttempt = null;
    });
    inflightAttempt = attempt;
    return true;
};

/** Wait for the running attempt, if any (tests settle it before reporting) */
export const settleStillUpgradesForTests = async (): Promise<void> => {
    await inflightAttempt;
};

/** Lift only the global gap, keeping each sticker's backoff (tests only) */
export const resetStillUpgradeClockForTests = (): void => {
    lastAttemptStartedAtMs = Number.NEGATIVE_INFINITY;
};

/** Forget every limit (tests only; each case starts from a clean slate) */
export const resetStillUpgradesForTests = (): void => {
    retryStates.clear();
    resetStillUpgradeClockForTests();
};
