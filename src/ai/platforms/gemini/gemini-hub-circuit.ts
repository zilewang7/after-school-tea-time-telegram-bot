/**
 * Lightweight in-memory circuit breaker and error classifier for routing
 * Gemini requests through a custom Hub endpoint with automatic fallback to
 * the operator's own Vertex SA (ADC).
 */
import { match } from 'ts-pattern';
import type { HubCircuitHealth } from '../../../shared/contracts/core/index.js';
import { classifyErrorKind } from '../../../shared/error-kind.js';
import { isAuthKeyBroken, isModelLevelRejection } from './gemini-hub-errors.js';
import { classifyRoundFailure } from './gemini-recovery-policy.js';
import { httpStatusOf } from './gemini-tool-request.js';

/**
 * Thrown (or reported on a broken round) when an upstream returns HTTP 200
 * with an empty SSE stream (0 chunks, or 0 parts with no finishReason).
 */
export class EmptyGeminiStreamError extends Error {
    constructor(message = 'Empty Gemini stream: upstream unavailable') {
        super(message);
        this.name = 'EmptyGeminiStreamError';
    }
}

export type HubFallbackAction =
    | 'none'
    | 'retry_then_fallback'
    | 'immediate_fallback'
    | 'immediate_fallback_no_cb'
    | 'immediate_fallback_open_cb';

const CONTEXT_LENGTH_MESSAGE =
    /context[_ ]length|too many tokens|token count exceeds|prompt is too long|maximum context|max(?:imum)? tokens? exceeded/i;
const REQUIRES_BILLING_MESSAGE = /requires billing/i;
/** The channel cannot read gs:// at all; the request, not the Hub, is at fault */
const GCS_REFERENCE_MESSAGE = /cloud storage|gs:\/\//i;
const UPSTREAM_TOOL_INCOMPATIBLE_MESSAGE =
    /unsupported tool type|tool definitions are invalid/i;

const isAbortError = (error: unknown): boolean =>
    error instanceof Error && (error.name === 'AbortError' || error.message === 'Aborted');

const errorMessageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/**
 * Decides how a Hub failure should be handled:
 * - `none`: do not retry Hub, do not fall back, do not trip circuit breaker
 *   (user aborts, 400 bad requests, content filters, context overflow).
 * - `immediate_fallback_open_cb`: skip Hub retry, fall back to Vertex at once,
 *   and open the circuit immediately (402 insufficient balance, 401, a 403
 *   that says the key itself is broken: see isAuthKeyBroken).
 * - `immediate_fallback`: skip Hub retry, fall back to Vertex, count toward CB
 *   (other 403 channel errors).
 * - `immediate_fallback_no_cb`: fall back at once without counting toward CB
 *   (the Hub answered, so its ticket is settled as a success): the request
 *   carries something this channel cannot serve (gs:// media), or the channel
 *   refuses this model only (404, a model-level 403 such as "Model price is
 *   not configured"), which says nothing about other models on the Hub.
 * - `retry_then_fallback`: wait briefly and retry Hub once (giving AxonHub a
 *   chance to switch channels), then fall back to Vertex if it fails again
 *   (429, 408, 5xx/524, 403 requires billing, timeout, network, empty stream).
 *   Callers skip the Hub retry after a timeout (see isHubRetryWorthwhile).
 *
 * The 403 checks run in this order: requires billing, broken key, model-level.
 */
export interface ClassifyHubFallbackOptions {
    /**
     * When true (gs:// large-media Hub lane), HTTP 400 responses other than
     * content_filter / context_length trigger immediate fallback to own Vertex SA
     * (handles upstream proxy fileData.mimeType bugs or rotated-SA GCS fetch errors).
     */
    readonly largeMedia?: boolean;
}

