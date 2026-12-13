/**
 * The reply_metrics row of one finalized attempt: built from the session and
 * from what finalize just stored, then written. Writing it never fails the
 * finalize; a lost row only shows as "no metrics" in the panel.
 */
import { match } from 'ts-pattern';
import type { AgentStats, AgentToolUsage } from '../ai/types.js';
import type { ReplyUsageTotals } from '../ai/usage/usage-types.js';
import { EMPTY_LANE_USAGE, laneExcessAtCurrentMultipliers } from '../config/lane-cost-class.js';
import {
    insertReplyMetric,
    type ReplyMetricInput,
    type ReplyOutcome,
    type ToolUsageEntry,
} from '../db/queries/reply-metrics.js';
import { countToolUsageCalls } from '../shared/contracts/chat/replies.js';
import { summarizeErrorMessage, type ErrorKind } from '../shared/error-kind.js';
import type { InputModalityTokens } from '../shared/modality-tokens.js';
import type { DeliveredReplyImage } from '../shared/reply-media.js';
import { to } from '../shared/result.js';
import type { ReplyMetricsDraft } from './reply-metrics-draft.js';

/** The parts of a bot message session the row is built from */
export interface ReplyMetricSource {
    readonly chatId: number;
    readonly userMessageId: number;
    readonly firstMessageId: number;
    readonly model: string;
    readonly isRetry: boolean;
    /** The stored reply text */
    readonly textBuffer: string;
    /** Pictures that actually reached Telegram (inline and trailing attachments) */
    readonly deliveredImages: readonly DeliveredReplyImage[];
    readonly sticker?: unknown;
    readonly file?: unknown;
    readonly agentStats?: AgentStats;
    readonly metrics: ReplyMetricsDraft;
}

/** What finalize stored for this attempt */
export interface FinalizedAttempt {
    readonly versionId: number;
    readonly errorMessage: string | undefined;
    readonly errorKind: ErrorKind | undefined;
    readonly wasStoppedByUser: boolean;
    readonly finishedAt: Date;
}

interface OutcomeFacts {
    readonly failed: boolean;
    readonly stopped: boolean;
    readonly imageCommand: boolean;
    readonly imageCount: number;
    readonly hasText: boolean;
    readonly hasAttachment: boolean;
}

/**
 * error > stopped > empty > ok. Empty: nothing went out, a reply of thinking
 * only included; an image command that drew nothing is empty whatever it said.
 */
const outcomeOf = (facts: OutcomeFacts): ReplyOutcome =>
    match(facts)
        .returnType<ReplyOutcome>()
        .with({ failed: true }, () => 'error')
        .with({ stopped: true }, () => 'stopped')
        .with({ imageCommand: true, imageCount: 0 }, () => 'empty')
        .with({ hasText: false, hasAttachment: false }, () => 'empty')
        .otherwise(() => 'ok');

/**
 * The calls this attempt made itself. A resume's session counts the kept
 * rounds' calls too (that is what the version shows); they were recorded on
 * the attempt it continues, so the baseline is taken off per tool name, and a
 * tool of the baseline left with nothing new drops out.
 */
const toolUsageOf = (
    agentStats: AgentStats | undefined,
    baseline: readonly AgentToolUsage[]
): ToolUsageEntry[] => {
    const before = new Map(baseline.map((usage) => [usage.name, usage] as const));
    return (agentStats?.toolUsage ?? [])
        .map((usage) => ({
            name: usage.name,
            count: Math.max(0, usage.count - (before.get(usage.name)?.count ?? 0)),
            failed: Math.max(0, (usage.failed ?? 0) - (before.get(usage.name)?.failed ?? 0)),
        }))
        .filter((entry) => !before.has(entry.name) || entry.count > 0 || entry.failed > 0);
};

type RecoveryAndTierColumns = Pick<
    ReplyMetricInput,
    | 'roundRetries'
    | 'tierRequested'
    | 'priorityRounds'
    | 'priorityPromptTokens'
    | 'priorityCachedTokens'
    | 'priorityOutputTokens'
>;

/** The usage columns that are NULL when there was nothing: no retry, no priority round */
const recoveryAndTierOf = (usage: ReplyUsageTotals): RecoveryAndTierColumns => ({
    roundRetries: usage.roundRetries === 0 ? null : usage.roundRetries,
    tierRequested: usage.tierRequested,
    priorityRounds: usage.priority?.rounds ?? null,
    priorityPromptTokens: usage.priority?.promptTokens ?? null,
    priorityCachedTokens: usage.priority?.cachedTokens ?? null,
    priorityOutputTokens: usage.priority?.outputTokens ?? null,
});

