/**
 * GET /api/stats from reply_metrics: one query for the window's rows (the
 * samples every table and percentile is computed from in Node) and, for the
 * cost estimate, one usage aggregation per price segment of the window (design
 * §4.2, see usage-price-segments.ts): a window that contains a price change is split
 * at the change instants, and each segment is priced at the price in force
 * when it started.
 */
import {
    findEarliestReplyMetricStart,
    findReplyMetricsInWindow,
    type MetricWindow,
    type ReplyMetricRecord,
} from '../../db/queries/reply-metrics.js';
import { listChats, type ChatRow } from '../../db/queries/panel-registry.js';
import { loadPriceTableMeta } from '../../services/model-price-service.js';
import {
    imageGenerationCostUsd,
    mergePricedUsageGroups,
    replyRowCostUsd,
    rollupCostByModel,
    totalCost,
    type PricedUsageGroup,
} from '../../services/usage-cost.js';
import { pricedUsageGroupsInWindow } from '../../services/usage-price-segments.js';
import { roundRatio, roundUsd, type ChatStatsRow, type CostGroupView, type StatsResponse } from '../views/stats-view.js';
import { buildImageCostGroups } from './image-cost.js';
import { groupRowsBy } from './metric-samples.js';
import {
    buildCommandTypeRows,
    buildErrorKindCounts,
    buildKpis,
    buildModelRows,
    buildRecentErrors,
    buildToolRows,
    countOutcomes,
} from './stats-aggregate.js';
import { buildSeries } from './stats-series.js';
import { resolveStatsWindow, type StatsRangeKey } from './stats-window.js';
import { STATS_TIME_ZONE } from './time-buckets.js';

export interface StatsRequest {
    /** null = every chat (the caller has checked the owner) */
    readonly chatId: number | null;
    readonly range: StatsRangeKey;
    readonly now: Date;
    /** Only these bot replies (one conversation's); undefined = every reply of the scope */
    readonly firstMessageIds?: readonly number[];
}

const toCostGroupView = ({ group, costUsd, pricing, priorityAtStandardPrice }: PricedUsageGroup): CostGroupView => ({
    model: group.model,
    route: group.route,
    replies: group.replies,
    repliesWithUsage: group.repliesWithUsage,
    usage: {
        promptTokens: group.promptTokens,
        cachedTokens: group.cachedTokens,
        cacheWriteTokens: group.cacheWriteTokens,
        outputTokens: group.outputTokens,
        thoughtsTokens: group.thoughtsTokens,
        imageOutputTokens: group.imageOutputTokens,
        unsplitImageOutputTokens: group.unsplitImageOutputTokens,
        imagesWithoutUsage: group.imagesWithoutUsage,
        imageRowsWithoutUsage: group.imageRowsWithoutUsage,
        priorityRounds: group.priorityRounds,
        priorityPromptTokens: group.priorityPromptTokens,
        priorityCachedTokens: group.priorityCachedTokens,
        priorityOutputTokens: group.priorityOutputTokens,
    },
    costUsd: roundUsd(costUsd),
    pricing,
    priorityAtStandardPrice,
});

/** Chat tokens + in-reply images of one chat's rows, at each row's historical price */
const chatCostUsdOf = (chatRows: readonly ReplyMetricRecord[]): number | null => {
    let total = 0;
    let hasPriced = false;
    for (const row of chatRows) {
        const replyCost = replyRowCostUsd(row).costUsd;
        if (replyCost !== null) {
            total += replyCost;
            hasPriced = true;
        }
        const imageCost = imageGenerationCostUsd(row).costUsd;
        if (imageCost !== null) {
            total += imageCost;
            hasPriced = true;
        }
    }
    return hasPriced ? roundUsd(total) : null;
};

/** Most replies first */
const buildChatRows = (rows: readonly ReplyMetricRecord[], chats: ReadonlyMap<number, ChatRow>): ChatStatsRow[] =>
    [...groupRowsBy(rows, (row) => row.chatId)]
        .map(([chatId, chatRows]) => {
            const chat = chats.get(chatId);
            return {
                chatId,
                type: chat?.type ?? null,
                title: chat?.title ?? null,
                username: chat?.username ?? null,
                replies: chatRows.length,
                errorReplies: chatRows.filter((row) => row.outcome === 'error').length,
                costUsd: chatCostUsdOf(chatRows),
            };
        })
        .sort((first, second) => second.replies - first.replies || first.chatId - second.chatId);

/** The chat registry by id, for the all-chats view only */
const chatDirectoryFor = async (chatId: number | null): Promise<Map<number, ChatRow> | null> =>
    chatId === null ? new Map((await listChats()).map((chat) => [chat.chatId, chat])) : null;

export const buildStats = async (request: StatsRequest): Promise<StatsResponse> => {
    const earliest =
        request.range === 'all'
            ? await findEarliestReplyMetricStart(request.chatId, request.firstMessageIds)
            : null;
    const window = resolveStatsWindow(request.range, request.now, earliest);
    const metricWindow: MetricWindow = {
        since: window.since,
        chatId: request.chatId,
        ...(request.firstMessageIds === undefined ? {} : { firstMessageIds: request.firstMessageIds }),
    };
    const windowUntil = window.until;
    const rowWindow: MetricWindow = { ...metricWindow, until: windowUntil };
    const [rows, pricedGroups, chats, pricing] = await Promise.all([
        findReplyMetricsInWindow(rowWindow),
        pricedUsageGroupsInWindow(metricWindow, windowUntil),
        chatDirectoryFor(request.chatId),
        loadPriceTableMeta(request.now),
    ]);

    // One row per (model, route) whatever the price did inside the window
    const mergedPricedGroups = mergePricedUsageGroups(pricedGroups);
    const chatCost = totalCost(mergedPricedGroups);
    // The window's rows already carry the in-reply image generations: no extra SQL
    const imageCost = buildImageCostGroups(rows);
    // Chat + images; null only when neither had a price
    const totalUsd =
        chatCost.costUsd === null && imageCost.imageCostUsd === null
            ? null
            : (chatCost.costUsd ?? 0) + (imageCost.imageCostUsd ?? 0);
    const chatTitles = chats === null ? null : new Map([...chats].map(([chatId, chat]) => [chatId, chat.title]));

    return {
        chatId: request.chatId,
        range: window.range,
        from: window.seriesStart.toISOString(),
        to: window.until.toISOString(),
        bucket: window.bucket,
        timeZone: STATS_TIME_ZONE,
        kpis: buildKpis(rows, { costUsd: totalUsd, pricedReplyRatio: chatCost.pricedReplyRatio }),
        outcomes: countOutcomes(rows),
        models: buildModelRows(rows, rollupCostByModel(mergedPricedGroups)),
        costGroups: mergedPricedGroups.map(toCostGroupView),
        imageCostGroups: imageCost.groups,
        cost: {
            costUsd: roundUsd(totalUsd),
            imageCostUsd: imageCost.imageCostUsd,
            imageGenerations: imageCost.imageGenerations,
            pricedReplyRatio: roundRatio(chatCost.pricedReplyRatio),
        },
        pricing,
        tools: buildToolRows(rows),
        commandTypes: buildCommandTypeRows(rows),
        errorKinds: buildErrorKindCounts(rows),
        chats: chats === null ? null : buildChatRows(rows, chats),
        series: buildSeries(rows, window, { chatTitles }),
        recentErrors: buildRecentErrors(rows, chatTitles),
    };
};
