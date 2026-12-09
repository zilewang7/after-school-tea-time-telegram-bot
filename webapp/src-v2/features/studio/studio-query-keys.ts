import type { StudioGalleryKindFilter } from './studio-api';

export interface StudioGalleryKeyFilter {
    readonly kind: StudioGalleryKindFilter;
    readonly mineOnly: boolean;
}

/** Feature-local keys nested under the shared `['panel', 'chats', chatId]` prefix. */
export const studioQueryKeys = {
    root: (chatId: number) => ['panel', 'chats', chatId, 'studio'] as const,
    meta: (chatId: number) => ['panel', 'chats', chatId, 'studio', 'meta'] as const,
    /** Prefix shared by every gallery-backed query so one invalidation refreshes them all. */
    galleryAll: (chatId: number) => ['panel', 'chats', chatId, 'studio', 'gallery'] as const,
    gallery: (chatId: number, filter: StudioGalleryKeyFilter) =>
        ['panel', 'chats', chatId, 'studio', 'gallery', 'list', filter] as const,
    recentMine: (chatId: number) => ['panel', 'chats', chatId, 'studio', 'gallery', 'recent-mine'] as const,
    referenceCandidates: (chatId: number) =>
        ['panel', 'chats', chatId, 'studio', 'gallery', 'reference-candidates'] as const,
};
