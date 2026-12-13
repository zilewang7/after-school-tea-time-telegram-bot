/**
 * Reading Hub failures: whether a 403 came from the edge WAF rather than the
 * API, a short log-safe excerpt of an error, and the GCP service agent a
 * bucket-permission error names.
 */
import { isJsonObject } from '../../../shared/json-object.js';
import { httpStatusOf } from './gemini-tool-request.js';

const EXCERPT_MAX_CHARS = 160;
const HTML_MARKERS =
    /<!doctype html|<html|<head>|<body|cloudflare|attention required|you have been blocked|access denied|request blocked|web application firewall/i;
/** Tokens long enough to be keys or bearer secrets are masked in log excerpts */
const SECRET_LIKE = /\b(?:AIza[\w-]{10,}|sk-[\w-]{10,}|ya29\.[\w.-]{10,}|[A-Za-z0-9_-]{40,})\b/g;
const SERVICE_AGENT = /[a-z0-9-]+@gcp-sa-[a-z0-9-]+\.iam\.gserviceaccount\.com/i;

const rawMessageOf = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    return isJsonObject(error) && typeof error.message === 'string' ? error.message : String(error);
};

interface InnerApiError {
    readonly message: string;
    readonly status: string | null;
}

/** The SDK reports `{"error":{"message","code","status"}}` as the ApiError message */
const innerApiErrorOf = (message: string): InnerApiError | null => {
    try {
        const parsed: unknown = JSON.parse(message);
        if (!isJsonObject(parsed) || !isJsonObject(parsed.error)) return null;
        const inner = parsed.error;
        return {
            message: typeof inner.message === 'string' ? inner.message : '',
            status: typeof inner.status === 'string' ? inner.status : null,
        };
    } catch {
        return null;
    }
};

/**
 * A 403 the origin's WAF/CDN answered (HTML page, or a non-JSON body the SDK
 * wrapped with the HTTP reason phrase as its status), as opposed to a JSON
 * API error such as a disabled key. Only the former hits every key on the
 * same host alike.
 */
export const isEdgeBlock = (error: unknown): boolean => {
    if (httpStatusOf(error) !== 403) return false;
    const raw = rawMessageOf(error);
    if (HTML_MARKERS.test(raw)) return true;
    const inner = innerApiErrorOf(raw);
    // A JSON API error carries a gRPC-style status (PERMISSION_DENIED); the SDK
    // synthesizes "Forbidden" only when the body was not JSON
    return inner !== null && inner.status === 'Forbidden';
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
