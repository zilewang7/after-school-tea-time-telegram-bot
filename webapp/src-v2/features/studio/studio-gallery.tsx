import { useCallback, useState } from 'react';
import type { StudioGenerationItemView } from '../../contracts';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { Button, EmptyState, ErrorState, Spinner } from '../../ui';
import type { StudioGalleryKindFilter } from './studio-api';
import { describeStudioReadError } from './studio-errors';
import { StudioGalleryCard } from './studio-gallery-card';
import { StudioGalleryDetailSheet } from './studio-gallery-detail-sheet';
import {
    filterChip,
    filterChipActive,
    galleryCard,
    galleryFilters,
    galleryGrid,
    galleryHeader,
    galleryNote,
    galleryTitle,
    loadMoreRow,
} from './studio-gallery.module.css';
import { loadingBox } from './studio.module.css';
import { useStudioGallery } from './use-studio-gallery';

const KIND_FILTERS: readonly { readonly value: StudioGalleryKindFilter; readonly label: string }[] = [
    { value: 'all', label: '全部' },
    { value: 'image', label: '图片' },
    { value: 'video', label: '视频' },
];

interface KindFilterChipProps {
    readonly value: StudioGalleryKindFilter;
    readonly label: string;
    readonly active: boolean;
    readonly onSelect: (value: StudioGalleryKindFilter) => void;
}

const KindFilterChip = ({ value, label, active, onSelect }: KindFilterChipProps) => {
    const handleClick = useCallback(() => {
        onSelect(value);
    }, [onSelect, value]);
    return (
        <button
            type="button"
            role="radio"
            aria-checked={active}
            className={joinClassNames(filterChip, active && filterChipActive)}
            onClick={handleClick}
        >
            {label}
        </button>
    );
};

export interface StudioGalleryProps {
    readonly chatId: number;
    readonly enabled: boolean;
    readonly canReuse: boolean;
    readonly onReuse: (item: StudioGenerationItemView, lockSeed: boolean) => void;
    readonly onUseAsReference: (item: StudioGenerationItemView) => void;
}

/** Group gallery: kind filter + 只看我的, 2/4-column grid, cursor pagination and a recipe sheet. */
export const StudioGallery = ({ chatId, enabled, canReuse, onReuse, onUseAsReference }: StudioGalleryProps) => {
    const haptics = useHostHaptics();
    const [kind, setKind] = useState<StudioGalleryKindFilter>('all');
    const [mineOnly, setMineOnly] = useState(false);
    const [detailItem, setDetailItem] = useState<StudioGenerationItemView | null>(null);
    const { query, items } = useStudioGallery({ chatId, enabled, kind, mineOnly });

    const handleKindSelect = useCallback(
        (next: StudioGalleryKindFilter) => {
            haptics.selection();
            setKind(next);
        },
        [haptics]
    );
    const handleToggleMine = useCallback(() => {
        haptics.selection();
        setMineOnly((previous) => !previous);
    }, [haptics]);
    const handleLoadMore = useCallback(() => {
        void query.fetchNextPage();
    }, [query]);
    const handleRetry = useCallback(() => {
        void query.refetch();
    }, [query]);
    const handleCloseDetail = useCallback(() => {
        setDetailItem(null);
    }, []);
    const handleQuickReuse = useCallback(
        (item: StudioGenerationItemView) => {
            onReuse(item, false);
        },
        [onReuse]
    );
    const handleDetailReuse = useCallback(
        (item: StudioGenerationItemView, lockSeed: boolean) => {
            setDetailItem(null);
            onReuse(item, lockSeed);
        },
        [onReuse]
    );
    const handleDetailReference = useCallback(
        (item: StudioGenerationItemView) => {
            setDetailItem(null);
            onUseAsReference(item);
        },
        [onUseAsReference]
    );

    return (
        <section className={galleryCard} aria-label="群画廊">
            <div className={galleryHeader}>
                <h2 className={galleryTitle}>群画廊</h2>
                <span className={galleryNote}>点卡片看配方 · 一键复用参数</span>
            </div>
            <div className={galleryFilters}>
                <div className={galleryFilters} role="radiogroup" aria-label="作品类型">
                    {KIND_FILTERS.map((filter) => (
                        <KindFilterChip
                            key={filter.value}
                            value={filter.value}
                            label={filter.label}
                            active={kind === filter.value}
                            onSelect={handleKindSelect}
                        />
                    ))}
                </div>
                <button
                    type="button"
                    aria-pressed={mineOnly}
                    className={joinClassNames(filterChip, mineOnly && filterChipActive)}
                    onClick={handleToggleMine}
                >
                    只看我的
                </button>
            </div>
            {query.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载画廊" />
                    <span>正在加载画廊…</span>
                </div>
            ) : query.isError ? (
                <ErrorState message={describeStudioReadError(query.error, '加载画廊失败')} onRetry={handleRetry} />
            ) : items.length === 0 ? (
                <EmptyState
                    title={mineOnly ? '你还没有工坊作品' : '画廊还是空的'}
                    description="在上方生成后，作品会保留在这里，方便复用参数。"
                />
            ) : (
                <ul className={galleryGrid}>
                    {items.map((item) => (
                        <StudioGalleryCard
                            key={item.id}
                            item={item}
                            canReuse={canReuse}
                            onOpen={setDetailItem}
                            onReuse={handleQuickReuse}
                        />
                    ))}
                </ul>
            )}
            {query.hasNextPage ? (
                <div className={loadMoreRow}>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={query.isFetchingNextPage}
                        disabled={query.isFetchingNextPage}
                        onClick={handleLoadMore}
                    >
                        加载更多
                    </Button>
                </div>
            ) : null}
            <StudioGalleryDetailSheet
                item={detailItem}
                canReuse={canReuse}
                onClose={handleCloseDetail}
                onReuse={handleDetailReuse}
                onUseAsReference={handleDetailReference}
            />
        </section>
    );
};
