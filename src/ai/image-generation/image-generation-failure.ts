/**
 * Why an image request came back without an image, sorted into the cases the
 * chat model (and our bounded self-healing retry) can act on.
 */
import { match, P } from 'ts-pattern';
import { classifyErrorKind } from '../../shared/error-kind.js';
import { isJsonObject } from '../../shared/json-object.js';
import type { DrainedImageStream } from './drain-image-stream.js';

export type ImageGenerationFailure =
    /** HTTP 429 / RESOURCE_EXHAUSTED: the shared quota is congested for now */
    | { readonly kind: 'busy'; readonly httpStatus?: number }
    | { readonly kind: 'timeout' }
    /** The reply was stopped */
    | { readonly kind: 'stopped' }
    /** A filter the safety settings cannot switch off refused it */
    | {
          readonly kind: 'blocked';
          readonly reason: string;
          readonly text: string;
          readonly httpStatus?: number;
      }
    /** Finished without an image; reason is the finish reason, null when the response said none */
    | { readonly kind: 'no-image'; readonly reason: string | null; readonly text: string }
    /** Answered with text instead of an image */
    | { readonly kind: 'text-only'; readonly text: string }
    /** Retryable upstream/network/corrupt-output transient failure */
    | {
          readonly kind: 'transient';
          readonly message: string;
          readonly httpStatus?: number;
          readonly reason?: string;
      }
    | { readonly kind: 'error'; readonly message: string; readonly httpStatus?: number };

/** What aborted a request, read off the signals that could have */
export interface AbortCauses {
    readonly stopped: boolean;
    /** The request's own deadline passed */
    readonly timedOut: boolean;
}

export interface ClassifyGenerationErrorContext {
    /** Elapsed time of the failed attempt in ms, used for slow generic 400 detection */
    readonly elapsedMs?: number;
}

/** Long enough to say what went wrong, short enough to stay a tool result */
const ERROR_MESSAGE_MAX_LENGTH = 300;

/** Slow generic relay 400 openai_error threshold (ms) treated as transient */
export const SLOW_OPENAI_400_THRESHOLD_MS = 30_000;

const BLOCKED_FINISH_REASONS: ReadonlySet<string> = new Set([
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'SAFETY',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
]);

const NO_IMAGE_FINISH_REASONS: ReadonlySet<string> = new Set([
    'NO_IMAGE',
    'IMAGE_OTHER',
    'IMAGE_RECITATION',
    'RECITATION',
    'OTHER',
]);

const SAFETY_ERROR_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
    { pattern: /moderation_blocked/i, reason: 'moderation_blocked' },
    { pattern: /content_policy_violation/i, reason: 'content_policy_violation' },
    { pattern: /safety_violations/i, reason: 'safety_violations' },
    { pattern: /safety_system|safety system/i, reason: 'safety_system' },
    { pattern: /content.?policy/i, reason: 'content_policy' },
    { pattern: /content.?filter/i, reason: 'content_filter' },
];

const EXPLICIT_AUTH_OR_BILLING_PATTERN =
    /\b401\b|\b403\b|unauthenticated|permission_denied|invalid.?api.?key|billing|hard.?limit|insufficient_quota/i;

const EXPLICIT_CLIENT_ERROR_PATTERN =
    /invalid_image|unsupported_image|prompt.?too.?long|imageSize is not supported|invalid_value/i;

const INVALID_IMAGE_OUTPUT_PATTERN =
    /downloaded image is empty|decoded image is empty|not a valid png\/jpeg\/webp|no image generated|no image url or data in response|empty or invalid image bytes/i;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const stringField = (value: unknown, key: string): string | null => {
    if (!isJsonObject(value)) return null;
    const field = value[key];
    return typeof field === 'string' && field.length > 0 ? field : null;
};

const numberField = (value: unknown, key: string): number | null => {
    if (!isJsonObject(value)) return null;
    const field = value[key];
    return typeof field === 'number' && Number.isSafeInteger(field) ? field : null;
};

const statusFromMessage = (message: string): number | null => {
    const matched =
        message.match(/\bgot status:\s*(\d{3})\b/i) ??
        message.match(/\bHTTP\s+(\d{3})\b/i) ??
        message.match(/^(\d{3})\s+/);
    if (!matched) return null;
    const parsed = Number(matched[1]);
    return Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : null;
};

const httpStatusOf = (error: unknown, message: string): number | null =>
    numberField(error, 'status') ?? numberField(error, 'statusCode') ?? statusFromMessage(message);

const combinedErrorTextOf = (error: unknown, message: string): string => {
    const code = stringField(error, 'code');
    const type = stringField(error, 'type');
    const nestedError = isJsonObject(error) ? error.error : undefined;
    const nestedCode = stringField(nestedError, 'code');
    const nestedType = stringField(nestedError, 'type');
    return [message, code, type, nestedCode, nestedType].filter((part): part is string => part !== null).join(' ');
};

const safetyReasonOf = (combinedText: string, errorKind: ReturnType<typeof classifyErrorKind>): string | null => {
    for (const entry of SAFETY_ERROR_PATTERNS) {
        if (entry.pattern.test(combinedText)) return entry.reason;
    }
    return errorKind === 'content_filter' ? 'CONTENT_POLICY' : null;
};

const isExplicitClientOrAuthError = (combinedText: string, httpStatus: number | null): boolean =>
    httpStatus === 401 ||
    httpStatus === 403 ||
    EXPLICIT_AUTH_OR_BILLING_PATTERN.test(combinedText) ||
    EXPLICIT_CLIENT_ERROR_PATTERN.test(combinedText);

