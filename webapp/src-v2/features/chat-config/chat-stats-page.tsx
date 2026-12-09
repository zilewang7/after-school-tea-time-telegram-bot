import { useCallback, useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import {
    STATS_RANGE_KEYS,
    type StatsRangeKey,
    type StatsResponse,
} from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import {
    chatLabelOf,
    commandTypeLabel,
    errorKindLabel,
    formatBucketLabel,
    formatCharsPerSecond,
    formatCount,
    formatMs,
    formatPriceTableVersion,
    formatRatioPercent,
    formatTokens,
    formatUsd,
    parseChatIdParam,
    platformLabel,
    pricingNoteOf,
    priorityHitTextOf,
    strayPriorityTextOf,
} from './chat-config-utils';
import {
    badgesRow,
    chartTitle,
    chartsGrid,
    errorRowLink,
    hint,
    kpiCard,
    kpiGrid,
    kpiLabel,
    kpiValue,
    loadingBox,
    modelCost,
    modelName,
    modelRow,
    modelRowHead,
    page,
    pipelineRangeBar,
    pipelineRangeBtn,
    pipelineRangeBtnActive,
    scopeBadgeChat,
    stack,
    stackLg,
    statsRefreshing,
} from './chat-config.module.css';
import {
    RankBarCard,
    SimpleBarChart,
    StackedBarChart,
    TokenSplitCard,
    buildPlatformSeries,
    type RankBarItem,
    type SimpleBarDatum,
    type TokenSplitItem,
} from './stats-charts';

const RANGE_LABELS: Readonly<Record<StatsRangeKey, string>> = {
    '24h': '24 小时',
    '7d': '7 天',
    '30d': '30 天',
    '90d': '90 天',
    all: '全部',
};

const StatsBody = ({
    chatId,
    data,
    isOwner,
    refreshing,
}: {
    readonly chatId: number;
    readonly data: StatsResponse;
    readonly isOwner: boolean;
    readonly refreshing: boolean;
}) => {
    const bucketUnit = data.bucket === 'hour' ? '小时' : '天';

    const bucketLabels = useMemo(
        () => data.series.buckets.map((bucket) => formatBucketLabel(bucket, data.bucket)),
        [data.bucket, data.series.buckets]
    );

    const platformSeries = useMemo(
        () => buildPlatformSeries(data.series, data.models),
        [data.models, data.series]
    );

    const errorRateBars = useMemo<readonly SimpleBarDatum[]>(
        () =>
            bucketLabels.map((label, index) => {
                const replies = data.series.replies[index] ?? 0;
                const errors = data.series.errors[index] ?? 0;
                return { label, value: replies === 0 ? 0 : errors / replies };
            }),
        [bucketLabels, data.series.errors, data.series.replies]
    );

    const toolRankItems = useMemo<readonly RankBarItem[]>(
        () =>
            data.tools.map((tool) => ({
                key: tool.name,
                label: tool.name,
                value: tool.calls,
                valueText: `${formatCount(tool.calls)} 次`,
                detail: `${formatCount(tool.replies)} 条回复 · 失败率 ${formatRatioPercent(tool.failureRate)}`,
            })),
        [data.tools]
    );

    const errorKindItems = useMemo<readonly RankBarItem[]>(
        () =>
            data.errorKinds.map((item) => ({
                key: item.kind,
                label: errorKindLabel(item.kind),
                value: item.count,
                valueText: `${formatCount(item.count)} 次`,
            })),
        [data.errorKinds]
    );

    const commandTypeItems = useMemo<readonly RankBarItem[]>(
        () =>
            (data.commandTypes ?? []).map((row) => ({
                key: row.commandType,
                label: commandTypeLabel(row.commandType),
                value: row.replies,
                valueText: `${formatCount(row.replies)} 条`,
                detail: [
                    `错误率 ${formatRatioPercent(row.errorRate)}`,
                    `平均耗时 ${formatMs(row.avgDurationMs)}`,
                    isOwner && row.costUsd !== null ? `估算 ${formatUsd(row.costUsd)}` : null,
                ]
                    .filter((part): part is string => part !== null)
                    .join(' · '),
            })),
        [data.commandTypes, isOwner]
    );

    const tokenSegments = useMemo<readonly TokenSplitItem[]>(() => {
        const { promptTokens, cachedTokens, cacheWriteTokens, outputTokens } = data.kpis;
        return [
            {
                key: 'uncached',
                label: '未缓存输入',
                value: Math.max(0, promptTokens - cachedTokens - cacheWriteTokens),
                tone: 'gemini',
            },
            { key: 'cached', label: '缓存命中', value: cachedTokens, tone: 'openai' },
            { key: 'cache-write', label: '缓存写入', value: cacheWriteTokens, tone: 'anthropic' },
            { key: 'output', label: '输出（含思考）', value: outputTokens, tone: 'deepseek' },
        ];
    }, [data.kpis]);

    const outcomeSummary = `正常 ${formatCount(data.outcomes.ok)} · 错误 ${formatCount(data.outcomes.error)} · 停止 ${formatCount(data.outcomes.stopped)} · 空 ${formatCount(data.outcomes.empty)}`;

    return (
        <div className={joinClassNames(stackLg, refreshing && statsRefreshing)}>
            {/* KPI Summary Cards */}
            <section className={kpiGrid} aria-label="关键指标">
                <Card variant="default" padding="md">
                    <div className={kpiCard}>
                        <p className={kpiLabel}>回复数</p>
                        <p className={kpiValue}>{formatCount(data.kpis.replies)}</p>
                        <p className={hint}>
                            重试占比 {formatRatioPercent(data.kpis.retryRatio)} · 触发用户{' '}
                            {formatCount(data.kpis.triggerUsers)}
                        </p>
                    </div>
                </Card>

                <Card variant="default" padding="md">
                    <div className={kpiCard}>
                        <p className={kpiLabel}>错误率</p>
                        <p className={kpiValue}>{formatRatioPercent(data.kpis.errorRate)}</p>
                        <p className={hint}>{outcomeSummary}</p>
                    </div>
                </Card>

                <Card variant="default" padding="md">
                    <div className={kpiCard}>
                        <p className={kpiLabel}>首字 p50</p>
                        <p className={kpiValue}>{formatMs(data.kpis.firstChunkP50Ms)}</p>
                        <p className={hint}>
                            p95 {formatMs(data.kpis.firstChunkP95Ms)} · 总耗时 p50{' '}
                            {formatMs(data.kpis.durationP50Ms)}
                        </p>
                    </div>
                </Card>

                {isOwner ? (
                    <Card variant="default" padding="md">
                        <div className={kpiCard}>
                            <p className={kpiLabel}>估算费用</p>
                            <p className={kpiValue}>{formatUsd(data.cost.costUsd)}</p>
                            <p className={hint}>
                                已定价 {formatRatioPercent(data.cost.pricedReplyRatio)}
                                {data.cost.imageGenerations > 0
                                    ? ` · 含生图 ${formatUsd(data.cost.imageCostUsd)}`
                                    : ''}{' '}
                                · 价格表 {formatPriceTableVersion(data.pricing.version)}
                            </p>
                        </div>
                    </Card>
                ) : (
                    <Card variant="default" padding="md">
                        <div className={kpiCard}>
                            <p className={kpiLabel}>缓存命中率</p>
                            <p className={kpiValue}>{formatRatioPercent(data.kpis.cacheHitRate)}</p>
                            <p className={hint}>
                                工具调用 {formatCount(data.kpis.toolCalls)} 次 · 平均{' '}
                                {data.kpis.avgRounds === null ? '—' : data.kpis.avgRounds.toFixed(1)} 轮
                            </p>
                        </div>
                    </Card>
                )}
            </section>

            {/* Time-series charts (keyed by range to reset selected bar cleanly without setState in effect) */}
            <div className={chartsGrid}>
                <StackedBarChart
                    key={`replies:${data.range}`}
                    title="回复趋势"
                    subtitle={
                        data.kpis.replies > 0
                            ? `按${bucketUnit} · 按平台堆叠（点按柱子看数值）`
                            : '当前时间范围内没有回复'
                    }
                    buckets={bucketLabels}
                    series={platformSeries}
                    formatValue={formatCount}
                    ariaLabel="回复数随时间变化"
                />

                <SimpleBarChart
                    key={`errors:${data.range}`}
                    title="错误率趋势"
                    subtitle={
                        data.series.errors.some((count) => count > 0)
                            ? `按${bucketUnit} · 错误数 / 回复数`
                            : '当前时间范围内没有错误'
                    }
                    bars={errorRateBars}
                    formatValue={(value) => formatRatioPercent(value)}
                    valueLabel="错误率"
                    ariaLabel="错误率随时间变化"
                    tone="grok"
                />
            </div>

            {/* Model breakdown */}
            <Card variant="default" padding="md">
                <div className={stack}>
                    <h3 className={chartTitle}>按模型分布</h3>
                    {data.models.length === 0 ? (
                        <p className={hint}>这个时间范围内没有回复记录</p>
                    ) : (
                        <div>
                            {data.models.map((row) => {
                                const priorityParts = isOwner
                                    ? [priorityHitTextOf(row), strayPriorityTextOf(row)].filter(
                                          (item): item is string => item !== null
                                      )
                                    : [];
                                return (
                                    <div key={`${row.model}:${row.platform}`} className={modelRow}>
                                        <div className={modelRowHead}>
                                            <span className={modelName}>{row.model}</span>
                                            {isOwner ? (
                                                <span className={modelCost}>
                                                    {formatUsd(row.costUsd)}{' '}
                                                    <span className={hint}>
                                                        {pricingNoteOf(row.pricing, row.priorityAtStandardPrice)}
                                                    </span>
                                                </span>
                                            ) : (
                                                <Badge tone="neutral">{formatCount(row.replies)} 条</Badge>
                                            )}
                                        </div>
                                        <p className={hint}>
                                            {platformLabel(row.platform)} · 回复 {formatCount(row.replies)} · 首字
                                            p50 {formatMs(row.firstChunkP50Ms)} · 错误{' '}
                                            {formatRatioPercent(row.errorRate)} · 缓存{' '}
                                            {formatRatioPercent(row.cacheHitRate)}
                                        </p>
                                        <p className={hint}>
                                            工具 {formatCount(row.toolCalls)} 次（{formatCount(row.toolFailures)}{' '}
                                            失败） · 平均轮次{' '}
                                            {row.avgRounds === null ? '—' : row.avgRounds.toFixed(1)} · 速度{' '}
                                            {formatCharsPerSecond(row.outputCharsPerSecond)}
                                        </p>
                                        {priorityParts.length > 0 ? (
                                            <p className={hint}>{priorityParts.join(' · ')}</p>
                                        ) : null}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </Card>

            {/* Owner Image Generation Cost Breakdown */}
            {isOwner && data.cost.imageGenerations > 0 ? (
                <Card variant="default" padding="md">
                    <div className={stack}>
                        <h3 className={chartTitle}>回复内生图费用</h3>
                        <p className={hint}>
                            共生成 {formatCount(data.cost.imageGenerations)} 张 · 合计{' '}
                            {formatUsd(data.cost.imageCostUsd)}
                        </p>
                        {data.imageCostGroups.map((group) => (
                            <div key={group.model} className={modelRow}>
                                <div className={modelRowHead}>
                                    <span className={modelName}>{group.model}</span>
                                    <span className={modelCost}>{formatUsd(group.costUsd)}</span>
                                </div>
                                <p className={hint}>
                                    {formatCount(group.generations)} 张（已上报用量{' '}
                                    {formatCount(group.generationsWithUsage)}） ·{' '}
                                    {pricingNoteOf(group.pricing, false)}
                                </p>
                            </div>
                        ))}
                    </div>
                </Card>
            ) : null}

            {/* Command Type Breakdown (including scheduled) */}
            {commandTypeItems.length > 0 ? (
                <RankBarCard
                    title="按触发类型分布"
                    subtitle="区分日常对话、定时任务与生图/视频指令"
                    items={commandTypeItems}
                    emptyText="这个时间范围内没有回复记录"
                />
            ) : null}

            {/* Tools & Token Split */}
            <div className={chartsGrid}>
                <RankBarCard
                    title="工具调用分布"
                    subtitle={`平均每回复 ${data.kpis.avgToolCalls === null ? '—' : data.kpis.avgToolCalls.toFixed(1)} 次 · 失败率 ${formatRatioPercent(data.kpis.toolFailureRate)}`}
                    items={toolRankItems}
                    emptyText="这个时间范围内没有工具调用"
                />

                <TokenSplitCard
                    title="Token 组成"
                    subtitle={`仅统计上报用量的 ${formatCount(data.kpis.repliesWithUsage)} 条回复`}
                    segments={tokenSegments}
                    formatValue={(value) => formatTokens(value)}
                />
            </div>

            {/* Error breakdown & recent errors */}
            {(errorKindItems.length > 0 || data.recentErrors.length > 0) ? (
                <div className={chartsGrid}>
                    <RankBarCard
                        title="错误类型分布"
                        subtitle={`共 ${formatCount(data.kpis.errorReplies)} 条错误回复`}
                        items={errorKindItems}
                        emptyText="无错误分类记录"
                    />

                    <Card variant="default" padding="md">
                        <div className={stack}>
                            <h3 className={chartTitle}>最近错误</h3>
                            {data.recentErrors.length === 0 ? (
                                <p className={hint}>暂无最近错误明细</p>
                            ) : (
                                <div className={stack}>
                                    {data.recentErrors.map((err) => (
                                        <Link
                                            key={`${err.firstMessageId}-${err.versionId}`}
                                            to={`/c/${chatId}/replies/${err.firstMessageId}`}
                                            className={errorRowLink}
                                        >
                                            <div className={badgesRow}>
                                                <Badge tone="danger">{errorKindLabel(err.errorKind)}</Badge>
                                                <span className={hint}>{err.model}</span>
                                                <span className={hint}>{formatDateTime(err.at)}</span>
                                            </div>
                                            <p className={hint}>{err.errorSummary ?? '查看回复详情 ›'}</p>
                                        </Link>
                                    ))}
                                </div>
                            )}
                        </div>
                    </Card>
                </div>
            ) : null}

            {isOwner && data.pricing.unpricedModels.length > 0 ? (
                <p className={hint}>
                    未定价模型：{data.pricing.unpricedModels.join('、')}（未计入 USD 估算）
                </p>
            ) : null}
        </div>
    );
};

/** Per-chat statistics dashboard (/c/:chatId/stats). */
export const ChatStatsPage = () => {
    const { chatId: rawChatId } = useParams();
    const api = usePanelApi();
    const chatId = useMemo(() => parseChatIdParam(rawChatId), [rawChatId]);
    const [range, setRange] = useState<StatsRangeKey>('7d');

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(chatId ?? 0),
        queryFn: ({ signal }) => api.getChatDetail(chatId ?? 0, signal),
        enabled: chatId !== null,
    });

    const statsQuery = useQuery({
        queryKey: panelQueryKeys.stats(chatId ?? 0, range),
        queryFn: ({ signal }) => api.getStats(chatId ?? 0, range, signal),
        enabled: chatId !== null,
        placeholderData: keepPreviousData,
    });

    const handleRefresh = useCallback(() => {
        void statsQuery.refetch();
    }, [statsQuery]);

    if (chatId === null) {
        return (
            <section className={page} aria-label="聊天统计">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    const subtitle =
        detailQuery.data !== undefined ? chatLabelOf(detailQuery.data.chat) : `聊天 ${chatId}`;
    const isOwner = meQuery.data?.isOwner === true;

    return (
        <section className={page} aria-label="聊天统计">
            <SectionHeader
                title="群统计"
                subtitle={subtitle}
                action={
                    <div className={badgesRow}>
                        <span className={scopeBadgeChat}>群级</span>
                        <Button
                            variant="secondary"
                            size="sm"
                            loading={statsQuery.isFetching && !statsQuery.isPending}
                            onClick={handleRefresh}
                        >
                            刷新
                        </Button>
                    </div>
                }
            />

            <div className={pipelineRangeBar} role="radiogroup" aria-label="统计时间范围">
                {STATS_RANGE_KEYS.map((key) => {
                    const active = range === key;
                    return (
                        <button
                            key={key}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={joinClassNames(pipelineRangeBtn, active && pipelineRangeBtnActive)}
                            onClick={() => setRange(key)}
                        >
                            {RANGE_LABELS[key]}
                        </button>
                    );
                })}
            </div>

            {statsQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载统计数据" />
                    <span>正在统计用量与趋势…</span>
                </div>
            ) : statsQuery.isError ? (
                <ErrorState
                    message={
                        isPanelApiError(statsQuery.error)
                            ? describeReadError(statsQuery.error)
                            : '加载聊天统计失败'
                    }
                    onRetry={handleRefresh}
                />
            ) : statsQuery.data === undefined ? (
                <EmptyState title="暂无统计数据" description="当前聊天尚无回复记录。" />
            ) : (
                <StatsBody
                    chatId={chatId}
                    data={statsQuery.data}
                    isOwner={isOwner}
                    refreshing={statsQuery.isPlaceholderData}
                />
            )}
        </section>
    );
};
