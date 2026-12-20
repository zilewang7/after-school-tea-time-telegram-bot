import { useCallback, useMemo, useState, type CSSProperties } from 'react';
import { match } from 'ts-pattern';
import type { ModelStatsRow, SeriesLine, StatsBucket, StatsResponse } from '../../contracts';
import { clampNumber, joinClassNames } from '../../shared';
import { Button, Card, SectionHeader } from '../../ui';
import { formatCount, formatUsd, platformLabel } from './conversation-format';
import {
    axisLabel,
    chartsGrid,
    gridLine,
    hint,
    hitArea,
    hitAreaActive,
    legend,
    legendDot,
    legendItem,
    plotWrap,
    seriesAnthropic,
    seriesDeepseek,
    seriesGemini,
    seriesGrok,
    seriesOpenai,
    seriesOther,
    svg,
    tooltip,
    tooltipCenter,
    tooltipEnd,
    tooltipLine,
    tooltipStart,
    tooltipTitle,
} from './conversation-stats-charts.module.css';
import { dataTable, pageStack, tableWrap } from './conversations.module.css';

const VIEWBOX_WIDTH = 400;
const VIEWBOX_HEIGHT = 132;
const AXIS_HEIGHT = 20;
const PLOT_HEIGHT = VIEWBOX_HEIGHT - AXIS_HEIGHT;
const MAX_BAR_WIDTH = 22;
const BAR_GAP = 2;
const SEGMENT_GAP = 1.5;
const MAX_X_LABELS = 7;

type PlatformTone = 'gemini' | 'openai' | 'anthropic' | 'deepseek' | 'grok' | 'other';

const KNOWN_PLATFORMS: readonly PlatformTone[] = ['gemini', 'openai', 'anthropic', 'grok', 'deepseek'];

const toPlatformTone = (raw: string): PlatformTone => {
    const normalized = raw.toLowerCase();
    if (normalized === 'xai') return 'grok';
    for (const candidate of KNOWN_PLATFORMS) {
        if (candidate === normalized) return candidate;
    }
    return 'other';
};

const toneClassOf = (tone: PlatformTone): string =>
    match(tone)
        .with('gemini', () => seriesGemini)
        .with('openai', () => seriesOpenai)
        .with('anthropic', () => seriesAnthropic)
        .with('grok', () => seriesGrok)
        .with('deepseek', () => seriesDeepseek)
        .with('other', () => seriesOther)
        .exhaustive();

const formatBucketLabel = (bucket: string, unit: StatsBucket): string => {
    if (unit === 'hour') {
        const timePart = bucket.split(' ')[1];
        return timePart ?? bucket;
    }
    return bucket.slice(5);
};

const labelIndexesOf = (count: number): ReadonlySet<number> => {
    if (count <= MAX_X_LABELS) return new Set(Array.from({ length: count }, (_, index) => index));
    const step = Math.ceil(count / MAX_X_LABELS);
    const indexes = new Set<number>();
    for (let index = 0; index < count; index += step) indexes.add(index);
    indexes.add(count - 1);
    return indexes;
};

const axisAnchorOf = (index: number, count: number): 'start' | 'middle' | 'end' =>
    index === 0 ? 'start' : index === count - 1 ? 'end' : 'middle';

const axisXOf = (index: number, count: number, slot: number): number => {
    if (index === 0) return 2;
    if (index === count - 1) return VIEWBOX_WIDTH - 2;
    return index * slot + slot / 2;
};

const tooltipStyleOf = (
    index: number,
    total: number
): { readonly className: string; readonly style: CSSProperties | undefined } => {
    const rawPercent = ((index + 0.5) / Math.max(total, 1)) * 100;
    if (rawPercent <= 20) {
        return { className: joinClassNames(tooltip, tooltipStart), style: undefined };
    }
    if (rawPercent >= 80) {
        return { className: joinClassNames(tooltip, tooltipEnd), style: undefined };
    }
    return {
        className: joinClassNames(tooltip, tooltipCenter),
        style: { left: `${clampNumber(rawPercent, 20, 80)}%` },
    };
};

interface StackedSeriesLine {
    readonly key: string;
    readonly label: string;
    readonly tone: PlatformTone;
    readonly values: readonly number[];
}

