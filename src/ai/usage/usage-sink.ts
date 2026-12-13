/**
 * The per-reply usage collector. A field stays null until some round reports
 * it, then it is the sum of what the rounds reported. Rounds served by a
 * discounted lane are also added to their cost class's lane totals, so pricing
 * can apply each class's multiplier to its own part (audit P1-7). The input
 * split per modality (audit P2-13) and the largest inline payload of one
 * request (audit P2-15) are observed alongside.
 */
import {
    EMPTY_LANE_USAGE,
    addLaneUsage,
    laneCostClassOf,
    type DiscountedLaneClass,
    type LaneUsageTotals,
} from '../../config/lane-cost-class.js';
import {
    MAX_CAPABILITY_EVENTS_PER_ATTEMPT,
    type CapabilityEvent,
} from '../../shared/capability-event.js';
import { addModalityTokenCounts, type ModalityTokenCounts } from '../../shared/modality-tokens.js';
import type {
    PriorityUsageTotals,
    ReplyUsageTotals,
    RoundUsage,
    UsageSink,
} from './usage-types.js';

export interface UsageSinkOptions {
    readonly onCapabilityEvent?: (event: CapabilityEvent) => void;
}

/** The counts that add up; the modality breakdowns are summed per modality instead */
type UsageField = Exclude<keyof RoundUsage, 'promptModalityTokens' | 'cachedModalityTokens'>;

const USAGE_FIELDS: readonly UsageField[] = [
    'promptTokens',
    'cachedTokens',
    'cacheWriteTokens',
    'outputTokens',
    'thoughtsTokens',
    'imageOutputTokens',
];

const addCount = (total: number | null, count: number | null): number | null => {
    if (count === null) return total;
    return (total ?? 0) + count;
};

/** A lane's totals plus one round; a round without usage still counts as served */
const addLaneRound = (lane: LaneUsageTotals | null, usage: RoundUsage | null): LaneUsageTotals =>
    addLaneUsage(lane ?? EMPTY_LANE_USAGE, {
        rounds: 1,
        promptTokens: usage?.promptTokens ?? 0,
        cachedTokens: usage?.cachedTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        imageOutputTokens: usage?.imageOutputTokens ?? 0,
    });

export const createUsageSink = (options?: UsageSinkOptions): UsageSink => {
    const sums: Record<UsageField, number | null> = {
        promptTokens: null,
        cachedTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        thoughtsTokens: null,
        imageOutputTokens: null,
    };
    let rounds = 0;
    let route: string | null = null;
    let roundRetries = 0;
    let tierRequested: 'priority' | null = null;
    let priority: PriorityUsageTotals | null = null;
    let promptModalityTokens: ModalityTokenCounts | null = null;
    let cachedModalityTokens: ModalityTokenCounts | null = null;
    let maxRequestInlineBytes: number | null = null;
    const lanes: Record<DiscountedLaneClass, LaneUsageTotals | null> = {
        hub: null,
        'hub-secondary': null,
        'image-endpoint': null,
    };
    const capabilityEvents: CapabilityEvent[] = [];

    return {
        addRound: (usage, meta) => {
            rounds += 1;
            if (meta?.servedTier === 'priority') {
                // A priority round without usage still counts as a round served
                priority = {
                    rounds: (priority?.rounds ?? 0) + 1,
                    promptTokens: (priority?.promptTokens ?? 0) + (usage?.promptTokens ?? 0),
                    cachedTokens: (priority?.cachedTokens ?? 0) + (usage?.cachedTokens ?? 0),
                    outputTokens: (priority?.outputTokens ?? 0) + (usage?.outputTokens ?? 0),
                };
            }
            const costClass = laneCostClassOf(meta?.route);
            if (costClass !== 'list') lanes[costClass] = addLaneRound(lanes[costClass], usage);
            // The payload went out whether or not the round reported usage
            if (meta?.inlineBytes !== undefined) {
                maxRequestInlineBytes = Math.max(maxRequestInlineBytes ?? 0, meta.inlineBytes);
            }
            if (usage === null) return;
            for (const field of USAGE_FIELDS) {
                sums[field] = addCount(sums[field], usage[field]);
            }
            promptModalityTokens = addModalityTokenCounts(promptModalityTokens, usage.promptModalityTokens ?? null);
            cachedModalityTokens = addModalityTokenCounts(cachedModalityTokens, usage.cachedModalityTokens ?? null);
        },
        setRoute: (lane) => {
            route = lane;
        },
        addRecovery: () => {
            roundRetries += 1;
        },
        setTierRequested: (tier) => {
            tierRequested = tier;
        },
        noteCapabilityEvent: (event) => {
            if (capabilityEvents.length < MAX_CAPABILITY_EVENTS_PER_ATTEMPT) {
                capabilityEvents.push(event);
            }
            options?.onCapabilityEvent?.(event);
        },
        totals: (): ReplyUsageTotals => ({
            ...sums,
            // Absent until a round reports a breakdown, like the round shape
            ...(promptModalityTokens === null ? {} : { promptModalityTokens }),
            ...(cachedModalityTokens === null ? {} : { cachedModalityTokens }),
            rounds,
            route,
            roundRetries,
            tierRequested,
            priority,
            hubLane: lanes.hub,
            hubSecondaryLane: lanes['hub-secondary'],
            imageEndpointLane: lanes['image-endpoint'],
            maxRequestInlineBytes,
            capabilityEvents,
        }),
    };
};
