/**
 * Offline cases for the per-lane Hub cost split (audit P1-7): each Gemini
 * round reports the lane that served it, the usage sink adds the Hub cost
 * classes' token parts up, reply_metrics stores them in flat columns, and the
 * cost prices each class's part at its env multiplier and the rest at list
 * price. A reply that moved from the Hub to own Vertex is therefore priced per
 * lane whatever its single route label says; rows from before the split stay
 * at list price. In-reply image generations keep their lane per entry, so an
 * `image-hub` generation takes the Hub multiplier and `image-vertex` does not.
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
const { laneCostClassOf } = await import('../../src/config/lane-cost-class.js');
const { GEMINI_IMAGE_MODEL } = await import('../../src/config/models.js');
const { aggregateUsageByModelRoute, findReplyMetricsByReply, insertReplyMetric } = await import(
    '../../src/db/queries/reply-metrics.js'
);
const { createReplyMetricsDraft, recordImageGeneration } = await import('../../src/services/reply-metrics-draft.js');
const { recordReplyMetric } = await import('../../src/services/reply-metric-record.js');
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
const withEnv = async (values: Record<string, string | undefined>, body: () => Promise<void>): Promise<void> => {
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    const apply = (entries: Record<string, string | undefined>): void => {
        for (const [key, value] of Object.entries(entries)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
    apply(values);
    try {
        await body();
    } finally {
        apply(previous);
    }
};

const MULTIPLIER_ENV = {
    GEMINI_HUB_COST_MULTIPLIER: String(HUB_MULTIPLIER),
    GEMINI_HUB_SECONDARY_COST_MULTIPLIER: String(SECONDARY_MULTIPLIER),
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

// ---- cases ----

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'lane labels map to their cost class: hub, hub-secondary, everything else at list price',
        body: async () => {
            for (const label of ['hub', 'image-hub', 'large-media']) {
                expect(laneCostClassOf(label) === 'hub', `${label} is the hub class`);
            }
            expect(laneCostClassOf('hub-secondary') === 'hub-secondary', 'hub-secondary is its own class');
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
        name: 'the usage sink splits rounds per cost class and keeps the totals whole',
        body: async () => {
            const sink = createUsageSink();
            sink.addRound(round(1_000, 200, 100), { route: 'hub' });
            sink.addRound(round(1_200, 900, 50), { route: 'large-media' });
            sink.addRound(null, { route: 'hub' });
            sink.addRound(round(300, 0, 40, 30), { route: 'image-hub' });
            sink.addRound(round(500, 0, 20), { route: 'hub-secondary' });
            sink.addRound(round(3_000, 1_000, 300), { route: 'vertex-fallback' });
            sink.addRound(round(10, 0, 1));
            sink.setRoute('vertex-fallback');
            const totals = sink.totals();
            expect(
                totals.rounds === 7 &&
                    totals.promptTokens === 6_010 &&
                    totals.cachedTokens === 2_100 &&
                    totals.outputTokens === 511 &&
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

            const vertexOnly = createUsageSink();
            vertexOnly.addRound(round(100, 0, 10), { route: 'vertex-fallback' });
            vertexOnly.addRound(round(100, 0, 10));
            expect(
                vertexOnly.totals().hubLane === null && vertexOnly.totals().hubSecondaryLane === null,
                'a reply without Hub rounds has no lane part'
            );
        },
    },
    {
        name: 'a reply that moved from the Hub to own Vertex: the Hub part at the multiplier, the rest at list price',
        body: async () => {
            const chatId = -1006600000001;
            const draft = draftFor();
            draft.usage.setRoute('hub');
            draft.usage.addRound(round(400_000, 100_000, 2_000), { route: 'hub' });
            draft.usage.addRound(round(500_000, 300_000, 3_000), { route: 'hub' });
            draft.usage.setRoute('vertex-fallback');
            draft.usage.addRound(round(600_000, 400_000, 5_000), { route: 'vertex-fallback' });
            const row = await storeDraft(chatId, draft);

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

            const hubPart = listCostOf({ prompt: 900_000, cached: 400_000, output: 5_000 });
            const vertexPart = listCostOf({ prompt: 600_000, cached: 400_000, output: 5_000 });
            await withEnv(MULTIPLIER_ENV, async () => {
                const cost = rowCostOf(row);
                const expected = hubPart * HUB_MULTIPLIER + vertexPart;
                expect(near(cost, expected), `hub part x ${HUB_MULTIPLIER} + vertex part x 1 (got ${cost}, want ${expected})`);
            });
            await withEnv({ GEMINI_HUB_COST_MULTIPLIER: undefined, GEMINI_HUB_SECONDARY_COST_MULTIPLIER: undefined }, async () => {
                const cost = rowCostOf(row);
                expect(near(cost, hubPart + vertexPart), `without multipliers everything is list price (got ${cost})`);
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
            const row = await storeDraft(chatId, draft);

            const secondaryPart = listCostOf({ prompt: 200_000, cached: 0, output: 1_000 });
            const hubPart = listCostOf({ prompt: 300_000, cached: 100_000, output: 2_000 });
            const vertexPart = listCostOf({ prompt: 400_000, cached: 200_000, output: 3_000 });
            await withEnv(MULTIPLIER_ENV, async () => {
                const cost = rowCostOf(row);
                const expected = secondaryPart * SECONDARY_MULTIPLIER + hubPart * HUB_MULTIPLIER + vertexPart;
                expect(near(cost, expected), `each part at its own multiplier (got ${cost}, want ${expected})`);
            });

            // A reply served by the secondary key alone: its cost is the secondary multiplier x list
            const secondaryOnly = draftFor();
            secondaryOnly.usage.setRoute('hub-secondary');
            secondaryOnly.usage.addRound(round(1_000_000, 0, 0), { route: 'hub-secondary' });
            const secondaryRow = await storeDraft(chatId, secondaryOnly);
            await withEnv(MULTIPLIER_ENV, async () => {
                const cost = rowCostOf(secondaryRow);
                expect(near(cost, 2 * SECONDARY_MULTIPLIER), `1M input at $2 x ${SECONDARY_MULTIPLIER} (got ${cost})`);
            });
        },
    },
    {
        name: 'a row from before the split (NULL lane columns) stays at list price even with route hub',
        body: async () => {
            const chatId = -1006600000003;
            const input = legacyInput(chatId, { route: 'hub', promptTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 });
            await insertReplyMetric(input);
            const [row] = await findReplyMetricsByReply(chatId, input.firstMessageId);
            expect(
                row !== undefined && row.hubRounds === null && row.hubPromptTokens === null && row.hubSecondaryRounds === null,
                `the lane columns read back NULL (got ${json(row)})`
            );
            if (row === undefined) return;
            await withEnv(MULTIPLIER_ENV, async () => {
                const cost = rowCostOf(row);
                expect(near(cost, 2), `1M input at list $2, no multiplier (got ${cost})`);
                const [group] = await aggregateUsageByModelRoute({ since: new Date(0), chatId });
                const aggregated = group === undefined ? null : priceUsageGroup(group, PRICE).costUsd;
                expect(
                    group?.route === 'hub' && near(aggregated, 2),
                    `the aggregate prices it at list too (got ${json(group)}, ${aggregated})`
                );
            });
        },
    },
    {
        name: 'the SQL aggregate sums the lane columns across rows: rounds always, tokens only with usage',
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
            const rows = [await storeDraft(chatId, first), await storeDraft(chatId, second)];

            // Same group: a legacy row (NULL lanes) and a row whose usage was not reported
            const legacy = legacyInput(chatId, { route: 'vertex-fallback', promptTokens: 50_000, cachedTokens: 0, outputTokens: 500 });
            const withoutUsage = legacyInput(chatId, {
                route: 'vertex-fallback',
                outcome: 'error',
                promptTokens: null,
                outputTokens: null,
                hubRounds: 1,
                hubPromptTokens: 9_999,
                hubCachedTokens: 0,
                hubOutputTokens: 99,
                hubImageOutputTokens: 0,
                hubSecondaryRounds: 0,
                hubSecondaryPromptTokens: 0,
                hubSecondaryCachedTokens: 0,
                hubSecondaryOutputTokens: 0,
                hubSecondaryImageOutputTokens: 0,
            });
            await insertReplyMetric(legacy);
            await insertReplyMetric(withoutUsage);
            for (const input of [legacy, withoutUsage]) {
                const [row] = await findReplyMetricsByReply(chatId, input.firstMessageId);
                if (row !== undefined) rows.push(row);
            }

            const groups = await aggregateUsageByModelRoute({ since: new Date(0), chatId });
            const [group] = groups;
            expect(groups.length === 1 && group?.route === 'vertex-fallback', `one group (got ${json(groups)})`);
            if (group === undefined) return;
            expect(
                json(group.hubLane) ===
                    json({ rounds: 3, promptTokens: 500_000, cachedTokens: 120_000, outputTokens: 5_000, imageOutputTokens: 500 }),
                `hub: rounds of every row, tokens of the rows with usage (got ${json(group.hubLane)})`
            );
            expect(
                json(group.hubSecondaryLane) ===
                    json({ rounds: 1, promptTokens: 300_000, cachedTokens: 0, outputTokens: 3_000, imageOutputTokens: 0 }),
                `hub-secondary summed (got ${json(group.hubSecondaryLane)})`
            );

            await withEnv(MULTIPLIER_ENV, async () => {
                const aggregated = priceUsageGroup(group, PRICE).costUsd;
                const perRow = rows.reduce((sum, row) => sum + (rowCostOf(row) ?? 0), 0);
                expect(near(aggregated, perRow), `the aggregate prices like the rows added up (got ${aggregated}, want ${perRow})`);
                const hubPart = listCostOf({ prompt: 500_000, cached: 120_000, output: 5_000, imageOutput: 500 });
                const secondaryPart = listCostOf({ prompt: 300_000, cached: 0, output: 3_000 });
                const listTotal = listCostOf({ prompt: 1_050_000, cached: 170_000, output: 10_500, imageOutput: 500 });
                const expected = listTotal + (HUB_MULTIPLIER - 1) * hubPart + (SECONDARY_MULTIPLIER - 1) * secondaryPart;
                expect(near(aggregated, expected), `list total re-priced per lane (got ${aggregated}, want ${expected})`);
            });
        },
    },
    {
        name: 'generate_image keeps the lane per entry: image-hub at the Hub multiplier, image-vertex at list price',
        body: async () => {
            const chatId = -1006600000005;
            const draft = draftFor();
            const hubModel = imageModelOn('image-hub', IMAGE_USAGE);
            const vertexModel = imageModelOn('image-vertex', IMAGE_USAGE);
            const unroutedModel = imageModelOn(null, IMAGE_USAGE);
            await drawOnce(draft, hubModel);
            await drawOnce(draft, hubModel);
            await drawOnce(draft, vertexModel);
            await drawOnce(draft, unroutedModel);

            const entries = draft.imageGenerations;
            expect(
                json(entries.map((entry) => [entry.route ?? null, entry.generations])) ===
                    json([
                        ['image-hub', 2],
                        ['image-vertex', 1],
                        [null, 1],
                    ]),
                `one entry per model and route (got ${json(entries)})`
            );
            expect(
                entries[2] !== undefined && !Object.hasOwn(entries[2], 'route'),
                'an entry without a lane carries no route key, as before'
            );

            const row = await storeDraft(chatId, draft);
            expect(
                json(row.imageGenerationUsage.map((entry) => entry.route ?? null)) === json(['image-hub', 'image-vertex', null]),
                `the routes survive the JSON column (got ${json(row.imageGenerationUsage)})`
            );
            const [hubEntry, vertexEntry, unroutedEntry] = row.imageGenerationUsage;
            if (hubEntry === undefined || vertexEntry === undefined || unroutedEntry === undefined) return;

            await withEnv(MULTIPLIER_ENV, async () => {
                const hubCost = imageGenerationEntryCost(row, hubEntry).costUsd;
                const vertexCost = imageGenerationEntryCost(row, vertexEntry).costUsd;
                const unroutedCost = imageGenerationEntryCost(row, unroutedEntry).costUsd;
                expect(vertexCost !== null && vertexCost > 0, `the image model is priced (got ${vertexCost})`);
                if (vertexCost === null) return;
                expect(near(unroutedCost, vertexCost), `no route = list price, like image-vertex (got ${unroutedCost})`);
                expect(
                    near(hubCost, 2 * vertexCost * HUB_MULTIPLIER),
                    `two image-hub generations at ${HUB_MULTIPLIER}x (got ${hubCost}, want ${2 * vertexCost * HUB_MULTIPLIER})`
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
        name: 'an image entry without the IMAGE split prices its unsplit output as image output in the Hub part too',
        body: async () => {
            const chatId = -1006600000006;
            const draft = draftFor();
            const unsplit = round(40, 0, 1_120, null);
            recordImageGeneration(draft, GEMINI_IMAGE_MODEL, unsplit, { route: 'image-hub' });
            recordImageGeneration(draft, GEMINI_IMAGE_MODEL, unsplit, { route: 'image-vertex' });
            const row = await storeDraft(chatId, draft);
            const [hubEntry, vertexEntry] = row.imageGenerationUsage;
            if (hubEntry === undefined || vertexEntry === undefined) throw new Error('two entries expected');
            await withEnv(MULTIPLIER_ENV, async () => {
                const hubCost = imageGenerationEntryCost(row, hubEntry).costUsd;
                const vertexCost = imageGenerationEntryCost(row, vertexEntry).costUsd;
                expect(
                    vertexCost !== null && near(hubCost, vertexCost * HUB_MULTIPLIER),
                    `the whole entry is scaled, image price included (got ${hubCost} vs ${vertexCost})`
                );
            });
        },
    },
    {
        name: 'the lane migration adds the columns to an old table once, and skips a missing table',
        body: async () => {
            const step = MIGRATION_STEPS.find((candidate) => candidate.name === '20261213_reply_metrics_lane_usage');
            expect(step !== undefined && step === MIGRATION_STEPS.at(-1), 'the step is the last registered one');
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
reportResults(results);
