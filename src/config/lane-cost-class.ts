/**
 * Cost classes of the Gemini lanes (audit P1-7, P2-4). A reply's rounds can
 * be served by different lanes (the first rounds on the Hub, the rest on own
 * Vertex), so each round reports the lane that served it and the usage sink
 * adds up the token part of each discounted class. Pricing applies a class's
 * multiplier to that part only; every other lane is billed at list price.
 *
 * - hub: the primary Hub key (`hub`), its image traffic (`image-hub`) and its
 *   gs:// large-media lane (`large-media`): GEMINI_HUB_COST_MULTIPLIER
 * - hub-secondary: the secondary Hub key: GEMINI_HUB_SECONDARY_COST_MULTIPLIER
 * - image-endpoint: the dedicated image endpoint (GEMINI_IMAGE_API_URL):
 *   GEMINI_IMAGE_COST_MULTIPLIER, default 1 (list price)
 * - list: own Vertex (`vertex-fallback`, `vertex-large-media`, `image-vertex`,
 *   `image-vertex-fallback`), `opencode-go`, the default client (null)
 *
 * The multipliers are frozen when a row is written (audit P2-4): a new
 * reply_metrics row stores Σ (multiplier − 1) × lane part as its lane excess,
 * an image entry stores its multiplier, so a later env change re-prices only
 * the rows written before the snapshot existed.
 */
import { match } from 'ts-pattern';
import { getGeminiHubCostMultiplier, getGeminiHubSecondaryCostMultiplier } from './tuning.js';

/** The classes priced at a multiplier of their own */
export type DiscountedLaneClass = 'hub' | 'hub-secondary' | 'image-endpoint';

export type LaneCostClass = DiscountedLaneClass | 'list';

export const DISCOUNTED_LANE_CLASSES: readonly DiscountedLaneClass[] = ['hub', 'hub-secondary', 'image-endpoint'];

/** The cost class of the lane label that served a round; null / undefined = the default client */
export const laneCostClassOf = (route: string | null | undefined): LaneCostClass =>
    match(route)
        .returnType<LaneCostClass>()
        .with('hub', 'image-hub', 'large-media', () => 'hub')
        .with('hub-secondary', () => 'hub-secondary')
        .with('image-endpoint', () => 'image-endpoint')
        .otherwise(() => 'list');

/** List price unless the env says otherwise */
const DEFAULT_IMAGE_ENDPOINT_COST_MULTIPLIER = 1;

/**
 * Cost multiplier of the dedicated image endpoint (GEMINI_IMAGE_API_URL)
 * against list prices. Default 1 (list price), as its old `image` label was
 * billed; bd2c094 briefly folded it into `image-hub` (the Hub multiplier).
 */
export const getGeminiImageEndpointCostMultiplier = (): number => {
    const raw = process.env.GEMINI_IMAGE_COST_MULTIPLIER;
    if (raw === undefined || raw.trim() === '') return DEFAULT_IMAGE_ENDPOINT_COST_MULTIPLIER;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IMAGE_ENDPOINT_COST_MULTIPLIER;
};

/** The multiplier of a discounted class over the list price, as the env says now */
export const laneCostMultiplierOf = (costClass: DiscountedLaneClass): number =>
    match(costClass)
        .returnType<number>()
        .with('hub', () => getGeminiHubCostMultiplier())
        .with('hub-secondary', () => getGeminiHubSecondaryCostMultiplier())
        .with('image-endpoint', () => getGeminiImageEndpointCostMultiplier())
        .exhaustive();

/** The multiplier of the lane label that served a generation; undefined for a list-priced lane */
export const routeCostMultiplierOf = (route: string | null | undefined): number | undefined => {
    const costClass = laneCostClassOf(route);
    return costClass === 'list' ? undefined : laneCostMultiplierOf(costClass);
};

/** The token fields of a lane part, without its round count */
export interface LaneTokens {
    /** All input, cache hits included */
    readonly promptTokens: number;
    /** The cache-hit part of promptTokens */
    readonly cachedTokens: number;
    /** Billed output, reasoning and image output included */
    readonly outputTokens: number;
    /** The image-modality part of outputTokens */
    readonly imageOutputTokens: number;
}

/** What the rounds one discounted class served add up to */
export interface LaneUsageTotals extends LaneTokens {
    /** Rounds served, with or without usage */
    readonly rounds: number;
}

export const EMPTY_LANE_TOKENS: LaneTokens = {
    promptTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    imageOutputTokens: 0,
};

export const EMPTY_LANE_USAGE: LaneUsageTotals = { rounds: 0, ...EMPTY_LANE_TOKENS };

export const addLaneTokens = (first: LaneTokens, second: LaneTokens): LaneTokens => ({
    promptTokens: first.promptTokens + second.promptTokens,
    cachedTokens: first.cachedTokens + second.cachedTokens,
    outputTokens: first.outputTokens + second.outputTokens,
    imageOutputTokens: first.imageOutputTokens + second.imageOutputTokens,
});

export const addLaneUsage = (first: LaneUsageTotals, second: LaneUsageTotals): LaneUsageTotals => ({
    rounds: first.rounds + second.rounds,
    ...addLaneTokens(first, second),
});

/** A lane part with every count scaled by `factor` (fractional: the result is a price weight) */
export const scaleLaneTokens = (lane: LaneTokens, factor: number): LaneTokens => ({
    promptTokens: lane.promptTokens * factor,
    cachedTokens: lane.cachedTokens * factor,
    outputTokens: lane.outputTokens * factor,
    imageOutputTokens: lane.imageOutputTokens * factor,
});

/**
 * Σ (multiplier − 1) × the part of each discounted class, at the multipliers
 * in force now: what a new row stores as its lane excess. Pricing is linear,
 * so the list cost of the excess is exactly what the multipliers add on top
 * of the list-price estimate (negative for a discount). A class without
 * rounds adds nothing.
 */
export const laneExcessAtCurrentMultipliers = (
    lanes: Readonly<Record<DiscountedLaneClass, LaneUsageTotals | null>>
): LaneTokens =>
    DISCOUNTED_LANE_CLASSES.reduce<LaneTokens>((excess, costClass) => {
        const lane = lanes[costClass];
        if (lane === null) return excess;
        return addLaneTokens(excess, scaleLaneTokens(lane, laneCostMultiplierOf(costClass) - 1));
    }, EMPTY_LANE_TOKENS);
