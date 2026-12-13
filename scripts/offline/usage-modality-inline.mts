/**
 * Offline cases for two reply_metrics observations of the audit P2 batch:
 * - P2-13: Gemini's input split per modality (promptTokensDetails,
 *   cacheTokensDetails) is parsed, summed over the rounds and stored as JSON
 *   in reply_metrics.inputModalityTokens; a usage without the lists keeps its
 *   exact old shape and the column stays NULL.
 * - P2-15(b): the decoded inline payload of every Gemini request (top level
 *   and inside functionResponse.parts, never gs://) is measured; the largest
 *   one of the attempt lands in reply_metrics.maxRequestInlineBytes. The
 *   request that served the round counts, so a 400 media fallback reports
 *   what the retry carried.
 * Also: the v55 columns accept a row written without them (older callers,
 * an older image after a rollback) and read it back NULL.
 *
 * Run: npx tsx scripts/offline/usage-modality-inline.mts
 */
import type { Content } from '@google/genai';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeVertex, httpErrorReply, sseReply } from './support/fake-vertex.mts';
import type { ToolHandler } from '../../src/ai/tools/index.js';
import type { RoundUsage } from '../../src/ai/usage/usage-types.js';
import type { ReplyMetricInput, ReplyMetricRecord } from '../../src/db/queries/reply-metrics.js';
import type { ReplyMetricsDraft } from '../../src/services/reply-metrics-draft.js';

await setupOfflineDb();
const { QueryTypes } = await import('@sequelize/core');
const { sequelize } = await import('../../src/db/config.js');
const { normalizeGeminiUsage } = await import('../../src/ai/usage/normalize-gemini.js');
const { createUsageSink } = await import('../../src/ai/usage/usage-sink.js');
const {
    addModalityTokenCounts,
    modalityTokenCountsOf,
    parseInputModalityTokens,
    serializeInputModalityTokens,
} = await import('../../src/shared/modality-tokens.js');
const { decodedBase64Bytes, inlineBytesOfContents } = await import('../../src/ai/platforms/gemini/gemini-inline-bytes.js');
const { GeminiPlatform } = await import('../../src/ai/platforms/gemini-platform.js');
const { createTurnTools } = await import('../../src/ai/tools/index.js');
const { findReplyMetricsByReply, insertReplyMetric } = await import('../../src/db/queries/reply-metrics.js');
const { MediaCache } = await import('../../src/db/mediaCacheDTO.js');
const { createReplyMetricsDraft } = await import('../../src/services/reply-metrics-draft.js');
const { buildReplyMetricInput, recordReplyMetric } = await import('../../src/services/reply-metric-record.js');

const json = (value: unknown): string => JSON.stringify(value);

const MODEL = 'gemini-3.8-flash';
const CHAT_ID = -1006610000001;

const round = (promptTokens: number, extra: Partial<RoundUsage> = {}): RoundUsage => ({
    promptTokens,
    cachedTokens: 0,
    cacheWriteTokens: null,
    outputTokens: 10,
    thoughtsTokens: 0,
    imageOutputTokens: null,
    ...extra,
});

const draftFor = (): ReplyMetricsDraft => createReplyMetricsDraft({ model: MODEL, commandType: 'chat', triggerUserId: null });

const FINALIZED = {
    versionId: 1,
    errorMessage: undefined,
    errorKind: undefined,
    wasStoppedByUser: false,
    finishedAt: new Date(),
} as const;

const sourceOf = (draft: ReplyMetricsDraft, firstMessageId: number) => ({
    chatId: CHAT_ID,
    userMessageId: firstMessageId - 1,
    firstMessageId,
    model: MODEL,
    isRetry: false,
    textBuffer: '好的',
    deliveredImages: [],
    metrics: draft,
});

/** Finalize the draft the way a reply does, and read the stored row and its raw columns back */
const storeDraft = async (draft: ReplyMetricsDraft): Promise<{ row: ReplyMetricRecord; raw: Record<string, unknown> }> => {
    const firstMessageId = takeMessageId();
    await recordReplyMetric(sourceOf(draft, firstMessageId), FINALIZED);
    const [row] = await findReplyMetricsByReply(CHAT_ID, firstMessageId);
    const rawRows = await sequelize.query<Record<string, unknown>>(
        'SELECT inputModalityTokens, maxRequestInlineBytes FROM reply_metrics WHERE chatId = :chatId AND firstMessageId = :firstMessageId',
        { replacements: { chatId: CHAT_ID, firstMessageId }, type: QueryTypes.SELECT }
    );
    const [raw] = rawRows;
    if (row === undefined || raw === undefined) throw new Error('the reply row was not stored');
    return { row, raw };
};

