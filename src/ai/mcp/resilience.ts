/**
 * Pure resilience helpers for the MCP client: error classification, replay
 * safety boundaries (R7), exponential backoff with jitter, and abort/timeout
 * racing for shared single-flight reconnects.
 */
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { match, P } from 'ts-pattern';
import { isJsonObject } from '../../shared/json-object.js';
import type { McpResilienceConfig } from './types.js';

export const MCP_CONNECT_TIMEOUT_MS = 10_000;
export const MCP_BASE_BACKOFF_MS = 5_000;
export const MCP_MAX_BACKOFF_MS = 60_000;
export const MCP_BACKOFF_JITTER_RATIO = 0.2;
/** Keep last known tools in listMcpServers() until this many consecutive failures */
export const MCP_PROMPT_CACHE_FAILURE_THRESHOLD = 3;

export const DEFAULT_MCP_RESILIENCE_CONFIG: McpResilienceConfig = {
    baseBackoffMs: MCP_BASE_BACKOFF_MS,
    maxBackoffMs: MCP_MAX_BACKOFF_MS,
    jitterRatio: MCP_BACKOFF_JITTER_RATIO,
    connectTimeoutMs: MCP_CONNECT_TIMEOUT_MS,
    random: () => Math.random(),
};

/**
 * How callMcpTool reacts to an error thrown by client.callTool:
 * - none: leave the connection alone (caller abort, non-session 4xx, JSON-RPC errors)
 * - reconnect-and-replay: failure happened before tool execution (pre-connect, closed
 *   client, or Streamable-HTTP 404/410 expired session) -> reconnect & replay at most once
 * - reconnect-no-replay: suspect/broken connection after request may have been sent
 *   (timeout, 5xx, mid-flight socket drop) -> tear down for future calls, NEVER replay
 */
export type McpCallErrorDisposition = 'none' | 'reconnect-and-replay' | 'reconnect-no-replay';

const PRE_CONNECT_CODES: ReadonlySet<string> = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
]);

const TIMEOUT_CODES: ReadonlySet<string> = new Set([
    'ETIMEDOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);

const MID_FLIGHT_TRANSPORT_CODES: ReadonlySet<string> = new Set([
    'ECONNRESET',
    'EPIPE',
    'ECONNABORTED',
    'UND_ERR_SOCKET',
    'UND_ERR_CLOSED',
]);

const CLOSED_CLIENT_MESSAGE = /not connected|connection closed/i;
const PRE_CONNECT_MESSAGE = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/i;
const TIMEOUT_MESSAGE = /timed? ?out/i;
const MID_FLIGHT_TRANSPORT_MESSAGE = /\bECONNRESET\b|socket hang up|fetch failed|network error/i;

export const describeMcpError = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/** Exponential backoff 5s -> 10s -> 20s -> 40s -> 60s with +/-20% jitter */
export const computeBackoffDelayMs = (
    consecutiveFailures: number,
    config: McpResilienceConfig
): number => {
    const exponent = Math.max(0, consecutiveFailures - 1);
    const rawDelay = Math.min(config.maxBackoffMs, config.baseBackoffMs * 2 ** exponent);
    if (rawDelay <= 0) return 0;
    const sample = Math.min(1, Math.max(0, config.random()));
    const jitterFactor = 1 + (sample * 2 - 1) * config.jitterRatio;
    return Math.max(1, Math.round(rawDelay * jitterFactor));
};

const collectErrorCodes = (error: unknown, seen = new Set<unknown>()): string[] => {
    if (error === null || typeof error !== 'object' || seen.has(error)) return [];
    seen.add(error);
    const codes: string[] = [];
    if (isJsonObject(error) && typeof error.code === 'string') {
        codes.push(error.code);
    }
    if (error instanceof Error && error.cause !== undefined) {
        codes.push(...collectErrorCodes(error.cause, seen));
    }
    if (error instanceof AggregateError) {
        for (const nested of error.errors) {
            codes.push(...collectErrorCodes(nested, seen));
        }
    }
    return codes;
};

const classifyStreamableHttpStatus = (code: number | undefined): McpCallErrorDisposition =>
    match(code)
        .returnType<McpCallErrorDisposition>()
        .with(404, 410, () => 'reconnect-and-replay')
        .with(P.number.gte(500).lte(599), () => 'reconnect-no-replay')
        .with(P.number.gte(400).lt(500), () => 'none')
        .otherwise(() => 'reconnect-no-replay');

export const classifyMcpCallError = (
    error: unknown,
    callerAborted: boolean
): McpCallErrorDisposition => {
    if (callerAborted) return 'none';

    if (error instanceof StreamableHTTPError) {
        return classifyStreamableHttpStatus(error.code);
    }

    if (error instanceof McpError) {
        if (error.code === ErrorCode.ConnectionClosed) return 'reconnect-and-replay';
        if (error.code === ErrorCode.RequestTimeout) return 'reconnect-no-replay';
        // Regular JSON-RPC errors (-32600..-32603, invalid params, method not found) leave transport healthy
        return 'none';
    }

    const codes = collectErrorCodes(error);
    if (codes.some((code) => PRE_CONNECT_CODES.has(code))) return 'reconnect-and-replay';
    if (codes.some((code) => TIMEOUT_CODES.has(code))) return 'reconnect-no-replay';
    if (codes.some((code) => MID_FLIGHT_TRANSPORT_CODES.has(code))) return 'reconnect-no-replay';

    const message = describeMcpError(error);
    if (error instanceof Error && error.name === 'TimeoutError') return 'reconnect-no-replay';
    if (TIMEOUT_MESSAGE.test(message)) return 'reconnect-no-replay';
    if (CLOSED_CLIENT_MESSAGE.test(message)) return 'reconnect-and-replay';
    if (PRE_CONNECT_MESSAGE.test(message)) return 'reconnect-and-replay';
    if (MID_FLIGHT_TRANSPORT_MESSAGE.test(message)) return 'reconnect-no-replay';

    return 'none';
};

/** Passive transport.onerror filter: ignore non-session 4xx so healthy slots stay connected */
export const shouldDegradeOnTransportError = (error: unknown): boolean =>
    classifyMcpCallError(error, false) !== 'none';

const abortReasonOf = (signal: AbortSignal): Error =>
    signal.reason instanceof Error ? signal.reason : new Error('Aborted');

/**
 * Await a shared promise while respecting one caller's abort signal and timeout
 * without cancelling the underlying shared operation for other callers.
 */
export const awaitWithSignalAndTimeout = <T,>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    timeoutLabel: string
): Promise<T> => {
    if (signal?.aborted === true) {
        return Promise.reject(abortReasonOf(signal));
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
        return Promise.reject(new Error(`${timeoutLabel} timed out`));
    }
    if (signal === undefined && timeoutMs === undefined) {
        return promise;
    }

    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = (): void => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (signal !== undefined) {
                signal.removeEventListener('abort', onAbort);
            }
        };

        const finishResolve = (value: T): void => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
        };

        const finishReject = (error: unknown): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        };

        const onAbort = (): void => {
            finishReject(signal !== undefined ? abortReasonOf(signal) : new Error('Aborted'));
        };

        if (signal !== undefined) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeoutMs !== undefined) {
            timer = setTimeout(() => {
                finishReject(new Error(`${timeoutLabel} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref();
        }

        promise.then(finishResolve, finishReject);
    });
};
