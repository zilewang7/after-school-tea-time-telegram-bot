import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePanelApi } from '../../query';
import { formatDateTime } from '../../shared';
import { ConversationStatsCharts } from './conversation-stats-charts';
import { Badge, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import {
    conversationQueryKeys,
    describeReadFailureMessage,
    fetchConversationStats,
} from './conversation-api';
import {
    errorKindLabel,
    formatCharsPerSecond,
    formatCount,
    formatMs,
    formatPercentRatio,
    formatPriceTableVersion,
    formatTokens,
    formatUsd,
    platformLabel,
    pricingNoteOf,
} from './conversation-format';
import {
    dataTable,
    detailInlineLink,
    headerBadges,
    hintText,
    kpiCard,
    kpiGrid,
    kpiLabel,
    kpiSub,
    kpiValue,
    loadingRow,
    pageStack,
    tableWrap,
    tokenBarSegCached,
    tokenBarSegOutput,
    tokenBarSegUncached,
    tokenBarSegWrite,
    tokenBarTrack,
} from './conversations.module.css';

export interface ConversationStatsPanelProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly onOpenReplyDetail?: (firstMessageId: number) => void;
}

/** Conversation-scoped statistics view (`/api/chats/:chatId/conversations/:rootId/stats`). */
export const ConversationStatsPanel = ({
    chatId,
    rootId,
    onOpenReplyDetail,
}: ConversationStatsPanelProps) => {
    const api = usePanelApi();

    const statsQuery = useQuery({
        queryKey: conversationQueryKeys.stats(chatId, rootId),
        queryFn: ({ signal }) => fetchConversationStats(api, chatId, rootId, signal),
    });

    const handleRetry = useCallback(() => {
        void statsQuery.refetch();
    }, [statsQuery]);

    const data = statsQuery.data ?? null;

    const tokenRatios = useMemo(() => {
        if (data === null) return null;
        const { promptTokens, cachedTokens, cacheWriteTokens, outputTokens } = data.kpis;
        const uncached = Math.max(0, promptTokens - cachedTokens - cacheWriteTokens);
        const total = uncached + cachedTokens + cacheWriteTokens + outputTokens;
        if (total <= 0) return null;
        return {
            uncached,
            cached: cachedTokens,
            write: cacheWriteTokens,
            output: outputTokens,
            uncachedPct: (uncached / total) * 100,
            cachedPct: (cachedTokens / total) * 100,
            writePct: (cacheWriteTokens / total) * 100,
            outputPct: (outputTokens / total) * 100,
        };
    }, [data]);

    if (statsQuery.isPending) {
        return (
            <div className={loadingRow}>
                <Spinner size="sm" label="加载会话统计" />
                <span>正在加载会话统计…</span>
            </div>
        );
    }

    if (statsQuery.isError || data === null) {
        return (
            <ErrorState
                title="无法加载会话统计"
                message={describeReadFailureMessage(statsQuery.error)}
                onRetry={handleRetry}
                retrying={statsQuery.isFetching}
            />
        );
    }

    if (data.kpis.replies === 0) {
        return <EmptyState title="当前会话还没有回复统计数据" />;
    }

    return (
        <div className={pageStack}>
            <Card>
                <div className={pageStack}>
                    <SectionHeader title="概览指标" subtitle="本会话全生命周期统计" />
                    <div className={kpiGrid}>
                        <div className={kpiCard}>
                            <span className={kpiLabel}>回复次数</span>
                            <span className={kpiValue}>{formatCount(data.kpis.replies)}</span>
                            <span className={kpiSub}>
                                重试 {formatCount(data.kpis.retries)} · 触发用户 {formatCount(data.kpis.triggerUsers)}
                            </span>
                        </div>
                        <div className={kpiCard}>
                            <span className={kpiLabel}>错误率</span>
                            <span className={kpiValue}>{formatPercentRatio(data.kpis.errorRate)}</span>
                            <span className={kpiSub}>{formatCount(data.kpis.errorReplies)} 条错误</span>
                        </div>
                        <div className={kpiCard}>
                            <span className={kpiLabel}>首字 / 总耗时 P50</span>
                            <span className={kpiValue}>{formatMs(data.kpis.firstChunkP50Ms)}</span>
                            <span className={kpiSub}>总耗时 {formatMs(data.kpis.durationP50Ms)}</span>
                        </div>
                        <div className={kpiCard}>
                            <span className={kpiLabel}>估算成本</span>
                            <span className={kpiValue}>{formatUsd(data.cost.costUsd)}</span>
                            <span className={kpiSub}>
                                已定价 {formatPercentRatio(data.cost.pricedReplyRatio)}
                                {data.cost.imageGenerations > 0
                                    ? ` · 生图 ${formatUsd(data.cost.imageCostUsd)}`
                                    : ''}
                            </span>
                        </div>
                        <div className={kpiCard}>
                            <span className={kpiLabel}>缓存命中率</span>
                            <span className={kpiValue}>{formatPercentRatio(data.kpis.cacheHitRate)}</span>
                            <span className={kpiSub}>
                                均输入 {formatTokens(data.kpis.avgPromptTokens)} / 均输出{' '}
                                {formatTokens(data.kpis.avgOutputTokens)}
                            </span>
                        </div>
                        <div className={kpiCard}>
                            <span className={kpiLabel}>工具调用</span>
                            <span className={kpiValue}>{formatCount(data.kpis.toolCalls)}</span>
                            <span className={kpiSub}>
                                失败 {formatCount(data.kpis.toolFailures)}（
                                {formatPercentRatio(data.kpis.toolFailureRate)}）
                            </span>
                        </div>
                    </div>

                    <div className={headerBadges}>
                        <Badge tone="success">正常 {formatCount(data.outcomes.ok)}</Badge>
                        {data.outcomes.error > 0 ? (
                            <Badge tone="danger">错误 {formatCount(data.outcomes.error)}</Badge>
                        ) : null}
                        {data.outcomes.stopped > 0 ? (
                            <Badge tone="warning">已停止 {formatCount(data.outcomes.stopped)}</Badge>
                        ) : null}
                        {data.outcomes.empty > 0 ? (
                            <Badge tone="neutral">空回复 {formatCount(data.outcomes.empty)}</Badge>
                        ) : null}
                    </div>
                </div>
            </Card>

            <ConversationStatsCharts data={data} />

            {tokenRatios !== null ? (
                <Card>
                    <div className={pageStack}>
                        <SectionHeader title="Token 构成" subtitle="仅统计上报了用量的回复" />
                        <div className={tokenBarTrack} aria-label="Token 构成条">
                            {tokenRatios.uncachedPct > 0 ? (
                                <span
                                    className={tokenBarSegUncached}
                                    style={{ width: `${tokenRatios.uncachedPct}%` }}
                                />
                            ) : null}
                            {tokenRatios.cachedPct > 0 ? (
                                <span
                                    className={tokenBarSegCached}
                                    style={{ width: `${tokenRatios.cachedPct}%` }}
                                />
                            ) : null}
                            {tokenRatios.writePct > 0 ? (
                                <span
                                    className={tokenBarSegWrite}
                                    style={{ width: `${tokenRatios.writePct}%` }}
                                />
                            ) : null}
                            {tokenRatios.outputPct > 0 ? (
                                <span
                                    className={tokenBarSegOutput}
                                    style={{ width: `${tokenRatios.outputPct}%` }}
                                />
                            ) : null}
                        </div>
                        <div className={headerBadges}>
                            <Badge tone="accent">未缓存输入 {formatTokens(tokenRatios.uncached)}</Badge>
                            <Badge tone="success">缓存输入 {formatTokens(tokenRatios.cached)}</Badge>
                            {tokenRatios.write > 0 ? (
                                <Badge tone="warning">缓存写入 {formatTokens(tokenRatios.write)}</Badge>
                            ) : null}
                            <Badge tone="neutral">输出含思考 {formatTokens(tokenRatios.output)}</Badge>
                        </div>
                    </div>
                </Card>
            ) : null}

            {data.models.length > 0 ? (
                <Card>
                    <div className={pageStack}>
                        <SectionHeader title="按模型统计" />
                        <div className={tableWrap}>
                            <table className={dataTable}>
                                <thead>
                                    <tr>
                                        <th>模型</th>
                                        <th>平台</th>
                                        <th>回复</th>
                                        <th>首字 P50</th>
                                        <th>速率</th>
                                        <th>缓存</th>
                                        <th>成本</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.models.map((row) => (
                                        <tr key={`${row.platform}:${row.model}`}>
                                            <td>{row.model}</td>
                                            <td>{platformLabel(row.platform)}</td>
                                            <td>
                                                {formatCount(row.replies)}
                                                {row.errorReplies > 0 ? ` (${row.errorReplies} 错)` : ''}
                                            </td>
                                            <td>{formatMs(row.firstChunkP50Ms)}</td>
                                            <td>{formatCharsPerSecond(row.outputCharsPerSecond)}</td>
                                            <td>{formatPercentRatio(row.cacheHitRate)}</td>
                                            <td>
                                                {formatUsd(row.costUsd)} ·{' '}
                                                {pricingNoteOf(row.pricing, row.priorityAtStandardPrice)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </Card>
            ) : null}

            {data.tools.length > 0 ? (
                <Card>
                    <div className={pageStack}>
                        <SectionHeader title="工具调用明细" />
                        <div className={tableWrap}>
                            <table className={dataTable}>
                                <thead>
                                    <tr>
                                        <th>工具</th>
                                        <th>调用次数</th>
                                        <th>失败</th>
                                        <th>失败率</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.tools.map((tool) => (
                                        <tr key={tool.name}>
                                            <td>{tool.name}</td>
                                            <td>{formatCount(tool.calls)}</td>
                                            <td>{formatCount(tool.failures)}</td>
                                            <td>{formatPercentRatio(tool.failureRate)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </Card>
            ) : null}

            {data.recentErrors.length > 0 ? (
                <Card>
                    <div className={pageStack}>
                        <SectionHeader title="近期错误" />
                        {data.errorKinds.length > 0 ? (
                            <div className={headerBadges}>
                                {data.errorKinds.map((entry) => (
                                    <Badge key={entry.kind} tone="danger">
                                        {errorKindLabel(entry.kind)} ×{formatCount(entry.count)}
                                    </Badge>
                                ))}
                            </div>
                        ) : null}
                        <div className={tableWrap}>
                            <table className={dataTable}>
                                <thead>
                                    <tr>
                                        <th>时间</th>
                                        <th>模型</th>
                                        <th>类型</th>
                                        <th>摘要</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.recentErrors.map((err) => (
                                        <tr key={`${err.firstMessageId}:${err.versionId}`}>
                                            <td>{formatDateTime(err.at)}</td>
                                            <td>{err.model}</td>
                                            <td>{errorKindLabel(err.errorKind)}</td>
                                            <td>
                                                {onOpenReplyDetail !== undefined ? (
                                                    <button
                                                        type="button"
                                                        className={detailInlineLink}
                                                        onClick={() => onOpenReplyDetail(err.firstMessageId)}
                                                    >
                                                        {err.errorSummary ?? `回复 #${err.firstMessageId}`}
                                                    </button>
                                                ) : (
                                                    <span>{err.errorSummary ?? `回复 #${err.firstMessageId}`}</span>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </Card>
            ) : null}

            <p className={hintText}>
                价格表版本：{formatPriceTableVersion(data.pricing.version)}
                {data.pricing.checkedOn !== null ? ` · 核对日期 ${data.pricing.checkedOn}` : ''}
                {data.pricing.unpricedModels.length > 0
                    ? ` · 未定价模型：${data.pricing.unpricedModels.join(', ')}`
                    : ''}
            </p>
        </div>
    );
};
