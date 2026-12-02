/**
 * Error handling utilities using ts-pattern
 */
import { match, P } from 'ts-pattern';

const fieldOf = (value: unknown, key: string): unknown => {
    if (typeof value !== 'object' || value === null) return undefined;
    return Reflect.get(value, key);
};

/** HTTP status carried by OpenAI/GenAI SDKs (`status`) or Vercel AI SDK (`statusCode`) */
const httpStatusOf = (error: unknown): number | null => {
    const status = fieldOf(error, 'status');
    if (typeof status === 'number') return status;
    const statusCode = fieldOf(error, 'statusCode');
    return typeof statusCode === 'number' ? statusCode : null;
};

/**
 * Extract error message from unknown error
 */
export const getErrorMessage = (error: unknown): string => {
    const status = httpStatusOf(error);
    return match(error)
        .with({ message: P.string }, e => e.message)
        .with(P.string, str => str)
        .with({ code: 'ECONNREFUSED' }, () => '无法连接到服务')
        .with({ code: 'ETIMEDOUT' }, () => '连接超时')
        .when(() => status === 429, () => '请求过于频繁')
        .when(() => status !== null && status >= 500 && status <= 599, () => '服务器内部错误')
        .otherwise(() => '未知错误');
};

/**
 * The OpenAI and AI SDK errors for a request that got no HTTP answer:
 * "Connection error." (the network failure in .cause) and "Request timed out."
 * (a subclass of the first), plus undici's fetch failure on dropped sockets.
 */
const SDK_CONNECTION_ERROR_NAMES: ReadonlySet<string> = new Set(['APIConnectionError', 'APIConnectionTimeoutError']);

/**
 * Read by name, so this lowest layer imports no SDK.
 */
const isSdkConnectionError = (error: unknown): boolean => {
    if (!(error instanceof Error)) return false;
    if (SDK_CONNECTION_ERROR_NAMES.has(error.name) || SDK_CONNECTION_ERROR_NAMES.has(error.constructor.name)) {
        return true;
    }
    // Vercel AI SDK APICallError sets isRetryable (network failures & 5xx/408/409/429)
    if (error.name === 'AI_APICallError' && fieldOf(error, 'isRetryable') === true) {
        return true;
    }
    // Undici / Node fetch network failures surface as TypeError("fetch failed")
    // or wrap a socket error on `cause` (e.g. UND_ERR_SOCKET, ECONNRESET, EPIPE)
    if (error.message === 'fetch failed' || /Cannot connect to API/i.test(error.message)) {
        return true;
    }
    const cause = fieldOf(error, 'cause');
    if (cause instanceof Error) {
        const code = fieldOf(cause, 'code');
        if (
            code === 'ECONNRESET' ||
            code === 'ETIMEDOUT' ||
            code === 'EPIPE' ||
            code === 'UND_ERR_SOCKET' ||
            code === 'UND_ERR_CONNECT_TIMEOUT' ||
            /socket hang up|other side closed|ECONNRESET/i.test(cause.message)
        ) {
            return true;
        }
    }
    return false;
};

/** A Headers-like getter: the OpenAI SDK keeps the response's Headers on an HTTP error */
const hasHeaderGetter = (value: unknown): value is { get: (name: string) => unknown } =>
    typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function';

/** A response header an SDK HTTP error carries (`headers` or AI SDK's `responseHeaders`); null when absent */
const responseHeaderOf = (error: unknown, name: string): string | null => {
    const headers = fieldOf(error, 'headers');
    if (hasHeaderGetter(headers)) {
        const value = headers.get(name);
        if (typeof value === 'string') return value;
    }
    const responseHeaders = fieldOf(error, 'responseHeaders');
    if (typeof responseHeaders === 'object' && responseHeaders !== null) {
        const lowerName = name.toLowerCase();
        for (const [key, value] of Object.entries(responseHeaders)) {
            if (key.toLowerCase() === lowerName && typeof value === 'string') {
                return value;
            }
        }
    }
    return null;
};

/**
 * Check if error is retryable
 */
