/**
 * The shape of a reply_metrics row, and reading one back from a raw query.
 * Raw rows come back as SQLite stores them (DATE as text, BOOLEAN as 0 / 1,
 * toolUsage as JSON text), so every field goes through a guard; a row that
 * does not fit is skipped rather than guessed at.
 */
import { ERROR_KINDS, type ErrorKind } from '../../shared/error-kind.js';
import {
    parseCapabilityEvents,
    serializeCapabilityEvents,
    type CapabilityEvent,
} from '../../shared/capability-event.js';
import { isJsonObject } from '../../shared/json-object.js';
import { parseInputModalityTokens, type InputModalityTokens } from '../../shared/modality-tokens.js';

export type { CapabilityEvent, InputModalityTokens };

export type ReplyOutcome = 'ok' | 'error' | 'stopped' | 'empty';

export const REPLY_OUTCOMES: readonly ReplyOutcome[] = ['ok', 'error', 'stopped', 'empty'];

/** What a reply asked Vertex for; only Priority PayGo exists (standard requests store NULL) */
export type RequestedTier = 'priority';

export const REQUESTED_TIERS: readonly RequestedTier[] = ['priority'];

export interface ToolUsageEntry {
    readonly name: string;
    readonly count: number;
    readonly failed: number;
}

/**
 * This attempt's generate_image calls of one image model, added up. A reply can
 * draw with more than one model, hence one entry per model. `generations` is
 * the number of pictures; the token fields count only the generations that
 * reported usage and are null when none did (call-billed models report none).
 */
export interface ImageGenerationUsage {
    readonly model: string;
    /**
     * The lane that served these generations (the image call's usage-sink
     * route, e.g. `image-hub`, `image-endpoint`, `image-vertex`); absent on
     * entries from before it was recorded and for models without a lane.
     * Entries are kept per model and route, so each is priced at its lane's
     * multiplier.
     */
    readonly route?: string;
    /**
     * The lane's multiplier when the entry was recorded (audit P2-4), set for
     * discounted lanes only. Absent on list-priced lanes and on entries from
     * before the snapshot, which are priced at the multiplier in force.
     */
    readonly costMultiplier?: number;
    readonly generations: number;
    readonly generationsWithUsage: number;
    readonly promptTokens: number | null;
    readonly cachedTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly outputTokens: number | null;
    readonly thoughtsTokens: number | null;
    readonly imageOutputTokens: number | null;
    /** Failed generate_image calls for this model (not counted in generations) */
    readonly failures?: number;
    /** Counts of failed calls keyed by normalized failure kind */
    readonly failureKinds?: Readonly<Record<string, number>>;
}

