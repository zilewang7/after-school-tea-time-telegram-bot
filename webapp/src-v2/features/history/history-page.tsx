import { useMemo } from 'react';
import { defaultRangeExtractor } from '@tanstack/react-virtual';
import { ShellFrame } from '../../ui';

/** Placeholder history page proving lazy vendor-virtual isolation out of initial entry. */
export const HistoryPage = () => {
    const visibleRangeCount = useMemo(
        () => defaultRangeExtractor({ startIndex: 0, endIndex: 0, overscan: 0, count: 0 }).length,
        []
    );

    return (
        <ShellFrame title="历史检索" subtitle="history">
            <p>历史归档检索模块占位（虚拟列表基线已就绪，当前渲染条目 {visibleRangeCount}）。</p>
        </ShellFrame>
    );
};