export const isRetryableError = (error: unknown): boolean => {
    const status = httpStatusOf(error);
    return match(error)
        .with({ message: 'Timeout' }, () => true)
        .with({ message: P.string.includes('429') }, () => true)
        .with({ message: P.string.includes('rate limit') }, () => true)
        .with({ message: P.string.includes('exhausted') }, () => true)
        // The hub balances requests across upstream projects: a channel that has
        // no billing enabled is worth another attempt, since the retry may land
        // on a healthy channel.
        .with({ message: P.string.includes('requires billing') }, () => true)
        .with({ message: P.string.includes('ECONNRESET') }, () => true)
        .with({ message: P.string.includes('socket hang up') }, () => true)
        .when(() => status !== null && status >= 500 && status <= 599, () => true)
        // What the provider SDKs used to retry on their own. Their requests go
        // out with maxRetries 0 now, so these are retried here or not at all.
        .when(() => status === 408 || status === 409 || status === 429, () => true)
        .when(isSdkConnectionError, () => true)
        .when((candidate) => responseHeaderOf(candidate, 'x-should-retry') === 'true', () => true)
        .with({ code: 'ETIMEDOUT' }, () => true)
        .with({ code: 'ECONNRESET' }, () => true)
        .otherwise(() => false);
};

/**
 * Check if error is rate limit error
 */
export const isRateLimitError = (error: unknown): boolean => {
    const status = httpStatusOf(error);
    return match(error)
        .with({ message: P.string.includes('429') }, () => true)
        .with({ message: P.string.includes('rate limit') }, () => true)
        .with({ message: P.string.includes('exhausted') }, () => true)
        .when(() => status === 429, () => true)
        .otherwise(() => false);
};

/**
 * Check if error is timeout error
 */
export const isTimeoutError = (error: unknown): boolean => {
    return match(error)
        .with({ message: 'Timeout' }, () => true)
        .with({ message: P.string.includes('timeout') }, () => true)
        .with({ code: 'ETIMEDOUT' }, () => true)
        .otherwise(() => false);
};

/** The longest a retry waits for a server that asks for more in retry-after */
const MAX_SERVER_RETRY_WAIT_MS = 30_000;

/**
 * The wait the server asked for: retry-after-ms, else retry-after in seconds
 * or as an HTTP date. Null when it asked for none, or for nothing positive.
 */
const serverRetryWaitMs = (error: unknown): number | null => {
    const milliseconds = Number.parseFloat(responseHeaderOf(error, 'retry-after-ms') ?? '');
    if (milliseconds > 0) return milliseconds;
    const retryAfter = responseHeaderOf(error, 'retry-after');
    if (retryAfter === null) return null;
    const seconds = Number.parseFloat(retryAfter);
    const waitMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
    return waitMs > 0 ? waitMs : null;
};

/**
 * Get appropriate wait time for retry based on error type. A wait the server
 * asked for comes first, capped: the SDKs honoured it while they retried on
 * their own, and a fixed 5 s against "retry after 20 s" spends every attempt
 * on more 429s.
 */
export const getRetryWaitTime = (error: unknown): number => {
    const requested = serverRetryWaitMs(error);
    if (requested !== null) return Math.ceil(Math.min(requested, MAX_SERVER_RETRY_WAIT_MS));
    return match(error)
        .when(isRateLimitError, () => 5000)
        .when(isTimeoutError, () => 1000)
        .otherwise(() => 2000);
};

/**
 * Format error for user display
 */
export const formatErrorForUser = (error: unknown, prefix?: string): string => {
    const message = match(error)
        .with({ message: P.string.includes('429') }, () => '请求过于频繁，请稍后重试')
        .with({ message: P.string.includes('Timeout') }, () => '请求超时，请重试')
        .with({ message: P.string.includes('ECONNREFUSED') }, () => '无法连接到 AI 服务')
        .with({ message: P.string.includes('rate limit') }, () => '已达到速率限制，请稍后重试')
        .with({ message: P.string }, e => e.message)
        .with(P.string, str => str)
        .otherwise(() => '发生未知错误');

    return prefix ? `${prefix}: ${message}` : message;
};

/**
 * Create a typed error class
 */
export class AppError extends Error {
    constructor(
        message: string,
        public readonly code?: string,
        public readonly retryable: boolean = false
    ) {
        super(message);
        this.name = 'AppError';
    }

    static timeout(message = '请求超时'): AppError {
        return new AppError(message, 'TIMEOUT', true);
    }

    static rateLimit(message = '请求过于频繁'): AppError {
        return new AppError(message, 'RATE_LIMIT', true);
    }

    static network(message = '网络错误'): AppError {
        return new AppError(message, 'NETWORK', true);
    }

    static validation(message: string): AppError {
        return new AppError(message, 'VALIDATION', false);
    }

    static notFound(message: string): AppError {
        return new AppError(message, 'NOT_FOUND', false);
    }
}
