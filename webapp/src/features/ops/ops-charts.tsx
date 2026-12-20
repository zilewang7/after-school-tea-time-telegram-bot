import { useCallback, useMemo, useState, type CSSProperties } from 'react';
import { match } from 'ts-pattern';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { Button, Card, SectionHeader } from '../../ui';
import {
    axisLabel,
    barDanger,
    barNeutral,
    gridLine,
    hitArea,
    hitAreaActive,
    legend,
    legendDot,
    legendItem,
    plotWrap,
    seriesAnthropic,
    seriesDeepseek,
    seriesGemini,
    seriesOpenai,
    seriesOther,
    seriesXai,
    splitSegment,
    splitTrack,
    svg,
    tokenCached,
    tokenOutput,
    tokenUncached,
    tokenWrite,
    tooltip,
    tooltipCenter,
    tooltipEnd,
    tooltipLine,
    tooltipStart,
    tooltipTitle,
} from './ops-charts.module.css';
import { resolveChartTooltipPlacement, type ChartTooltipPlacement } from './ops-format';
import { hintText, numericCell, stack, table, tableScroll } from './ops-shared.module.css';

const VIEWBOX_WIDTH = 400;
const VIEWBOX_HEIGHT = 132;
const AXIS_HEIGHT = 20;
const PLOT_HEIGHT = VIEWBOX_HEIGHT - AXIS_HEIGHT;
const MAX_BAR_WIDTH = 22;
const BAR_GAP = 2;
const SEGMENT_GAP = 1.5;
const MAX_X_LABELS = 7;

export type PlatformSeriesTone = 'gemini' | 'openai' | 'anthropic' | 'xai' | 'deepseek' | 'other';

const platformToneClassOf = (tone: PlatformSeriesTone): string =>
    match(tone)
        .with('gemini', () => seriesGemini)
        .with('openai', () => seriesOpenai)
        .with('anthropic', () => seriesAnthropic)
        .with('xai', () => seriesXai)
        .with('deepseek', () => seriesDeepseek)
        .with('other', () => seriesOther)
        .exhaustive();

