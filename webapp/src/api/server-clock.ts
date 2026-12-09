/**
 * Server clock offset tracked via the HTTP Date response header.
 * Keeps client-side expiry checks aligned with the bot clock.
 */

let clockSkewMs = 0;

/** Record server time from an HTTP Date header. */
export const recordServerDate = (dateHeader: string | null): void => {
    if (dateHeader === null) return;
    const serverMs = Date.parse(dateHeader);
    if (Number.isNaN(serverMs)) return;
    clockSkewMs = Date.now() - serverMs;
};

/** Current time on the server's clock in epoch milliseconds. */
export const serverNowMs = (): number => Date.now() - clockSkewMs;

/** Reset recorded skew (intended for isolated tests). */
export const resetServerClock = (): void => {
    clockSkewMs = 0;
};
