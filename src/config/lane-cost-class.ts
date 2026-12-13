/**
 * Cost classes of the Gemini lanes (audit P1-7). A reply's rounds can be
 * served by different lanes (the first rounds on the Hub, the rest on own
 * Vertex), so each round reports the lane that served it and the usage sink
 * adds up the token part of each discounted class. Pricing applies a class's
 * env multiplier to that part only; every other lane is billed at list price.
 *
 * - hub: the primary Hub key (`hub`), its image endpoint (`image-hub`) and its
 *   gs:// large-media lane (`large-media`): GEMINI_HUB_COST_MULTIPLIER
 * - hub-secondary: the secondary Hub key: GEMINI_HUB_SECONDARY_COST_MULTIPLIER
 * - list: own Vertex (`vertex-fallback`, `vertex-large-media`, `image-vertex`,
 *   `image-vertex-fallback`), `opencode-go`, the default client (null)
 */
import { match } from 'ts-pattern';
import { getGeminiHubCostMultiplier, getGeminiHubSecondaryCostMultiplier } from './tuning.js';

/** The classes priced at an env multiplier */
export type DiscountedLaneClass = 'hub' | 'hub-secondary';

export type LaneCostClass = DiscountedLaneClass | 'list';

export const DISCOUNTED_LANE_CLASSES: readonly DiscountedLaneClass[] = ['hub', 'hub-secondary'];

/** The cost class of the lane label that served a round; null / undefined = the default client */
export const laneCostClassOf = (route: string | null | undefined): LaneCostClass =>
    match(route)
        .returnType<LaneCostClass>()
        .with('hub', 'image-hub', 'large-media', () => 'hub')
        .with('hub-secondary', () => 'hub-secondary')
        .otherwise(() => 'list');

/** The multiplier of a discounted class over the list price, read from env when pricing */
export const laneCostMultiplierOf = (costClass: DiscountedLaneClass): number =>
    match(costClass)
        .returnType<number>()
        .with('hub', () => getGeminiHubCostMultiplier())
        .with('hub-secondary', () => getGeminiHubSecondaryCostMultiplier())
        .exhaustive();

/** What the rounds one discounted class served add up to */
export interface LaneUsageTotals {
    /** Rounds served, with or without usage */
    readonly rounds: number;
    /** All input, cache hits included */
    readonly promptTokens: number;
    /** The cache-hit part of promptTokens */
    readonly cachedTokens: number;
    /** Billed output, reasoning and image output included */
    readonly outputTokens: number;
    /** The image-modality part of outputTokens */
    readonly imageOutputTokens: number;
}

export const EMPTY_LANE_USAGE: LaneUsageTotals = {
    rounds: 0,
    promptTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    imageOutputTokens: 0,
};

export const addLaneUsage = (first: LaneUsageTotals, second: LaneUsageTotals): LaneUsageTotals => ({
    rounds: first.rounds + second.rounds,
    promptTokens: first.promptTokens + second.promptTokens,
    cachedTokens: first.cachedTokens + second.cachedTokens,
    outputTokens: first.outputTokens + second.outputTokens,
    imageOutputTokens: first.imageOutputTokens + second.imageOutputTokens,
});
