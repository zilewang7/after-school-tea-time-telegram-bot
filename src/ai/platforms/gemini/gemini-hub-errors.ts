/**
 * Reading Hub failures: whether a 403 came from the edge WAF rather than the
 * API, whether it says the key itself is broken or only this model is
 * refused, whether two Hub URLs share a host, a short log-safe excerpt of an
 * error, and the GCP service agent a bucket-permission error names.
 *
 * Every test reads the API error the SDK reports (`{"error":{message, status,
 * details}}`, the body passed through) rather than the whole message, so a
 * word in one field cannot pair with a word in another.
 */
import { isJsonObject } from '../../../shared/json-object.js';
import { httpStatusOf } from './gemini-tool-request.js';

const EXCERPT_MAX_CHARS = 160;
/** Only for errors that are not the SDK's JSON wrapping at all */
const EDGE_PAGE_MARKERS =
    /<!doctype html|<html|<head>|<body|cloudflare|attention required|you have been blocked|access denied|request blocked|web application firewall/i;
/** A JSON API error whose message is itself an HTML page (a relay passed the page through) */
const HTML_DOCUMENT_START = /^\s*(?:<!doctype html|<html)/i;
/**
 * For a non-JSON body the SDK puts the HTTP reason phrase where an API error
 * carries its gRPC status (PERMISSION_DENIED): "Forbidden" over HTTP/1.1,
 * nothing over HTTP/2.
 */
const SYNTHESIZED_STATUSES: ReadonlySet<string> = new Set(['Forbidden', '']);
/** Tokens long enough to be keys or bearer secrets are masked in log excerpts */
const SECRET_LIKE = /\b(?:AIza[\w-]{10,}|sk-[\w-]{10,}|ya29\.[\w.-]{10,}|[A-Za-z0-9_-]{40,})\b/g;
const SERVICE_AGENT = /[a-z0-9-]+@gcp-sa-[a-z0-9-]+\.iam\.gserviceaccount\.com/i;

/** google.rpc.ErrorInfo reasons that say this key (or its project) cannot be used at all */
const KEY_BROKEN_REASONS: ReadonlySet<string> = new Set([
    'API_KEY_INVALID',
    'API_KEY_EXPIRED',
    'API_KEY_SERVICE_BLOCKED',
    'API_KEY_HTTP_REFERRER_BLOCKED',
    'API_KEY_IP_ADDRESS_BLOCKED',
    'CONSUMER_SUSPENDED',
    'SERVICE_DISABLED',
]);
/**
 * Key-status phrases: AxonHub's "API key has been automatically disabled due
 * to upstream price change", Google's "API key not valid / expired / was
 * reported as leaked", OpenAI-style relays' invalid_api_key and
 * insufficient_quota. The gap between "API key" and its status is bounded to
 * one sentence.
 */
const KEY_BROKEN_PHRASES: readonly RegExp[] = [
    /\bapi[ _-]?key\b[^.\n]{0,80}?\b(?:disabled|invalid|expired|revoked|not valid|suspended|leaked|blocked)\b/i,
    /\b(?:invalid|incorrect)[ _-]api[ _-]key\b/i,
    /\binsufficient[ _-]?(?:balance|quota|credits?)\b/i,
];
/**
 * The channel refuses this model, not the key: AxonHub's "Model price is not
 * configured", and the usual model-not-found / not-allowed wordings. Other
 * models on the same key keep working, so the circuit must not count it.
 */
const MODEL_LEVEL_PHRASES: readonly RegExp[] = [
    /\bprice\b[^.\n]{0,40}?\bnot configured\b/i,
    /\bno such model\b|\bmodel_not_found\b/i,
    /\bmodel\b[^.\n]{0,80}?\b(?:not found|does not exist|is not supported|not supported|unsupported|not available|not allowed|not permitted)\b/i,
    /\bnot (?:allowed|permitted) to (?:use|access) (?:the |this )?model\b/i,
];

const rawMessageOf = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    return isJsonObject(error) && typeof error.message === 'string' ? error.message : String(error);
};

interface InnerApiError {
    readonly message: string;
    readonly status: string | null;
    /** `details[].reason` of google.rpc.ErrorInfo entries */
    readonly reasons: readonly string[];
}

