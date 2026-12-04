/**
 * Visibility-aware serial polling and interval schedulers.
 * Pauses background timers when `document.visibilityState === 'hidden'` and
 * debounces resume on return to `'visible'` so rapid app switching does not
 * burst requests against the panel rate limiter.
 */

export const STATUS_POLL_MS = 5000;
export const MIN_RESUME_GAP_MS = 1500;

export interface VisibilitySchedulerEnv {
    readonly now: () => number;
    readonly isVisible: () => boolean;
    readonly subscribeVisibility: (listener: () => void) => () => void;
    /** Schedules `callback` after `delayMs` and returns a cancel function */
    readonly scheduleTimeout: (callback: () => void, delayMs: number) => () => void;
}

const defaultEnv = (): VisibilitySchedulerEnv => ({
    now: () => Date.now(),
    isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
    subscribeVisibility: (listener) => {
        if (typeof document === 'undefined') return () => {};
        document.addEventListener('visibilitychange', listener);
        return () => document.removeEventListener('visibilitychange', listener);
    },
    scheduleTimeout: (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        return () => clearTimeout(handle);
    },
});

export interface VisibilityPollingOptions {
    readonly intervalMs: number;
    readonly minResumeGapMs?: number;
    /** When true, runs immediately on start (if visible); when false, waits `intervalMs` first */
    readonly immediate?: boolean;
    readonly run: (signal: AbortSignal) => void | Promise<void>;
    readonly env?: VisibilitySchedulerEnv;
}

/** Starts a serial poll loop that pauses while hidden and debounces resume on becoming visible */
export const startVisibilityPolling = (options: VisibilityPollingOptions): (() => void) => {
    const env = options.env ?? defaultEnv();
    const minResumeGapMs = options.minResumeGapMs ?? MIN_RESUME_GAP_MS;
    const immediate = options.immediate ?? false;
    const controller = new AbortController();

    let stopped = false;
    let inFlight = false;
    let cancelTimer: (() => void) | null = null;
    // Non-immediate loops assume the caller just loaded fresh data before starting the loop
    let lastRunAt: number | null = immediate ? null : env.now();

    const clearTimer = (): void => {
        if (cancelTimer !== null) {
            cancelTimer();
            cancelTimer = null;
        }
    };

    const scheduleAfter = (delayMs: number): void => {
        clearTimer();
        if (stopped || !env.isVisible()) return;
        cancelTimer = env.scheduleTimeout(() => {
            cancelTimer = null;
            void execute();
        }, Math.max(0, delayMs));
    };

    const execute = async (): Promise<void> => {
        if (stopped || inFlight || !env.isVisible()) return;
        inFlight = true;
        try {
            await options.run(controller.signal);
        } finally {
            inFlight = false;
            lastRunAt = env.now();
            if (!stopped && env.isVisible()) {
                scheduleAfter(options.intervalMs);
            }
        }
    };

    const onVisibilityChange = (): void => {
        if (stopped) return;
        if (!env.isVisible()) {
            clearTimer();
            return;
        }
        if (inFlight) return;
        const elapsed = lastRunAt === null ? minResumeGapMs : env.now() - lastRunAt;
        if (elapsed >= minResumeGapMs) {
            clearTimer();
            void execute();
        } else {
            scheduleAfter(minResumeGapMs - elapsed);
        }
    };

    const unsubscribe = env.subscribeVisibility(onVisibilityChange);

    if (env.isVisible()) {
        if (immediate) void execute();
        else scheduleAfter(options.intervalMs);
    }

    return () => {
        stopped = true;
        clearTimer();
        unsubscribe();
        controller.abort();
    };
};

export interface VisibilityIntervalOptions {
    readonly intervalMs: number;
    readonly tick: () => void;
    readonly env?: VisibilitySchedulerEnv;
}

/** Periodic local tick (e.g. elapsed clock) that pauses while hidden and ticks immediately on return */
export const startVisibilityInterval = (options: VisibilityIntervalOptions): (() => void) => {
    const env = options.env ?? defaultEnv();
    let stopped = false;
    let cancelTimer: (() => void) | null = null;

    const clearTimer = (): void => {
        if (cancelTimer !== null) {
            cancelTimer();
            cancelTimer = null;
        }
    };

    const scheduleNext = (): void => {
        clearTimer();
        if (stopped || !env.isVisible()) return;
        cancelTimer = env.scheduleTimeout(() => {
            cancelTimer = null;
            if (stopped || !env.isVisible()) return;
            options.tick();
            scheduleNext();
        }, options.intervalMs);
    };

    const onVisibilityChange = (): void => {
        if (stopped) return;
        if (!env.isVisible()) {
            clearTimer();
            return;
        }
        options.tick();
        scheduleNext();
    };

    const unsubscribe = env.subscribeVisibility(onVisibilityChange);
    if (env.isVisible()) scheduleNext();

    return () => {
        stopped = true;
        clearTimer();
        unsubscribe();
    };
};