/** Bytes whose base64 decodes back to exactly `size` bytes; the platform passes them through as is */
const payloadOf = (size: number, fill: number): Buffer => Buffer.alloc(size, fill);

const quietly = async <T,>(work: () => Promise<T>): Promise<T> => {
    const original = { log: console.log, warn: console.warn };
    const silent = (...args: unknown[]): void => {
        void args;
    };
    console.log = silent;
    console.warn = silent;
    try {
        return await work();
    } finally {
        console.log = original.log;
        console.warn = original.warn;
    }
};

const drain = async (stream: AsyncIterable<{ type: string; content?: string }>): Promise<string> => {
    let text = '';
    for await (const chunk of stream) {
        if (chunk.type === 'text') text += chunk.content ?? '';
    }
    return text;
};

const vertex = createFakeVertex();
const platform = new GeminiPlatform({ client: vertex.client, random: () => 0.5 });

const answerEvent = (text: string, usageMetadata: Record<string, unknown>) => ({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata,
});

const cases: { name: string; body: () => Promise<void> }[] = [
    // ---- P2-13: per-modality input tokens ----
    {
        name: 'modalityTokenCountsOf: sums per modality, a missing count is 0, garbage and empty lists report nothing',
        body: async () => {
            expect(
                json(
                    modalityTokenCountsOf([
                        { modality: 'TEXT', tokenCount: 1_200 },
                        { modality: 'IMAGE', tokenCount: 5_160 },
                        { modality: 'TEXT', tokenCount: 30 },
                        { modality: 'AUDIO' },
                    ])
                ) === json({ TEXT: 1_230, IMAGE: 5_160, AUDIO: 0 }),
                'repeated modalities add up; an omitted count (proto3 zero) is 0'
            );
            const ignored = modalityTokenCountsOf([
                { tokenCount: 99 },
                { modality: '', tokenCount: 1 },
                { modality: 'IMAGE', tokenCount: -5 },
                { modality: 'VIDEO', tokenCount: 1.5 },
                { modality: 'X'.repeat(40), tokenCount: 7 },
                'TEXT',
                null,
                { modality: 'DOCUMENT', tokenCount: 12 },
            ]);
            expect(json(ignored) === json({ DOCUMENT: 12 }), `malformed entries are skipped (got ${json(ignored)})`);
            for (const nothing of [undefined, null, {}, 'TEXT', [], [{ tokenCount: 3 }]]) {
                expect(modalityTokenCountsOf(nothing) === null, `${json(nothing) ?? 'undefined'} reports no breakdown`);
            }
            expect(
                json(addModalityTokenCounts({ TEXT: 1, IMAGE: 2 }, { IMAGE: 3, VIDEO: 4 })) === json({ TEXT: 1, IMAGE: 5, VIDEO: 4 }) &&
                    addModalityTokenCounts(null, null) === null &&
                    json(addModalityTokenCounts(null, { TEXT: 1 })) === json({ TEXT: 1 }),
                'addModalityTokenCounts adds per key and stays null only when both are'
            );
        },
    },
    {
        name: 'normalizeGeminiUsage: the breakdowns are added only when reported, so the old shape stays byte-identical',
        body: async () => {
            const base = { promptTokenCount: 6_360, cachedContentTokenCount: 800, candidatesTokenCount: 40, totalTokenCount: 6_400 };
            const plain = normalizeGeminiUsage(base);
            expect(
                plain !== null && !Object.hasOwn(plain, 'promptModalityTokens') && !Object.hasOwn(plain, 'cachedModalityTokens'),
                `no lists, no keys (got ${json(plain)})`
            );
            expect(
                json(plain) ===
                    json({ promptTokens: 6_360, cachedTokens: 800, cacheWriteTokens: null, outputTokens: 40, thoughtsTokens: 0, imageOutputTokens: null }),
                'the exact shape every existing expectation relies on'
            );
            const detailed = normalizeGeminiUsage({
                ...base,
                promptTokensDetails: [
                    { modality: 'TEXT', tokenCount: 1_200 },
                    { modality: 'IMAGE', tokenCount: 5_160 },
                ],
                cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 800 }],
            });
            expect(
                json(detailed?.promptModalityTokens) === json({ TEXT: 1_200, IMAGE: 5_160 }) &&
                    json(detailed?.cachedModalityTokens) === json({ TEXT: 800 }) &&
                    detailed?.promptTokens === 6_360,
                `both breakdowns parsed next to the unchanged counts (got ${json(detailed)})`
            );
            const garbled = normalizeGeminiUsage({ ...base, promptTokensDetails: 'TEXT', cacheTokensDetails: [{ tokenCount: 1 }] });
            expect(
                garbled !== null && json(garbled) === json(plain),
                `garbled lists leave the usage as if absent (got ${json(garbled)})`
            );
        },
    },
    {
        name: 'the usage sink sums the breakdowns over rounds, skipping rounds without one and rounds without usage',
        body: async () => {
            const sink = createUsageSink();
            sink.addRound(round(1_000, { promptModalityTokens: { TEXT: 400, IMAGE: 600 }, cachedModalityTokens: { TEXT: 300 } }));
            sink.addRound(round(500));
            sink.addRound(null);
            sink.addRound(round(2_000, { promptModalityTokens: { TEXT: 900, VIDEO: 1_100 } }));
            const totals = sink.totals();
            expect(
                json(totals.promptModalityTokens) === json({ TEXT: 1_300, IMAGE: 600, VIDEO: 1_100 }) &&
                    json(totals.cachedModalityTokens) === json({ TEXT: 300 }) &&
                    totals.promptTokens === 3_500,
                `per-modality sums next to the scalar sums (got ${json(totals)})`
            );

            const without = createUsageSink();
            without.addRound(round(100));
            const plainTotals = without.totals();
            expect(
                !Object.hasOwn(plainTotals, 'promptModalityTokens') && !Object.hasOwn(plainTotals, 'cachedModalityTokens'),
                'no round reported a breakdown: the totals carry no key'
            );
        },
    },
    {
        name: 'the row stores the breakdown as JSON text and reads it back; nothing reported stores NULL',
        body: async () => {
            const draft = draftFor();
            draft.usage.addRound(round(1_000, { promptModalityTokens: { TEXT: 400, IMAGE: 600 } }));
            draft.usage.addRound(round(1_200, { promptModalityTokens: { TEXT: 500, IMAGE: 700 }, cachedModalityTokens: { IMAGE: 600 } }));
            const input = buildReplyMetricInput(sourceOf(draft, takeMessageId()), FINALIZED);
            expect(
                json(input.inputModalityTokens) === json({ prompt: { TEXT: 900, IMAGE: 1_300 }, cached: { IMAGE: 600 } }),
                `the input carries both sides (got ${json(input.inputModalityTokens)})`
            );

            const stored = await storeDraft(draft);
            expect(
                stored.raw.inputModalityTokens === '{"prompt":{"TEXT":900,"IMAGE":1300},"cached":{"IMAGE":600}}',
                `the column is the JSON text json_extract can read (got ${json(stored.raw.inputModalityTokens)})`
            );
            expect(
                json(stored.row.inputModalityTokens) === json({ prompt: { TEXT: 900, IMAGE: 1_300 }, cached: { IMAGE: 600 } }),
                `the record parses it back (got ${json(stored.row.inputModalityTokens)})`
            );

            const promptOnly = draftFor();
            promptOnly.usage.addRound(round(10, { promptModalityTokens: { TEXT: 10 } }));
            const promptStored = await storeDraft(promptOnly);
            expect(
                json(promptStored.row.inputModalityTokens) === json({ prompt: { TEXT: 10 }, cached: null }),
                `a missing side reads back null (got ${json(promptStored.row.inputModalityTokens)})`
            );

            const plain = draftFor();
            plain.usage.addRound(round(10));
            const plainStored = await storeDraft(plain);
            expect(
                plainStored.raw.inputModalityTokens === null && plainStored.row.inputModalityTokens === null,
                `no breakdown: NULL (got ${json(plainStored.raw)})`
            );
        },
    },
    {
        name: 'serialize / parse: NULL for nothing, malformed text and empty sides read back null',
        body: async () => {
            expect(serializeInputModalityTokens(null) === null, 'null serializes to NULL');
            expect(serializeInputModalityTokens(undefined) === null, 'undefined serializes to NULL');
            expect(serializeInputModalityTokens({ prompt: null, cached: null }) === null, 'both sides empty serializes to NULL');
            for (const text of [null, '', 'not json', '[]', '{"prompt":{}}', '{"prompt":{"TEXT":-1}}', '{"cached":"TEXT"}']) {
                expect(parseInputModalityTokens(text) === null, `${json(text)} reads back null`);
            }
            expect(
                json(parseInputModalityTokens('{"prompt":{"TEXT":5,"IMAGE":1.5},"cached":null}')) ===
                    json({ prompt: { TEXT: 5 }, cached: null }),
                'a fractional count is dropped, the rest kept'
            );
        },
    },
    // ---- P2-15(b): the largest inline payload of one request ----
    {
        name: 'inlineBytesOfContents: decoded size of top-level and functionResponse inline data, gs:// not counted',
        body: async () => {
            for (const size of [0, 1, 2, 3, 4, 1_000, 1_001, 1_002]) {
                const encoded = payloadOf(size, 7).toString('base64');
                expect(decodedBase64Bytes(encoded) === size, `${size} bytes decode exactly (got ${decodedBase64Bytes(encoded)})`);
            }
            const contents: Content[] = [
                {
                    role: 'user',
                    parts: [
                        { text: 'look' },
                        { inlineData: { mimeType: 'image/png', data: payloadOf(1_000, 1).toString('base64') } },
                        { fileData: { mimeType: 'video/mp4', fileUri: 'gs://bucket/large.mp4' } },
                    ],
                },
                { role: 'model', parts: [{ functionCall: { name: 'fetch_image', args: {} } }] },
                {
                    role: 'user',
                    parts: [
                        {
                            functionResponse: {
                                name: 'fetch_image',
                                response: { output: 'ok' },
                                parts: [
                                    { inlineData: { mimeType: 'image/jpeg', data: payloadOf(2_001, 2).toString('base64') } },
                                    { fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/x.png' } },
                                ],
                            },
                        },
                        { inlineData: { mimeType: 'audio/ogg', data: payloadOf(5, 3).toString('base64') } },
                    ],
                },
                { role: 'user' },
            ];
            expect(inlineBytesOfContents(contents) === 3_006, `1000 + 2001 nested + 5 (got ${inlineBytesOfContents(contents)})`);
            expect(inlineBytesOfContents([]) === 0, 'no contents, 0 bytes');
        },
    },
    {
        name: 'the usage sink keeps the largest payload; a round without usage still counts, an unmeasured round does not',
        body: async () => {
            const sink = createUsageSink();
            sink.addRound(round(10), { inlineBytes: 4_000 });
            sink.addRound(null, { inlineBytes: 9_000 });
            sink.addRound(round(10), { inlineBytes: 5_000 });
            sink.addRound(round(10));
            expect(sink.totals().maxRequestInlineBytes === 9_000, `the largest (got ${sink.totals().maxRequestInlineBytes})`);

            const textOnly = createUsageSink();
            textOnly.addRound(round(10), { inlineBytes: 0 });
            expect(textOnly.totals().maxRequestInlineBytes === 0, 'measured and empty: 0, not null');

            const unmeasured = createUsageSink();
            unmeasured.addRound(round(10));
            expect(unmeasured.totals().maxRequestInlineBytes === null, 'never measured: null');
        },
    },
    {
        name: 'a Gemini tool loop reports every round: the largest request (round 2 replays the image plus the tool image) and the summed breakdown',
        body: async () => {
            const userImage = payloadOf(3_000, 4);
            const toolImage = payloadOf(1_500, 5);
            vertex.reset([
                sseReply([
                    {
                        candidates: [
                            { content: { role: 'model', parts: [{ functionCall: { name: 'look_closer', args: {} } }] }, finishReason: 'STOP' },
                        ],
                        usageMetadata: {
                            promptTokenCount: 1_300,
                            candidatesTokenCount: 5,
                            totalTokenCount: 1_305,
                            promptTokensDetails: [
                                { modality: 'TEXT', tokenCount: 1_042 },
                                { modality: 'IMAGE', tokenCount: 258 },
                            ],
                        },
                    },
                ]),
                sseReply([
                    answerEvent('看清楚了', {
                        promptTokenCount: 1_600,
                        cachedContentTokenCount: 1_300,
                        candidatesTokenCount: 8,
                        totalTokenCount: 1_608,
                        promptTokensDetails: [
                            { modality: 'TEXT', tokenCount: 1_084 },
                            { modality: 'IMAGE', tokenCount: 516 },
                        ],
                        cacheTokensDetails: [
                            { modality: 'TEXT', tokenCount: 1_042 },
                            { modality: 'IMAGE', tokenCount: 258 },
                        ],
                    }),
                ]),
            ]);
            const lookCloser: ToolHandler = {
                definition: { name: 'look_closer', description: 'Zoom in', inputSchema: { type: 'object', properties: {} } },
                execute: async () => ({
                    content: 'zoomed',
                    isError: false,
                    images: [],
                    modelImages: [{ data: toolImage, mimeType: 'image/png', caption: '[zoom]' }],
                    record: null,
                }),
            };
            const draft = draftFor();
            const text = await quietly(async () =>
                drain(
                    await platform.sendMessage(
                        [
                            {
                                role: 'user',
                                content: [
                                    { type: 'text', text: '看这张图' },
                                    { type: 'image', imageData: userImage.toString('base64'), mimeType: 'image/png' },
                                ],
                            },
                        ],
                        { model: MODEL, systemPrompt: 'sys', tools: createTurnTools([lookCloser]), usageSink: draft.usage }
                    )
                )
            );
            const totals = draft.usage.totals();
            expect(text === '看清楚了' && vertex.requests.length === 2 && totals.rounds === 2, `two rounds (got ${json(totals)})`);
            expect(
                totals.maxRequestInlineBytes === 4_500,
                `round 2 carried the user image and the tool image: 3000 + 1500 (got ${totals.maxRequestInlineBytes})`
            );
            expect(
                json(totals.promptModalityTokens) === json({ TEXT: 2_126, IMAGE: 774 }) &&
                    json(totals.cachedModalityTokens) === json({ TEXT: 1_042, IMAGE: 258 }),
                `the breakdowns of both rounds added up (got ${json([totals.promptModalityTokens, totals.cachedModalityTokens])})`
            );

            const { row, raw } = await storeDraft(draft);
            expect(
                row.maxRequestInlineBytes === 4_500 && raw.maxRequestInlineBytes === 4_500,
                `the row stores the largest payload (got ${json(raw)})`
            );
            expect(
                json(row.inputModalityTokens) === json({ prompt: { TEXT: 2_126, IMAGE: 774 }, cached: { TEXT: 1_042, IMAGE: 258 } }),
                `and the summed breakdown (got ${json(row.inputModalityTokens)})`
            );
        },
    },
    {
        name: 'a single request after a 400 media fallback reports what the retry carried, not the rejected request',
        body: async () => {
            const image = payloadOf(2_000, 6);
            const video = payloadOf(10_000, 7);
            vertex.reset([
                httpErrorReply(400, 'Unsupported MIME type: video/mp4'),
                sseReply([answerEvent('只看了图', { promptTokenCount: 300, candidatesTokenCount: 4, totalTokenCount: 304 })]),
            ]);
            const sink = createUsageSink();
            const text = await quietly(async () =>
                drain(
                    await platform.sendMessage(
                        [
                            {
                                role: 'user',
                                content: [
                                    { type: 'text', text: '看看' },
                                    { type: 'image', imageData: image.toString('base64'), mimeType: 'image/png' },
                                    { type: 'media', mediaData: video.toString('base64'), mimeType: 'video/mp4' },
                                ],
                            },
                        ],
                        { model: MODEL, systemPrompt: 'sys', usageSink: sink }
                    )
                )
            );
            const totals = sink.totals();
            expect(text === '只看了图' && vertex.requests.length === 2, `the retry answered (got ${json(text)}, ${vertex.requests.length})`);
            expect(
                totals.rounds === 1 && totals.maxRequestInlineBytes === 2_000,
                `the served request carried the image only (got ${totals.maxRequestInlineBytes})`
            );
            expect(
                !Object.hasOwn(totals, 'promptModalityTokens'),
                'a response without promptTokensDetails reports no breakdown'
            );
        },
    },
    {
        name: 'the v55 columns: rows written without them (current code or an older image after a rollback) read back NULL',
        body: async () => {
            const columns = await sequelize.query<{ name: string; type: string }>('PRAGMA table_info(reply_metrics)', {
                type: QueryTypes.SELECT,
            });
            const typeOf = (name: string): string | undefined => columns.find((column) => column.name === name)?.type;
            expect(
                typeOf('inputModalityTokens') !== undefined &&
                    typeOf('maxRequestInlineBytes') !== undefined &&
                    typeOf('laneExcessPromptTokens') !== undefined,
                `the model creates the columns (got ${json(columns.map((column) => column.name))})`
            );
            const firstMessageId = takeMessageId();
            const input: ReplyMetricInput = {
                chatId: CHAT_ID,
                userMessageId: firstMessageId - 1,
                firstMessageId,
                versionId: 1,
                triggerUserId: null,
                model: MODEL,
                platform: 'gemini',
                route: null,
                commandType: 'chat',
                isRetry: false,
                startedAt: new Date(Date.now() - 1_000),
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
                promptTokens: 10,
                cachedTokens: 0,
                cacheWriteTokens: null,
                outputTokens: 2,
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
            };
            await insertReplyMetric(input);
            const [row] = await findReplyMetricsByReply(CHAT_ID, firstMessageId);
            expect(
                row !== undefined &&
                    row.inputModalityTokens === null &&
                    row.maxRequestInlineBytes === null &&
                    row.laneExcessPromptTokens === null &&
                    row.laneExcessCachedTokens === null &&
                    row.laneExcessOutputTokens === null &&
                    row.laneExcessImageOutputTokens === null,
                `every v55 column reads back NULL (got ${json(row)})`
            );
            // An older image (rolled back) inserts only the columns it knows: the new ones take their NULL default
            const olderImageMessageId = takeMessageId();
            await sequelize.query(
                `INSERT INTO reply_metrics (chatId, userMessageId, firstMessageId, versionId, model, platform, commandType,
                                            isRetry, startedAt, finishedAt, outcome, toolCalls, toolFailures,
                                            hasImage, imageCount, hasSticker, hasFile, hubRounds, hubPromptTokens)
                 VALUES (:chatId, :userMessageId, :firstMessageId, 1, :model, 'gemini', 'chat', 0,
                         '2026-12-13 10:00:00.000 +00:00', '2026-12-13 10:00:05.000 +00:00', 'ok', 0, 0, 0, 0, 0, 0, 1, 500)`,
                {
                    replacements: {
                        chatId: CHAT_ID,
                        userMessageId: olderImageMessageId - 1,
                        firstMessageId: olderImageMessageId,
                        model: MODEL,
                    },
                }
            );
            const [olderRow] = await findReplyMetricsByReply(CHAT_ID, olderImageMessageId);
            expect(
                olderRow !== undefined &&
                    olderRow.hubPromptTokens === 500 &&
                    olderRow.laneExcessPromptTokens === null &&
                    olderRow.inputModalityTokens === null &&
                    olderRow.maxRequestInlineBytes === null,
                `a row an older image writes reads back as a v54 row (got ${json(olderRow)})`
            );
            const mediaColumns = await sequelize.query<{ name: string }>('PRAGMA table_info(media_cache)', {
                type: QueryTypes.SELECT,
            });
            expect(mediaColumns.some((column) => column.name === 'gcsRetainUntil'), 'media_cache has gcsRetainUntil');
            await MediaCache.create({
                fileUniqueId: 'v55-offline-media',
                mime: 'image/png',
                data: Buffer.from('png'),
                kind: 'photo',
                lastUsedAt: new Date(),
            });
            await sequelize.query(
                `INSERT INTO media_cache (fileUniqueId, mime, data, kind, createdAt, lastUsedAt)
                 VALUES ('v55-older-image-media', 'image/png', X'00', 'photo',
                         '2026-12-13 10:00:00.000 +00:00', '2026-12-13 10:00:00.000 +00:00')`
            );
            const olderMedia = await MediaCache.findByPk('v55-older-image-media');
            expect(
                olderMedia !== null && olderMedia.gcsRetainUntil === null,
                'a media row an older image writes has gcsRetainUntil NULL'
            );
            const cached = await MediaCache.findByPk('v55-offline-media');
            expect(
                cached !== null && cached.gcsRetainUntil === null,
                `a media row written without gcsRetainUntil reads back NULL (got ${json(cached?.gcsRetainUntil)})`
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
