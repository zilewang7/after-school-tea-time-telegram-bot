/**
 * What a reply notes about itself while it runs, for the reply_metrics row
 * its finalize writes (design §6.5). Created with the session; the handlers
 * mark when the request goes out and how big the context was, the stream
 * processor the first chunk, and the platform reports every round's usage
 * into the sink.
 */
import { platformTypeOf } from '../ai/platform-routing.js';
import type { AgentToolUsage, PlatformType, StreamChunk } from '../ai/types.js';
import { createUsageSink } from '../ai/usage/usage-sink.js';
import { routeCostMultiplierOf } from '../config/lane-cost-class.js';
import type { RoundUsage, UsageSink } from '../ai/usage/usage-types.js';
import type { CommandType } from '../db/botResponseDTO.js';
import type { ImageGenerationUsage } from '../db/queries/reply-metric-rows.js';
import {
    MAX_CAPABILITY_EVENTS_PER_ATTEMPT,
    type CapabilityEvent,
} from '../shared/capability-event.js';

export type { CapabilityEvent, ImageGenerationUsage };

/** Structural view of the built context map, keeping services decoupled from reply/context-index. */
export type ContextSizeSource = ReadonlyMap<number, { readonly imageCount: number }>;

export interface ReplyMetricsDraft {
    readonly platform: PlatformType;
    readonly commandType: CommandType;
    /** The session was created: the placeholder went out, the context is still to be built */
    readonly startedAt: Date;
    /** Who caused this attempt: the trigger's author, or whoever pressed retry */
    readonly triggerUserId: number | null;
    /** Right before sendMessage; null while the reply has not sent its request */
    requestStartedAt: Date | null;
    /** The first text or thinking chunk that was not empty */
    firstChunkAt: Date | null;
    /** Messages in the built context; null for image commands, which have none */
    contextMessages: number | null;
    /** Pictures in the built context, or an image command's reference images */
    contextImages: number | null;
    /** Thinking characters as streamed, before the display truncates them */
    thinkingChars: number;
    /** Rounds this attempt carried over from a checkpoint; null when it is not a resume */
    resumedRounds: number | null;
    /**
     * A resume: the tool usage the checkpoint brought along. The session's
     * usage stays cumulative for display; the row counts only what is above it.
     */
    toolUsageBaseline: readonly AgentToolUsage[];
    /** Rounds the checkpoint saved when this attempt failed or stopped; null when none was saved */
    checkpointRounds: number | null;
    /** The chat's thinking level when the attempt started; null = the model default */
    thinkingEffortRequested: string | null;
    /** What the platform actually sent after clamping/fallback; null = nothing explicit */
    thinkingEffortSent: string | null;
    /** The degradation chain, e.g. 'xhigh->high'; null = none */
    thinkingEffortFallback: string | null;
    /**
     * The attempt's successful generate_image calls, per image model. Written
     * by the generate_image tool while the reply runs; stats price them.
     */
    readonly imageGenerations: ImageGenerationUsage[];
    /** Catalog content version active when traits resolved; null if unset */
    catalogVersion: string | null;
    /** Capability contradiction/fallback events observed during the attempt */
    readonly capabilityEvents: CapabilityEvent[];
    /** Passed to the platform with the request */
    readonly usage: UsageSink;
}

export interface ReplyMetricsDraftInput {
    readonly model: string;
    readonly commandType: CommandType;
    readonly triggerUserId: number | null;
}

export const createReplyMetricsDraft = (input: ReplyMetricsDraftInput): ReplyMetricsDraft => {
    let draft!: ReplyMetricsDraft;
    draft = {
        platform: platformTypeOf(input.model),
        commandType: input.commandType,
        startedAt: new Date(),
        triggerUserId: input.triggerUserId,
        requestStartedAt: null,
        firstChunkAt: null,
        contextMessages: null,
        contextImages: null,
        thinkingChars: 0,
        resumedRounds: null,
        toolUsageBaseline: [],
        checkpointRounds: null,
        thinkingEffortRequested: null,
        thinkingEffortSent: null,
        thinkingEffortFallback: null,
        imageGenerations: [],
        catalogVersion: null,
        capabilityEvents: [],
        usage: createUsageSink({
            onCapabilityEvent: (event) => addCapabilityEvent(draft, event),
        }),
    };
    return draft;
};

