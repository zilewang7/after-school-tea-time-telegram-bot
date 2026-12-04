/**
 * Typed application error class and user-safe error factory.
 *
 * Kept in its own L0 leaf module so both `error-kind.ts` and `errors.ts`
 * can share `AppError` without forming an import cycle.
 */
export class AppError extends Error {
    constructor(
        message: string,
        public readonly code?: string,
        public readonly retryable: boolean = false,
        public readonly userSafe?: boolean,
        options?: ErrorOptions
    ) {
        super(message, options);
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

/**
 * Create an error whose message is explicitly curated for end users.
 * `formatErrorForUser` returns `message` verbatim only when `userSafe === true`.
 */
export const userFacingError = (message: string, code?: string): AppError =>
    new AppError(message, code, false, true);
