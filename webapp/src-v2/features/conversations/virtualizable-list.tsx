import { Suspense, lazy, useCallback, type ReactNode } from 'react';
import { nodeList } from './conversations.module.css';

const LazyVirtualNodeList = lazy(async () => {
    const mod = await import('./virtual-node-list');
    return { default: mod.VirtualNodeList };
});

/** Threshold above which long conversation lists switch to lazy `@tanstack/react-virtual`. */
export const VIRTUALIZATION_THRESHOLD = 60;

export interface VirtualizableListProps<T> {
    readonly items: readonly T[];
    readonly threshold?: number;
    readonly estimateSize?: number;
    readonly scrollToIndex?: number | null;
    readonly getKey: (item: T, index: number) => string | number;
    readonly renderItem: (item: T, index: number) => ReactNode;
    readonly listRole?: string;
    readonly ariaLabel?: string;
}

/**
 * Renders short lists directly for snappy DOM layout and switches to lazy-loaded
 * `@tanstack/react-virtual` for long trees/flat streams.
 */
export const VirtualizableList = <T,>({
    items,
    threshold = VIRTUALIZATION_THRESHOLD,
    estimateSize = 112,
    scrollToIndex = null,
    getKey,
    renderItem,
    listRole,
    ariaLabel,
}: VirtualizableListProps<T>) => {
    const getItemKey = useCallback(
        (index: number): string | number => {
            const item = items[index];
            return item === undefined ? index : getKey(item, index);
        },
        [items, getKey]
    );

    const renderVirtualItem = useCallback(
        (index: number): ReactNode => {
            const item = items[index];
            return item === undefined ? null : renderItem(item, index);
        },
        [items, renderItem]
    );

    const plainList = (
        <ul className={nodeList} role={listRole} aria-label={ariaLabel}>
            {items.map((item, index) => (
                <li key={getKey(item, index)}>{renderItem(item, index)}</li>
            ))}
        </ul>
    );

    if (items.length < threshold) {
        return plainList;
    }

    return (
        <Suspense fallback={plainList}>
            <LazyVirtualNodeList
                count={items.length}
                estimateSize={estimateSize}
                scrollToIndex={scrollToIndex}
                getItemKey={getItemKey}
                renderItem={renderVirtualItem}
            />
        </Suspense>
    );
};
