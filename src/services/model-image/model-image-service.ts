/**
 * The process-wide deriver, and one batch of derivations under a shared
 * deadline. Every channel (context, interjections, tool results) goes through
 * the same deriver so they share one cache and one sidecar budget.
 */
import { readModelImageConfig } from '../../config/model-media.js';
import { requestImageResize } from '../tgs-client.js';
import {
    createModelImageDeriver,
    type KeepReason,
    type ModelImageDeriver,
    type ModelImageOutcome,
} from './model-image-deriver.js';

let activeDeriver: ModelImageDeriver | null = null;

/** Built on first use: the env is read once, like the rest of the tuning */
export const getModelImageDeriver = (): ModelImageDeriver => {
    activeDeriver ??= createModelImageDeriver({
        config: readModelImageConfig(),
        resize: (data, options) => requestImageResize(data, options),
    });
    return activeDeriver;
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
                })
            )
        );
        logPass(options.label, inputs, outcomes);
        return outcomes;
    } finally {
        clearTimeout(timer);
    }
};