const buildPlatformLines = (
    bucketCount: number,
    lines: readonly SeriesLine[],
    models: readonly ModelStatsRow[]
): readonly StackedSeriesLine[] => {
    const platformByModel = new Map<string, PlatformTone>();
    for (const row of models) {
        platformByModel.set(row.model, toPlatformTone(row.platform));
    }

    const totalsByPlatform = new Map<PlatformTone, number[]>();
    for (const line of lines) {
        const tone = platformByModel.get(line.key) ?? 'other';
        let acc = totalsByPlatform.get(tone);
        if (acc === undefined) {
            acc = Array.from({ length: bucketCount }, () => 0);
            totalsByPlatform.set(tone, acc);
        }
        for (let idx = 0; idx < bucketCount; idx += 1) {
            acc[idx] = (acc[idx] ?? 0) + (line.values[idx] ?? 0);
        }
    }

    return [...totalsByPlatform.entries()]
        .map(([tone, values]) => ({
            key: tone,
            label: tone === 'other' ? '其他' : platformLabel(tone),
            tone,
            values,
            total: values.reduce((sum, value) => sum + value, 0),
        }))
        .filter((item) => item.total > 0)
        .sort((left, right) => right.total - left.total);
};

interface ConversationStackedBarChartProps {
    readonly title: string;
    readonly subtitle: string;
    readonly buckets: readonly string[];
    readonly series: readonly StackedSeriesLine[];
    readonly formatValue: (value: number) => string;
    readonly valueLabel: string;
    readonly ariaLabel: string;
}

