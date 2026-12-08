import { QueryClient } from '@tanstack/react-query';

/** Creates the shared TanStack Query client for the v2 shell. */
export const createV2QueryClient = (): QueryClient =>
    new QueryClient({
        defaultOptions: {
            queries: {
                retry: 1,
                refetchOnWindowFocus: false,
            },
        },
    });
