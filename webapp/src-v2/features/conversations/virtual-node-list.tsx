import { useEffect, useRef, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { virtualContainer, virtualInner, virtualItem } from './conversations.module.css';

export interface VirtualNodeListProps {
    readonly count: number;
    readonly estimateSize?: number;
    readonly scrollToIndex?: number | null;
    readonly getItemKey: (index: number) => string | number;
    readonly renderItem: (index: number) => ReactNode;
    readonly className?: string;
}

/**
 * Virtualized list powered by `@tanstack/react-virtual`.
 * Loaded lazily by `VirtualizableList` so `vendor-virtual` stays off the initial entry bundle.
 */
export const VirtualNodeList = ({
    count,
    estimateSize = 112,
    scrollToIndex = null,
    getItemKey,
    renderItem,
    className,
}: VirtualNodeListProps) => {
    const parentRef = useRef<HTMLDivElement | null>(null);

    // oxlint-disable-next-line react/incompatible-library -- @tanstack/react-virtual is intentionally isolated inside this lazy-loaded wrapper
    const virtualizer = useVirtualizer({
        count,
        getScrollElement: () => parentRef.current,
        estimateSize: () => estimateSize,
        overscan: 6,
        getItemKey,
    });

    useEffect(() => {
        if (scrollToIndex === null || scrollToIndex < 0 || scrollToIndex >= count) return;
        virtualizer.scrollToIndex(scrollToIndex, { align: 'center' });
    }, [scrollToIndex, count, virtualizer]);

    const virtualItems = virtualizer.getVirtualItems();

    return (
        <div ref={parentRef} className={className ?? virtualContainer}>
            <div className={virtualInner} style={{ height: `${virtualizer.getTotalSize()}px` }}>
                {virtualItems.map((entry) => (
                    <div
                        key={entry.key}
                        data-index={entry.index}
                        ref={virtualizer.measureElement}
                        className={virtualItem}
                        style={{ transform: `translateY(${entry.start}px)` }}
                    >
                        {renderItem(entry.index)}
                    </div>
                ))}
            </div>
        </div>
    );
};