type LaneColumns = Pick<
    ReplyMetricInput,
    | 'hubRounds'
    | 'hubPromptTokens'
    | 'hubCachedTokens'
    | 'hubOutputTokens'
    | 'hubImageOutputTokens'
    | 'hubSecondaryRounds'
    | 'hubSecondaryPromptTokens'
    | 'hubSecondaryCachedTokens'
    | 'hubSecondaryOutputTokens'
    | 'hubSecondaryImageOutputTokens'
>;

/**
 * The Hub lanes' token part. 0 when a class served no round, never NULL:
 * NULL is kept for rows from before the split, which are priced at list price.
 */
const laneColumnsOf = (usage: ReplyUsageTotals): LaneColumns => {
    const hub = usage.hubLane ?? EMPTY_LANE_USAGE;
    const secondary = usage.hubSecondaryLane ?? EMPTY_LANE_USAGE;
    return {
        hubRounds: hub.rounds,
        hubPromptTokens: hub.promptTokens,
        hubCachedTokens: hub.cachedTokens,
        hubOutputTokens: hub.outputTokens,
        hubImageOutputTokens: hub.imageOutputTokens,
        hubSecondaryRounds: secondary.rounds,
        hubSecondaryPromptTokens: secondary.promptTokens,
        hubSecondaryCachedTokens: secondary.cachedTokens,
        hubSecondaryOutputTokens: secondary.outputTokens,
        hubSecondaryImageOutputTokens: secondary.imageOutputTokens,
    };
};

type LaneExcessColumns = Pick<
    ReplyMetricInput,
    'laneExcessPromptTokens' | 'laneExcessCachedTokens' | 'laneExcessOutputTokens' | 'laneExcessImageOutputTokens'
>;

/**
 * The multipliers frozen into the row (audit P2-4): Σ (multiplier − 1) × the
 * part of each discounted class, at the env in force now. Always written on
 * a reply row (0 without a discounted round), so a later env change never
 * re-prices it; NULL stays the mark of a row from before the snapshot.
 */
const laneExcessColumnsOf = (usage: ReplyUsageTotals): LaneExcessColumns => {
    const excess = laneExcessAtCurrentMultipliers({
        hub: usage.hubLane,
        'hub-secondary': usage.hubSecondaryLane,
        'image-endpoint': usage.imageEndpointLane,
    });
    return {
        laneExcessPromptTokens: excess.promptTokens,
        laneExcessCachedTokens: excess.cachedTokens,
        laneExcessOutputTokens: excess.outputTokens,
        laneExcessImageOutputTokens: excess.imageOutputTokens,
    };
};

/** The input split per modality (audit P2-13); null when no round reported one */
const inputModalityTokensOf = (usage: ReplyUsageTotals): InputModalityTokens | null => {
    const prompt = usage.promptModalityTokens ?? null;
    const cached = usage.cachedModalityTokens ?? null;
    return prompt === null && cached === null ? null : { prompt, cached };
};

export const buildReplyMetricInput = (source: ReplyMetricSource, attempt: FinalizedAttempt): ReplyMetricInput => {
    const { metrics } = source;
    const usage = metrics.usage.totals();
    const toolUsage = toolUsageOf(source.agentStats, metrics.toolUsageBaseline);
    const failed = attempt.errorMessage !== undefined;
    const imageCount = failed ? 0 : source.deliveredImages.length;
    const hasSticker = source.sticker !== undefined;
    const hasFile = source.file !== undefined;

    return {
        chatId: source.chatId,
        userMessageId: source.userMessageId,
        firstMessageId: source.firstMessageId,
        versionId: attempt.versionId,
        triggerUserId: metrics.triggerUserId,
        model: source.model,
        platform: metrics.platform,
        route: usage.route,
        commandType: metrics.commandType,
        isRetry: source.isRetry,
        startedAt: metrics.startedAt,
        requestStartedAt: metrics.requestStartedAt,
        firstChunkAt: metrics.firstChunkAt,
        finishedAt: attempt.finishedAt,
        outcome: outcomeOf({
            failed,
            stopped: attempt.wasStoppedByUser,
            imageCommand: metrics.commandType !== 'chat',
            imageCount,
            hasText: source.textBuffer.trim() !== '',
            hasAttachment: imageCount > 0 || hasSticker || hasFile,
        }),
        errorKind: failed ? attempt.errorKind ?? 'other' : null,
        errorSummary: attempt.errorMessage === undefined ? null : summarizeErrorMessage(attempt.errorMessage),
        rounds: usage.rounds,
        // Detail entries (load_skill:<name>) label a counted call; they are not calls
        toolCalls: countToolUsageCalls(toolUsage),
        toolFailures: toolUsage.reduce((sum, entry) => sum + entry.failed, 0),
        toolUsage,
        promptTokens: usage.promptTokens,
        cachedTokens: usage.cachedTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        outputTokens: usage.outputTokens,
        thoughtsTokens: usage.thoughtsTokens,
        imageOutputTokens: usage.imageOutputTokens,
        contextMessages: metrics.contextMessages,
        contextImages: metrics.contextImages,
        textChars: source.textBuffer.length,
        thinkingChars: metrics.thinkingChars,
        hasImage: imageCount > 0,
        imageCount,
        hasSticker,
        hasFile,
        ...recoveryAndTierOf(usage),
        ...laneColumnsOf(usage),
        ...laneExcessColumnsOf(usage),
        inputModalityTokens: inputModalityTokensOf(usage),
        maxRequestInlineBytes: usage.maxRequestInlineBytes,
        resumedRounds: metrics.resumedRounds,
        checkpointRounds: metrics.checkpointRounds,
        thinkingEffortRequested: metrics.thinkingEffortRequested,
        thinkingEffortSent: metrics.thinkingEffortSent,
        thinkingEffortFallback: metrics.thinkingEffortFallback,
        imageGenerationUsage: metrics.imageGenerations,
        catalogVersion: metrics.catalogVersion,
        capabilityEvents: metrics.capabilityEvents,
    };
};