/** Everything one row stores; `toolUsage` is empty when no tool ran */
export interface ReplyMetricInput {
    readonly chatId: number;
    readonly userMessageId: number;
    readonly firstMessageId: number;
    readonly versionId: number;
    readonly triggerUserId: number | null;
    readonly model: string;
    readonly platform: string;
    readonly route: string | null;
    readonly commandType: string;
    readonly isRetry: boolean;
    readonly startedAt: Date;
    readonly requestStartedAt: Date | null;
    readonly firstChunkAt: Date | null;
    readonly finishedAt: Date;
    readonly outcome: ReplyOutcome;
    readonly errorKind: ErrorKind | null;
    readonly errorSummary: string | null;
    readonly rounds: number | null;
    readonly toolCalls: number;
    readonly toolFailures: number;
    readonly toolUsage: readonly ToolUsageEntry[];
    readonly promptTokens: number | null;
    readonly cachedTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly outputTokens: number | null;
    readonly thoughtsTokens: number | null;
    readonly imageOutputTokens: number | null;
    readonly contextMessages: number | null;
    readonly contextImages: number | null;
    readonly textChars: number | null;
    readonly thinkingChars: number | null;
    readonly hasImage: boolean;
    readonly imageCount: number;
    readonly hasSticker: boolean;
    readonly hasFile: boolean;
    /** Failed round attempts retried automatically; null when there was none */
    readonly roundRetries: number | null;
    /** Set when the Priority PayGo header went out with the requests */
    readonly tierRequested: RequestedTier | null;
    /** Rounds served at the priority tier and their tokens; all null when none was */
    readonly priorityRounds: number | null;
    readonly priorityPromptTokens: number | null;
    readonly priorityCachedTokens: number | null;
    /** Reasoning included, like outputTokens */
    readonly priorityOutputTokens: number | null;
    /**
     * The token part the Hub lanes served (audit P1-7): hub* for the primary
     * Hub lanes (hub, image-hub, large-media), hubSecondary* for the secondary
     * key. Same meaning as the totals (output includes reasoning and image
     * output). A new reply row writes 0 for a class without rounds; NULL marks
     * a row from before the split (priced at list price). Pricing reads them
     * only on rows without the lane excess below (v54-era rows, priced at the
     * multiplier in force). Optional on the input so fixtures and non-reply
     * rows may leave them NULL.
     */
    readonly hubRounds?: number | null;
    readonly hubPromptTokens?: number | null;
    readonly hubCachedTokens?: number | null;
    readonly hubOutputTokens?: number | null;
    readonly hubImageOutputTokens?: number | null;
    readonly hubSecondaryRounds?: number | null;
    readonly hubSecondaryPromptTokens?: number | null;
    readonly hubSecondaryCachedTokens?: number | null;
    readonly hubSecondaryOutputTokens?: number | null;
    readonly hubSecondaryImageOutputTokens?: number | null;
    /**
     * Σ (multiplier − 1) × the part of each discounted lane class, frozen when
     * the row is written (audit P2-4): its list cost is what the multipliers
     * add to the list-price estimate. Fractional, negative for a discount. A
     * new reply row always writes them (0 without a discounted round); NULL
     * marks a row from before the snapshot.
     */
    readonly laneExcessPromptTokens?: number | null;
    readonly laneExcessCachedTokens?: number | null;
    readonly laneExcessOutputTokens?: number | null;
    readonly laneExcessImageOutputTokens?: number | null;
    /** Input tokens per modality summed over the rounds (audit P2-13); null when none reported a breakdown */
    readonly inputModalityTokens?: InputModalityTokens | null;
    /** The largest decoded inline payload one request carried (audit P2-15); null when not measured */
    readonly maxRequestInlineBytes?: number | null;
    /** Rounds carried over from a checkpoint; null when the attempt is not a resume */
    readonly resumedRounds: number | null;
    /** Rounds the checkpoint saved when this attempt failed or stopped; null when none was saved */
    readonly checkpointRounds: number | null;
    /**
     * The thinking-effort columns. Optional on the input so a caller writing a
     * row without them stores NULL (rows from before the feature, fixtures);
     * a stored row always carries them, which the record below states.
     */
    readonly thinkingEffortRequested?: string | null;
    readonly thinkingEffortSent?: string | null;
    readonly thinkingEffortFallback?: string | null;
    /** Optional on input for older fixtures; stored rows always expose an array */
    readonly imageGenerationUsage?: readonly ImageGenerationUsage[];
    readonly catalogVersion?: string | null;
    readonly capabilityEvents?: readonly CapabilityEvent[];
}

export interface ReplyMetricRecord extends ReplyMetricInput {
    readonly id: number;
    readonly hubRounds: number | null;
    readonly hubPromptTokens: number | null;
    readonly hubCachedTokens: number | null;
    readonly hubOutputTokens: number | null;
    readonly hubImageOutputTokens: number | null;
    readonly hubSecondaryRounds: number | null;
    readonly hubSecondaryPromptTokens: number | null;
    readonly hubSecondaryCachedTokens: number | null;
    readonly hubSecondaryOutputTokens: number | null;
    readonly hubSecondaryImageOutputTokens: number | null;
    readonly laneExcessPromptTokens: number | null;
    readonly laneExcessCachedTokens: number | null;
    readonly laneExcessOutputTokens: number | null;
    readonly laneExcessImageOutputTokens: number | null;
    readonly inputModalityTokens: InputModalityTokens | null;
    readonly maxRequestInlineBytes: number | null;
    readonly thinkingEffortRequested: string | null;
    readonly thinkingEffortSent: string | null;
    readonly thinkingEffortFallback: string | null;
    readonly imageGenerationUsage: readonly ImageGenerationUsage[];
    readonly catalogVersion: string | null;
    readonly capabilityEvents: readonly CapabilityEvent[];
}

const integerOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) ? value : null;

/** REAL columns: any finite number, fractions and negatives included */
const finiteOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

/** A stored multiplier: finite and not negative, as the env readers accept */
const multiplierOf = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** SQLite gives 0 / 1; a model instance would give a boolean */
const booleanOf = (value: unknown): boolean => value === true || value === 1;