/** Call right before sendMessage; a failure before this point is a pre-request one */
export const markRequestStarted = (draft: ReplyMetricsDraft): void => {
    draft.requestStartedAt ??= new Date();
};

/** The context buildContext assembled: its messages and their pictures */
export const recordContextSize = (draft: ReplyMetricsDraft, contextIndex: ContextSizeSource): void => {
    draft.contextMessages = contextIndex.size;
    draft.contextImages = [...contextIndex.values()].reduce((sum, entry) => sum + entry.imageCount, 0);
};

/** Image commands build no context: their reference images are all the model sees */
export const recordReferenceImages = (draft: ReplyMetricsDraft, imageCount: number): void => {
    draft.contextMessages = null;
    draft.contextImages = imageCount;
};

/** A token total plus one round's report; null when neither reported the field */
const addReported = (total: number | null, next: number | null): number | null => {
    if (next === null) return total;
    return (total ?? 0) + next;
};

export interface ImageGenerationRecordOutcome {
    /** Present on failed upstream attempts; recorded without incrementing generations */
    readonly failureKind?: string;
    /**
     * The lane that served the call (its usage sink's route, e.g. `image-hub`);
     * null / absent when unknown. Entries are kept per model and route, so the
     * cost applies the lane's multiplier, frozen on the entry by its first
     * successful generation (audit P2-4).
     */
    readonly route?: string | null;
}

/** null and '' both mean the lane is unknown: the entry carries no route */
const routeKeyOf = (route: string | null | undefined): string | undefined =>
    route === null || route === undefined || route === '' ? undefined : route;

/**
 * One generate_image call outcome, added to the entry of its model and route.
 * Successful calls increment `generations` and add token usage; failed calls
 * (with `outcome.failureKind`) increment `failures` and `failureKinds[kind]`
 * without counting as successful generations or affecting billing.
 */
export const recordImageGeneration = (
    draft: ReplyMetricsDraft,
    model: string,
    usage: RoundUsage | null,
    outcome?: ImageGenerationRecordOutcome
): void => {
    const route = routeKeyOf(outcome?.route);
    const index = draft.imageGenerations.findIndex((entry) => entry.model === model && entry.route === route);
    const existing = index === -1 ? undefined : draft.imageGenerations[index];
    // Absent rather than undefined, so an entry without a route serializes as before
    const routeField = route === undefined ? {} : { route };
    // Kept from the entry's first generation; absent on list-priced lanes
    const existingMultiplier = existing?.costMultiplier;
    const existingMultiplierField = existingMultiplier === undefined ? {} : { costMultiplier: existingMultiplier };
    const failureKind = outcome?.failureKind;
    if (failureKind !== undefined) {
        const nextFailureKinds: Record<string, number> = {
            ...existing?.failureKinds,
            [failureKind]: (existing?.failureKinds?.[failureKind] ?? 0) + 1,
        };
        const next: ImageGenerationUsage = {
            model,
            ...routeField,
            ...existingMultiplierField,
            generations: existing?.generations ?? 0,
            generationsWithUsage: existing?.generationsWithUsage ?? 0,
            promptTokens: existing?.promptTokens ?? null,
            cachedTokens: existing?.cachedTokens ?? null,
            cacheWriteTokens: existing?.cacheWriteTokens ?? null,
            outputTokens: existing?.outputTokens ?? null,
            thoughtsTokens: existing?.thoughtsTokens ?? null,
            imageOutputTokens: existing?.imageOutputTokens ?? null,
            failures: (existing?.failures ?? 0) + 1,
            failureKinds: nextFailureKinds,
        };
        if (index === -1) draft.imageGenerations.push(next);
        else draft.imageGenerations.splice(index, 1, next);
        return;
    }

    const costMultiplier = existingMultiplier ?? routeCostMultiplierOf(route);
    const next: ImageGenerationUsage = {
        model,
        ...routeField,
        ...(costMultiplier === undefined ? {} : { costMultiplier }),
        generations: (existing?.generations ?? 0) + 1,
        generationsWithUsage: (existing?.generationsWithUsage ?? 0) + (usage === null ? 0 : 1),
        promptTokens: addReported(existing?.promptTokens ?? null, usage?.promptTokens ?? null),
        cachedTokens: addReported(existing?.cachedTokens ?? null, usage?.cachedTokens ?? null),
        cacheWriteTokens: addReported(existing?.cacheWriteTokens ?? null, usage?.cacheWriteTokens ?? null),
        outputTokens: addReported(existing?.outputTokens ?? null, usage?.outputTokens ?? null),
        thoughtsTokens: addReported(existing?.thoughtsTokens ?? null, usage?.thoughtsTokens ?? null),
        imageOutputTokens: addReported(existing?.imageOutputTokens ?? null, usage?.imageOutputTokens ?? null),
        ...(existing?.failures !== undefined ? { failures: existing.failures } : {}),
        ...(existing?.failureKinds !== undefined ? { failureKinds: existing.failureKinds } : {}),
    };
    if (index === -1) draft.imageGenerations.push(next);
    else draft.imageGenerations.splice(index, 1, next);
};

