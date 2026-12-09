import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import type {
    ChatStatsRow,
    CommandTypeStatsRow,
    ErrorKindCount,
    ImageCostGroupView,
    ModelStatsRow,
    PricingMeta,
    RecentErrorRow,
    StatsResponse,
    ToolStatsRow,
} from '../../contracts';
import { useHostHaptics } from '../../host';
import { formatDateTime, formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Card, EmptyState, SectionHeader } from '../../ui';
import {
    readChatRowCostUsd,
    readChatRowFirstChunkP50Ms,
    readChatRowImageCostUsd,
    readChatRowPricedRatio,
} from './ops-api';
import {
    formatErrorKindLabel,
    formatOpsChatLabel,
    formatOpsChatType,
    formatOpsCommandTypeLabel,
    formatOpsCount,
    formatOpsMs,
    formatOpsPercent,
    formatOpsTokens,
    formatOpsUsd,
    formatPlatformLabel,
} from './ops-format';
import {
    badgeRow,
    chevron,
    chip,
    chipActive,
    chipBar,
    cmdBarSeg,
    cmdBarTrack,
    cmdLegend,
    cmdLegendItem,
    cmdLegendSwatch,
    cmdToneAcc,
    cmdToneJb,
    cmdToneLive,
    cmdToneMuted,
    cmdToneOk,
    errRateHigh,
    hintText,
    itemLink,
    itemTitle,
    list,
    listItem,
    monoText,
    mutedText,
    numericCell,
    rankFill,
    rankMeta,
    rankRowLink,
    rankTrack,
    rowBetween,
    rowWrap,
    stack,
    table,
    tableScroll,
} from './ops-shared.module.css';

const commandToneClassOf = (commandType: string): string => {
    if (commandType === 'chat') return cmdToneAcc;
    if (commandType === 'scheduled') return cmdToneOk;
    if (commandType.startsWith('pic')) return cmdToneLive;
    if (commandType === 'vid') return cmdToneJb;
    return cmdToneMuted;
};

export type ChatRankSortKey = 'cost' | 'replies' | 'errors';

interface RankedChatEntry {
    readonly row: ChatStatsRow;
    readonly costUsd: number | null;
    readonly imageCostUsd: number | null;
    readonly firstChunkP50Ms: number | null;
    readonly pricedRatio: number | null;
    readonly totalCostUsd: number | null;
}

const totalCostOf = (costUsd: number | null, imageCostUsd: number | null): number | null => {
    if (costUsd === null && imageCostUsd === null) return null;
    return (costUsd ?? 0) + (imageCostUsd ?? 0);
};

export interface OpsChatRankingCardProps {
    readonly chats: readonly ChatStatsRow[];
}

/**
 * Per-chat costUsd & activity ranking card:
 * - Reads `costUsd` safely (no `as` casts) before and after Batch 1A merges
 * - Sortable by costUsd / replies / errors
 * - Clicking any row drills down directly into `/c/:chatId/stats`
 */