const labelIndexesOf = (count: number): ReadonlySet<number> => {
    if (count <= MAX_X_LABELS) return new Set(Array.from({ length: count }, (_, idx) => idx));
    const step = Math.ceil(count / MAX_X_LABELS);
    const indexes = new Set<number>();
    for (let idx = 0; idx < count; idx += step) indexes.add(idx);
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

const tooltipStyleOf = (placement: ChartTooltipPlacement): {
    readonly className: string;
    readonly style: CSSProperties | undefined;
} =>
    match(placement.align)
        .with('start', () => ({
            className: joinClassNames(tooltip, tooltipStart),
            style: undefined,
        }))
        .with('end', () => ({
            className: joinClassNames(tooltip, tooltipEnd),
            style: undefined,
        }))
        .with('center', () => ({
            className: joinClassNames(tooltip, tooltipCenter),
            style: { left: `${placement.leftPercent}%` },
        }))
        .exhaustive();

export interface OpsBarDatum {
    readonly label: string;
    readonly value: number;
}

export interface OpsBarChartProps {
    readonly title: string;
    readonly subtitle?: string;
    readonly bars: readonly OpsBarDatum[];
    readonly formatValue: (value: number) => string;
    readonly valueLabel: string;
    readonly ariaLabel: string;
    readonly tone?: 'accent' | 'danger';
}

/** Single-series vertical bar chart with edge-clamped tooltip and accessible table toggle. */
export const OpsBarChart = ({
    title,
    subtitle,
    bars,
    formatValue,
    valueLabel,
    ariaLabel,
    tone = 'accent',
}: OpsBarChartProps) => {
    const haptics = useHostHaptics();
    const [selected, setSelected] = useState<number | null>(null);
    const [showTable, setShowTable] = useState(false);

    const labelIndexes = useMemo(() => labelIndexesOf(bars.length), [bars.length]);
    const maxValue = useMemo(() => Math.max(...bars.map((bar) => bar.value), 0.0001), [bars]);

    const handleSelect = useCallback(
        (index: number) => {
            haptics.selection();
            setSelected((prev) => (prev === index ? null : index));
        },
        [haptics]
    );

    const handleToggleTable = useCallback(() => {
        haptics.selection();
        setShowTable((prev) => !prev);
    }, [haptics]);

    const barClass = tone === 'danger' ? barDanger : barNeutral;
    const selectedBar = selected !== null ? (bars[selected] ?? null) : null;
    const selectedTooltip = useMemo(() => {
        if (selected === null || selectedBar === null) return null;
        return tooltipStyleOf(resolveChartTooltipPlacement(selected, bars.length));
    }, [bars.length, selected, selectedBar]);

    const slot = bars.length > 0 ? VIEWBOX_WIDTH / bars.length : VIEWBOX_WIDTH;
    const barWidth = Math.min(MAX_BAR_WIDTH, Math.max(2, slot - BAR_GAP));

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title={title}
                    subtitle={subtitle}
                    action={
                        bars.length > 0 ? (
                            <Button variant="ghost" size="sm" onClick={handleToggleTable}>
                                {showTable ? '查看图表' : '查看表格'}
                            </Button>
                        ) : undefined
                    }
                />

                {bars.length === 0 ? (
                    <p className={hintText}>所选时间范围内暂无数据</p>
                ) : showTable ? (
                    <div className={tableScroll}>
                        <table className={table}>
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th className={numericCell}>{valueLabel}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {bars.map((bar) => (
                                    <tr key={bar.label}>
                                        <td>{bar.label}</td>
                                        <td className={numericCell}>{formatValue(bar.value)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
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
                            {bars.map((bar, index) => {
                                const height = Math.max(0, (bar.value / maxValue) * (PLOT_HEIGHT - 8));
                                const x = index * slot + (slot - barWidth) / 2;
                                const y = PLOT_HEIGHT - height;
                                const isActive = selected === index;
                                return (
                                    <g key={bar.label}>
                                        <rect
                                            className={isActive ? hitAreaActive : hitArea}
                                            x={index * slot}
                                            y={0}
                                            width={slot}
                                            height={PLOT_HEIGHT}
                                            onClick={() => handleSelect(index)}
                                        />
                                        {height > 0 ? (
                                            <rect
                                                className={barClass}
                                                x={x}
                                                y={y}
                                                width={barWidth}
                                                height={Math.max(1.5, height)}
                                                rx={Math.min(3, barWidth / 2)}
                                                pointerEvents="none"
                                            />
                                        ) : null}
                                        {labelIndexes.has(index) ? (
                                            <text
                                                className={axisLabel}
                                                x={axisXOf(index, bars.length, slot)}
                                                y={VIEWBOX_HEIGHT - 4}
                                                textAnchor={axisAnchorOf(index, bars.length)}
                                            >
                                                {bar.label}
                                            </text>
                                        ) : null}
                                    </g>
                                );
                            })}
                        </svg>

                        {selectedBar !== null && selectedTooltip !== null ? (
                            <div
                                role="status"
                                className={selectedTooltip.className}
                                style={selectedTooltip.style}
                                data-tooltip-align={resolveChartTooltipPlacement(selected ?? 0, bars.length).align}
                            >
                                <p className={tooltipTitle}>{selectedBar.label}</p>
                                <p className={tooltipLine}>
                                    {valueLabel}：<strong>{formatValue(selectedBar.value)}</strong>
                                </p>
                            </div>
                        ) : null}
                    </div>
                )}
            </div>
        </Card>
    );
};

export interface OpsStackedSeries {
    readonly key: string;
    readonly label: string;
    readonly values: readonly number[];
    readonly tone: PlatformSeriesTone;
}

export interface OpsStackedBarChartProps {
    readonly title: string;
    readonly subtitle?: string;
    readonly buckets: readonly string[];
    readonly series: readonly OpsStackedSeries[];
    readonly formatValue: (value: number) => string;
    readonly ariaLabel: string;
}

/** Stacked multi-platform bar chart with edge-clamped tooltip and accessible table view. */
export const OpsStackedBarChart = ({
    title,
    subtitle,
    buckets,
    series,
    formatValue,
    ariaLabel,
}: OpsStackedBarChartProps) => {
    const haptics = useHostHaptics();
    const [selected, setSelected] = useState<number | null>(null);
    const [showTable, setShowTable] = useState(false);

    const labelIndexes = useMemo(() => labelIndexesOf(buckets.length), [buckets.length]);
    const totals = useMemo(
        () =>
            buckets.map((_, bucketIndex) =>
                series.reduce((sum, line) => sum + (line.values[bucketIndex] ?? 0), 0)
            ),
        [buckets, series]
    );
    const maxTotal = useMemo(() => {
        const peak = Math.max(...totals, 0);
        return peak > 0 ? peak : 1;
    }, [totals]);

    const handleSelect = useCallback(
        (index: number) => {
            haptics.selection();
            setSelected((prev) => (prev === index ? null : index));
        },
        [haptics]
    );

    const handleToggleTable = useCallback(() => {
        haptics.selection();
        setShowTable((prev) => !prev);
    }, [haptics]);

    const selectedBucket = selected !== null ? (buckets[selected] ?? null) : null;
    const selectedTooltip = useMemo(() => {
        if (selected === null || selectedBucket === null) return null;
        return tooltipStyleOf(resolveChartTooltipPlacement(selected, buckets.length));
    }, [buckets.length, selected, selectedBucket]);

    const slot = buckets.length > 0 ? VIEWBOX_WIDTH / buckets.length : VIEWBOX_WIDTH;
    const barWidth = Math.min(MAX_BAR_WIDTH, Math.max(2, slot - BAR_GAP));

    return (
        <Card>
            <div className={stack}>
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
                    <p className={hintText}>所选时间范围内暂无数据</p>
                ) : showTable ? (
                    <div className={tableScroll}>
                        <table className={table}>
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    {series.map((line) => (
                                        <th key={line.key} className={numericCell}>
                                            {line.label}
                                        </th>
                                    ))}
                                    <th className={numericCell}>合计</th>
                                </tr>
                            </thead>
                            <tbody>
                                {buckets.map((bucket, bucketIndex) => (
                                    <tr key={bucket}>
                                        <td>{bucket}</td>
                                        {series.map((line) => (
                                            <td key={line.key} className={numericCell}>
                                                {formatValue(line.values[bucketIndex] ?? 0)}
                                            </td>
                                        ))}
                                        <td className={numericCell}>{formatValue(totals[bucketIndex] ?? 0)}</td>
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
                                            toneClass: platformToneClassOf(line.tone),
                                            y: segmentY,
                                            height: rawHeight,
                                        };
                                    });
                                    return (
                                        <g key={bucket}>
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
                                <div
                                    role="status"
                                    className={selectedTooltip.className}
                                    style={selectedTooltip.style}
                                    data-tooltip-align={resolveChartTooltipPlacement(selected ?? 0, buckets.length).align}
                                >
                                    <p className={tooltipTitle}>
                                        {selectedBucket} · 共 {formatValue(totals[selected ?? 0] ?? 0)}
                                    </p>
                                    {series.map((line) => (
                                        <p key={line.key} className={tooltipLine}>
                                            <span
                                                className={joinClassNames(legendDot, platformToneClassOf(line.tone))}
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
                                            className={joinClassNames(legendDot, platformToneClassOf(line.tone))}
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

export interface OpsTokenSegment {
    readonly key: 'uncached' | 'cached' | 'write' | 'output';
    readonly label: string;
    readonly value: number;
}

const tokenToneClassOf = (key: OpsTokenSegment['key']): string =>
    match(key)
        .with('uncached', () => tokenUncached)
        .with('cached', () => tokenCached)
        .with('write', () => tokenWrite)
        .with('output', () => tokenOutput)
        .exhaustive();

export interface OpsTokenSplitBarProps {
    readonly title: string;
    readonly subtitle?: string;
    readonly segments: readonly OpsTokenSegment[];
    readonly formatValue: (value: number) => string;
}

/** Proportional horizontal token breakdown bar (uncached / cached / cache-write / output). */
export const OpsTokenSplitBar = ({ title, subtitle, segments, formatValue }: OpsTokenSplitBarProps) => {
    const total = useMemo(() => segments.reduce((sum, item) => sum + Math.max(0, item.value), 0), [segments]);

    return (
        <Card>
            <div className={stack}>
                <SectionHeader title={title} subtitle={subtitle} />
                {total <= 0 ? (
                    <p className={hintText}>当前时间范围内没有 token 上报记录</p>
                ) : (
                    <>
                        <div className={splitTrack} role="img" aria-label={title}>
                            {segments.map((segment) => {
                                if (segment.value <= 0) return null;
                                const pct = (segment.value / total) * 100;
                                return (
                                    <span
                                        key={segment.key}
                                        className={joinClassNames(splitSegment, tokenToneClassOf(segment.key))}
                                        style={{ width: `${pct}%` }}
                                    />
                                );
                            })}
                        </div>
                        <ul className={legend}>
                            {segments.map((segment) => (
                                <li key={segment.key} className={legendItem}>
                                    <span
                                        className={joinClassNames(legendDot, tokenToneClassOf(segment.key))}
                                        aria-hidden="true"
                                    />
                                    <span>
                                        {segment.label}：{formatValue(segment.value)}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </>
                )}
            </div>
        </Card>
    );
};
