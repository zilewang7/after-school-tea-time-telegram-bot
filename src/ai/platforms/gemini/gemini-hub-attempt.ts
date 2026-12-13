/**
 * One or two attempts on a Hub lane under a circuit-breaker ticket. The ticket
 * is settled exactly once on every path (success, failure, a stop, a throw
 * while waiting to retry), so a half-open probe can never be left in flight.
 */
import {
    classifyHubFallback,
    isHubRetryWorthwhile,
    type HubCircuitBreaker,
    type HubCircuitTicket,
    type HubFallbackAction,
} from './gemini-hub-circuit.js';
import { httpStatusOf } from './gemini-tool-request.js';

export type HubFallbackDecision = Exclude<HubFallbackAction, 'none'>;

export type HubAttemptOutcome<T> =
    | { readonly kind: 'opened'; readonly value: T }
    | { readonly kind: 'fall-back'; readonly error: unknown; readonly action: HubFallbackDecision };

export interface HubAttemptOptions<T> {
    readonly circuit: HubCircuitBreaker;
    readonly ticket: Exclude<HubCircuitTicket, 'bypass'>;
    readonly open: () => Promise<T>;
    /** gs:// lane: a 400 falls back, and the Hub is never tried twice */
    readonly largeMedia: boolean;
    /** False for lanes that get a single attempt (the secondary key) */
    readonly allowRetry: boolean;
    readonly isStopped: () => boolean;
    /** Waits before the Hub retry; rejects when the reply is stopped meanwhile */
    readonly waitBeforeRetry: () => Promise<void>;
}

/**
 * Opens on the Hub, retrying once when that can help. Resolves `opened`, or
 * `fall-back` with the error the caller should fall back on; rejects with the
 * error itself when it must reach the caller unchanged (classified `none`).
 */
export const attemptOnHub = async <T>(options: HubAttemptOptions<T>): Promise<HubAttemptOutcome<T>> => {
    const { circuit, ticket } = options;
    let settled = false;
    const settle = (record: () => void): void => {
        record();
        settled = true;
    };
    const classify = (error: unknown): HubFallbackAction =>
        classifyHubFallback(error, options.isStopped(), { largeMedia: options.largeMedia });

    try {
        let error: unknown;
        try {
            const value = await options.open();
            settle(() => circuit.recordSuccess(ticket));
            return { kind: 'opened', value };
        } catch (firstError) {
            error = firstError;
        }
        let action = classify(error);
        if (
            action === 'retry_then_fallback' &&
            options.allowRetry &&
            isHubRetryWorthwhile(error, options.largeMedia)
        ) {
            await options.waitBeforeRetry();
            try {
                const value = await options.open();
                settle(() => circuit.recordSuccess(ticket));
                return { kind: 'opened', value };
            } catch (secondError) {
                error = secondError;
                action = classify(secondError);
            }
        }
        if (action === 'none') {
            // An HTTP answer (400, content filter, context length) proves the
            // Hub is up; a stop or a local error says nothing about it
            const hubAnswered = !options.isStopped() && httpStatusOf(error) !== undefined;
            settle(() => (hubAnswered ? circuit.recordSuccess(ticket) : circuit.release(ticket)));
            throw error;
        }
        if (action === 'immediate_fallback_no_cb') {
            settle(() => circuit.recordSuccess(ticket));
        } else {
            settle(() =>
                circuit.recordFailure(ticket, { immediateOpen: action === 'immediate_fallback_open_cb' })
            );
        }
        return { kind: 'fall-back', error, action };
    } finally {
        if (!settled) circuit.release(ticket);
    }
};
