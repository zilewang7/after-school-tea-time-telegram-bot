import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import type { SeriesLine, StatsRangeKey, StatsResponse } from '../../contracts';
import { useHost, useHostHaptics } from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Button, Card, ErrorState, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import { OpsCatalogEmbed } from './ops-catalog-embed';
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
    cockpitCrumb,
    cockpitHeader,
    cockpitHeaderActions,
    cockpitHeaderLeft,
    cockpitMainSplit,
    cockpitTitle,
    cockpitTitleRow,
    dimmed,
    gridTwoCol,
    hintText,
    kpiCard,
    kpiGridSix,
    kpiLabel,
    kpiSub,
    kpiValue,
    loadingCenter,
    rangeSegBtn,
    rangeSegBtnActive,
    rangeSegmented,
    scopeBadgeOwner,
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

const buildPlatformSeries = (
    data: StatsResponse,
    lines: readonly SeriesLine[]
): readonly OpsStackedSeries[] => {
    const platformByModel = new Map<string, PlatformSeriesTone>();
    for (const row of data.models) {
        platformByModel.set(row.model, toPlatformTone(row.platform));
    }

    const bucketCount = data.series.buckets.length;
    const totalsByPlatform = new Map<PlatformSeriesTone, number[]>();

    for (const line of lines) {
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
    const platformSeries = useMemo(
        () => (data === undefined ? [] : buildPlatformSeries(data, data.series.byModel)),
        [data]
    );
    const costPlatformSeries = useMemo(
        () => (data === undefined ? [] : buildPlatformSeries(data, data.series.costByModel ?? [])),
        [data]
    );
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
            {/* D-Cost Header */}
            <header className={cockpitHeader}>
                <div className={cockpitHeaderLeft}>
                    <Link to="/ops/status" className={cockpitCrumb}>
                        运维舱 › 费用与模型目录
                    </Link>
                    <div className={cockpitTitleRow}>
                        <h1 className={cockpitTitle}>全局统计与费用</h1>
                        <span className={scopeBadgeOwner}>全局 · 仅机主</span>
                    </div>
                </div>

                <div className={cockpitHeaderActions}>
                    <div className={rangeSegmented} role="group" aria-label="统计时间范围">
                        {STATS_RANGE_OPTIONS.map((option) => (
                            <button
                                key={option.key}
                                type="button"
                                className={joinClassNames(rangeSegBtn, range === option.key && rangeSegBtnActive)}
                                aria-pressed={range === option.key}
                                onClick={() => handleSelectRange(option.key)}
                            >
                                {option.key}
                            </button>
                        ))}
                    </div>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={statsQuery.isFetching}
                        onClick={handleRefresh}
                    >
                        刷新
                    </Button>
                </div>
            </header>

            <p className={hintText}>
                时区 {data.timeZone} · 窗口 {data.from.slice(0, 10)} ~ {data.to.slice(0, 10)} · 粒度按{bucketUnit}
            </p>

            {/* 6-KPI Strip matching D-Cost.dc.html */}
            <div className={kpiGridSix}>
                <div className={kpiCard}>
                    <p className={kpiLabel}>回复</p>
                    <p className={kpiValue}>{formatOpsCount(data.kpis.replies)}</p>
                    <p className={kpiSub}>
                        重试 {formatOpsPercent(data.kpis.retryRatio)} · 触发者 {formatOpsCount(data.kpis.triggerUsers)}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>错误率</p>
                    <p className={kpiValue}>{formatOpsPercent(data.kpis.errorRate)}</p>
                    <p className={kpiSub}>{formatOpsCount(data.kpis.errorReplies)} 条</p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>首字 P50 / P95</p>
                    <p className={kpiValue}>
                        {formatOpsMs(data.kpis.firstChunkP50Ms)} / {formatOpsMs(data.kpis.firstChunkP95Ms)}
                    </p>
                    <p className={kpiSub}>总耗时 P50 {formatOpsMs(data.kpis.durationP50Ms)}</p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>工具调用</p>
                    <p className={kpiValue}>{formatOpsCount(data.kpis.toolCalls)}</p>
                    <p className={kpiSub}>失败 {formatOpsPercent(data.kpis.toolFailureRate)}</p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>缓存命中</p>
                    <p className={kpiValue}>{formatOpsPercent(data.kpis.cacheHitRate)}</p>
                    <p className={kpiSub}>
                        {data.kpis.priorityReplies > 0
                            ? `Priority 命中 ${formatOpsPercent(data.kpis.priorityHitRate)}`
                            : `用量上报 ${formatOpsCount(data.kpis.repliesWithUsage)} 条`}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>费用</p>
                    <p className={kpiValue}>{formatOpsUsd(totalCostUsd)}</p>
                    <p className={kpiSub}>
                        {data.cost.imageGenerations > 0
                            ? `生图另计 ${formatOpsUsd(data.cost.imageCostUsd)}`
                            : `定价覆盖 ${formatOpsPercent(data.cost.pricedReplyRatio)}`}
                    </p>
                </div>
            </div>

            {/* D-Cost Drill-Down Split: Per-Chat Cost Ranking (left) | By Model + Command Type Bar (right) */}
            <div className={cockpitMainSplit}>
                {data.chats !== null ? <OpsChatRankingCard chats={data.chats} /> : null}
                <div className={stack}>
                    <OpsModelStatsCard rows={data.models} />
                    {data.commandTypes !== undefined && data.commandTypes.length > 0 ? (
                        <OpsCommandTypesCard rows={data.commandTypes} />
                    ) : null}
                </div>
            </div>

            {/* Embedded Model Catalog & 2-Step dryRun Refresh matching D-Cost.dc.html */}
            <OpsCatalogEmbed />

            <div className={gridTwoCol}>
                <OpsStackedBarChart
                    key={`cost-${data.range}-${data.from}`}
                    title="费用趋势（按平台堆叠）"
                    subtitle={
                        costPlatformSeries.length > 0
                            ? `按${bucketUnit}统计，点击柱子查看各平台费用`
                            : '当前时间范围内暂无已定价费用'
                    }
                    buckets={bucketLabels}
                    series={costPlatformSeries}
                    formatValue={formatOpsUsd}
                    ariaLabel="费用趋势按平台堆叠"
                />
                <OpsStackedBarChart
                    key={`replies-${data.range}-${data.from}`}
                    title="回复趋势（按平台堆叠）"
                    subtitle={`按${bucketUnit}统计，点击柱子查看各平台明细`}
                    buckets={bucketLabels}
                    series={platformSeries}
                    formatValue={formatOpsCount}
                    ariaLabel="回复趋势按平台堆叠"
                />
            </div>

            <div className={gridTwoCol}>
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
                <OpsTokenSplitBar
                    title="Token 构成"
                    subtitle="仅统计上报了用量的回复"
                    segments={tokenSegments}
                    formatValue={formatOpsTokens}
                />
            </div>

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
