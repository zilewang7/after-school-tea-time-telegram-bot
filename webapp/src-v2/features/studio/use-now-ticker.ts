import { useEffect, useState } from 'react';
import { serverNowMs } from '../../api';

const TICK_INTERVAL_MS = 1_000;

/** Server-aligned clock that only ticks while `active`, so idle pages hold no timer. */
export const useNowTicker = (active: boolean): number => {
    const [nowMs, setNowMs] = useState(() => serverNowMs());
    useEffect(() => {
        if (!active) return undefined;
        const timer = setInterval(() => {
            setNowMs(serverNowMs());
        }, TICK_INTERVAL_MS);
        return () => {
            clearInterval(timer);
        };
    }, [active]);
    return nowMs;
};
