import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { match } from 'ts-pattern';
import type { ModelStatsRow, SeriesLine, StatsSeries } from '../../contracts';
import { clampNumber, joinClassNames } from '../../shared';
import { Button, Card } from '../../ui';
import { platformLabel } from './chat-config-utils';
import {
    chartAxisLabel,
    chartGridLine,
    chartHeader,
    chartHitRect,
    chartLegend,
    chartPlot,
    chartSvg,
    chartTitle,
    chartTooltip,
    chartTooltipCenter,
    chartTooltipEnd,
    chartTooltipStart,
    dataTable,
    hint,
    legendDot,
    legendItem,
    rankFill,
    rankLabel,
    rankList,
    rankRow,
    rankRowHead,
    rankTrack,
    seriesAnthropic,
    seriesDeepseek,
    seriesGemini,
    seriesGrok,
    seriesOpenai,
    seriesOther,
    stack,
    tableWrap,
    tokenBarTrack,
    tokenSegment,
} from './chat-config.module.css';

const PLOT_HEIGHT = 132;
const AXIS_HEIGHT = 18;
const MAX_BAR_WIDTH = 24;
const BAR_GAP = 2;
const CORNER_RADIUS = 4;
const MAX_X_LABELS = 7;

export type PlatformSeriesTone = 'gemini' | 'openai' | 'anthropic' | 'deepseek' | 'grok' | 'other';

const seriesClassOf = (tone: PlatformSeriesTone): string =>
    match(tone)
        .with('gemini', () => seriesGemini)
        .with('openai', () => seriesOpenai)
        .with('anthropic', () => seriesAnthropic)
        .with('deepseek', () => seriesDeepseek)
        .with('grok', () => seriesGrok)
        .with('other', () => seriesOther)
        .exhaustive();

const toneForPlatform = (platform: string): PlatformSeriesTone =>
    match(platform)
        .with('gemini', 'openai', 'anthropic', 'deepseek', 'grok', (known) => known)
        .otherwise(() => 'other');

