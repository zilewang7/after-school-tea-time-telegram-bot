/**
 * The process-wide deriver, and one batch of derivations under a shared
 * deadline. Every channel (context, interjections, tool results) goes through
 * the same deriver so they share one cache and one sidecar budget.
 */
import { SIDECAR_MAX_SIDE, SIDECAR_MIN_SIDE, readModelImageConfig } from '../../config/model-media.js';
import { extractVideoFrame, requestImageResize, transcodeVideoToMp4 } from '../tgs-client.js';
import {
    createModelImageDeriver,
    type GifStillMaker,
    type KeepReason,
    type ModelImageDeriver,
    type ModelImageOutcome,
} from './model-image-deriver.js';

let activeDeriver: ModelImageDeriver | null = null;

/**
 * GIF → mp4 → first frame: the sidecar's `/frame` takes only video, and both
 * endpoints already exist, so no sidecar change is needed. An mp4 frame comes
 * back as JPEG, at most 1280px on its long side.
 */
const gifStillViaSidecar: GifStillMaker = async (gif, { signal }) => {
    const video = await transcodeVideoToMp4(gif, 'image/gif');
    if (video === null || signal?.aborted === true) return null;
    const frame = await extractVideoFrame(video.data, video.mimeType, signal);
    return frame?.data ?? null;
};

/** Built on first use: the env is read once, like the rest of the tuning */
export const getModelImageDeriver = (): ModelImageDeriver => {
    activeDeriver ??= createModelImageDeriver({
        config: readModelImageConfig(),
        resize: (data, options) => requestImageResize(data, options),
        gifStill: gifStillViaSidecar,
    });
    return activeDeriver;
};

/**
 * A JPEG of `data` whose long side is at most `maxSide`, for a platform limit
 * the derivative did not meet (audit P2-18); null when the sidecar cannot
 * make one. Uses the derivatives' quality and timeout.
 */
export const shrinkImageForPlatform = async (
    data: Buffer,
    maxSide: number,
    signal?: AbortSignal
): Promise<Buffer | null> => {
    const { config } = getModelImageDeriver();
    const outcome = await requestImageResize(data, {
        maxSide: Math.min(SIDECAR_MAX_SIDE, Math.max(SIDECAR_MIN_SIDE, Math.floor(maxSide))),
        quality: config.quality,
        timeoutMs: config.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
    });
    return outcome.ok ? outcome.data : null;
};

/** Offline tests swap in a deriver with a fake resizer; null restores the default */
export const setModelImageDeriverForTests = (deriver: ModelImageDeriver | null): void => {
    activeDeriver = deriver;
};

export interface DerivePassOptions {
    /** The reply's stop signal */
    readonly signal?: AbortSignal;
    /** Absent = the process-wide deriver */
    readonly deriver?: ModelImageDeriver;
    /** Log label, e.g. `context` or `tool fetch_image` */
    readonly label: string;
    /** GIFs become their first frame (context and interjection pictures) */
    readonly allowGifStill?: boolean;
}

/** Reasons not worth a log line: nothing was attempted */
const QUIET_REASONS: ReadonlySet<KeepReason> = new Set(['small', 'unsupported', 'animated', 'disabled']);

const kilobytes = (bytes: number): string => `${Math.round(bytes / 1024)}KB`;

const logPass = (label: string, inputs: readonly Buffer[], outcomes: readonly ModelImageOutcome[]): void => {
    let derived = 0;
    let cached = 0;
    let before = 0;
    let after = 0;
    const kept = new Map<KeepReason, number>();
    outcomes.forEach((outcome, index) => {
        const input = inputs[index];
        if (input === undefined) return;
        if (outcome.kind === 'derived') {
            derived += 1;
            if (outcome.cached) cached += 1;
            before += input.length;
            after += outcome.data.length;
            return;
        }
        kept.set(outcome.reason, (kept.get(outcome.reason) ?? 0) + 1);
    });
    const noisyKept = [...kept].filter(([reason]) => !QUIET_REASONS.has(reason));
    if (derived === 0 && noisyKept.length === 0) return;
    const keptText = [...kept].map(([reason, count]) => `${reason}×${count}`).join(', ');
    console.log(
        `[model-image] ${label}: ${derived}/${outcomes.length} derived` +
            (derived > 0 ? ` (${cached} cached) ${kilobytes(before)}→${kilobytes(after)}` : '') +
            (keptText === '' ? '' : `; kept ${keptText}`)
    );
};

/**
 * Derive a batch of pictures concurrently (the deriver caps the sidecar
 * calls). Pictures still queued when the batch deadline passes keep their
 * originals; the reply never waits longer than that.
 */
export const deriveModelImages = async (
    inputs: readonly Buffer[],
    options: DerivePassOptions
): Promise<ModelImageOutcome[]> => {
    if (inputs.length === 0) return [];
    const deriver = options.deriver ?? getModelImageDeriver();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deriver.config.passDeadlineMs);
    try {
        const outcomes = await Promise.all(
            inputs.map((input) =>
                deriver.derive(input, {
                    ...(options.signal === undefined ? {} : { signal: options.signal }),
                    waitSignal: deadline.signal,
                    ...(options.allowGifStill === true ? { allowGifStill: true } : {}),
                })
            )
        );
        logPass(options.label, inputs, outcomes);
        return outcomes;
    } finally {
        clearTimeout(timer);
    }
};