const reasonsOf = (details: unknown): string[] =>
    Array.isArray(details)
        ? details.flatMap((detail) => (isJsonObject(detail) && typeof detail.reason === 'string' ? [detail.reason] : []))
        : [];

/** The SDK reports `{"error":{"message","code","status","details"}}` as the ApiError message */
const innerApiErrorOf = (message: string): InnerApiError | null => {
    try {
        const parsed: unknown = JSON.parse(message);
        if (!isJsonObject(parsed) || !isJsonObject(parsed.error)) return null;
        const inner = parsed.error;
        return {
            message: typeof inner.message === 'string' ? inner.message : '',
            status: typeof inner.status === 'string' ? inner.status : null,
            reasons: reasonsOf(inner.details),
        };
    } catch {
        return null;
    }
};

/** The API error's own message when the SDK wrapped one, else the raw text */
const apiMessageOf = (error: unknown): string => {
    const raw = rawMessageOf(error);
    return innerApiErrorOf(raw)?.message ?? raw;
};

/**
 * A 403 the origin's WAF/CDN answered (a non-JSON body, see
 * SYNTHESIZED_STATUSES; or a JSON error whose message is an HTML page), as
 * opposed to a JSON API error such as a disabled key, whatever words its
 * message holds ("Access denied"). Only the former hits every key on the
 * same host alike.
 */
export const isEdgeBlock = (error: unknown): boolean => {
    if (httpStatusOf(error) !== 403) return false;
    const raw = rawMessageOf(error);
    const inner = innerApiErrorOf(raw);
    if (inner === null) return EDGE_PAGE_MARKERS.test(raw);
    if (inner.status !== null && SYNTHESIZED_STATUSES.has(inner.status)) return true;
    return HTML_DOCUMENT_START.test(inner.message);
};

/**
 * The key is unusable until someone fixes it (disabled, invalid, expired,
 * out of balance): the circuit opens at once instead of counting. Read from
 * the gRPC status, the ErrorInfo reasons and known key-status phrases only.
 */
export const isAuthKeyBroken = (error: unknown): boolean => {
    const inner = innerApiErrorOf(rawMessageOf(error));
    if (inner !== null) {
        if (inner.status === 'UNAUTHENTICATED') return true;
        if (inner.reasons.some((reason) => KEY_BROKEN_REASONS.has(reason))) return true;
    }
    const message = apiMessageOf(error);
    return KEY_BROKEN_PHRASES.some((phrase) => phrase.test(message));
};

/** The channel refuses this model only (see MODEL_LEVEL_PHRASES) */
export const isModelLevelRejection = (error: unknown): boolean => {
    const message = apiMessageOf(error);
    return MODEL_LEVEL_PHRASES.some((phrase) => phrase.test(message));
};

const hostOf = (url: string): string | null => {
    try {
        return new URL(url).host;
    } catch {
        return null;
    }
};

/**
 * Whether two Hub base URLs share a host (and port): a WAF page there blocks
 * both keys alike. A trailing slash, a path or letter case does not tell
 * them apart; an unparsable URL falls back to comparing the trimmed text.
 */
export const isSameHubHost = (primaryUrl: string, secondaryUrl: string): boolean => {
    const primaryHost = hostOf(primaryUrl.trim());
    const secondaryHost = hostOf(secondaryUrl.trim());
    if (primaryHost === null || secondaryHost === null) return primaryUrl.trim() === secondaryUrl.trim();
    return primaryHost === secondaryHost;
};

/** A short, single-line, secret-masked excerpt for fallback log lines */
export const errorExcerptOf = (error: unknown): string => {
    const raw = rawMessageOf(error);
    const inner = innerApiErrorOf(raw);
    const text = (inner?.message || raw)
        .replace(/<[^>]*>/g, ' ')
        .replace(SECRET_LIKE, '***')
        .replace(/\s+/g, ' ')
        .trim();
    const characters = Array.from(text);
    const cut = characters.length > EXCERPT_MAX_CHARS ? `${characters.slice(0, EXCERPT_MAX_CHARS - 1).join('')}…` : text;
    return JSON.stringify(cut);
};

/** The service agent a bucket-permission error names, or null */
export const gcsServiceAgentOf = (error: unknown): string | null =>
    SERVICE_AGENT.exec(rawMessageOf(error))?.[0] ?? null;
