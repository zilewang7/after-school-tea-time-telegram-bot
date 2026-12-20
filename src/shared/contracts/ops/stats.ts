/**
 * Statistics and pricing metadata DTOs shared between the panel API and the
 * Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type {
    ChatType,
    ErrorKind,
    ModelPricingFlag,
    PricingFlag,
    StatsBucket,
    StatsRangeKey,
} from '../core/common.js';
import type { ReplyOutcome } from '../chat/replies.js';

export interface ChatSummaryView {
    days: number;
    replies: number;
    errorReplies: number;
    errorRate: number | null;
    firstChunkP50Ms: number | null;
    costUsd: number | null;
    pricedReplyRatio: number | null;
}

export interface PriorityHitCounts {
    priorityReplies: number;
    priorityRequestedRounds: number;
    priorityHitRounds: number;
    priorityHitRate: number | null;
    strayPriorityRounds: number;
}

export interface StatsKpis extends PriorityHitCounts {
    replies: number;
    retries: number;
    retryRatio: number | null;
    triggerUsers: number;
    errorReplies: number;
    errorRate: number | null;
    firstChunkP50Ms: number | null;
    firstChunkP95Ms: number | null;
    durationP50Ms: number | null;
    durationP95Ms: number | null;
    toolCalls: number;
    toolFailures: number;
    toolFailureRate: number | null;
    avgRounds: number | null;
    avgToolCalls: number | null;
    repliesWithUsage: number;
    promptTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    thoughtsTokens: number;
    imageOutputTokens: number;
    avgPromptTokens: number | null;
    avgOutputTokens: number | null;
    cacheHitRate: number | null;
    avgContextMessages: number | null;
    avgContextImages: number | null;
    costUsd: number | null;
    pricedReplyRatio: number | null;
}

export type OutcomeCounts = Record<ReplyOutcome, number>;

export interface ModelStatsRow extends PriorityHitCounts {
    model: string;
    platform: string;
    replies: number;
    retries: number;
    errorReplies: number;
    errorRate: number | null;
    stoppedReplies: number;
    emptyReplies: number;
    firstChunkP50Ms: number | null;
    firstChunkP95Ms: number | null;
    durationP50Ms: number | null;
    durationP95Ms: number | null;
    outputCharsPerSecond: number | null;
    avgRounds: number | null;
    toolCalls: number;
    toolFailures: number;
    repliesWithUsage: number;
    promptTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    thoughtsTokens: number;
    imageOutputTokens: number;
    avgPromptTokens: number | null;
    avgOutputTokens: number | null;
    cacheHitRate: number | null;
    costUsd: number | null;
    pricing: ModelPricingFlag;
    priorityAtStandardPrice: boolean;
}

export interface CostGroupUsage {
    promptTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    thoughtsTokens: number;
    imageOutputTokens: number;
    unsplitImageOutputTokens: number;
    imagesWithoutUsage: number;
    imageRowsWithoutUsage: number;
    priorityRounds: number;
    priorityPromptTokens: number;
    priorityCachedTokens: number;
    priorityOutputTokens: number;
}

export interface CostGroupView {
    model: string;
    route: string | null;
    replies: number;
    repliesWithUsage: number;
    usage: CostGroupUsage;
    costUsd: number | null;
    pricing: PricingFlag;
    priorityAtStandardPrice: boolean;
}

export interface ImageCostGroupView {
    model: string;
    generations: number;
    generationsWithUsage: number;
    costUsd: number | null;
    pricing: PricingFlag;
}

export interface CommandTypeStatsRow {
    readonly commandType: string;
    readonly replies: number;
    readonly errorReplies: number;
    readonly errorRate: number | null;
    readonly costUsd: number | null;
    readonly avgDurationMs: number | null;
}

export interface ToolStatsRow {
    name: string;
    calls: number;
    failures: number;
    failureRate: number | null;
    replies: number;
}

export interface ErrorKindCount {
    kind: ErrorKind;
    count: number;
}

/** All-chats view only */
export interface ChatStatsRow {
    chatId: number;
    type: ChatType | null;
    title: string | null;
    username: string | null;
    replies: number;
    errorReplies: number;
    costUsd: number | null;
}

export interface SeriesLine {
    key: string;
    label: string | null;
    values: readonly number[];
}

export interface StatsSeries {
    buckets: readonly string[];
    replies: readonly number[];
    errors: readonly number[];
    costUsd?: readonly number[];
    byModel: readonly SeriesLine[];
    costByModel?: readonly SeriesLine[];
    byChat: readonly SeriesLine[] | null;
    byErrorKind: readonly SeriesLine[];
}

export interface RecentErrorRow {
    at: string;
    chatId: number;
    chatTitle: string | null;
    model: string;
    errorKind: ErrorKind | null;
    errorSummary: string | null;
    firstMessageId: number;
    versionId: number;
}

export interface PricingSourceMeta {
    kind: 'manual' | 'models-dev' | 'official' | 'ephone';
    checkedOn: string;
}

export interface PricingNextChange {
    model: string;
    tier: 'standard' | 'priority';
    at: string;
    summary: string;
}

export interface PricingMeta {
    version: string;
    checkedOn: string | null;
    sources: readonly PricingSourceMeta[];
    nextChanges: readonly PricingNextChange[];
    unpricedModels: readonly string[];
}

export interface StatsResponse {
    chatId: number | null;
    range: StatsRangeKey;
    from: string;
    to: string;
    bucket: StatsBucket;
    timeZone: string;
    kpis: StatsKpis;
    outcomes: OutcomeCounts;
    models: readonly ModelStatsRow[];
    costGroups: readonly CostGroupView[];
    imageCostGroups: readonly ImageCostGroupView[];
    cost: {
        costUsd: number | null;
        pricedReplyRatio: number | null;
        imageCostUsd: number | null;
        imageGenerations: number;
    };
    pricing: PricingMeta;
    tools: readonly ToolStatsRow[];
    /** Per commandType breakdown (including chat, scheduled, pic*, vid); optional for v1 compatibility */
    commandTypes?: readonly CommandTypeStatsRow[];
    errorKinds: readonly ErrorKindCount[];
    chats: readonly ChatStatsRow[] | null;
    series: StatsSeries;
    recentErrors: readonly RecentErrorRow[];
}
