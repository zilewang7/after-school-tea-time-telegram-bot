/**
 * Recovers from stale hashed ES module / CSS chunk failures after a new deployment
 * (e.g. Safari "Importing a module script failed.", Chrome "Failed to fetch dynamically imported module").
 */

export const CHUNK_RELOAD_STORAGE_KEY = 'kob:chunk-reload-at';
export const CHUNK_RELOAD_COOLDOWN_MS = 10_000;

const CHUNK_ERROR_PATTERNS: readonly RegExp[] = [
    /importing a module script failed/i,
    /failed to fetch dynamically imported module/i,
    /error loading dynamically imported module/i,
    /unable to preload css/i,
    /loading (?:css )?chunk/i,
];

export interface ChunkRecoveryOptions {
    readonly now?: () => number;
    readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
    readonly reload?: () => void;
}

/** Returns true when an error indicates a failed dynamic import or Vite preload chunk. */
export const isChunkLoadError = (thrown: unknown): boolean => {
    if (thrown === null || thrown === undefined) return false;
    const message =
        thrown instanceof Error
            ? thrown.message
            : typeof thrown === 'string'
              ? thrown
              : '';
    if (thrown instanceof Error && thrown.name === 'ChunkLoadError') {
        return true;
    }
    if (message.length === 0) return false;
    return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
};

const resolveSessionStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
    try {
        return typeof window !== 'undefined' ? window.sessionStorage : null;
    } catch {
        return null;
    }
};

export const reloadPageForChunkRecovery = (reload?: () => void): void => {
    if (reload !== undefined) {
        reload();
        return;
    }
    if (typeof window !== 'undefined') {
        window.location.reload();
    }
};

/**
 * Triggers a single full-page reload to fetch the latest index.html and chunk manifest.
 * Returns false if a reload was already attempted within CHUNK_RELOAD_COOLDOWN_MS
 * (prevents infinite reload loops when offline or when a chunk is genuinely broken).
 */
export const tryRecoverChunkLoadError = (options: ChunkRecoveryOptions = {}): boolean => {
    const now = options.now ?? Date.now;
    const storage = options.storage !== undefined ? options.storage : resolveSessionStorage();
    const currentMs = now();

    if (storage !== null) {
        try {
            const rawLast = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
            if (rawLast !== null) {
                const lastMs = Number(rawLast);
                if (Number.isFinite(lastMs) && currentMs - lastMs < CHUNK_RELOAD_COOLDOWN_MS) {
                    return false;
                }
            }
            storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(currentMs));
        } catch {
            // Storage unavailable (private mode / restricted WebView): fall through to reload once.
        }
    }

    reloadPageForChunkRecovery(options.reload);
    return true;
};

/**
 * Hooks Vite's `vite:preloadError` event so stale preloaded chunks reload cleanly
 * instead of surfacing an uncaught rejection.
 */
export const installChunkPreloadErrorRecovery = (
    target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined,
    options?: ChunkRecoveryOptions
): (() => void) => {
    if (target === undefined) return () => {};
    const onPreloadError = (event: Event): void => {
        if (tryRecoverChunkLoadError(options)) {
            event.preventDefault();
        }
    };
    target.addEventListener('vite:preloadError', onPreloadError);
    return () => {
        target.removeEventListener('vite:preloadError', onPreloadError);
    };
};
