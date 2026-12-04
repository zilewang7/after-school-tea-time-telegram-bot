import { DEFAULT_STATS_RANGE } from '../../../../src/shared/contracts/common.js';
import type { StatsRangeKey } from '../../api';

export { DEFAULT_STATS_RANGE };

export const STATS_RANGES: ReadonlyArray<{ key: StatsRangeKey; label: string }> = [
    { key: '24h', label: '24 小时' },
    { key: '7d', label: '7 天' },
    { key: '30d', label: '30 天' },
    { key: '90d', label: '90 天' },
    { key: 'all', label: '全部' },
];

export const statsRangeLabel = (range: StatsRangeKey): string =>
    STATS_RANGES.find((option) => option.key === range)?.label ?? range;
