import { Fragment, useMemo } from 'react';
import type { ReplyMetric } from '../../contracts';
import { joinClassNames } from '../../shared';
import { Badge } from '../../ui';
import {
    capabilityEventViewOf,
    errorKindLabel,
    formatMs,
    formatPercentRatio,
    formatTokens,
    formatUsd,
    outcomeLabel,
    pricingLabel,
    pricingNoteOf,
    thinkingEffortTextOf,
} from './conversation-format';
import { errorText, hintText } from './conversations.module.css';
import {
    diagnosticsList,
    diagnosticsSection,
    factsGrid,
    factsMono,
    factsTerm,
    factsValue,
    metricsKpiGrid,
    metricsKpiItem,
    metricsKpiLabel,
    metricsKpiSub,
    metricsKpiValue,
    resumableNotice,
} from './reply-detail.module.css';

export interface ReplyMetricsPanelProps {
    readonly metrics: ReplyMetric;
}

interface MetricFactRow {
    readonly label: string;
    readonly value: string;
    readonly mono?: boolean;
}

interface KpiCell {
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly sub: string;
}

const tokenValueOf = (promptTokens: number | null, cachedTokens: number | null): string => {
    if (promptTokens === null) return '—';
    return cachedTokens === null
        ? formatTokens(promptTokens)
        : `${formatTokens(promptTokens)}（缓存 ${formatTokens(cachedTokens)}）`;
};

const cacheHitRateOf = (metrics: ReplyMetric): number | null => {
    if (metrics.promptTokens === null || metrics.promptTokens <= 0 || metrics.cachedTokens === null) {
        return null;
    }
    return metrics.cachedTokens / metrics.promptTokens;
};

const priorityTextOf = (metrics: ReplyMetric): string | null => {
    const priorityRounds = metrics.priorityRounds ?? 0;
    if (metrics.tierRequested === 'priority') return `命中 ${priorityRounds} / ${metrics.rounds ?? 0} 轮`;
    return priorityRounds > 0 ? `未请求，却有 ${priorityRounds} 轮按优先档服务` : null;
};

const attachmentSummaryOf = (metrics: ReplyMetric): { readonly primary: string; readonly sub: string } => {
    const parts: string[] = [];
    if (metrics.hasSticker) parts.push('贴纸');
    if (metrics.hasFile) parts.push('文件');
    if (metrics.imageCount > 0) parts.push(`图片 ${metrics.imageCount}`);
    return {
        primary: parts.length > 0 ? parts.join(' · ') : '—',
        sub: metrics.imageGenerations > 0 ? `生图 ${metrics.imageGenerations}` : '无生图',
    };
};

/**
 * Displays one reply version's Direction-A 3-column monospace KPI matrix, resumable checkpoint
 * vs retry distinction, capability event pills, and full runtime diagnostics facts.
 */