/** DATE columns come back as `YYYY-MM-DD HH:MM:SS.SSS +00:00` text from raw queries */
export const storedDateOf = (value: unknown): Date | null => {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value !== 'string') return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const outcomeOf = (value: unknown): ReplyOutcome | null =>
    REPLY_OUTCOMES.find((outcome) => outcome === value) ?? null;

const errorKindOf = (value: unknown): ErrorKind | null => ERROR_KINDS.find((kind) => kind === value) ?? null;

const requestedTierOf = (value: unknown): RequestedTier | null =>
    REQUESTED_TIERS.find((tier) => tier === value) ?? null;

const parseFailureKinds = (value: unknown): Readonly<Record<string, number>> | undefined => {
    if (!isJsonObject(value)) return undefined;
    const result: Record<string, number> = {};
    let hasEntry = false;
    for (const [kind, rawCount] of Object.entries(value)) {
        if (kind.length === 0) continue;
        const count = integerOrNull(rawCount);
        if (count !== null && count > 0) {
            result[kind] = count;
            hasEntry = true;
        }
    }
    return hasEntry ? result : undefined;
};

const imageGenerationEntryOf = (value: unknown): ImageGenerationUsage | null => {
    if (!isJsonObject(value) || typeof value.model !== 'string') return null;
    const generations = integerOrNull(value.generations);
    const failures = integerOrNull(value.failures);
    if (generations === null || generations < 0) return null;
    if (failures !== null && failures < 0) return null;
    if (generations === 0 && (failures === null || failures <= 0)) return null;
    const failureKinds = parseFailureKinds(value.failureKinds);
    const costMultiplier = multiplierOf(value.costMultiplier);
    return {
        model: value.model,
        ...(typeof value.route === 'string' && value.route !== '' ? { route: value.route } : {}),
        ...(costMultiplier === undefined ? {} : { costMultiplier }),
        generations,
        generationsWithUsage: integerOrNull(value.generationsWithUsage) ?? 0,
        promptTokens: integerOrNull(value.promptTokens),
        cachedTokens: integerOrNull(value.cachedTokens),
        cacheWriteTokens: integerOrNull(value.cacheWriteTokens),
        outputTokens: integerOrNull(value.outputTokens),
        thoughtsTokens: integerOrNull(value.thoughtsTokens),
        imageOutputTokens: integerOrNull(value.imageOutputTokens),
        ...(failures !== null && failures > 0 ? { failures } : {}),
        ...(failureKinds !== undefined ? { failureKinds } : {}),
    };
};

/** The stored JSON of the attempt's image generations; NULL when it drew nothing */
export const serializeImageGenerationUsage = (
    entries: readonly ImageGenerationUsage[]
): string | null => (entries.length === 0 ? null : JSON.stringify(entries));

export const parseImageGenerationUsage = (value: unknown): ImageGenerationUsage[] => {
    if (typeof value !== 'string' || value === '') return [];
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];
        return parsed.flatMap((entry) => {
            const generation = imageGenerationEntryOf(entry);
            return generation === null ? [] : [generation];
        });
    } catch {
        return [];
    }
};

export { serializeCapabilityEvents };

const toolUsageEntryOf = (value: unknown): ToolUsageEntry | null => {
    if (!isJsonObject(value) || typeof value.name !== 'string') return null;
    const count = integerOrNull(value.count);
    if (count === null) return null;
    return { name: value.name, count, failed: integerOrNull(value.failed) ?? 0 };
};

const parseToolUsage = (value: unknown): ToolUsageEntry[] => {
    if (typeof value !== 'string' || value === '') return [];
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];
        return parsed.flatMap((entry) => {
            const usage = toolUsageEntryOf(entry);
            return usage === null ? [] : [usage];
        });
    } catch {
        return [];
    }
};

/** The stored JSON of toolUsage; NULL when no tool ran */
export const serializeToolUsage = (entries: readonly ToolUsageEntry[]): string | null =>
    entries.length === 0 ? null : JSON.stringify(entries);

