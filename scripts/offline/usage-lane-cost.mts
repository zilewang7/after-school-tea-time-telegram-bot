/**
 * Offline cases for the per-lane cost split (audit P1-7) and its write-time
 * multiplier snapshot (audit P2-4): each Gemini round reports the lane that
 * served it, the usage sink adds the discounted classes' token parts up,
 * reply_metrics stores them in flat columns, and the cost prices each class's
 * part at its multiplier and the rest at list price. A reply that moved from
 * the Hub to own Vertex is therefore priced per lane whatever its single route
 * label says. A new row freezes the multipliers in force as its lane excess,
 * so a later env change re-prices only v54-era rows (lane parts, no excess);
 * rows from before the split stay at list price. In-reply image generations
 * keep their lane and multiplier per entry. The dedicated image endpoint has
 * a label and a multiplier of its own (`image-endpoint`,
 * GEMINI_IMAGE_COST_MULTIPLIER, default 1).
 *
 * Run: npx tsx scripts/offline/usage-lane-cost.mts
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import { createUnusedApi } from './fake-telegram.mts';
import {
    collectText,
    jsonEvent,
    makeHubClient,
    makeVertexClient,
    PIXEL_PNG_BASE64,
    quietRun,
    sseParts,
    sseText,
    startScriptedStub,
    userMessages,
} from './support/gemini-hub-stubs.mts';
import type { PlatformConfig, StreamChunk, UnifiedMessage } from '../../src/ai/types.js';
import type { RoundUsage, UsageSink } from '../../src/ai/usage/usage-types.js';
import type { ModelPrice } from '../../src/config/model-pricing.js';
import type { ReplyMetricInput, ReplyMetricRecord } from '../../src/db/queries/reply-metrics.js';
import type { ReplyMetricsDraft } from '../../src/services/reply-metrics-draft.js';

await setupOfflineDb();
const { QueryTypes } = await import('@sequelize/core');
const { sequelize } = await import('../../src/db/config.js');
const { MIGRATION_STEPS } = await import('../../src/db/schema-migrations.js');
const { createUsageSink } = await import('../../src/ai/usage/usage-sink.js');
const { getGeminiImageEndpointCostMultiplier, laneCostClassOf } = await import('../../src/config/lane-cost-class.js');
const { GeminiPlatform } = await import('../../src/ai/platforms/gemini-platform.js');
const { formatViaLabel } = await import('../../src/ai/platforms/gemini/gemini-usage-log.js');
const { GEMINI_IMAGE_MODEL } = await import('../../src/config/models.js');
const { aggregateUsageByModelRoute, findReplyMetricsByReply, insertReplyMetric } = await import(
    '../../src/db/queries/reply-metrics.js'
);
const { createReplyMetricsDraft, recordImageGeneration } = await import('../../src/services/reply-metrics-draft.js');
const { recordGenerationMetric, recordReplyMetric } = await import('../../src/services/reply-metric-record.js');
const { imageGenerationCostUsd, imageGenerationEntryCost, priceUsageGroup, replyRowUsageGroup } = await import(
    '../../src/services/usage-cost.js'
);
const { createGenerateImageTool } = await import('../../src/reply/tools/generate-image-tool.js');
const { createReplyMediaState } = await import('../../src/reply/tools/reply-media-state.js');

const json = (value: unknown): string => JSON.stringify(value);

/** Close enough for float sums of prices */
const near = (actual: number | null, expected: number): boolean =>
    actual !== null && Math.abs(actual - expected) < 1e-12;

const HUB_MULTIPLIER = 0.15;
const SECONDARY_MULTIPLIER = 0.5;
const IMAGE_ENDPOINT_MULTIPLIER = 0.4;

/** A price of the test's own, so no case depends on the dated seed table */
const PRICE: ModelPrice = {
    inputPerM: 2,
    cachedInputPerM: 0.5,
    outputPerM: 10,
    imageOutputPerM: 30,
    sourceUrl: 'offline',
    checkedOn: '2026-12-13',
};

/** The list cost of one part at PRICE, written out independently of usage-cost.ts */
const listCostOf = (part: { prompt: number; cached: number; output: number; imageOutput?: number }): number => {
    const imageOutput = part.imageOutput ?? 0;
    return (
        ((part.prompt - part.cached) * PRICE.inputPerM +
            part.cached * PRICE.cachedInputPerM +
            (part.output - imageOutput) * PRICE.outputPerM +
            imageOutput * (PRICE.imageOutputPerM ?? PRICE.outputPerM)) /
        1_000_000
    );
};

const round = (promptTokens: number, cachedTokens: number, outputTokens: number, imageOutputTokens: number | null = null): RoundUsage => ({
    promptTokens,
    cachedTokens,
    cacheWriteTokens: null,
    outputTokens,
    thoughtsTokens: null,
    imageOutputTokens,
});