export const ReplyMetricsPanel = ({ metrics }: ReplyMetricsPanelProps) => {
    const capabilityViews = useMemo(
        () => metrics.capabilityEvents.map((event) => capabilityEventViewOf(event)),
        [metrics.capabilityEvents]
    );

    const kpiCells = useMemo<readonly KpiCell[]>(() => {
        const attachment = attachmentSummaryOf(metrics);
        return [
            {
                key: 'duration',
                label: '总耗时',
                value: formatMs(metrics.durationMs),
                sub: `首字 ${formatMs(metrics.firstChunkMs)}`,
            },
            {
                key: 'rounds',
                label: '轮次',
                value: metrics.rounds === null ? '—' : String(metrics.rounds),
                sub: `重试 ${metrics.roundRetries ?? 0}`,
            },
            {
                key: 'cost',
                label: '费用',
                value: formatUsd(metrics.costUsd),
                sub: pricingLabel(metrics.pricing),
            },
            {
                key: 'input',
                label: '输入',
                value: formatTokens(metrics.promptTokens),
                sub: `缓存 ${formatTokens(metrics.cachedTokens)}`,
            },
            {
                key: 'output',
                label: '输出',
                value: formatTokens(metrics.outputTokens),
                sub: `思考 ${formatTokens(metrics.thoughtsTokens)}`,
            },
            {
                key: 'context',
                label: '上下文',
                value: metrics.contextMessages === null ? '—' : `${metrics.contextMessages} 条`,
                sub: `图片 ${metrics.contextImages ?? 0}`,
            },
            {
                key: 'tools',
                label: '工具',
                value: String(metrics.toolCalls),
                sub: `失败 ${metrics.toolFailures}`,
            },
            {
                key: 'trigger',
                label: '触发',
                value: metrics.commandType,
                sub: metrics.isRetry ? '重试触发' : outcomeLabel(metrics.outcome),
            },
            {
                key: 'attachments',
                label: '附件',
                value: attachment.primary,
                sub: attachment.sub,
            },
        ];
    }, [metrics]);

    const rows = useMemo<MetricFactRow[]>(() => {
        const list: MetricFactRow[] = [{ label: '结果', value: outcomeLabel(metrics.outcome) }];
        if (metrics.outcome === 'error') {
            list.push({ label: '错误类型', value: errorKindLabel(metrics.errorKind) });
        }

        // Runtime continuity & retry diagnostics
        if (metrics.resumedRounds !== null) {
            list.push({ label: '断点续跑', value: `从断点续跑 ${metrics.resumedRounds} 轮` });
        }
        if (metrics.checkpointRounds !== null) {
            list.push({
                label: '中断存档',
                value: `已保存 ${metrics.checkpointRounds} 轮断点（可在群内继续）`,
            });
        }
        if (metrics.roundRetries !== null && metrics.roundRetries > 0) {
            list.push({ label: '自动重试', value: `${metrics.roundRetries} 次轮次重试` });
        }

        list.push(
            { label: '思考链路', value: thinkingEffortTextOf(metrics) },
            { label: '首字', value: formatMs(metrics.firstChunkMs), mono: true },
            { label: '总耗时', value: formatMs(metrics.durationMs), mono: true },
            { label: '工具轮次', value: metrics.rounds === null ? '—' : String(metrics.rounds), mono: true },
            {
                label: '工具调用',
                value: `${metrics.toolCalls} 次${metrics.toolFailures > 0 ? `（${metrics.toolFailures} 次失败）` : ''}`,
            },
            { label: '输入', value: tokenValueOf(metrics.promptTokens, metrics.cachedTokens), mono: true },
            { label: '缓存命中', value: formatPercentRatio(cacheHitRateOf(metrics)), mono: true },
            {
                label: '输出',
                value:
                    metrics.outputTokens === null
                        ? '—'
                        : `${formatTokens(metrics.outputTokens)}（思考 ${formatTokens(metrics.thoughtsTokens)}）`,
                mono: true,
            },
            {
                label: '上下文',
                value: `${metrics.contextMessages ?? '—'} 条消息 · ${metrics.contextImages ?? '—'} 张图`,
            },
            {
                label: '成本',
                value:
                    `${formatUsd(metrics.costUsd)}（${pricingNoteOf(metrics.pricing, metrics.priorityAtStandardPrice)}）` +
                    (metrics.imageGenerations > 0 ? `，含生图 ${formatUsd(metrics.imageCostUsd)}` : ''),
            },
            { label: '目录版本', value: metrics.catalogVersion ?? '—', mono: true }
        );

        const priorityText = priorityTextOf(metrics);
        if (priorityText !== null) {
            list.push({ label: 'Priority', value: priorityText });
        }
        return list;
    }, [metrics]);

    return (
        <>
            <div className={metricsKpiGrid} aria-label="回复核心指标">
                {kpiCells.map((cell) => (
                    <div key={cell.key} className={metricsKpiItem}>
                        <span className={metricsKpiLabel}>{cell.label}</span>
                        <span className={metricsKpiValue}>{cell.value}</span>
                        <span className={metricsKpiSub}>{cell.sub}</span>
                    </div>
                ))}
            </div>

            {metrics.checkpointRounds !== null && metrics.checkpointRounds > 0 ? (
                <div className={resumableNotice} role="status">
                    <span>
                        已保存 {metrics.checkpointRounds} 轮断点：在 Telegram 这条消息下方点「继续」即可从断点续跑；面板仅展示状态，不提供续写按钮。
                    </span>
                </div>
            ) : null}

            {capabilityViews.length > 0 ? (
                <div className={diagnosticsSection}>
                    <p className={hintText}>能力降级与运行时事件（{capabilityViews.length} 项）</p>
                    <div className={diagnosticsList}>
                        {capabilityViews.map((item, index) => (
                            <Badge key={`${index}-${item.label}`} tone={item.tone}>
                                {item.label}
                            </Badge>
                        ))}
                    </div>
                </div>
            ) : null}

            <dl className={factsGrid}>
                {rows.map((row) => (
                    <Fragment key={row.label}>
                        <dt className={factsTerm}>{row.label}</dt>
                        <dd className={joinClassNames(factsValue, row.mono === true && factsMono)}>
                            {row.value}
                        </dd>
                    </Fragment>
                ))}
            </dl>

            {metrics.errorSummary !== null ? (
                <p className={errorText}>⚠ {metrics.errorSummary}</p>
            ) : null}
        </>
    );
};