const isSlowGenericOpenAI400 = (
    combinedText: string,
    httpStatus: number | null,
    elapsedMs: number | undefined
): boolean =>
    elapsedMs !== undefined &&
    elapsedMs > SLOW_OPENAI_400_THRESHOLD_MS &&
    (httpStatus === 400 || /\b400\b/.test(combinedText)) &&
    /openai_error/i.test(combinedText);

/** A request that threw: a stop wins over everything, the deadline over what it caused */
export const classifyGenerationError = (
    error: unknown,
    causes: AbortCauses,
    context: ClassifyGenerationErrorContext = {}
): ImageGenerationFailure => {
    if (causes.stopped) return { kind: 'stopped' };

    const message = messageOf(error);
    const truncated = message.slice(0, ERROR_MESSAGE_MAX_LENGTH);
    const httpStatus = httpStatusOf(error, message);
    const errorKind = classifyErrorKind(error);
    const combinedText = combinedErrorTextOf(error, message);

    if (causes.timedOut || errorKind === 'timeout') return { kind: 'timeout' };

    const safetyReason = safetyReasonOf(combinedText, errorKind);
    if (safetyReason !== null) {
        return {
            kind: 'blocked',
            reason: safetyReason,
            text: '',
            ...(httpStatus === null ? {} : { httpStatus }),
        };
    }

    if (isExplicitClientOrAuthError(combinedText, httpStatus)) {
        return {
            kind: 'error',
            message: truncated,
            ...(httpStatus === null ? {} : { httpStatus }),
        };
    }

    if (errorKind === 'rate_limit') {
        return {
            kind: 'busy',
            ...(httpStatus === null ? {} : { httpStatus }),
        };
    }

    if (INVALID_IMAGE_OUTPUT_PATTERN.test(message)) {
        return {
            kind: 'transient',
            message: truncated,
            reason: 'invalid-image',
            ...(httpStatus === null ? {} : { httpStatus }),
        };
    }

    if (errorKind === 'upstream' || errorKind === 'network') {
        return {
            kind: 'transient',
            message: truncated,
            ...(httpStatus === null ? {} : { httpStatus }),
        };
    }

    if (isSlowGenericOpenAI400(combinedText, httpStatus, context.elapsedMs)) {
        return {
            kind: 'transient',
            message: truncated,
            httpStatus: httpStatus ?? 400,
            reason: 'slow-openai-400',
        };
    }

    return {
        kind: 'error',
        message: truncated,
        ...(httpStatus === null ? {} : { httpStatus }),
    };
};

/** Whether generateImage may spend its single self-healing retry on this failure */
export const isRetryableImageFailure = (failure: ImageGenerationFailure): boolean =>
    match(failure)
        .with({ kind: 'transient' }, () => true)
        .with({ kind: 'busy' }, () => true)
        .with({ kind: 'timeout' }, () => true)
        .with({ kind: 'no-image' }, ({ text }) => text === '')
        .with({ kind: 'stopped' }, { kind: 'blocked' }, { kind: 'text-only' }, { kind: 'error' }, () => false)
        .exhaustive();

export const failureHttpStatusOf = (failure: ImageGenerationFailure): number | null =>
    match(failure)
        .with({ kind: 'busy' }, { kind: 'blocked' }, { kind: 'transient' }, { kind: 'error' }, (item) =>
            item.httpStatus ?? null
        )
        .otherwise(() => null);

const blockReasonOf = (rawResponse: unknown): string | null =>
    match(rawResponse)
        .with({ promptFeedback: { blockReason: P.string.select() } }, (reason) => reason)
        .otherwise(() => null);

/** First candidate's finish reason; candidates may arrive as an object keyed 'undefined' */
const finishReasonOf = (rawResponse: unknown): string | null => {
    if (!isJsonObject(rawResponse)) return null;
    const { candidates } = rawResponse;
    const candidateList: unknown[] = Array.isArray(candidates)
        ? candidates
        : isJsonObject(candidates)
            ? Object.values(candidates)
            : [];
    return match(candidateList[0])
        .with({ finishReason: P.string.select() }, (reason) => reason)
        .otherwise(() => null);
};

/** A stream that ended without an image */
export const classifyMissingImage = (drained: DrainedImageStream): ImageGenerationFailure => {
    const text = drained.text.trim();

    const blockReason = blockReasonOf(drained.rawResponse);
    if (blockReason !== null) return { kind: 'blocked', reason: blockReason, text };

    const finishReason = finishReasonOf(drained.rawResponse);
    if (finishReason !== null && BLOCKED_FINISH_REASONS.has(finishReason)) {
        return { kind: 'blocked', reason: finishReason, text };
    }
    if (finishReason !== null && NO_IMAGE_FINISH_REASONS.has(finishReason)) {
        return { kind: 'no-image', reason: finishReason, text };
    }
    if (text) return { kind: 'text-only', text };
    return { kind: 'no-image', reason: finishReason, text: '' };
};

/**
 * The failure as one log fragment. The platform layer rethrows without
 * logging, so this is where the upstream message and reason codes surface;
 * the image model's own words stay out of the log.
 */
export const failureLogDetail = (failure: ImageGenerationFailure): string =>
    match(failure)
        .with({ kind: 'blocked' }, ({ reason }) => `blocked (${reason})`)
        .with({ kind: 'no-image' }, ({ reason }) => `no-image (${reason ?? 'no finish reason'})`)
        .with({ kind: 'transient' }, ({ message, reason }) => {
            const cleaned = message.replace(/\s+/g, ' ');
            return reason === undefined ? `transient: ${cleaned}` : `transient (${reason}): ${cleaned}`;
        })
        .with({ kind: 'error' }, ({ message }) => `error: ${message.replace(/\s+/g, ' ')}`)
        .otherwise(({ kind }) => kind);