/**
 * A resume: the rounds the checkpoint brought along and the tool calls they
 * made, both already recorded on the attempt it continues
 */
export const recordResumedRounds = (
    draft: ReplyMetricsDraft,
    rounds: number,
    toolUsageBaseline: readonly AgentToolUsage[] = []
): void => {
    draft.resumedRounds = rounds;
    draft.toolUsageBaseline = toolUsageBaseline.map((usage) => ({ ...usage }));
};

/** A failed or stopped attempt saved a checkpoint holding this many rounds */
export const recordCheckpointRounds = (draft: ReplyMetricsDraft, rounds: number): void => {
    draft.checkpointRounds = rounds;
};

/** What the thinking level resolved to, recorded where the request is built */
export const recordThinkingEffort = (
    draft: ReplyMetricsDraft,
    facts: {
        /** The chat setting as it was when the reply started */
        readonly requested: string | null;
        /** The level actually sent after clamping/fallback; null = nothing explicit went out */
        readonly sent: string | null;
        /** The degradation chain, e.g. 'xhigh->high' */
        readonly fallback?: string | null;
    }
): void => {
    draft.thinkingEffortRequested = facts.requested;
    draft.thinkingEffortSent = facts.sent;
    draft.thinkingEffortFallback = facts.fallback ?? null;
};

/** Record which catalog content version drove this attempt's traits */
export const setCatalogVersion = (draft: ReplyMetricsDraft, version: string | null): void => {
    draft.catalogVersion = version;
};

/** Record one runtime capability contradiction/fallback event on this attempt */
export const addCapabilityEvent = (draft: ReplyMetricsDraft, event: CapabilityEvent): void => {
    if (draft.capabilityEvents.length < MAX_CAPABILITY_EVENTS_PER_ATTEMPT) {
        draft.capabilityEvents.push(event);
    }
};

/**
 * One chunk as the stream processor receives it. Empty text parts do not
 * count as the first chunk: Gemini sends them to carry signatures. A chunk
 * replayed from a checkpoint is no first chunk either (the model sent nothing
 * yet), but its thinking is part of the version and counts.
 */
export const noteStreamChunk = (draft: ReplyMetricsDraft, chunk: StreamChunk): void => {
    if (chunk.type !== 'text' && chunk.type !== 'thinking') return;
    const content = chunk.content ?? '';
    if (content === '') return;
    if (chunk.replay !== true) draft.firstChunkAt ??= new Date();
    if (chunk.type === 'thinking') draft.thinkingChars += content.length;
};
