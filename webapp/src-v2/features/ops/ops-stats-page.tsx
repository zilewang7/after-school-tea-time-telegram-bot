import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeReadError, isPanelApiError } from '../../api';
import type { StatsRangeKey, StatsResponse } from '../../contracts';
import { useHost, useHostHaptics } from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Button, Card, ErrorState, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import {
    OpsBarChart,
    OpsStackedBarChart,
    OpsTokenSplitBar,
    type OpsStackedSeries,
    type OpsTokenSegment,
    type PlatformSeriesTone,
} from './ops-charts';
import {
    formatOpsCount,
    formatOpsMs,
    formatOpsPercent,
    formatOpsTokens,
    formatOpsUsd,
    formatPlatformLabel,
    formatStatsBucketLabel,
    parseStatsRangeKey,
    STATS_RANGE_OPTIONS,
} from './ops-format';
import { OpsOwnerGuard } from './ops-owner-guard';
import {
    chip,
    chipActive,
    chipBar,
    dimmed,
    gridTwoCol,
    hintText,
    kpiCard,
    kpiGrid,
    kpiLabel,
    kpiSub,
    kpiValue,
    loadingCenter,
    rowBetween,
    stack,
} from './ops-shared.module.css';
import {
    OpsChatRankingCard,
    OpsCommandTypesCard,
    OpsImageAndToolsRow,
    OpsModelStatsCard,
    OpsStatsErrorsAndPricingCard,
} from './ops-stats-panels';

const STATS_RANGE_STORAGE_KEY = 'kob:v2:stats-range' as const;

const KNOWN_PLATFORMS: readonly PlatformSeriesTone[] = ['gemini', 'openai', 'anthropic', 'xai', 'deepseek'];

const toPlatformTone = (raw: string): PlatformSeriesTone => {
    const normalized = raw.toLowerCase();
    if (normalized === 'grok') return 'xai';
    for (const candidate of KNOWN_PLATFORMS) {
        if (candidate === normalized) return candidate;
    }
    return 'other';
};

const buildPlatformSeries = (data: StatsResponse): readonly OpsStackedSeries[] => {
    const platformByModel = new Map<string, PlatformSeriesTone>();
    for (const row of data.models) {
        platformByModel.set(row.model, toPlatformTone(row.platform));
    }

    const bucketCount = data.series.buckets.length;
    const totalsByPlatform = new Map<PlatformSeriesTone, number[]>();

    for (const line of data.series.byModel) {
        const tone = platformByModel.get(line.key) ?? 'other';
        let values = totalsByPlatform.get(tone);
        if (values === undefined) {
            values = Array.from({ length: bucketCount }, () => 0);
            totalsByPlatform.set(tone, values);
        }
        for (let index = 0; index < bucketCount; index += 1) {
            values[index] = (values[index] ?? 0) + (line.values[index] ?? 0);
        }
    }

    const orderedTones: readonly PlatformSeriesTone[] = [...KNOWN_PLATFORMS, 'other'];
    const result: OpsStackedSeries[] = [];
    for (const tone of orderedTones) {
        const values = totalsByPlatform.get(tone);
        if (values === undefined || values.every((item) => item === 0)) continue;
        result.push({
            key: tone,
            label: formatPlatformLabel(tone),
            values,
            tone,
        });
    }
    return result;
};

const buildTokenSegments = (data: StatsResponse): readonly OpsTokenSegment[] => {
    const { promptTokens, cachedTokens, cacheWriteTokens, outputTokens } = data.kpis;
    return [
        {
            key: 'uncached',
            label: '未缓存输入',
            value: Math.max(0, promptTokens - cachedTokens - cacheWriteTokens),
        },
        { key: 'cached', label: '缓存命中', value: cachedTokens },
        { key: 'write', label: '缓存写入', value: cacheWriteTokens },
        { key: 'output', label: '输出（含思考）', value: outputTokens },
    ];
};