/** One raw row; null when a required field is missing or malformed */
export const parseReplyMetricRow = (row: unknown): ReplyMetricRecord | null => {
    if (!isJsonObject(row)) return null;
    const id = integerOrNull(row.id);
    const chatId = integerOrNull(row.chatId);
    const userMessageId = integerOrNull(row.userMessageId);
    const firstMessageId = integerOrNull(row.firstMessageId);
    const versionId = integerOrNull(row.versionId);
    const startedAt = storedDateOf(row.startedAt);
    const finishedAt = storedDateOf(row.finishedAt);
    const outcome = outcomeOf(row.outcome);
    if (
        id === null ||
        chatId === null ||
        userMessageId === null ||
        firstMessageId === null ||
        versionId === null ||
        startedAt === null ||
        finishedAt === null ||
        outcome === null ||
        typeof row.model !== 'string' ||
        typeof row.platform !== 'string' ||
        typeof row.commandType !== 'string'
    ) {
        return null;
    }

    return {
        id,
        chatId,
        userMessageId,
        firstMessageId,
        versionId,
        triggerUserId: integerOrNull(row.triggerUserId),
        model: row.model,
        platform: row.platform,
        route: stringOrNull(row.route),
        commandType: row.commandType,
        isRetry: booleanOf(row.isRetry),
        startedAt,
        requestStartedAt: storedDateOf(row.requestStartedAt),
        firstChunkAt: storedDateOf(row.firstChunkAt),
        finishedAt,
        outcome,
        errorKind: errorKindOf(row.errorKind),
        errorSummary: stringOrNull(row.errorSummary),
        rounds: integerOrNull(row.rounds),
        toolCalls: integerOrNull(row.toolCalls) ?? 0,
        toolFailures: integerOrNull(row.toolFailures) ?? 0,
        toolUsage: parseToolUsage(row.toolUsage),
        promptTokens: integerOrNull(row.promptTokens),
        cachedTokens: integerOrNull(row.cachedTokens),
        cacheWriteTokens: integerOrNull(row.cacheWriteTokens),
        outputTokens: integerOrNull(row.outputTokens),
        thoughtsTokens: integerOrNull(row.thoughtsTokens),
        imageOutputTokens: integerOrNull(row.imageOutputTokens),
        contextMessages: integerOrNull(row.contextMessages),
        contextImages: integerOrNull(row.contextImages),
        textChars: integerOrNull(row.textChars),
        thinkingChars: integerOrNull(row.thinkingChars),
        hasImage: booleanOf(row.hasImage),
        imageCount: integerOrNull(row.imageCount) ?? 0,
        hasSticker: booleanOf(row.hasSticker),
        hasFile: booleanOf(row.hasFile),
        roundRetries: integerOrNull(row.roundRetries),
        tierRequested: requestedTierOf(row.tierRequested),
        priorityRounds: integerOrNull(row.priorityRounds),
        priorityPromptTokens: integerOrNull(row.priorityPromptTokens),
        priorityCachedTokens: integerOrNull(row.priorityCachedTokens),
        priorityOutputTokens: integerOrNull(row.priorityOutputTokens),
        hubRounds: integerOrNull(row.hubRounds),
        hubPromptTokens: integerOrNull(row.hubPromptTokens),
        hubCachedTokens: integerOrNull(row.hubCachedTokens),
        hubOutputTokens: integerOrNull(row.hubOutputTokens),
        hubImageOutputTokens: integerOrNull(row.hubImageOutputTokens),
        hubSecondaryRounds: integerOrNull(row.hubSecondaryRounds),
        hubSecondaryPromptTokens: integerOrNull(row.hubSecondaryPromptTokens),
        hubSecondaryCachedTokens: integerOrNull(row.hubSecondaryCachedTokens),
        hubSecondaryOutputTokens: integerOrNull(row.hubSecondaryOutputTokens),
        hubSecondaryImageOutputTokens: integerOrNull(row.hubSecondaryImageOutputTokens),
        laneExcessPromptTokens: finiteOrNull(row.laneExcessPromptTokens),
        laneExcessCachedTokens: finiteOrNull(row.laneExcessCachedTokens),
        laneExcessOutputTokens: finiteOrNull(row.laneExcessOutputTokens),
        laneExcessImageOutputTokens: finiteOrNull(row.laneExcessImageOutputTokens),
        inputModalityTokens: parseInputModalityTokens(row.inputModalityTokens),
        maxRequestInlineBytes: integerOrNull(row.maxRequestInlineBytes),
        resumedRounds: integerOrNull(row.resumedRounds),
        checkpointRounds: integerOrNull(row.checkpointRounds),
        thinkingEffortRequested: stringOrNull(row.thinkingEffortRequested),
        thinkingEffortSent: stringOrNull(row.thinkingEffortSent),
        thinkingEffortFallback: stringOrNull(row.thinkingEffortFallback),
        imageGenerationUsage: parseImageGenerationUsage(row.imageGenerationUsage),
        catalogVersion: stringOrNull(row.catalogVersion),
        capabilityEvents: parseCapabilityEvents(row.capabilityEvents),
    };
};