/** Build and write the row; a failure is logged, never thrown */
export const recordReplyMetric = async (source: ReplyMetricSource, attempt: FinalizedAttempt): Promise<void> => {
    const [error] = await to(
        Promise.resolve().then(() => insertReplyMetric(buildReplyMetricInput(source, attempt)))
    );
    if (error) {
        console.error(
            `[reply-metrics] could not record reply ${source.chatId}/${source.firstMessageId} v${attempt.versionId}:`,
            error
        );
    }
};

export interface GenerationMetricInput {
    readonly chatId: number;
    readonly userMessageId: number;
    readonly firstMessageId: number;
    readonly triggerUserId: number | null;
    readonly commandType: 'pic' | 'vid';
    readonly model: string;
    readonly isRetry: boolean;
    readonly startedAt: Date;
    readonly finishedAt: Date;
    readonly outcome: ReplyOutcome;
    readonly errorKind?: ErrorKind | null;
    readonly errorSummary?: string | null;
    readonly deliveredCount?: number;
}

/**
 * Record one `/pic` or `/vid` ComfyUI generation attempt into `reply_metrics`
 * so 30-day feature usage reviews can track adoption beyond the 7-day message
 * retention window. Never throws.
 */
export const recordGenerationMetric = async (input: GenerationMetricInput): Promise<void> => {
    const deliveredCount = input.deliveredCount ?? 0;
    const isImage = input.commandType === 'pic';
    const row: ReplyMetricInput = {
        chatId: input.chatId,
        userMessageId: input.userMessageId,
        firstMessageId: input.firstMessageId,
        versionId: 0,
        triggerUserId: input.triggerUserId,
        model: input.model,
        platform: 'comfyui',
        route: null,
        commandType: input.commandType,
        isRetry: input.isRetry,
        startedAt: input.startedAt,
        requestStartedAt: input.startedAt,
        firstChunkAt: null,
        finishedAt: input.finishedAt,
        outcome: input.outcome,
        errorKind: input.outcome === 'error' ? (input.errorKind ?? 'other') : null,
        errorSummary:
            input.errorSummary === undefined || input.errorSummary === null
                ? null
                : summarizeErrorMessage(input.errorSummary),
        rounds: 1,
        toolCalls: 0,
        toolFailures: 0,
        toolUsage: [],
        promptTokens: null,
        cachedTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        thoughtsTokens: null,
        imageOutputTokens: null,
        contextMessages: null,
        contextImages: null,
        textChars: null,
        thinkingChars: null,
        hasImage: isImage && deliveredCount > 0,
        imageCount: isImage ? deliveredCount : 0,
        hasSticker: false,
        hasFile: !isImage && deliveredCount > 0,
        roundRetries: null,
        tierRequested: null,
        priorityRounds: null,
        priorityPromptTokens: null,
        priorityCachedTokens: null,
        priorityOutputTokens: null,
        resumedRounds: null,
        checkpointRounds: null,
        thinkingEffortRequested: null,
        thinkingEffortSent: null,
        thinkingEffortFallback: null,
        imageGenerationUsage: [],
        catalogVersion: null,
        capabilityEvents: [],
    };
    const [error] = await to(Promise.resolve().then(() => insertReplyMetric(row)));
    if (error) {
        console.error(
            `[reply-metrics] could not record ${input.commandType} generation ${input.chatId}/${input.userMessageId}:`,
            error
        );
    }
};