export const classifyHubFallback = (
    error: unknown,
    stopped: boolean,
    options?: ClassifyHubFallbackOptions
): HubFallbackAction => {
    if (stopped || isAbortError(error)) return 'none';

    const status = httpStatusOf(error);
    const message = errorMessageOf(error);

    if (classifyErrorKind(error) === 'content_filter') return 'none';
    if (CONTEXT_LENGTH_MESSAGE.test(message)) return 'none';
    if (error instanceof EmptyGeminiStreamError) return 'retry_then_fallback';
    if (status === 400) {
        if (options?.largeMedia === true) return 'immediate_fallback';
        if (GCS_REFERENCE_MESSAGE.test(message)) return 'immediate_fallback_no_cb';
        if (isModelLevelRejection(error)) return 'immediate_fallback_no_cb';
        if (UPSTREAM_TOOL_INCOMPATIBLE_MESSAGE.test(message)) return 'retry_then_fallback';
        return 'none';
    }

    if (status === 402 || status === 401) return 'immediate_fallback_open_cb';
    if (status === 403) {
        if (REQUIRES_BILLING_MESSAGE.test(message)) return 'retry_then_fallback';
        if (isAuthKeyBroken(error)) return 'immediate_fallback_open_cb';
        if (isModelLevelRejection(error)) return 'immediate_fallback_no_cb';
        return 'immediate_fallback';
    }
    if (status === 404) return 'immediate_fallback_no_cb';
    if (status === 429 || status === 408 || (status !== undefined && status >= 500 && status <= 599)) {
        return 'retry_then_fallback';
    }

    const roundKind = classifyRoundFailure(error, false);
    if (
        roundKind === 'timeout' ||
        roundKind === 'rate_limit' ||
        roundKind === 'upstream' ||
        roundKind === 'network'
    ) {
        return 'retry_then_fallback';
    }
    return 'none';
};

/**
 * A second Hub attempt only helps when AxonHub can switch channels in time:
 * after a first-chunk timeout the request already waited the whole budget,
 * and on the large-media lane every attempt re-reads the file from the bucket.
 */
export const isHubRetryWorthwhile = (error: unknown, largeMedia: boolean): boolean =>
    !largeMedia && classifyErrorKind(error) !== 'timeout';

export type HubCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type HubCircuitTicket = 'hub' | 'half-open' | 'bypass';

/** A read-only view of one breaker: the wire shape GET /api/health reports */
export type HubCircuitSnapshot = HubCircuitHealth;

const SNAPSHOT_STATE_OF: Readonly<Record<HubCircuitState, HubCircuitSnapshot['state']>> = {
    CLOSED: 'closed',
    OPEN: 'open',
    HALF_OPEN: 'half-open',
};

export interface HubCircuitOptions {
    readonly name: string;
    readonly failureThreshold: number;
    readonly cooldownMs: number;
    /**
     * A half-open probe that has not reported back within this time is
     * presumed lost and the next caller probes again (default: cooldownMs)
     */
    readonly probeTimeoutMs?: number;
    readonly now?: () => number;
}

export interface HubCircuitFailureOptions {
    readonly immediateOpen?: boolean;
}

/**
 * CLOSED -> OPEN -> HALF_OPEN state machine with single-probe stampede guard.
 *
 * Every non-bypass ticket must be settled exactly once: recordSuccess,
 * recordFailure, or release (the attempt ended without saying anything about
 * the Hub, e.g. the user stopped). A half-open ticket that is never settled
 * would otherwise keep every later caller on the bypass; probeTimeoutMs is
 * the backstop for that.
 */
export class HubCircuitBreaker {
    private readonly name: string;
    private readonly failureThreshold: number;
    private readonly cooldownMs: number;
    private readonly probeTimeoutMs: number;
    private readonly now: () => number;
    private state: HubCircuitState = 'CLOSED';
    private consecutiveFailures = 0;
    private openedAt = 0;
    private probeInFlight = false;
    private probeStartedAt = 0;

