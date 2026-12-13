/**
 * A fixed number of permits handed out in arrival order. A waiter whose signal
 * fires before its turn leaves the queue and gets `null`: nothing starts on
 * behalf of a caller that has stopped waiting.
 */

export interface PermitPool {
    /** A release function, or null when the signal fired first */
    readonly acquire: (signal?: AbortSignal) => Promise<(() => void) | null>;
    /** Permits currently held (tests and logs) */
    readonly inUse: () => number;
}

interface Waiter {
    readonly grant: (release: () => void) => void;
}

export const createPermitPool = (permits: number): PermitPool => {
    let held = 0;
    const queue: Waiter[] = [];

    const releaseOnce = (): (() => void) => {
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = queue.shift();
            if (next === undefined) {
                held -= 1;
                return;
            }
            // The permit passes straight to the next waiter
            next.grant(releaseOnce());
        };
    };

    return {
        acquire: (signal) => {
            if (signal?.aborted === true) return Promise.resolve(null);
            if (held < permits) {
                held += 1;
                return Promise.resolve(releaseOnce());
            }
            return new Promise((resolve) => {
                const onAbort = (): void => {
                    const index = queue.indexOf(waiter);
                    if (index >= 0) queue.splice(index, 1);
                    resolve(null);
                };
                const waiter: Waiter = {
                    grant: (release) => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve(release);
                    },
                };
                queue.push(waiter);
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        },
        inUse: () => held,
    };
};