const OpsStatsContent = () => {
    const api = usePanelApi();
    const host = useHost();
    const haptics = useHostHaptics();

    const [range, setRange] = useState<StatsRangeKey>(() =>
        parseStatsRangeKey(host.storage.readLocal(STATS_RANGE_STORAGE_KEY))
    );

    // Hydrate preferred range asynchronously from Telegram CloudStorage when available
    useEffect(() => {
        let cancelled = false;
        void host.storage.readCloud(STATS_RANGE_STORAGE_KEY).then((stored) => {
            if (cancelled || stored === null) return;
            const parsed = parseStatsRangeKey(stored);
            setRange((current) => (current === parsed ? current : parsed));
        });
        return () => {
            cancelled = true;
        };
    }, [host.storage]);

    const handleSelectRange = useCallback(
        (nextRange: StatsRangeKey) => {
            if (nextRange === range) return;
            haptics.selection();
            setRange(nextRange);
            host.storage.writeLocal(STATS_RANGE_STORAGE_KEY, nextRange);
            void host.storage.writeCloud(STATS_RANGE_STORAGE_KEY, nextRange);
        },
        [haptics, host.storage, range]
    );

    const statsQuery = useQuery({
        queryKey: opsQueryKeys.stats(null, range),
        queryFn: ({ signal }) => api.getStats(null, range, signal),
        placeholderData: keepPreviousData,
    });

    const handleRefresh = useCallback(() => {
        haptics.impact('light');
        void statsQuery.refetch();
    }, [haptics, statsQuery]);

    const data = statsQuery.data;

    const bucketLabels = useMemo(
        () => (data === undefined ? [] : data.series.buckets.map((bucket) => formatStatsBucketLabel(bucket, data.bucket))),
        [data]
    );
    const platformSeries = useMemo(() => (data === undefined ? [] : buildPlatformSeries(data)), [data]);
    const errorRateBars = useMemo(() => {
        if (data === undefined) return [];
        return bucketLabels.map((label, index) => {
            const replies = data.series.replies[index] ?? 0;
            const errors = data.series.errors[index] ?? 0;
            return { label, value: replies === 0 ? 0 : errors / replies };
        });
    }, [bucketLabels, data]);
    const tokenSegments = useMemo(() => (data === undefined ? [] : buildTokenSegments(data)), [data]);

    const totalCostUsd = useMemo(() => {
        if (data === undefined) return null;
        if (data.cost.costUsd === null && data.cost.imageCostUsd === null) return null;
        return (data.cost.costUsd ?? 0) + (data.cost.imageCostUsd ?? 0);
    }, [data]);

    if (statsQuery.isPending && data === undefined) {
        return (
            <Card>
                <div className={loadingCenter}>
                    <Spinner size="sm" label="正在加载全站统计" />
                    <span>正在汇总全站统计…</span>
                </div>
            </Card>
        );
    }

    if (statsQuery.isError && data === undefined) {
        const message = isPanelApiError(statsQuery.error)
            ? describeReadError(statsQuery.error)
            : '无法加载全站统计';
        return (
            <Card>
                <ErrorState
                    title="全站统计加载失败"
                    message={message}
                    retrying={statsQuery.isFetching}
                    onRetry={handleRefresh}
                />
            </Card>
        );
    }

    if (data === undefined) return null;

    const bucketUnit = data.bucket === 'hour' ? '小时' : '天';

    return (
        <div className={joinClassNames(stack, statsQuery.isPlaceholderData && dimmed)}>
            <div className={rowBetween}>
                <div className={chipBar} role="group" aria-label="统计时间范围">
                    {STATS_RANGE_OPTIONS.map((option) => (
                        <button
                            key={option.key}
                            type="button"
                            className={joinClassNames(chip, range === option.key && chipActive)}
                            aria-pressed={range === option.key}
                            onClick={() => handleSelectRange(option.key)}
                        >
                            {option.label}
                        </button>
                    ))}
                </div>
                <Button
                    variant="secondary"
                    size="sm"
                    loading={statsQuery.isFetching}
                    onClick={handleRefresh}
                >
                    刷新统计
                </Button>
            </div>

            <p className={hintText}>
                时区 {data.timeZone} · 窗口 {data.from.slice(0, 10)} ~ {data.to.slice(0, 10)} · 粒度按{bucketUnit}
            </p>

            <div className={kpiGrid}>
                <div className={kpiCard}>
                    <p className={kpiLabel}>总回复数</p>
                    <p className={kpiValue}>{formatOpsCount(data.kpis.replies)}</p>
                    <p className={kpiSub}>
                        重试 {formatOpsCount(data.kpis.retries)} · 触发用户 {formatOpsCount(data.kpis.triggerUsers)}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>估算总费用</p>
                    <p className={kpiValue}>{formatOpsUsd(totalCostUsd)}</p>
                    <p className={kpiSub}>
                        对话 {formatOpsUsd(data.cost.costUsd)} · 生图 {formatOpsUsd(data.cost.imageCostUsd)}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>错误率 / 首字 P50</p>
                    <p className={kpiValue}>{formatOpsPercent(data.kpis.errorRate)}</p>
                    <p className={kpiSub}>
                        错误 {formatOpsCount(data.kpis.errorReplies)} · 首字 P50 {formatOpsMs(data.kpis.firstChunkP50Ms)}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>缓存命中率</p>
                    <p className={kpiValue}>{formatOpsPercent(data.kpis.cacheHitRate)}</p>
                    <p className={kpiSub}>
                        总耗时 P50 {formatOpsMs(data.kpis.durationP50Ms)} · P95 {formatOpsMs(data.kpis.durationP95Ms)}
                    </p>
                </div>
            </div>

            <div className={gridTwoCol}>
                <OpsStackedBarChart
                    key={`replies-${data.range}-${data.from}`}
                    title="回复趋势（按平台堆叠）"
                    subtitle={`按${bucketUnit}统计，点击柱子查看各平台明细`}
                    buckets={bucketLabels}
                    series={platformSeries}
                    formatValue={formatOpsCount}
                    ariaLabel="回复趋势按平台堆叠"
                />
                <OpsBarChart
                    key={`errors-${data.range}-${data.from}`}
                    title="错误率趋势"
                    subtitle={`按${bucketUnit}统计（错误数 / 回复数）`}
                    bars={errorRateBars}
                    formatValue={formatOpsPercent}
                    valueLabel="错误率"
                    ariaLabel="错误率随时间趋势"
                    tone="danger"
                />
            </div>

            {data.chats !== null ? <OpsChatRankingCard chats={data.chats} /> : null}

            {data.commandTypes !== undefined && data.commandTypes.length > 0 ? (
                <OpsCommandTypesCard rows={data.commandTypes} />
            ) : null}

            <OpsModelStatsCard rows={data.models} />

            <OpsTokenSplitBar
                title="Token 构成"
                subtitle="仅统计上报了用量的回复"
                segments={tokenSegments}
                formatValue={formatOpsTokens}
            />

            <div className={gridTwoCol}>
                <OpsImageAndToolsRow
                    imageRows={data.imageCostGroups}
                    imageCostUsd={data.cost.imageCostUsd}
                    imageGenerations={data.cost.imageGenerations}
                    tools={data.tools}
                    kpis={data.kpis}
                />
                <OpsStatsErrorsAndPricingCard
                    errorKinds={data.errorKinds}
                    recentErrors={data.recentErrors}
                    pricing={data.pricing}
                    kpis={data.kpis}
                />
            </div>
        </div>
    );
};

export interface OpsStatsPageProps {
    readonly showSubnav?: boolean;
}

/** `/ops/stats`: owner all-chats analytics with per-chat costUsd ranking and drill-down. */
export const OpsStatsPage = ({ showSubnav = true }: OpsStatsPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>{() => <OpsStatsContent />}</OpsOwnerGuard>
);