/** Run `body` with these env values, then put the old ones back */
const withEnv = async <T,>(values: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> => {
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    const apply = (entries: Record<string, string | undefined>): void => {
        for (const [key, value] of Object.entries(entries)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
    apply(values);
    try {
        return await body();
    } finally {
        apply(previous);
    }
};

const MULTIPLIER_ENV = {
    GEMINI_HUB_COST_MULTIPLIER: String(HUB_MULTIPLIER),
    GEMINI_HUB_SECONDARY_COST_MULTIPLIER: String(SECONDARY_MULTIPLIER),
    GEMINI_IMAGE_COST_MULTIPLIER: String(IMAGE_ENDPOINT_MULTIPLIER),
};

/** No multiplier set: every class at list price */
const LIST_ENV = {
    GEMINI_HUB_COST_MULTIPLIER: undefined,
    GEMINI_HUB_SECONDARY_COST_MULTIPLIER: undefined,
    GEMINI_IMAGE_COST_MULTIPLIER: undefined,
};

/** Different multipliers than the ones a row was written with */
const LATER_ENV = {
    GEMINI_HUB_COST_MULTIPLIER: '0.5',
    GEMINI_HUB_SECONDARY_COST_MULTIPLIER: '1',
    GEMINI_IMAGE_COST_MULTIPLIER: '2',
};

const draftFor = (): ReplyMetricsDraft =>
    createReplyMetricsDraft({ model: 'gemini-4-hydrogen', commandType: 'chat', triggerUserId: null });

/** Finalize the draft the way a reply does, and read the stored row back */
const storeDraft = async (chatId: number, draft: ReplyMetricsDraft): Promise<ReplyMetricRecord> => {
    const firstMessageId = takeMessageId();
    await recordReplyMetric(
        {
            chatId,
            userMessageId: firstMessageId - 1,
            firstMessageId,
            model: 'gemini-4-hydrogen',
            isRetry: false,
            textBuffer: '好的',
            deliveredImages: [],
            metrics: draft,
        },
        { versionId: 1, errorMessage: undefined, errorKind: undefined, wasStoppedByUser: false, finishedAt: new Date() }
    );
    const [row] = await findReplyMetricsByReply(chatId, firstMessageId);
    if (row === undefined) throw new Error('the reply row was not stored');
    return row;
};

/** A stored row written without the lane columns, as rows from before the split are */
const legacyInput = (chatId: number, fields: Partial<ReplyMetricInput>): ReplyMetricInput => {
    const firstMessageId = takeMessageId();
    return {
        chatId,
        userMessageId: firstMessageId - 1,
        firstMessageId,
        versionId: 1,
        triggerUserId: null,
        model: 'gemini-4-hydrogen',
        platform: 'gemini',
        route: 'hub',
        commandType: 'chat',
        isRetry: false,
        startedAt: new Date(Date.now() - 60_000),
        requestStartedAt: null,
        firstChunkAt: null,
        finishedAt: new Date(),
        outcome: 'ok',
        errorKind: null,
        errorSummary: null,
        rounds: 1,
        toolCalls: 0,
        toolFailures: 0,
        toolUsage: [],
        promptTokens: 1_000,
        cachedTokens: 0,
        cacheWriteTokens: null,
        outputTokens: 100,
        thoughtsTokens: null,
        imageOutputTokens: null,
        contextMessages: 1,
        contextImages: 0,
        textChars: 2,
        thinkingChars: 0,
        hasImage: false,
        imageCount: 0,
        hasSticker: false,
        hasFile: false,
        roundRetries: null,
        tierRequested: null,
        priorityRounds: null,
        priorityPromptTokens: null,
        priorityCachedTokens: null,
        priorityOutputTokens: null,
        resumedRounds: null,
        checkpointRounds: null,
        ...fields,
    };
};

const rowCostOf = (row: ReplyMetricRecord): number | null => priceUsageGroup(replyRowUsageGroup(row), PRICE).costUsd;

// ---- the image model of the generate_image cases: a stub that serves on one lane ----

const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=',
    'base64'
);

/** Answers with one picture after reporting its round on `lane`, as the Gemini platform does */
const imageModelOn = (lane: string | null, usage: RoundUsage) => {
    const sinks: UsageSink[] = [];
    const sendMessage = async (messages: UnifiedMessage[], config: PlatformConfig): Promise<AsyncIterable<StreamChunk>> => {
        void messages;
        const sink = config.usageSink;
        if (sink !== undefined) {
            sinks.push(sink);
            if (lane !== null) sink.setRoute(lane);
            sink.addRound(usage, { route: lane });
        }
        return (async function* (): AsyncGenerator<StreamChunk> {
            yield { type: 'image', imageData: PNG_BYTES, imageMimeType: 'image/png' };
            yield { type: 'done', rawResponse: { candidates: [{ finishReason: 'STOP' }] } };
        })();
    };
    return { sendMessage, sinks };
};

const drawOnce = async (draft: ReplyMetricsDraft, model: ReturnType<typeof imageModelOn>): Promise<void> => {
    const tool = createGenerateImageTool(
        {
            chatId: OFFLINE_CHAT_ID,
            chatTitle: '测试群',
            triggerMessageId: 1,
            requester: { userId: 7001, name: '张三' },
            contextIndex: new Map(),
            signal: new AbortController().signal,
            api: createUnusedApi(),
        },
        createReplyMediaState(),
        {
            dependencies: {
                sendMessage: model.sendMessage,
                loadMessageImages: async () => [],
                loadAnimationFrame: async () => null,
                fetchImage: async () => ({ ok: false, error: 'offline: no network' }),
            },
            recordImageGeneration: (imageModel, usage, outcome) => recordImageGeneration(draft, imageModel, usage, outcome),
            generationOptions: { retryDelayMs: 0 },
        }
    );
    const original = console.log;
    // The tool logs every generation; keep the case output to its assertions
    console.log = (...args: unknown[]): void => {
        void args;
    };
    try {
        const result = await tool.execute({ prompt: '一只猫' }, new AbortController().signal);
        if (result.isError === true) throw new Error(`the generation failed: ${json(result.content)}`);
    } finally {
        console.log = original;
    }
};

const IMAGE_USAGE = round(40, 0, 1_774, 1_120);

/** A v54-era input: lane parts written, no lane excess (the multiplier snapshot did not exist yet) */
const v54Input = (chatId: number, fields: Partial<ReplyMetricInput>): ReplyMetricInput =>
    legacyInput(chatId, {
        hubRounds: 0,
        hubPromptTokens: 0,
        hubCachedTokens: 0,
        hubOutputTokens: 0,
        hubImageOutputTokens: 0,
        hubSecondaryRounds: 0,
        hubSecondaryPromptTokens: 0,
        hubSecondaryCachedTokens: 0,
        hubSecondaryOutputTokens: 0,
        hubSecondaryImageOutputTokens: 0,
        ...fields,
    });

const storeInput = async (input: ReplyMetricInput): Promise<ReplyMetricRecord> => {
    await insertReplyMetric(input);
    const [row] = await findReplyMetricsByReply(input.chatId, input.firstMessageId);
    if (row === undefined) throw new Error('the row was not stored');
    return row;
};

/** A stub image endpoint answering one picture, non-streaming as the relay does */
const imageEndpointStub = await startScriptedStub((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(jsonEvent([{ inlineData: { mimeType: 'image/png', data: PIXEL_PNG_BASE64 } }, { text: 'drawn' }]));
});
const hubStub = await startScriptedStub(sseText('from-hub'));
const vertexStub = await startScriptedStub(sseText('from-vertex'));

// ---- cases ----

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'lane labels map to their cost class: hub, hub-secondary, image-endpoint, everything else at list price',
        body: async () => {
            for (const label of ['hub', 'image-hub', 'large-media']) {
                expect(laneCostClassOf(label) === 'hub', `${label} is the hub class`);
            }
            expect(laneCostClassOf('hub-secondary') === 'hub-secondary', 'hub-secondary is its own class');
            expect(laneCostClassOf('image-endpoint') === 'image-endpoint', 'the dedicated image endpoint is its own class');
            const listLabels = [
                'vertex-fallback',
                'vertex-large-media',
                'image-vertex',
                'image-vertex-fallback',
                'opencode-go',
                'image',
                null,
                undefined,
            ];
            for (const label of listLabels) {
                expect(laneCostClassOf(label) === 'list', `${String(label)} is list price`);
            }
        },
    },
    {
        name: 'GEMINI_IMAGE_COST_MULTIPLIER: default 1, a valid value is read, garbage and negatives fall back to 1',
        body: async () => {
            await withEnv({ GEMINI_IMAGE_COST_MULTIPLIER: undefined }, async () => {
                expect(getGeminiImageEndpointCostMultiplier() === 1, 'unset: list price');
            });
            const readings: [string, number][] = [
                ['0.4', 0.4],
                ['0', 0],
                ['  ', 1],
                ['abc', 1],
                ['-2', 1],
                ['Infinity', 1],
            ];
            for (const [raw, expected] of readings) {
                await withEnv({ GEMINI_IMAGE_COST_MULTIPLIER: raw }, async () => {
                    const read = getGeminiImageEndpointCostMultiplier();
                    expect(read === expected, `${json(raw)} reads ${expected} (got ${read})`);
                });
            }
        },
    },
    {
        name: 'the usage sink splits rounds per cost class and keeps the totals whole',
        body: async () => {
            const sink = createUsageSink();
            sink.addRound(round(1_000, 200, 100), { route: 'hub' });
            sink.addRound(round(1_200, 900, 50), { route: 'large-media' });
            sink.addRound(null, { route: 'hub' });
            sink.addRound(round(300, 0, 40, 30), { route: 'image-hub' });
            sink.addRound(round(500, 0, 20), { route: 'hub-secondary' });
            sink.addRound(round(3_000, 1_000, 300), { route: 'vertex-fallback' });
            sink.addRound(round(80, 0, 1_200, 1_120), { route: 'image-endpoint' });
            sink.addRound(round(10, 0, 1));
            sink.setRoute('vertex-fallback');
            const totals = sink.totals();
            expect(
                totals.rounds === 8 &&
                    totals.promptTokens === 6_090 &&
                    totals.cachedTokens === 2_100 &&
                    totals.outputTokens === 1_711 &&
                    totals.route === 'vertex-fallback',
                `the totals keep every round (got ${json(totals)})`
            );
            expect(
                json(totals.hubLane) ===
                    json({ rounds: 4, promptTokens: 2_500, cachedTokens: 1_100, outputTokens: 190, imageOutputTokens: 30 }),
                `hub, large-media and image-hub add to the hub class, the empty round counted (got ${json(totals.hubLane)})`
            );
            expect(
                json(totals.hubSecondaryLane) ===
                    json({ rounds: 1, promptTokens: 500, cachedTokens: 0, outputTokens: 20, imageOutputTokens: 0 }),
                `hub-secondary has its own part (got ${json(totals.hubSecondaryLane)})`
            );
            expect(
                json(totals.imageEndpointLane) ===
                    json({ rounds: 1, promptTokens: 80, cachedTokens: 0, outputTokens: 1_200, imageOutputTokens: 1_120 }),
                `image-endpoint has its own part, not the Hub's (got ${json(totals.imageEndpointLane)})`
            );

            const vertexOnly = createUsageSink();
            vertexOnly.addRound(round(100, 0, 10), { route: 'vertex-fallback' });
            vertexOnly.addRound(round(100, 0, 10));
            expect(
                vertexOnly.totals().hubLane === null &&
                    vertexOnly.totals().hubSecondaryLane === null &&
                    vertexOnly.totals().imageEndpointLane === null,
                'a reply without discounted rounds has no lane part'
            );
        },
    },
    {
        name: 'a reply that moved from the Hub to own Vertex: the Hub part at the multiplier frozen when it was written',
        body: async () => {
            const chatId = -1006600000001;
            const draft = draftFor();
            draft.usage.setRoute('hub');
            draft.usage.addRound(round(400_000, 100_000, 2_000), { route: 'hub' });
            draft.usage.addRound(round(500_000, 300_000, 3_000), { route: 'hub' });
            draft.usage.setRoute('vertex-fallback');
            draft.usage.addRound(round(600_000, 400_000, 5_000), { route: 'vertex-fallback' });
            const row = await withEnv(MULTIPLIER_ENV, () => storeDraft(chatId, draft));

            expect(
                row.route === 'vertex-fallback' &&
                    row.hubRounds === 2 &&
                    row.hubPromptTokens === 900_000 &&
                    row.hubCachedTokens === 400_000 &&
                    row.hubOutputTokens === 5_000 &&
                    row.hubImageOutputTokens === 0,
                `the row keeps the last lane as its label and the Hub part in the columns (got ${json(row)})`
            );
            expect(
                row.hubSecondaryRounds === 0 &&
                    row.hubSecondaryPromptTokens === 0 &&
                    row.hubSecondaryOutputTokens === 0,
                'a class without rounds is written as 0, not NULL'
            );
            const excessFactor = HUB_MULTIPLIER - 1;
            expect(
                near(row.laneExcessPromptTokens, 900_000 * excessFactor) &&
                    near(row.laneExcessCachedTokens, 400_000 * excessFactor) &&
                    near(row.laneExcessOutputTokens, 5_000 * excessFactor) &&
                    row.laneExcessImageOutputTokens === 0,
                `the row freezes (multiplier - 1) x the Hub part (got ${json([
                    row.laneExcessPromptTokens,
                    row.laneExcessCachedTokens,
                    row.laneExcessOutputTokens,
                    row.laneExcessImageOutputTokens,
                ])})`
            );

            const hubPart = listCostOf({ prompt: 900_000, cached: 400_000, output: 5_000 });
            const vertexPart = listCostOf({ prompt: 600_000, cached: 400_000, output: 5_000 });
            const expected = hubPart * HUB_MULTIPLIER + vertexPart;
            for (const [label, env] of [
                ['the env it was written with', MULTIPLIER_ENV],
                ['no multiplier set any more', LIST_ENV],
                ['a different multiplier', LATER_ENV],
            ] as const) {
                await withEnv(env, async () => {
                    const cost = rowCostOf(row);
                    expect(near(cost, expected), `${label}: hub part x ${HUB_MULTIPLIER} + vertex part x 1 (got ${cost}, want ${expected})`);
                });
            }
        },
    },
    {
        name: 'a row written without multipliers stays at list price when the env sets one later',
        body: async () => {
            const chatId = -1006600000011;
            const draft = draftFor();
            draft.usage.setRoute('hub');
            draft.usage.addRound(round(1_000_000, 0, 0), { route: 'hub' });
            const row = await withEnv(LIST_ENV, () => storeDraft(chatId, draft));
            expect(
                row.hubPromptTokens === 1_000_000 && row.laneExcessPromptTokens === 0 && row.laneExcessOutputTokens === 0,
                `a multiplier of 1 freezes an excess of 0, not NULL (got ${json(row.laneExcessPromptTokens)})`
            );
            await withEnv(MULTIPLIER_ENV, async () => {
                const cost = rowCostOf(row);
                expect(near(cost, 2), `1M input at list $2, the later multiplier ignored (got ${cost})`);
            });
        },
    },
    {
        name: 'the secondary Hub part takes its own multiplier, next to the primary one',
        body: async () => {
            const chatId = -1006600000002;
            const draft = draftFor();
            draft.usage.addRound(round(200_000, 0, 1_000), { route: 'hub-secondary' });
            draft.usage.addRound(round(300_000, 100_000, 2_000), { route: 'hub' });
            draft.usage.addRound(round(400_000, 200_000, 3_000), { route: 'vertex-fallback' });
            draft.usage.setRoute('vertex-fallback');
            const row = await withEnv(MULTIPLIER_ENV, () => storeDraft(chatId, draft));

            const secondaryPart = listCostOf({ prompt: 200_000, cached: 0, output: 1_000 });
            const hubPart = listCostOf({ prompt: 300_000, cached: 100_000, output: 2_000 });
            const vertexPart = listCostOf({ prompt: 400_000, cached: 200_000, output: 3_000 });
            await withEnv(LATER_ENV, async () => {
                const cost = rowCostOf(row);
                const expected = secondaryPart * SECONDARY_MULTIPLIER + hubPart * HUB_MULTIPLIER + vertexPart;
                expect(near(cost, expected), `each part at its own frozen multiplier (got ${cost}, want ${expected})`);
            });

            // A reply served by the secondary key alone: its cost is the secondary multiplier x list
            const secondaryOnly = draftFor();
            secondaryOnly.usage.setRoute('hub-secondary');
            secondaryOnly.usage.addRound(round(1_000_000, 0, 0), { route: 'hub-secondary' });
            const secondaryRow = await withEnv(MULTIPLIER_ENV, () => storeDraft(chatId, secondaryOnly));
            const cost = rowCostOf(secondaryRow);
            expect(near(cost, 2 * SECONDARY_MULTIPLIER), `1M input at $2 x ${SECONDARY_MULTIPLIER} (got ${cost})`);
        },
    },
    {
        name: 'the dedicated image endpoint: its own excess at GEMINI_IMAGE_COST_MULTIPLIER, list price by default',
        body: async () => {
            const chatId = -1006600000012;
            const drawOnEndpoint = (): ReplyMetricsDraft => {
                const draft = createReplyMetricsDraft({ model: GEMINI_IMAGE_MODEL, commandType: 'picbanana', triggerUserId: null });
                draft.usage.setRoute('image-endpoint');
                draft.usage.addRound(round(100_000, 0, 2_000, 1_500), { route: 'image-endpoint' });
                return draft;
            };
            const discounted = await withEnv(MULTIPLIER_ENV, () => storeDraft(chatId, drawOnEndpoint()));
            const factor = IMAGE_ENDPOINT_MULTIPLIER - 1;
            expect(
                discounted.route === 'image-endpoint' &&
                    discounted.hubRounds === 0 &&
                    discounted.hubPromptTokens === 0 &&
                    near(discounted.laneExcessPromptTokens, 100_000 * factor) &&
                    near(discounted.laneExcessOutputTokens, 2_000 * factor) &&
                    near(discounted.laneExcessImageOutputTokens, 1_500 * factor),
                `not the Hub part; its excess uses the image endpoint multiplier (got ${json(discounted)})`
            );
            const endpointPart = listCostOf({ prompt: 100_000, cached: 0, output: 2_000, imageOutput: 1_500 });
            await withEnv(LATER_ENV, async () => {
                const cost = rowCostOf(discounted);
                expect(
                    near(cost, endpointPart * IMAGE_ENDPOINT_MULTIPLIER),
                    `priced at the frozen ${IMAGE_ENDPOINT_MULTIPLIER}x (got ${cost}, want ${endpointPart * IMAGE_ENDPOINT_MULTIPLIER})`
                );
            });

            const atDefault = await withEnv(LIST_ENV, () => storeDraft(chatId, drawOnEndpoint()));
            expect(atDefault.laneExcessPromptTokens === 0, 'unset: an excess of 0');
            await withEnv(MULTIPLIER_ENV, async () => {
                const cost = rowCostOf(atDefault);
                expect(near(cost, endpointPart), `and list price for good (got ${cost})`);
            });
        },
    },
    {
        name: 'a v54-era row (lane parts, no excess) is priced at the multiplier in force; a row from before the split at list',
        body: async () => {
            const chatId = -1006600000003;
            const legacy = await storeInput(legacyInput(chatId, { route: 'hub', promptTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 }));
            expect(
                legacy.hubRounds === null && legacy.hubPromptTokens === null && legacy.laneExcessPromptTokens === null,
                `the lane columns read back NULL (got ${json(legacy)})`
            );
            const v54 = await storeInput(
                v54Input(chatId, {
                    route: 'hub',
                    promptTokens: 1_000_000,
                    cachedTokens: 0,
                    outputTokens: 0,
                    hubRounds: 1,
                    hubPromptTokens: 1_000_000,
                })
            );
            expect(v54.hubPromptTokens === 1_000_000 && v54.laneExcessPromptTokens === null, 'the v54 row has no excess');
            for (const [multiplier, env] of [
                [HUB_MULTIPLIER, MULTIPLIER_ENV],
                [0.5, LATER_ENV],
                [1, LIST_ENV],
            ] as const) {
                await withEnv(env, async () => {
                    expect(near(rowCostOf(legacy), 2), `before the split: list $2 whatever the env (got ${rowCostOf(legacy)})`);
                    expect(near(rowCostOf(v54), 2 * multiplier), `v54: $2 x ${multiplier} (got ${rowCostOf(v54)})`);
                    const [group] = await aggregateUsageByModelRoute({ since: new Date(0), chatId });
                    const aggregated = group === undefined ? null : priceUsageGroup(group, PRICE).costUsd;
                    expect(
                        group?.route === 'hub' && near(aggregated, 2 + 2 * multiplier),
                        `the aggregate prices both the same way (got ${json(group)}, ${aggregated})`
                    );
                });
            }
        },
    },
    {
        name: 'the SQL aggregate: frozen excess summed, v54 lane parts only from unsnapshotted rows, no lane priced twice',
        body: async () => {
            const chatId = -1006600000004;
            const first = draftFor();
            first.usage.addRound(round(100_000, 20_000, 1_000), { route: 'hub' });
            first.usage.addRound(round(200_000, 50_000, 2_000), { route: 'vertex-fallback' });
            first.usage.setRoute('vertex-fallback');
            const second = draftFor();
            second.usage.addRound(round(300_000, 0, 3_000), { route: 'hub-secondary' });
            second.usage.addRound(round(400_000, 100_000, 4_000, 500), { route: 'hub' });
            second.usage.setRoute('vertex-fallback');
            const rows = await withEnv(MULTIPLIER_ENV, async () => [
                await storeDraft(chatId, first),
                await storeDraft(chatId, second),
            ]);

            // Same group: a row from before the split, a v54 row without usage, a v54 row with usage
            rows.push(
                await storeInput(
                    legacyInput(chatId, { route: 'vertex-fallback', promptTokens: 50_000, cachedTokens: 0, outputTokens: 500 })
                )
            );
            rows.push(
                await storeInput(
                    v54Input(chatId, {
                        route: 'vertex-fallback',
                        outcome: 'error',
                        promptTokens: null,
                        outputTokens: null,
                        hubRounds: 1,
                        hubPromptTokens: 9_999,
                        hubOutputTokens: 99,
                    })
                )
            );
            rows.push(
                await storeInput(
                    v54Input(chatId, {
                        route: 'vertex-fallback',
                        promptTokens: 600_000,
                        cachedTokens: 50_000,
                        outputTokens: 6_000,
                        hubRounds: 2,
                        hubPromptTokens: 250_000,
                        hubCachedTokens: 50_000,
                        hubOutputTokens: 2_500,
                    })
                )
            );

            const groups = await aggregateUsageByModelRoute({ since: new Date(0), chatId });
            const [group] = groups;
            expect(groups.length === 1 && group?.route === 'vertex-fallback', `one group (got ${json(groups)})`);
            if (group === undefined) return;
            expect(
                json(group.hubLane) ===
                    json({ rounds: 3, promptTokens: 250_000, cachedTokens: 50_000, outputTokens: 2_500, imageOutputTokens: 0 }),
                `hub: only the v54 rows, rounds of both, tokens of the one with usage (got ${json(group.hubLane)})`
            );
            expect(
                json(group.hubSecondaryLane) ===
                    json({ rounds: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0, imageOutputTokens: 0 }),
                `the snapshotted secondary part is not summed again (got ${json(group.hubSecondaryLane)})`
            );
            const hubFactor = HUB_MULTIPLIER - 1;
            const secondaryFactor = SECONDARY_MULTIPLIER - 1;
            expect(
                near(group.laneExcess.promptTokens, 500_000 * hubFactor + 300_000 * secondaryFactor) &&
                    near(group.laneExcess.cachedTokens, 120_000 * hubFactor) &&
                    near(group.laneExcess.outputTokens, 5_000 * hubFactor + 3_000 * secondaryFactor) &&
                    near(group.laneExcess.imageOutputTokens, 500 * hubFactor),
                `the frozen excess of the snapshotted rows (got ${json(group.laneExcess)})`
            );

            const listTotal = listCostOf({ prompt: 1_650_000, cached: 220_000, output: 16_500, imageOutput: 500 });
            const snapshotted =
                hubFactor * listCostOf({ prompt: 500_000, cached: 120_000, output: 5_000, imageOutput: 500 }) +
                secondaryFactor * listCostOf({ prompt: 300_000, cached: 0, output: 3_000 });
            const v54HubPart = listCostOf({ prompt: 250_000, cached: 50_000, output: 2_500 });
            for (const [queryMultiplier, env] of [
                [HUB_MULTIPLIER, MULTIPLIER_ENV],
                [0.5, LATER_ENV],
            ] as const) {
                await withEnv(env, async () => {
                    const aggregated = priceUsageGroup(group, PRICE).costUsd;
                    const perRow = rows.reduce((sum, row) => sum + (rowCostOf(row) ?? 0), 0);
                    expect(near(aggregated, perRow), `the aggregate prices like the rows added up (got ${aggregated}, want ${perRow})`);
                    const expected = listTotal + snapshotted + (queryMultiplier - 1) * v54HubPart;
                    expect(
                        near(aggregated, expected),
                        `at ${queryMultiplier}x now: the snapshot as written, the v54 part at ${queryMultiplier}x (got ${aggregated}, want ${expected})`
                    );
                });
            }
        },
    },
    {
        name: 'generate_image keeps the lane and its multiplier per entry: image-hub frozen at the Hub multiplier, image-vertex at list',
        body: async () => {
            const chatId = -1006600000005;
            const draft = draftFor();
            const hubModel = imageModelOn('image-hub', IMAGE_USAGE);
            const vertexModel = imageModelOn('image-vertex', IMAGE_USAGE);
            const unroutedModel = imageModelOn(null, IMAGE_USAGE);
            await withEnv(MULTIPLIER_ENV, async () => {
                await drawOnce(draft, hubModel);
                await drawOnce(draft, hubModel);
                await drawOnce(draft, vertexModel);
                await drawOnce(draft, unroutedModel);
            });

            const entries = draft.imageGenerations;
            expect(
                json(entries.map((entry) => [entry.route ?? null, entry.generations, entry.costMultiplier ?? null])) ===
                    json([
                        ['image-hub', 2, HUB_MULTIPLIER],
                        ['image-vertex', 1, null],
                        [null, 1, null],
                    ]),
                `one entry per model and route, the multiplier only on the discounted one (got ${json(entries)})`
            );
            expect(
                entries[2] !== undefined && !Object.hasOwn(entries[2], 'route') && !Object.hasOwn(entries[2], 'costMultiplier'),
                'an entry without a lane carries no route and no multiplier key, as before'
            );

            const row = await storeDraft(chatId, draft);
            expect(
                json(row.imageGenerationUsage.map((entry) => [entry.route ?? null, entry.costMultiplier ?? null])) ===
                    json([
                        ['image-hub', HUB_MULTIPLIER],
                        ['image-vertex', null],
                        [null, null],
                    ]),
                `the routes and the multiplier survive the JSON column (got ${json(row.imageGenerationUsage)})`
            );
            expect(
                json(row.imageGenerationUsage) === json(draft.imageGenerations),
                'the stored entries read back byte for byte, key order included'
            );
            const [hubEntry, vertexEntry, unroutedEntry] = row.imageGenerationUsage;
            if (hubEntry === undefined || vertexEntry === undefined || unroutedEntry === undefined) return;

            await withEnv(LATER_ENV, async () => {
                const hubCost = imageGenerationEntryCost(row, hubEntry).costUsd;
                const vertexCost = imageGenerationEntryCost(row, vertexEntry).costUsd;
                const unroutedCost = imageGenerationEntryCost(row, unroutedEntry).costUsd;
                expect(vertexCost !== null && vertexCost > 0, `the image model is priced (got ${vertexCost})`);
                if (vertexCost === null) return;
                expect(near(unroutedCost, vertexCost), `no route = list price, like image-vertex (got ${unroutedCost})`);
                expect(
                    near(hubCost, 2 * vertexCost * HUB_MULTIPLIER),
                    `two image-hub generations at the frozen ${HUB_MULTIPLIER}x (got ${hubCost}, want ${2 * vertexCost * HUB_MULTIPLIER})`
                );
                const rowImageCost = imageGenerationCostUsd(row).costUsd;
                expect(
                    near(rowImageCost, 2 * vertexCost * HUB_MULTIPLIER + 2 * vertexCost),
                    `the row's image cost adds the entries (got ${rowImageCost})`
                );
            });
            expect(GEMINI_IMAGE_MODEL === hubEntry.model, 'the entries are the banana model');
        },
    },
    {
        name: 'an image entry from before the snapshot (no costMultiplier) follows the env; image-endpoint entries freeze their own',
        body: async () => {
            const chatId = -1006600000013;
            const legacyEntry = {
                model: GEMINI_IMAGE_MODEL,
                route: 'image-hub',
                generations: 1,
                generationsWithUsage: 1,
                promptTokens: 40,
                cachedTokens: 0,
                cacheWriteTokens: null,
                outputTokens: 1_774,
                thoughtsTokens: null,
                imageOutputTokens: 1_120,
            };
            const listEntry = { ...legacyEntry, route: 'image-vertex' };
            const legacyRow = await storeInput(legacyInput(chatId, { imageGenerationUsage: [legacyEntry, listEntry] }));
            const [storedLegacy, storedList] = legacyRow.imageGenerationUsage;
            if (storedLegacy === undefined || storedList === undefined) throw new Error('two entries expected');
            expect(!Object.hasOwn(storedLegacy, 'costMultiplier'), 'the old entry reads back without a multiplier');
            for (const [multiplier, env] of [
                [HUB_MULTIPLIER, MULTIPLIER_ENV],
                [0.5, LATER_ENV],
            ] as const) {
                await withEnv(env, async () => {
                    const legacyCost = imageGenerationEntryCost(legacyRow, storedLegacy).costUsd;
                    const listCost = imageGenerationEntryCost(legacyRow, storedList).costUsd;
                    expect(
                        listCost !== null && near(legacyCost, listCost * multiplier),
                        `the old image-hub entry at ${multiplier}x now (got ${legacyCost} vs ${listCost})`
                    );
                });
            }

            const draft = draftFor();
            await withEnv(MULTIPLIER_ENV, async () => {
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, IMAGE_USAGE, { route: 'image-endpoint' });
            });
            const row = await storeDraft(chatId, draft);
            const [endpointEntry] = row.imageGenerationUsage;
            expect(
                endpointEntry?.route === 'image-endpoint' && endpointEntry.costMultiplier === IMAGE_ENDPOINT_MULTIPLIER,
                `the image endpoint entry freezes GEMINI_IMAGE_COST_MULTIPLIER (got ${json(endpointEntry)})`
            );
            if (endpointEntry === undefined) return;
            await withEnv(LATER_ENV, async () => {
                const endpointCost = imageGenerationEntryCost(row, endpointEntry).costUsd;
                const listCost = imageGenerationEntryCost(legacyRow, storedList).costUsd;
                expect(
                    listCost !== null && near(endpointCost, listCost * IMAGE_ENDPOINT_MULTIPLIER),
                    `priced at the frozen ${IMAGE_ENDPOINT_MULTIPLIER}x (got ${endpointCost} vs ${listCost})`
                );
            });
        },
    },
    {
        name: 'failure-only image entries carry no multiplier; the first success freezes it and later failures keep it',
        body: async () => {
            const draft = draftFor();
            await withEnv(MULTIPLIER_ENV, async () => {
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, null, { route: 'image-hub', failureKind: 'timeout' });
            });
            expect(
                draft.imageGenerations[0] !== undefined && !Object.hasOwn(draft.imageGenerations[0], 'costMultiplier'),
                `a failure is never billed, so it freezes nothing (got ${json(draft.imageGenerations)})`
            );
            await withEnv(MULTIPLIER_ENV, async () => {
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, IMAGE_USAGE, { route: 'image-hub' });
            });
            await withEnv(LATER_ENV, async () => {
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, null, { route: 'image-hub', failureKind: 'rate_limit' });
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, IMAGE_USAGE, { route: 'image-hub' });
            });
            const [entry] = draft.imageGenerations;
            expect(
                draft.imageGenerations.length === 1 &&
                    entry?.costMultiplier === HUB_MULTIPLIER &&
                    entry.generations === 2 &&
                    entry.failures === 2,
                `one entry, the first success's multiplier kept (got ${json(draft.imageGenerations)})`
            );
        },
    },
    {
        name: 'an image entry without the IMAGE split prices its unsplit output as image output in the Hub part too',
        body: async () => {
            const chatId = -1006600000006;
            const draft = draftFor();
            const unsplit = round(40, 0, 1_120, null);
            await withEnv(MULTIPLIER_ENV, async () => {
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, unsplit, { route: 'image-hub' });
                recordImageGeneration(draft, GEMINI_IMAGE_MODEL, unsplit, { route: 'image-vertex' });
            });
            const row = await storeDraft(chatId, draft);
            const [hubEntry, vertexEntry] = row.imageGenerationUsage;
            if (hubEntry === undefined || vertexEntry === undefined) throw new Error('two entries expected');
            const hubCost = imageGenerationEntryCost(row, hubEntry).costUsd;
            const vertexCost = imageGenerationEntryCost(row, vertexEntry).costUsd;
            expect(
                vertexCost !== null && near(hubCost, vertexCost * HUB_MULTIPLIER),
                `the whole entry is scaled, image price included (got ${hubCost} vs ${vertexCost})`
            );
        },
    },
    {
        name: 'ComfyUI generation rows leave the lane excess NULL and price nothing on a lane',
        body: async () => {
            const chatId = -1006600000014;
            const userMessageId = takeMessageId();
            await recordGenerationMetric({
                chatId,
                userMessageId,
                firstMessageId: userMessageId,
                triggerUserId: null,
                commandType: 'pic',
                model: 'comfy-offline',
                isRetry: false,
                startedAt: new Date(Date.now() - 1_000),
                finishedAt: new Date(),
                outcome: 'ok',
                deliveredCount: 1,
            });
            const [row] = await findReplyMetricsByReply(chatId, userMessageId);
            expect(
                row !== undefined &&
                    row.laneExcessPromptTokens === null &&
                    row.hubRounds === null &&
                    row.inputModalityTokens === null &&
                    row.maxRequestInlineBytes === null,
                `the generation row stores none of the reply columns (got ${json(row)})`
            );
        },
    },
    {
        name: 'the Gemini platform labels the dedicated image endpoint image-endpoint and the primary Hub image-hub',
        body: async () => {
            await withEnv({ GEMINI_IMAGE_USE_VERTEX: undefined }, async () => {
                const onEndpoint = new GeminiPlatform({
                    client: makeHubClient(hubStub),
                    fallbackClient: makeVertexClient(vertexStub),
                    imageClient: makeHubClient(imageEndpointStub),
                    customEndpoint: true,
                    random: () => 0.5,
                });
                const endpointSink = createUsageSink();
                const drawn = await quietRun(async () =>
                    collectText(
                        await onEndpoint.sendMessage(userMessages('draw'), {
                            model: GEMINI_IMAGE_MODEL,
                            systemPrompt: 'sys',
                            isImageModel: true,
                            usageSink: endpointSink,
                        })
                    )
                );
                const endpointTotals = endpointSink.totals();
                expect(
                    drawn.chunks.some((chunk) => chunk.type === 'image') &&
                        imageEndpointStub.received.length === 1 &&
                        endpointTotals.route === 'image-endpoint' &&
                        endpointTotals.imageEndpointLane?.rounds === 1 &&
                        endpointTotals.hubLane === null,
                    `the endpoint round is image-endpoint, not the Hub (got ${json(endpointTotals)})`
                );

                hubStub.setQueue([sseParts([{ inlineData: { mimeType: 'image/png', data: PIXEL_PNG_BASE64 } }])]);
                const onPrimaryHub = new GeminiPlatform({
                    client: makeHubClient(hubStub),
                    fallbackClient: makeVertexClient(vertexStub),
                    customEndpoint: true,
                    random: () => 0.5,
                });
                const hubSink = createUsageSink();
                await quietRun(async () =>
                    collectText(
                        await onPrimaryHub.sendMessage(userMessages('draw'), {
                            model: GEMINI_IMAGE_MODEL,
                            systemPrompt: 'sys',
                            isImageModel: true,
                            usageSink: hubSink,
                        })
                    )
                );
                const hubTotals = hubSink.totals();
                expect(
                    hubTotals.route === 'image-hub' && hubTotals.hubLane?.rounds === 1 && hubTotals.imageEndpointLane === null,
                    `an image model on the primary Hub stays image-hub, the Hub class (got ${json(hubTotals)})`
                );
            });
            expect(formatViaLabel('image-endpoint', '42') === 'image-endpoint:42', 'the usage line keeps the relay channel');
            expect(formatViaLabel('vertex-fallback', '42') === '42', 'a non-relay lane shows the header alone, as before');
        },
    },
    {
        name: 'the lane migration adds the columns to an old table once, and skips a missing table',
        body: async () => {
            const step = MIGRATION_STEPS.find((candidate) => candidate.name === '20261213_reply_metrics_lane_usage');
            expect(step !== undefined && step.version === 54, 'the step is v54');
            if (step === undefined) return;
            const columnsOf = async (): Promise<string[]> => {
                const rows = await sequelize.query<{ name: string }>('PRAGMA table_info(reply_metrics)', {
                    type: QueryTypes.SELECT,
                });
                return rows.map((row) => row.name);
            };
            const laneColumns = (await columnsOf()).filter((column) => column.startsWith('hub'));
            expect(laneColumns.length === 10, `a fresh table has the 10 lane columns from the model (got ${json(laneColumns)})`);

            await sequelize.query('ALTER TABLE reply_metrics RENAME TO reply_metrics_kept');
            await sequelize.transaction(async (transaction) => step.up(transaction));
            const missing = await sequelize.query('SELECT name FROM sqlite_master WHERE name = :name', {
                replacements: { name: 'reply_metrics' },
                type: QueryTypes.SELECT,
            });
            expect(missing.length === 0, 'no table: the step neither fails nor creates it');

            await sequelize.query(
                `CREATE TABLE reply_metrics AS SELECT id, chatId, userMessageId, firstMessageId, versionId, model,
                        platform, route, commandType, startedAt, finishedAt, outcome, promptTokens, cachedTokens,
                        outputTokens FROM reply_metrics_kept`
            );
            const before = await columnsOf();
            expect(!before.some((column) => column.startsWith('hub')), 'the old table has no lane column');
            await sequelize.transaction(async (transaction) => step.up(transaction));
            const after = await columnsOf();
            expect(
                after.length === before.length + 10 && after.filter((column) => column.startsWith('hub')).length === 10,
                `the step adds the 10 lane columns (got ${json(after)})`
            );
            await sequelize.transaction(async (transaction) => step.up(transaction));
            expect((await columnsOf()).length === after.length, 'running it again adds nothing');

            const nullLanes = await sequelize.query<{ count: number }>(
                'SELECT COUNT(*) AS count FROM reply_metrics WHERE hubRounds IS NULL AND hubSecondaryPromptTokens IS NULL',
                { type: QueryTypes.SELECT }
            );
            const total = await sequelize.query<{ count: number }>('SELECT COUNT(*) AS count FROM reply_metrics', {
                type: QueryTypes.SELECT,
            });
            expect(
                nullLanes[0]?.count === total[0]?.count && (total[0]?.count ?? 0) > 0,
                `existing rows keep NULL lane columns (got ${json(nullLanes)} of ${json(total)})`
            );

            await sequelize.query('DROP TABLE reply_metrics');
            await sequelize.query('ALTER TABLE reply_metrics_kept RENAME TO reply_metrics');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
await Promise.all([imageEndpointStub.server.close(), hubStub.server.close(), vertexStub.server.close()]);
reportResults(results);