const ConversationStackedBarChart = ({
    title,
    subtitle,
    buckets,
    series,
    formatValue,
    valueLabel,
    ariaLabel,
}: ConversationStackedBarChartProps) => {
    const [selected, setSelected] = useState<number | null>(null);
    const [showTable, setShowTable] = useState(false);

    const totals = useMemo(
        () =>
            buckets.map((_, bucketIdx) =>
                series.reduce((sum, line) => sum + (line.values[bucketIdx] ?? 0), 0)
            ),
        [buckets, series]
    );
    const maxTotal = useMemo(() => {
        const peak = Math.max(...totals, 0);
        return peak > 0 ? peak : 1;
    }, [totals]);
    const labelIndexes = useMemo(() => labelIndexesOf(buckets.length), [buckets.length]);

    const handleSelect = useCallback((index: number) => {
        setSelected((prev) => (prev === index ? null : index));
    }, []);

    const handleToggleTable = useCallback(() => {
        setShowTable((prev) => !prev);
    }, []);

    const selectedBucket = selected !== null ? (buckets[selected] ?? null) : null;
    const selectedTooltip = useMemo(
        () => (selected === null || selectedBucket === null ? null : tooltipStyleOf(selected, buckets.length)),
        [buckets.length, selected, selectedBucket]
    );

    const slot = buckets.length > 0 ? VIEWBOX_WIDTH / buckets.length : VIEWBOX_WIDTH;
    const barWidth = Math.min(MAX_BAR_WIDTH, Math.max(2, slot - BAR_GAP));

    return (
        <Card>
            <div className={pageStack}>
                <SectionHeader
                    title={title}
                    subtitle={subtitle}
                    action={
                        buckets.length > 0 ? (
                            <Button variant="ghost" size="sm" onClick={handleToggleTable}>
                                {showTable ? '查看图表' : '查看表格'}
                            </Button>
                        ) : undefined
                    }
                />

                {buckets.length === 0 ? (
                    <p className={hint}>暂无时间序列数据</p>
                ) : showTable ? (
                    <div className={tableWrap}>
                        <table className={dataTable}>
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>{valueLabel}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {buckets.map((label, idx) => (
                                    <tr key={`${label}-${idx}`}>
                                        <td>{label}</td>
                                        <td>{formatValue(totals[idx] ?? 0)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <>
                        <div className={plotWrap}>
                            <svg
                                viewBox={`0 0 ${VIEWBOX_WIDTH} ${VIEWBOX_HEIGHT}`}
                                role="img"
                                aria-label={ariaLabel}
                                className={svg}
                            >
                                {[0, 0.5, 1].map((fraction) => {
                                    const y = PLOT_HEIGHT - fraction * (PLOT_HEIGHT - 8);
                                    return (
                                        <line
                                            key={fraction}
                                            className={gridLine}
                                            x1={0}
                                            x2={VIEWBOX_WIDTH}
                                            y1={y}
                                            y2={y}
                                        />
                                    );
                                })}
                                {buckets.map((bucket, bucketIndex) => {
                                    const x = bucketIndex * slot + (slot - barWidth) / 2;
                                    const isActive = selected === bucketIndex;
                                    let cursorY = PLOT_HEIGHT;
                                    const segments = series.map((line) => {
                                        const value = line.values[bucketIndex] ?? 0;
                                        const rawHeight = (value / maxTotal) * (PLOT_HEIGHT - 8);
                                        const segmentY = cursorY - rawHeight;
                                        cursorY -= rawHeight;
                                        return {
                                            key: line.key,
                                            toneClass: toneClassOf(line.tone),
                                            y: segmentY,
                                            height: rawHeight,
                                        };
                                    });
                                    return (
                                        <g key={`${bucket}-${bucketIndex}`}>
                                            <rect
                                                className={isActive ? hitAreaActive : hitArea}
                                                x={bucketIndex * slot}
                                                y={0}
                                                width={slot}
                                                height={PLOT_HEIGHT}
                                                onClick={() => handleSelect(bucketIndex)}
                                            />
                                            {segments.map((segment) =>
                                                segment.height <= 0 ? null : (
                                                    <rect
                                                        key={segment.key}
                                                        className={segment.toneClass}
                                                        x={x}
                                                        y={segment.y}
                                                        width={barWidth}
                                                        height={Math.max(1, segment.height - SEGMENT_GAP)}
                                                        pointerEvents="none"
                                                    />
                                                )
                                            )}
                                            {labelIndexes.has(bucketIndex) ? (
                                                <text
                                                    className={axisLabel}
                                                    x={axisXOf(bucketIndex, buckets.length, slot)}
                                                    y={VIEWBOX_HEIGHT - 4}
                                                    textAnchor={axisAnchorOf(bucketIndex, buckets.length)}
                                                >
                                                    {bucket}
                                                </text>
                                            ) : null}
                                        </g>
                                    );
                                })}
                            </svg>

                            {selectedBucket !== null && selectedTooltip !== null ? (
                                <div role="status" className={selectedTooltip.className} style={selectedTooltip.style}>
                                    <p className={tooltipTitle}>
                                        {selectedBucket} · 共 {formatValue(totals[selected ?? 0] ?? 0)}
                                    </p>
                                    {series.map((line) => (
                                        <p key={line.key} className={tooltipLine}>
                                            <span
                                                className={joinClassNames(legendDot, toneClassOf(line.tone))}
                                                aria-hidden="true"
                                            />
                                            <span>
                                                {line.label}：{formatValue(line.values[selected ?? 0] ?? 0)}
                                            </span>
                                        </p>
                                    ))}
                                </div>
                            ) : null}
                        </div>

                        {series.length > 0 ? (
                            <ul className={legend}>
                                {series.map((line) => (
                                    <li key={line.key} className={legendItem}>
                                        <span
                                            className={joinClassNames(legendDot, toneClassOf(line.tone))}
                                            aria-hidden="true"
                                        />
                                        <span>{line.label}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : null}
                    </>
                )}
            </div>
        </Card>
    );
};

export const ConversationStatsCharts = ({ data }: { readonly data: StatsResponse }) => {
    const bucketUnit = data.bucket === 'hour' ? '小时' : '天';

    const bucketLabels = useMemo(
        () => data.series.buckets.map((bucket) => formatBucketLabel(bucket, data.bucket)),
        [data.bucket, data.series.buckets]
    );
    const costSeries = useMemo(
        () => buildPlatformLines(data.series.buckets.length, data.series.costByModel ?? [], data.models),
        [data.models, data.series.buckets.length, data.series.costByModel]
    );
    const replySeries = useMemo(
        () => buildPlatformLines(data.series.buckets.length, data.series.byModel, data.models),
        [data.models, data.series.buckets.length, data.series.byModel]
    );

    if (bucketLabels.length === 0) return null;

    return (
        <div className={chartsGrid}>
            <ConversationStackedBarChart
                title="费用趋势"
                subtitle={
                    costSeries.length > 0
                        ? `按${bucketUnit} · 按平台堆叠（点按柱子看数值）`
                        : '当前会话暂无已定价费用'
                }
                buckets={bucketLabels}
                series={costSeries}
                formatValue={formatUsd}
                valueLabel="估算费用"
                ariaLabel="会话估算费用随时间变化"
            />
            <ConversationStackedBarChart
                title="回复趋势"
                subtitle={`按${bucketUnit} · 按平台堆叠（点按柱子看数值）`}
                buckets={bucketLabels}
                series={replySeries}
                formatValue={formatCount}
                valueLabel="回复数"
                ariaLabel="会话回复数随时间变化"
            />
        </div>
    );
};
