import { useEffect, useState } from 'react';
import { startVisibilityInterval } from './visibility-polling';

/** Re-renders every `intervalMs` while visible, pausing in background tabs */
export const useNow = (intervalMs: number): number => {
    const [now, setNow] = useState(() => Date.now());
    useEffect(
        () =>
            startVisibilityInterval({
                intervalMs,
                tick: () => setNow(Date.now()),
            }),
        [intervalMs]
    );
    return now;
};