/** Measure container width safely with ResizeObserver + initial fallback. */
const useContainerWidth = () => {
    const ref = useRef<HTMLDivElement | null>(null);
    const [width, setWidth] = useState(320);

    useEffect(() => {
        const node = ref.current;
        if (node === null) return undefined;
        const measure = () => {
            const next = Math.floor(node.getBoundingClientRect().width);
            if (next > 0) setWidth(next);
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
    }, []);

    return { ref, width };
};

const barPathOf = (x: number, y: number, width: number, height: number): string => {
    if (height <= 0) return '';
    const radius = Math.min(CORNER_RADIUS, width / 2, height);
    const bottom = y + height;
    return [
        `M ${x} ${bottom}`,
        `V ${y + radius}`,
        `Q ${x} ${y} ${x + radius} ${y}`,
        `H ${x + width - radius}`,
        `Q ${x + width} ${y} ${x + width} ${y + radius}`,
        `V ${bottom}`,
        'Z',
    ].join(' ');
};

const labelIndexesOf = (count: number): ReadonlySet<number> => {
    if (count <= MAX_X_LABELS) return new Set(Array.from({ length: count }, (_, index) => index));
    const step = Math.ceil(count / MAX_X_LABELS);
    const indexes = new Set<number>();
    for (let index = 0; index < count; index += step) indexes.add(index);
    indexes.add(count - 1);
    return indexes;
};

const axisLabelAnchorOf = (index: number, count: number): 'start' | 'middle' | 'end' =>
    index === 0 ? 'start' : index === count - 1 ? 'end' : 'middle';

const axisLabelXOf = (index: number, count: number, slot: number, width: number): number => {
    if (index === 0) return 2;
    if (index === count - 1) return width - 2;
    return index * slot + slot / 2;
};

/**
 * Edge-aware tooltip placement so the first and last bars never overflow the card container.
 */
const tooltipPlacementOf = (
    index: number,
    total: number
): { readonly leftPercent: number; readonly alignClass: string } => {
    const rawPercent = ((index + 0.5) / Math.max(total, 1)) * 100;
    if (rawPercent <= 20) {
        return { leftPercent: clampNumber(rawPercent, 2, 20), alignClass: chartTooltipStart };
    }
    if (rawPercent >= 80) {
        return { leftPercent: clampNumber(rawPercent, 80, 98), alignClass: chartTooltipEnd };
    }
    return { leftPercent: rawPercent, alignClass: chartTooltipCenter };
};

// ---- Platform series builder ----------------------------------------------

export interface StackedSeriesLine {
    readonly key: string;
    readonly label: string;
    readonly tone: PlatformSeriesTone;
    readonly values: readonly number[];
}

const foldLinesByPlatform = (
    bucketCount: number,
    lines: readonly SeriesLine[],
    models: readonly ModelStatsRow[]
): readonly StackedSeriesLine[] => {
    const platformByModel = new Map<string, string>();
    for (const row of models) {
        if (!platformByModel.has(row.model)) {
            platformByModel.set(row.model, row.platform);
        }
    }

    const totalsByPlatform = new Map<string, number[]>();

    for (const line of lines) {
        const platform = platformByModel.get(line.key) ?? 'other';
        let acc = totalsByPlatform.get(platform);
        if (acc === undefined) {
            acc = Array.from({ length: bucketCount }, () => 0);
            totalsByPlatform.set(platform, acc);
        }
        for (let idx = 0; idx < bucketCount; idx += 1) {
            acc[idx] = (acc[idx] ?? 0) + (line.values[idx] ?? 0);
        }
    }

    return [...totalsByPlatform.entries()]
        .map(([platform, values]) => ({
            key: platform,
            label: platform === 'other' ? '其他' : platformLabel(platform),
            tone: toneForPlatform(platform),
            values,
            total: values.reduce((sum, count) => sum + count, 0),
        }))
        .filter((item) => item.total > 0)
        .sort((left, right) => right.total - left.total);
};

export const buildPlatformSeries = (
    series: StatsSeries,
    models: readonly ModelStatsRow[]
): readonly StackedSeriesLine[] => foldLinesByPlatform(series.buckets.length, series.byModel, models);

export const buildPlatformCostSeries = (
    series: StatsSeries,
    models: readonly ModelStatsRow[]
): readonly StackedSeriesLine[] => foldLinesByPlatform(series.buckets.length, series.costByModel ?? [], models);

// ---- StackedBarChart ------------------------------------------------------

export interface StackedBarChartProps {
    readonly title: string;
    readonly subtitle: string;
    readonly buckets: readonly string[];
    readonly series: readonly StackedSeriesLine[];
    readonly formatValue: (value: number) => string;
    readonly valueLabel?: string;
    readonly ariaLabel: string;
}

export const StackedBarChart = ({
    title,
    subtitle,
    buckets,
    series,
    formatValue,
    valueLabel = '回复数',
    ariaLabel,
}: StackedBarChartProps) => {
    const { ref, width } = useContainerWidth();
    const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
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
        setSelectedIndex((current) => (current === index ? null : index));
    }, []);

    const toggleTable = useCallback(() => {
        setShowTable((open) => !open);
    }, []);

    const activePlacement = useMemo(
        () => (selectedIndex === null ? null : tooltipPlacementOf(selectedIndex, buckets.length)),
        [buckets.length, selectedIndex]
    );

    const slot = buckets.length > 0 ? width / buckets.length : width;
    const barWidth = Math.min(MAX_BAR_WIDTH, Math.max(2, slot - BAR_GAP));
    const plotHeight = PLOT_HEIGHT - AXIS_HEIGHT;

    return (
        <Card variant="default" padding="md">
            <div className={chartHeader}>
                <div>
                    <h3 className={chartTitle}>{title}</h3>
                    <p className={hint}>{subtitle}</p>
                </div>
                {buckets.length > 0 ? (
                    <Button variant="ghost" size="sm" onClick={toggleTable}>
                        {showTable ? '隐藏明细' : '表格'}
                    </Button>
                ) : null}
            </div>

            {buckets.length === 0 ? (
                <p className={hint}>暂无时间序列数据</p>
            ) : (
                <>
                    <div className={chartPlot} ref={ref}>
                        <svg width={width} height={PLOT_HEIGHT} role="img" aria-label={ariaLabel} className={chartSvg}>
                            {[0, 0.5, 1].map((fraction) => {
                                const y = plotHeight - fraction * plotHeight;
                                return (
                                    <line
                                        key={fraction}
                                        className={chartGridLine}
                                        x1={0}
                                        x2={width}
                                        y1={y}
                                        y2={y}
                                    />
                                );
                            })}
                            {buckets.map((label, bucketIdx) => {
                                const x = bucketIdx * slot + (slot - barWidth) / 2;
                                let stackedHeight = 0;
                                return (
                                    <g key={`${label}-${bucketIdx}`}>
                                        {series.map((line) => {
                                            const value = line.values[bucketIdx] ?? 0;
                                            if (value <= 0) return null;
                                            const segHeight = (value / maxTotal) * plotHeight;
                                            const y = plotHeight - stackedHeight - segHeight;
                                            stackedHeight += segHeight;
                                            return (
                                                <rect
                                                    key={line.key}
                                                    x={x}
                                                    y={y}
                                                    width={barWidth}
                                                    height={Math.max(1, segHeight)}
                                                    rx={2}
                                                    className={seriesClassOf(line.tone)}
                                                />
                                            );
                                        })}
                                        <rect
                                            className={chartHitRect}
                                            x={bucketIdx * slot}
                                            y={0}
                                            width={slot}
                                            height={plotHeight}
                                            onClick={() => handleSelect(bucketIdx)}
                                        />
                                        {labelIndexes.has(bucketIdx) ? (
                                            <text
                                                className={chartAxisLabel}
                                                x={axisLabelXOf(bucketIdx, buckets.length, slot, width)}
                                                y={PLOT_HEIGHT - 4}
                                                textAnchor={axisLabelAnchorOf(bucketIdx, buckets.length)}
                                            >
                                                {label}
                                            </text>
                                        ) : null}
                                    </g>
                                );
                            })}
                        </svg>

                        {selectedIndex !== null && activePlacement !== null ? (
                            <div
                                className={joinClassNames(chartTooltip, activePlacement.alignClass)}
                                style={{ left: `${activePlacement.leftPercent}%` }}
                            >
                                <strong>{formatValue(totals[selectedIndex] ?? 0)}</strong> ·{' '}
                                {buckets[selectedIndex] ?? ''}
                            </div>
                        ) : null}
                    </div>

                    {series.length > 0 ? (
                        <div className={chartLegend}>
                            {series.map((line) => (
                                <span key={line.key} className={legendItem}>
                                    <span className={joinClassNames(legendDot, seriesClassOf(line.tone))} />
                                    {line.label}
                                </span>
                            ))}
                        </div>
                    ) : null}

                    {showTable ? (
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
                    ) : null}
                </>
            )}
        </Card>
    );
};