    constructor(options: HubCircuitOptions) {
        this.name = options.name;
        this.failureThreshold = Math.max(1, options.failureThreshold);
        this.cooldownMs = Math.max(1, options.cooldownMs);
        this.probeTimeoutMs = Math.max(1, options.probeTimeoutMs ?? this.cooldownMs);
        this.now = options.now ?? Date.now;
    }

    getState(): HubCircuitState {
        return this.state;
    }

    /** The breaker as it stands now; changes nothing (an elapsed cooldown stays 'open' until a caller acquires) */
    snapshot(): HubCircuitSnapshot {
        const isoOf = (epochMs: number): string => new Date(epochMs).toISOString();
        const nextProbeAtMs = match(this.state)
            .returnType<number | null>()
            .with('CLOSED', () => null)
            .with('OPEN', () => this.openedAt + this.cooldownMs)
            .with('HALF_OPEN', () => (this.probeInFlight ? this.probeStartedAt + this.probeTimeoutMs : this.now()))
            .exhaustive();
        return {
            lane: this.name,
            state: SNAPSHOT_STATE_OF[this.state],
            consecutiveFailures: this.consecutiveFailures,
            openedAt: this.state === 'CLOSED' ? null : isoOf(this.openedAt),
            nextProbeAt: nextProbeAtMs === null ? null : isoOf(nextProbeAtMs),
        };
    }

    acquire(): HubCircuitTicket {
        if (this.state === 'CLOSED') return 'hub';
        if (this.state === 'OPEN') {
            if (this.now() - this.openedAt < this.cooldownMs) {
                return 'bypass';
            }
            this.state = 'HALF_OPEN';
        }
        // HALF_OPEN: allow only the single in-flight probe; concurrent callers bypass to Vertex
        if (this.probeInFlight && this.now() - this.probeStartedAt < this.probeTimeoutMs) {
            return 'bypass';
        }
        if (this.probeInFlight) {
            console.warn(`[gemini-cb] name=${this.name} state=HALF_OPEN probe_lost=1 reprobe=1`);
        }
        this.probeInFlight = true;
        this.probeStartedAt = this.now();
        return 'half-open';
    }

    recordSuccess(ticket: HubCircuitTicket): void {
        if (ticket === 'bypass') return;
        const wasHalfOpen = this.state === 'HALF_OPEN' || ticket === 'half-open';
        this.consecutiveFailures = 0;
        this.state = 'CLOSED';
        this.probeInFlight = false;
        if (wasHalfOpen) {
            console.log(`[gemini-cb] name=${this.name} state=CLOSED recovered=1`);
        }
    }

    recordFailure(ticket: HubCircuitTicket, options: HubCircuitFailureOptions = {}): void {
        if (ticket === 'bypass') return;
        if (ticket === 'half-open') {
            this.open();
            console.warn(
                `[gemini-cb] name=${this.name} state=OPEN reason=probe_failed cooldownMs=${this.cooldownMs}`
            );
            return;
        }
        this.consecutiveFailures += 1;
        if (options.immediateOpen === true || this.consecutiveFailures >= this.failureThreshold) {
            this.open();
            const reason = options.immediateOpen === true ? ' reason=immediate' : '';
            console.warn(
                `[gemini-cb] name=${this.name} state=OPEN failures=${this.consecutiveFailures} cooldownMs=${this.cooldownMs}${reason}`
            );
        }
    }

    /**
     * The attempt ended without a verdict on the Hub (stopped by the user, or
     * aborted while waiting to retry). A half-open probe is handed back so the
     * next request probes at once; a normal ticket changes nothing.
     */
    release(ticket: HubCircuitTicket): void {
        if (ticket !== 'half-open' || this.state !== 'HALF_OPEN') return;
        this.probeInFlight = false;
    }

    private open(): void {
        this.state = 'OPEN';
        this.openedAt = this.now();
        // A fresh cooldown starts; whatever probe was out reports into it or is forgotten
        this.probeInFlight = false;
    }
}