export const OpsChatRankingCard = ({ chats }: OpsChatRankingCardProps) => {
    const haptics = useHostHaptics();
    const enriched = useMemo<readonly RankedChatEntry[]>(
        () =>
            chats.map((row) => {
                const costUsd = readChatRowCostUsd(row);
                const imageCostUsd = readChatRowImageCostUsd(row);
                return {
                    row,
                    costUsd,
                    imageCostUsd,
                    firstChunkP50Ms: readChatRowFirstChunkP50Ms(row),
                    pricedRatio: readChatRowPricedRatio(row),
                    totalCostUsd: totalCostOf(costUsd, imageCostUsd),
                };
            }),
        [chats]
    );

    const hasAnyCost = useMemo(() => enriched.some((item) => item.totalCostUsd !== null), [enriched]);
    const [sortBy, setSortBy] = useState<ChatRankSortKey | null>(null);
    const activeSort: ChatRankSortKey = sortBy ?? (hasAnyCost ? 'cost' : 'replies');

    const sorted = useMemo(() => {
        const listCopy = [...enriched];
        listCopy.sort((left, right) =>
            match(activeSort)
                .with('cost', () => {
                    const costDiff = (right.totalCostUsd ?? -1) - (left.totalCostUsd ?? -1);
                    if (costDiff !== 0) return costDiff;
                    return right.row.replies - left.row.replies;
                })
                .with('replies', () => {
                    const replyDiff = right.row.replies - left.row.replies;
                    if (replyDiff !== 0) return replyDiff;
                    return (right.totalCostUsd ?? -1) - (left.totalCostUsd ?? -1);
                })
                .with('errors', () => {
                    const errDiff = right.row.errorReplies - left.row.errorReplies;
                    if (errDiff !== 0) return errDiff;
                    return right.row.replies - left.row.replies;
                })
                .exhaustive()
        );
        return listCopy;
    }, [activeSort, enriched]);

    const maxMetric = useMemo(() => {
        if (sorted.length === 0) return 1;
        return Math.max(
            ...sorted.map((item) =>
                match(activeSort)
                    .with('cost', () => item.totalCostUsd ?? 0)
                    .with('replies', () => item.row.replies)
                    .with('errors', () => item.row.errorReplies)
                    .exhaustive()
            ),
            0.0001
        );
    }, [activeSort, sorted]);

    const handleChangeSort = useCallback(
        (next: ChatRankSortKey) => {
            haptics.selection();
            setSortBy(next);
        },
        [haptics]
    );

    const handleDrillDown = useCallback(() => {
        haptics.selection();
    }, [haptics]);

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title={`按聊天费用与用量排行（${formatOpsCount(chats.length)}）`}
                    subtitle="点击任意聊天行直接下钻至该聊天统计页"
                    action={
                        <div className={chipBar} role="group" aria-label="排序方式">
                            <button
                                type="button"
                                className={joinClassNames(chip, activeSort === 'cost' && chipActive)}
                                onClick={() => handleChangeSort('cost')}
                            >
                                按费用 ($)
                            </button>
                            <button
                                type="button"
                                className={joinClassNames(chip, activeSort === 'replies' && chipActive)}
                                onClick={() => handleChangeSort('replies')}
                            >
                                按回复数
                            </button>
                            <button
                                type="button"
                                className={joinClassNames(chip, activeSort === 'errors' && chipActive)}
                                onClick={() => handleChangeSort('errors')}
                            >
                                按错误数
                            </button>
                        </div>
                    }
                />

                {!hasAnyCost ? (
                    <p className={hintText}>
                        当前数据未包含单群费用分摊字段（待后端单群 costUsd 统计就绪后自动显示具体美元费用）。
                    </p>
                ) : null}

                {sorted.length === 0 ? (
                    <EmptyState title="暂无群聊统计" description="当前时间窗口内没有聊天回复记录。" />
                ) : (
                    <ul className={list}>
                        {sorted.map((item, index) => {
                            const metricValue = match(activeSort)
                                .with('cost', () => item.totalCostUsd ?? 0)
                                .with('replies', () => item.row.replies)
                                .with('errors', () => item.row.errorReplies)
                                .exhaustive();
                            const pct = Math.min(100, Math.max(0, (metricValue / maxMetric) * 100));
                            const errorRate =
                                item.row.replies > 0 ? item.row.errorReplies / item.row.replies : null;

                            return (
                                <li key={item.row.chatId}>
                                    <Link
                                        to={`/c/${item.row.chatId}/stats`}
                                        className={rankRowLink}
                                        onClick={handleDrillDown}
                                    >
                                        <div className={rowBetween}>
                                            <div className={rowWrap}>
                                                <Badge tone={index < 3 ? 'accent' : 'neutral'}>#{index + 1}</Badge>
                                                <span className={itemTitle}>{formatOpsChatLabel(item.row)}</span>
                                                <Badge tone="neutral">{formatOpsChatType(item.row.type)}</Badge>
                                            </div>
                                            <div className={rowWrap}>
                                                <strong className={monoText}>
                                                    {formatOpsUsd(item.totalCostUsd)}
                                                </strong>
                                                <span className={chevron} aria-hidden="true">
                                                    ›
                                                </span>
                                            </div>
                                        </div>

                                        <div className={rankTrack} aria-hidden="true">
                                            <div className={rankFill} style={{ width: `${pct}%` }} />
                                        </div>

                                        <div className={rankMeta}>
                                            <span>
                                                回复 <span className={monoText}>{formatOpsCount(item.row.replies)}</span>{' '}
                                                · 错误{' '}
                                                <span
                                                    className={joinClassNames(
                                                        monoText,
                                                        errorRate !== null && errorRate > 0.03 && errRateHigh
                                                    )}
                                                >
                                                    {formatOpsCount(item.row.errorReplies)}
                                                    {errorRate !== null ? `（${formatOpsPercent(errorRate)}）` : ''}
                                                </span>
                                            </span>
                                            <span>
                                                {item.firstChunkP50Ms !== null
                                                    ? `首字 P50 ${formatOpsMs(item.firstChunkP50Ms)}`
                                                    : `Chat ID ${item.row.chatId}`}
                                                {item.pricedRatio !== null
                                                    ? ` · 计价覆盖 ${formatOpsPercent(item.pricedRatio)}`
                                                    : ''}
                                            </span>
                                        </div>
                                    </Link>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </Card>
    );
};

export const OpsCommandTypesCard = ({
    rows,
}: {
    readonly rows: readonly CommandTypeStatsRow[];
}) => {
    const totalReplies = useMemo(
        () => rows.reduce((sum, row) => sum + Math.max(0, row.replies), 0),
        [rows]
    );

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title={`按触发类型（${formatOpsCount(rows.length)}）`}
                    subtitle="区分日常对话、定时任务（scheduled）与生图/视频指令"
                />
                {rows.length === 0 ? (
                    <p className={hintText}>当前窗口无触发类型记录</p>
                ) : (
                    <>
                        {/* Horizontal proportional command-type bar matching D-Cost.dc.html */}
                        {totalReplies > 0 ? (
                            <div className={cmdBarTrack} role="img" aria-label="触发类型占比条">
                                {rows.map((row) => {
                                    if (row.replies <= 0) return null;
                                    const pct = (row.replies / totalReplies) * 100;
                                    return (
                                        <span
                                            key={row.commandType}
                                            className={joinClassNames(cmdBarSeg, commandToneClassOf(row.commandType))}
                                            style={{ width: `${pct}%` }}
                                            title={`${formatOpsCommandTypeLabel(row.commandType)} (${row.commandType}): ${formatOpsCount(row.replies)}`}
                                        />
                                    );
                                })}
                            </div>
                        ) : null}

                        <div className={cmdLegend}>
                            {rows.map((row) => (
                                <span key={row.commandType} className={cmdLegendItem}>
                                    <span
                                        className={joinClassNames(cmdLegendSwatch, commandToneClassOf(row.commandType))}
                                        aria-hidden="true"
                                    />
                                    <span className={monoText}>{row.commandType}</span>
                                    <span className={hintText}>
                                        {formatOpsCount(row.replies)} · {formatOpsUsd(row.costUsd)}
                                    </span>
                                </span>
                            ))}
                        </div>

                        <div className={tableScroll}>
                            <table className={table}>
                                <thead>
                                    <tr>
                                        <th>触发类型</th>
                                        <th className={numericCell}>回复数</th>
                                        <th className={numericCell}>错误率</th>
                                        <th className={numericCell}>平均耗时</th>
                                        <th className={numericCell}>费用</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((row) => (
                                        <tr key={row.commandType}>
                                            <td>
                                                {formatOpsCommandTypeLabel(row.commandType)}{' '}
                                                <span className={monoText}>({row.commandType})</span>
                                            </td>
                                            <td className={`${numericCell} ${monoText}`}>
                                                {formatOpsCount(row.replies)}
                                            </td>
                                            <td className={`${numericCell} ${monoText}`}>
                                                {formatOpsPercent(row.errorRate)}
                                            </td>
                                            <td className={`${numericCell} ${monoText}`}>
                                                {formatOpsMs(row.avgDurationMs)}
                                            </td>
                                            <td className={`${numericCell} ${monoText}`}>
                                                {formatOpsUsd(row.costUsd)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </>
                )}
            </div>
        </Card>
    );
};

export const OpsModelStatsCard = ({ rows }: { readonly rows: readonly ModelStatsRow[] }) => (
    <Card>
        <div className={stack}>
            <SectionHeader title={`按模型明细（${formatOpsCount(rows.length)}）`} />
            {rows.length === 0 ? (
                <p className={hintText}>当前窗口无模型调用记录</p>
            ) : (
                <div className={tableScroll}>
                    <table className={table}>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th>平台</th>
                                <th className={numericCell}>回复</th>
                                <th className={numericCell}>错误率</th>
                                <th className={numericCell}>首字 P50</th>
                                <th className={numericCell}>缓存命中</th>
                                <th className={numericCell}>估算费用</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((row) => (
                                <tr key={`${row.platform}:${row.model}`}>
                                    <td className={monoText}>{row.model}</td>
                                    <td>{formatPlatformLabel(row.platform)}</td>
                                    <td className={numericCell}>{formatOpsCount(row.replies)}</td>
                                    <td className={numericCell}>{formatOpsPercent(row.errorRate)}</td>
                                    <td className={numericCell}>{formatOpsMs(row.firstChunkP50Ms)}</td>
                                    <td className={numericCell}>{formatOpsPercent(row.cacheHitRate)}</td>
                                    <td className={numericCell}>{formatOpsUsd(row.costUsd)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    </Card>
);

export const OpsImageAndToolsRow = ({
    imageRows,
    imageCostUsd,
    imageGenerations,
    tools,
    kpis,
}: {
    readonly imageRows: readonly ImageCostGroupView[];
    readonly imageCostUsd: number | null;
    readonly imageGenerations: number;
    readonly tools: readonly ToolStatsRow[];
    readonly kpis: StatsResponse['kpis'];
}) => (
    <div className={stack}>
        {imageGenerations > 0 || imageRows.length > 0 ? (
            <Card>
                <div className={stack}>
                    <SectionHeader
                        title="云端生图费用"
                        subtitle={`共 ${formatOpsCount(imageGenerations)} 次 · 估算 ${formatOpsUsd(imageCostUsd)}`}
                    />
                    <div className={tableScroll}>
                        <table className={table}>
                            <thead>
                                <tr>
                                    <th>模型</th>
                                    <th className={numericCell}>次数</th>
                                    <th className={numericCell}>费用</th>
                                </tr>
                            </thead>
                            <tbody>
                                {imageRows.map((row) => (
                                    <tr key={row.model}>
                                        <td className={monoText}>{row.model}</td>
                                        <td className={numericCell}>{formatOpsCount(row.generations)}</td>
                                        <td className={numericCell}>{formatOpsUsd(row.costUsd)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </Card>
        ) : null}

        <Card>
            <div className={stack}>
                <SectionHeader
                    title={`工具调用统计（${formatOpsCount(kpis.toolCalls)} 次）`}
                    subtitle={`失败 ${formatOpsCount(kpis.toolFailures)} 次（${formatOpsPercent(kpis.toolFailureRate)}）`}
                />
                {tools.length === 0 ? (
                    <p className={hintText}>当前窗口无工具调用记录</p>
                ) : (
                    <div className={tableScroll}>
                        <table className={table}>
                            <thead>
                                <tr>
                                    <th>工具</th>
                                    <th className={numericCell}>调用</th>
                                    <th className={numericCell}>失败</th>
                                    <th className={numericCell}>失败率</th>
                                </tr>
                            </thead>
                            <tbody>
                                {tools.map((tool) => (
                                    <tr key={tool.name}>
                                        <td className={monoText}>{tool.name}</td>
                                        <td className={numericCell}>{formatOpsCount(tool.calls)}</td>
                                        <td className={numericCell}>{formatOpsCount(tool.failures)}</td>
                                        <td className={numericCell}>{formatOpsPercent(tool.failureRate)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </Card>
    </div>
);

export const OpsStatsErrorsAndPricingCard = ({
    errorKinds,
    recentErrors,
    pricing,
    kpis,
}: {
    readonly errorKinds: readonly ErrorKindCount[];
    readonly recentErrors: readonly RecentErrorRow[];
    readonly pricing: PricingMeta;
    readonly kpis: StatsResponse['kpis'];
}) => (
    <div className={stack}>
        <Card>
            <div className={stack}>
                <SectionHeader
                    title={`错误分布与最近报错（${formatOpsCount(recentErrors.length)}）`}
                    subtitle="按错误类型汇总与最近明细"
                />
                {errorKinds.length > 0 ? (
                    <div className={badgeRow}>
                        {errorKinds.map((item) => (
                            <Badge key={item.kind} tone="danger">
                                {formatErrorKindLabel(item.kind)} · {formatOpsCount(item.count)}
                            </Badge>
                        ))}
                    </div>
                ) : null}
                {recentErrors.length === 0 ? (
                    <p className={hintText}>当前时间范围内没有记录到回复错误</p>
                ) : (
                    <ul className={list}>
                        {recentErrors.slice(0, 12).map((entry) => (
                            <li key={`${entry.chatId}:${entry.firstMessageId}:${entry.versionId}`} className={listItem}>
                                <div className={rowBetween}>
                                    <div className={rowWrap}>
                                        <Badge tone="danger">{formatErrorKindLabel(entry.errorKind)}</Badge>
                                        <Link className={itemLink} to={`/c/${entry.chatId}/stats`}>
                                            {entry.chatTitle ?? `Chat #${entry.chatId}`}
                                        </Link>
                                    </div>
                                    <Link
                                        className={itemLink}
                                        to={`/c/${entry.chatId}/replies/${entry.firstMessageId}`}
                                    >
                                        回复 #{entry.firstMessageId} ›
                                    </Link>
                                </div>
                                {entry.errorSummary !== null ? (
                                    <p className={mutedText}>{entry.errorSummary}</p>
                                ) : null}
                                <p className={hintText}>
                                    <span className={monoText}>{entry.model}</span> · {formatRelativeTime(entry.at)}（
                                    {formatDateTime(entry.at)}）
                                </p>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </Card>

        <Card>
            <div className={stack}>
                <SectionHeader title="口径与价格表元信息" />
                <p className={hintText}>
                    价格表版本 <span className={monoText}>{pricing.version}</span>
                    {pricing.checkedOn !== null ? ` · 校对日期 ${pricing.checkedOn}` : ''} · Token 上报覆盖{' '}
                    {formatOpsCount(kpis.repliesWithUsage)}/{formatOpsCount(kpis.replies)} · 总输入{' '}
                    {formatOpsTokens(kpis.promptTokens)} / 总输出 {formatOpsTokens(kpis.outputTokens)}
                </p>
                {pricing.unpricedModels.length > 0 ? (
                    <p className={hintText}>
                        未配置单价的模型：{pricing.unpricedModels.join('、')}
                    </p>
                ) : null}
            </div>
        </Card>
    </div>
);