// ---- Single-Series BarChart -----------------------------------------------

export interface SimpleBarDatum {
    readonly label: string;
    readonly value: number;
}

export interface SimpleBarChartProps {
    readonly title: string;
    readonly subtitle: string;
    readonly bars: readonly SimpleBarDatum[];
    readonly formatValue: (value: number) => string;
    readonly valueLabel: string;
    readonly ariaLabel: string;
    readonly tone?: PlatformSeriesTone;
}

export const SimpleBarChart = ({
    title,
    subtitle,
    bars,
    formatValue,
    valueLabel,
    ariaLabel,
    tone = 'grok',
}: SimpleBarChartProps) => {
    const { ref, width } = useContainerWidth();
    const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
    const [showTable, setShowTable] = useState(false);

    const maxValue = useMemo(() => Math.max(...bars.map((bar) => bar.value), 0.01), [bars]);
    const labelIndexes = useMemo(() => labelIndexesOf(bars.length), [bars.length]);

    const handleSelect = useCallback((index: number) => {
        setSelectedIndex((current) => (current === index ? null : index));
    }, []);

    const toggleTable = useCallback(() => {
        setShowTable((open) => !open);
    }, []);

    const activeBar = selectedIndex === null ? null : (bars[selectedIndex] ?? null);
    const activePlacement = useMemo(
        () => (selectedIndex === null ? null : tooltipPlacementOf(selectedIndex, bars.length)),
        [bars.length, selectedIndex]
    );

    const slot = bars.length > 0 ? width / bars.length : width;
    const barWidth = Math.min(MAX_BAR_WIDTH, Math.max(2, slot - BAR_GAP));
    const plotHeight = PLOT_HEIGHT - AXIS_HEIGHT;
    const barColorClass = seriesClassOf(tone);

    return (
        <Card variant="default" padding="md">
            <div className={chartHeader}>
                <div>
                    <h3 className={chartTitle}>{title}</h3>
                    <p className={hint}>{subtitle}</p>
                </div>
                {bars.length > 0 ? (
                    <Button variant="ghost" size="sm" onClick={toggleTable}>
                        {showTable ? '隐藏明细' : '表格'}
                    </Button>
                ) : null}
            </div>

            {bars.length === 0 ? (
                <p className={hint}>暂无时间序列数据</p>
            ) : (
                <>
                    <div className={chartPlot} ref={ref}>
                        <svg width={width} height={PLOT_HEIGHT} role="img" aria-label={ariaLabel} className={chartSvg}>
                            {[0, 0.5, 1].map((fraction) => {
                                const y = plotHeight - fraction * plotHeight;
                                return (
                                    <line
                                        key={fraction}
                                        className={chartGridLine}
                                        x1={0}
                                        x2={width}
                                        y1={y}
                                        y2={y}
                                    />
                                );
                            })}
                            {bars.map((bar, index) => {
                                const height = (bar.value / maxValue) * plotHeight;
                                const x = index * slot + (slot - barWidth) / 2;
                                const y = plotHeight - height;
                                return (
                                    <g key={`${bar.label}-${index}`}>
                                        {height > 0 ? (
                                            <path
                                                className={barColorClass}
                                                d={barPathOf(x, y, barWidth, height)}
                                            />
                                        ) : null}
                                        <rect
                                            className={chartHitRect}
                                            x={index * slot}
                                            y={0}
                                            width={slot}
                                            height={plotHeight}
                                            onClick={() => handleSelect(index)}
                                        />
                                        {labelIndexes.has(index) ? (
                                            <text
                                                className={chartAxisLabel}
                                                x={axisLabelXOf(index, bars.length, slot, width)}
                                                y={PLOT_HEIGHT - 4}
                                                textAnchor={axisLabelAnchorOf(index, bars.length)}
                                            >
                                                {bar.label}
                                            </text>
                                        ) : null}
                                    </g>
                                );
                            })}
                        </svg>

                        {activeBar !== null && activePlacement !== null ? (
                            <div
                                className={joinClassNames(chartTooltip, activePlacement.alignClass)}
                                style={{ left: `${activePlacement.leftPercent}%` }}
                            >
                                <strong>{formatValue(activeBar.value)}</strong> · {activeBar.label}
                            </div>
                        ) : null}
                    </div>

                    {showTable ? (
                        <div className={tableWrap}>
                            <table className={dataTable}>
                                <thead>
                                    <tr>
                                        <th>时间</th>
                                        <th>{valueLabel}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {bars.map((bar, idx) => (
                                        <tr key={`${bar.label}-${idx}`}>
                                            <td>{bar.label}</td>
                                            <td>{formatValue(bar.value)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    ) : null}
                </>
            )}
        </Card>
    );
};

// ---- RankBars & TokenSplitBar ---------------------------------------------

export interface RankBarItem {
    readonly key: string;
    readonly label: string;
    readonly value: number;
    readonly valueText: string;
    readonly detail?: string;
}

export const RankBarCard = ({
    title,
    subtitle,
    items,
    emptyText,
}: {
    readonly title: string;
    readonly subtitle: string;
    readonly items: readonly RankBarItem[];
    readonly emptyText: string;
}) => {
    const maxValue = useMemo(() => Math.max(...items.map((item) => item.value), 1), [items]);

    return (
        <Card variant="default" padding="md">
            <div className={stack}>
                <div>
                    <h3 className={chartTitle}>{title}</h3>
                    <p className={hint}>{subtitle}</p>
                </div>
                {items.length === 0 ? (
                    <p className={hint}>{emptyText}</p>
                ) : (
                    <ul className={rankList}>
                        {items.map((item) => (
                            <li key={item.key} className={rankRow}>
                                <div className={rankRowHead}>
                                    <span className={rankLabel}>{item.label}</span>
                                    <span>{item.valueText}</span>
                                </div>
                                <div className={rankTrack}>
                                    <div
                                        className={rankFill}
                                        style={{ width: `${clampNumber((item.value / maxValue) * 100, 2, 100)}%` }}
                                    />
                                </div>
                                {item.detail !== undefined ? <p className={hint}>{item.detail}</p> : null}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </Card>
    );
};

export interface TokenSplitItem {
    readonly key: string;
    readonly label: string;
    readonly value: number;
    readonly tone: PlatformSeriesTone;
}

export const TokenSplitCard = ({
    title,
    subtitle,
    segments,
    formatValue,
}: {
    readonly title: string;
    readonly subtitle: string;
    readonly segments: readonly TokenSplitItem[];
    readonly formatValue: (value: number) => string;
}) => {
    const total = useMemo(() => segments.reduce((sum, item) => sum + item.value, 0), [segments]);

    return (
        <Card variant="default" padding="md">
            <div className={stack}>
                <div>
                    <h3 className={chartTitle}>{title}</h3>
                    <p className={hint}>{subtitle}</p>
                </div>
                {total <= 0 ? (
                    <p className={hint}>这个时间窗口没有上报 token 用量</p>
                ) : (
                    <>
                        <div className={tokenBarTrack} role="img" aria-label={title}>
                            {segments.map((segment) => {
                                if (segment.value <= 0) return null;
                                const pct = (segment.value / total) * 100;
                                return (
                                    <div
                                        key={segment.key}
                                        className={joinClassNames(tokenSegment, seriesClassOf(segment.tone))}
                                        style={{ width: `${pct}%` }}
                                        title={`${segment.label}: ${formatValue(segment.value)}`}
                                    />
                                );
                            })}
                        </div>
                        <div className={chartLegend}>
                            {segments.map((segment) => (
                                <span key={segment.key} className={legendItem}>
                                    <span className={joinClassNames(legendDot, seriesClassOf(segment.tone))} />
                                    {segment.label}：{formatValue(segment.value)}
                                </span>
                            ))}
                        </div>
                    </>
                )}
            </div>
        </Card>
    );
};
