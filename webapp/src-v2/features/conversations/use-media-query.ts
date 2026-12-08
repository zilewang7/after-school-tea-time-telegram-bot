import { useCallback, useSyncExternalStore } from 'react';

export const DESKTOP_MASTER_DETAIL_MEDIA_QUERY = '(min-width: 1024px)';

const readMediaMatches = (query: string): boolean => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return false;
    }
    try {
        return window.matchMedia(query).matches;
    } catch {
        return false;
    }
};

/** Subscribes reactively to a CSS media query via useSyncExternalStore (safe in SSR/happy-dom). */
export const useMediaQuery = (query: string): boolean => {
    const subscribe = useCallback(
        (listener: () => void): (() => void) => {
            if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
                return () => {};
            }
            const mql = window.matchMedia(query);
            if (typeof mql.addEventListener !== 'function') {
                return () => {};
            }
            mql.addEventListener('change', listener);
            return () => mql.removeEventListener('change', listener);
        },
        [query]
    );

    const getSnapshot = useCallback(() => readMediaMatches(query), [query]);

    return useSyncExternalStore(subscribe, getSnapshot, () => false);
};

/** True when viewport width >= 1024px (Desktop Master-Detail split layout). */
export const useIsDesktopMasterDetail = (): boolean =>
    useMediaQuery(DESKTOP_MASTER_DETAIL_MEDIA_QUERY);
