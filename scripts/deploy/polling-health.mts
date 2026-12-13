/**
 * What `deploy:check` makes of the long-polling state /api/health reports.
 *
 * The panel answers before the bot takes updates (getMe and deleteWebhook go
 * through the proxy first), so an answering container is not yet a working
 * release: `--wait` keeps asking while the target build says `starting`, and
 * fails on `error` or `stopped`. A build released before polling was reported
 * has no field at all; that is said in a note, not held against the release
 * (a rollback to such an image must still pass).
 *
 * Pure: the docker calls stay in check.mts.
 */
import { match } from 'ts-pattern';
import type { LiveHealth, LivePolling } from '../lib/production.mts';

export type PollingVerdict =
    | { readonly kind: 'running' }
    /** The build does not report polling */
    | { readonly kind: 'unreported' }
    | { readonly kind: 'starting' }
    | { readonly kind: 'failed'; readonly reason: string };

/** What a failure class usually means on this bot */
const ERROR_CLASS_HINTS: ReadonlyMap<string, string> = new Map([
    ['GrammyError 401', 'Telegram rejected the bot token'],
    ['GrammyError 409', 'another process polls with the same token, or a webhook is set'],
]);

const sinceText = (polling: LivePolling): string => (polling.since === null ? '' : ` since ${polling.since}`);

const failedReason = (polling: LivePolling): string => {
    const errorClass = polling.errorClass;
    const hint = errorClass === null ? undefined : ERROR_CLASS_HINTS.get(errorClass);
    const detail = errorClass === null ? '' : `: ${errorClass}${hint === undefined ? '' : ` (${hint})`}`;
    return `long polling is ${polling.state}${sinceText(polling)}${detail}; the bot takes no updates until it restarts`;
};

export const judgePolling = (polling: LivePolling | null): PollingVerdict => {
    if (polling === null) return { kind: 'unreported' };
    return match(polling.state)
        .returnType<PollingVerdict>()
        .with('running', () => ({ kind: 'running' }))
        .with('starting', () => ({ kind: 'starting' }))
        .with('error', 'stopped', () => ({ kind: 'failed', reason: failedReason(polling) }))
        .with('unrecognized', () => ({
            kind: 'failed',
            reason: `the bot reports a long-polling state this checkout does not know${sinceText(polling)}`,
        }))
        .exhaustive();
};

/** `polling=running since …`, for the `live` line */
export const describePolling = (polling: LivePolling | null): string => {
    if (polling === null) return 'polling=not reported';
    const errorClass = polling.errorClass === null ? '' : ` (${polling.errorClass})`;
    return `polling=${polling.state}${sinceText(polling)}${errorClass}`;
};

export interface ReleaseWaitInput {
    /** docker's `.State.Status` of the production container */
    readonly containerStatus: string;
    /** /api/health, null while not answering */
    readonly live: LiveHealth | null;
    /** The full commit being released */
    readonly target: string;
}

/**
 * Whether `--wait` can stop asking: the container answers and either runs
 * another build (nothing to wait for; reported as a problem) or the target
 * build's polling has left `starting`.
 */
export const isReleaseSettled = ({ containerStatus, live, target }: ReleaseWaitInput): boolean => {
    if (containerStatus !== 'running' || live === null) return false;
    if (live.version === null || !target.startsWith(live.version)) return true;
    return judgePolling(live.polling).kind !== 'starting';
};

/** The reason the release is not done as far as polling goes, or null; called once the wait is over */
export const pollingReleaseProblem = (polling: LivePolling | null, waitedSeconds: number): string | null =>
    match(judgePolling(polling))
        .returnType<string | null>()
        .with({ kind: 'running' }, { kind: 'unreported' }, () => null)
        .with({ kind: 'starting' }, () => `long polling did not start within ${waitedSeconds}s (still starting${polling === null ? '' : sinceText(polling)})`)
        .with({ kind: 'failed' }, (verdict) => verdict.reason)
        .exhaustive();
