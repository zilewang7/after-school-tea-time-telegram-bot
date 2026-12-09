import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { STUDIO_GALLERY_LIMIT_DEFAULT, type StudioGenerationItemView } from '../../contracts';
import { usePanelApi } from '../../query';
import { getStudioGallery, type StudioGalleryKindFilter } from './studio-api';
import { studioQueryKeys } from './studio-query-keys';

const initialGalleryCursor = (): number | null => null;

export interface UseStudioGalleryOptions {
    readonly chatId: number;
    readonly enabled: boolean;
    readonly kind: StudioGalleryKindFilter;
    readonly mineOnly: boolean;
}

/** Cursor-paginated group gallery (`beforeId` → `nextBeforeId`). */
export const useStudioGallery = ({ chatId, enabled, kind, mineOnly }: UseStudioGalleryOptions) => {
    const api = usePanelApi();
    const query = useInfiniteQuery({
        queryKey: studioQueryKeys.gallery(chatId, { kind, mineOnly }),
        enabled,
        initialPageParam: initialGalleryCursor(),
        queryFn: ({ pageParam, signal }) =>
            getStudioGallery(
                api,
                chatId,
                { kind, mineOnly, beforeId: pageParam, limit: STUDIO_GALLERY_LIMIT_DEFAULT },
                signal
            ),
        getNextPageParam: (lastPage) => lastPage.nextBeforeId ?? undefined,
        placeholderData: keepPreviousData,
    });

    const items = useMemo<readonly StudioGenerationItemView[]>(
        () => query.data?.pages.flatMap((page) => page.items) ?? [],
        [query.data]
    );

    return { query, items };
};
