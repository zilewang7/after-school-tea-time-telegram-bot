/**
 * Error handling utilities using ts-pattern
 */
import { match, P } from 'ts-pattern';
import { AppError, userFacingError } from './app-error.js';
import { classifyErrorKind } from './error-kind.js';

export { AppError, userFacingError };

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

const PLATFORM_UNCONFIGURED_MESSAGE = /platform\s+"[^"]+"\s+is not configured/i;
const AUTH_ERROR_MESSAGE =
    /\b(?:401|403)\b|\bUNAUTHENTICATED\b|\bPERMISSION_DENIED\b|invalid[_ ]api[_ ]key|incorrect api key/i;
const CONTEXT_LENGTH_MESSAGE =
    /context[_ ]length|too many tokens|token count exceeds|prompt is too long|maximum context|max(?:imum)? tokens? exceeded/i;
const MAX_RETRIES_MESSAGE = /maximum retries exceeded/i;
const BAD_REQUEST_MESSAGE = /invalid[_ ]argument|bad request|\b400\b/i;
const UPSTREAM_STATUS_MESSAGE = /\b(?:500|502|503|504)\b/;
const ZH_TIMEOUT_MESSAGE = /请求超时|连接超时/;
const ZH_RATE_LIMIT_MESSAGE = /请求过于频繁|速率限制/;
const ZH_NETWORK_MESSAGE = /网络连接异常|网络错误|无法连接到/;

/** Extract raw text strictly for internal classification; never returned verbatim */
const rawErrorTextOf = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    const message = fieldOf(error, 'message');
    return typeof message === 'string' ? message : '';
};

/**
 * Map any error (live Error instance or stored `{ message }` replay) to a safe,
 * curated Chinese message. Raw English details and env-var names stay in logs
 * and `version.errorMessage` for troubleshooting and never pass through here.
 */
const formatErrorMessage = (error: unknown): string => {
    if (error instanceof AppError && error.userSafe === true) {
        return error.message;
    }

    const appCode = error instanceof AppError ? error.code : undefined;
    const rawText = rawErrorTextOf(error);

    if (appCode === 'PLATFORM_UNCONFIGURED' || PLATFORM_UNCONFIGURED_MESSAGE.test(rawText)) {
        return '当前模型平台暂未配置，请联系管理员或切换其他模型';
    }

    const classified = match(classifyErrorKind(error))
        .with('rate_limit', () => '请求过于频繁，请稍后重试')
        .with('timeout', () => '请求超时，请稍后重试')
        .with('network', () => '网络连接异常，请稍后重试')
        .with('upstream', () => 'AI 服务暂时不可用，请稍后重试')
        .with('content_filter', () => '回复内容触发了安全限制，请调整提问后重试')
        .with('pre_request', 'other', () => null)
        .exhaustive();
    if (classified !== null) {
        return classified;
    }

    const status = httpStatusOf(error);
    if (status === 401 || status === 403 || AUTH_ERROR_MESSAGE.test(rawText)) {
        return 'AI 服务鉴权异常，请联系管理员';
    }
    if (CONTEXT_LENGTH_MESSAGE.test(rawText)) {
        return '对话内容过长，请开启新话题或精简上下文后重试';
    }
    if (MAX_RETRIES_MESSAGE.test(rawText)) {
        return '多次重试后仍未成功，请稍后重试';
    }
    if (status === 400 || BAD_REQUEST_MESSAGE.test(rawText)) {
        return '请求参数异常，请稍后重试或切换模型';
    }
    if (UPSTREAM_STATUS_MESSAGE.test(rawText)) {
        return 'AI 服务暂时不可用，请稍后重试';
    }
    if (ZH_TIMEOUT_MESSAGE.test(rawText)) {
        return '请求超时，请稍后重试';
    }
    if (ZH_RATE_LIMIT_MESSAGE.test(rawText)) {
        return '请求过于频繁，请稍后重试';
    }
    if (ZH_NETWORK_MESSAGE.test(rawText)) {
        return '网络连接异常，请稍后重试';
    }

    return '生成回复时出错，请稍后重试';
};

/**
 * Format error for user display
 */
export const formatErrorForUser = (error: unknown, prefix?: string): string => {
    const message = formatErrorMessage(error);
    return prefix ? `${prefix}: ${message}` : message;
};
