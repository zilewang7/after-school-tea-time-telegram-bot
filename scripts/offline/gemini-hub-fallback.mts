/**
 * Offline tests for Gemini dual-track routing (Hub primary + own Vertex fallback),
 * circuit breaker, empty-stream / first-chunk timeout detection, cross-backend
 * tool-loop thoughtSignature rewriting, image fallback, cost multiplier and
 * GEMINI_DEFAULT_THINKING_EFFORT.
 *
 * Run: `pnpm test:offline gemini-hub-fallback`
 */
import type { Content } from '@google/genai';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    collectText,
    httpError,
    jsonEvent,
    largeMediaMessages,
    makeHubClient,
    makeVertexClient,
    PIXEL_PNG_BASE64,
    quietRun,
    sseEmpty,
    sseHang,
    sseParts,
    sseText,
    startScriptedStub,
    userMessages,
    withEnv,
} from './support/gemini-hub-stubs.mts';
import { GeminiPlatform } from '../../src/ai/platforms/gemini-platform.js';
import {
    classifyHubFallback,
    EmptyGeminiStreamError,
    HubCircuitBreaker,
} from '../../src/ai/platforms/gemini/gemini-hub-circuit.js';
import { attemptOnHub, hubRetryWaitMs } from '../../src/ai/platforms/gemini/gemini-hub-attempt.js';
import {
    rewriteForeignThoughtSignatures,
    SKIP_THOUGHT_SIGNATURE_SENTINEL,
} from '../../src/ai/platforms/gemini/gemini-round-contents.js';
import { createUsageSink } from '../../src/ai/usage/usage-sink.js';
import { codePolicyDefaultEffortOf, resolveThinkingEffort } from '../../src/ai/thinking-effort.js';
import { priceUsageGroup } from '../../src/services/usage-cost.js';
import { GEMINI_IMAGE_MODEL } from '../../src/config/models.js';
import type { ToolLoopCheckpoint } from '../../src/ai/tools/tool-loop-checkpoint.js';
import { createTurnTools, type TurnTools } from '../../src/ai/tools/index.js';
import type { UsageGroupRow } from '../../src/db/queries/reply-metrics.js';
import { EMPTY_LANE_TOKENS, EMPTY_LANE_USAGE, type LaneUsageTotals } from '../../src/config/lane-cost-class.js';

/** One million prompt tokens served on a single lane round */
const MILLION_PROMPT_LANE: LaneUsageTotals = { ...EMPTY_LANE_USAGE, rounds: 1, promptTokens: 1_000_000 };

// ---------------------------------------------------------------------------
// Stub helpers (Hub + Vertex + Image Hub)
// ---------------------------------------------------------------------------

const hubStub = await startScriptedStub(sseText('from-hub', { 'x-axonhub-routed-via': '27597' }));
const secondaryHubStub = await startScriptedStub(sseText('from-hub-secondary', { 'x-axonhub-routed-via': '1727' }));
const vertexStub = await startScriptedStub(sseText('from-vertex'));
const imageHubStub = await startScriptedStub((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
        jsonEvent([
            { inlineData: { mimeType: 'image/png', data: PIXEL_PNG_BASE64 } },
            { text: 'img-from-hub' },
        ])
    );
});

const resetAll = (): void => {
    hubStub.received.length = 0;
    secondaryHubStub.received.length = 0;
    vertexStub.received.length = 0;
    imageHubStub.received.length = 0;
    hubStub.setQueue([]);
    secondaryHubStub.setQueue([]);
    vertexStub.setQueue([]);
    imageHubStub.setQueue([]);
    hubStub.setDefault(sseText('from-hub', { 'x-axonhub-routed-via': '27597' }));
    secondaryHubStub.setDefault(sseText('from-hub-secondary', { 'x-axonhub-routed-via': '1727' }));
    vertexStub.setDefault(sseText('from-vertex'));
};

const buildPlatform = (now?: () => number): GeminiPlatform =>
    new GeminiPlatform({
        client: makeHubClient(hubStub),
        fallbackClient: makeVertexClient(vertexStub),
        imageClient: makeHubClient(imageHubStub),
        customEndpoint: true,
        random: () => 0.5,
        ...(now === undefined ? {} : { now }),
    });

const makeTools = (): TurnTools =>
    createTurnTools([
        {
            definition: {
                name: 'lookup_note',
                description: 'Lookup a note',
                inputSchema: {
                    type: 'object',
                    properties: { key: { type: 'string' } },
                    required: ['key'],
                },
            },
            execute: async (args) => ({
                content: `result:${JSON.stringify(args)}`,
                isError: false,
                images: [],
                record: null,
            }),
        },
    ]);

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

interface TestCase {
    readonly name: string;
    readonly body: () => Promise<void>;
}

const cases: TestCase[] = [
    {
        name: 'gs:// large media routes directly to own Vertex SA without touching Hub',
        body: async () => {
            const sink = createUsageSink();
            const platform = buildPlatform();
            const result = await quietRun(async () => {
                const stream = await platform.sendMessage(largeMediaMessages(), {
                    model: 'gemini-4-hydrogen',
                    systemPrompt: 'sys',
                    usageSink: sink,
                });
                return collectText(stream);
            });
            expect(result.text === 'from-vertex', `got answer from vertex (${result.text})`);
            expect(hubStub.received.length === 0, `hub received 0 requests (got ${hubStub.received.length})`);
            expect(vertexStub.received.length === 1, `vertex received 1 request (got ${vertexStub.received.length})`);
            expect(sink.totals().route === 'vertex-large-media', `route is vertex-large-media (got ${sink.totals().route})`);
        },
    },
    {
        name: 'Hub 429 retries once on Hub and succeeds without falling back to Vertex',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([
                    httpError(429, 'RESOURCE_EXHAUSTED', 'RESOURCE_EXHAUSTED'),
                    sseText('hub-recovered', { 'x-axonhub-routed-via': '23782' }),
                ]);
                const sink = createUsageSink();
                const platform = buildPlatform();
                const result = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('hi'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                        usageSink: sink,
                    });
                    return collectText(stream);
                });
                expect(result.text === 'hub-recovered', `got hub-recovered (${result.text})`);
                expect(hubStub.received.length === 2, `hub received 2 attempts (got ${hubStub.received.length})`);
                expect(vertexStub.received.length === 0, `vertex received 0 requests (got ${vertexStub.received.length})`);
                expect(sink.totals().route === 'hub', `route stays hub (got ${sink.totals().route})`);
            });
        },
    },
    {
        name: 'Hub 503 / 524 retries once then seamlessly falls back to Vertex',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                for (const status of [503, 524]) {
                    resetAll();
                    hubStub.setQueue([
                        httpError(status, `upstream ${status}`),
                        httpError(status, `upstream ${status} again`),
                    ]);
                    const sink = createUsageSink();
                    const platform = buildPlatform();
                    const result = await quietRun(async () => {
                        const stream = await platform.sendMessage(userMessages('hi'), {
                            model: 'gemini-4-hydrogen',
                            systemPrompt: 'sys',
                            usageSink: sink,
                        });
                        return collectText(stream);
                    });
                    expect(result.text === 'from-vertex', `${status}: fell back to vertex (${result.text})`);
                    expect(hubStub.received.length === 2, `${status}: hub tried twice (got ${hubStub.received.length})`);
                    expect(vertexStub.received.length === 1, `${status}: vertex served once (got ${vertexStub.received.length})`);
                    expect(
                        sink.totals().route === 'vertex-fallback',
                        `${status}: route is vertex-fallback (got ${sink.totals().route})`
                    );
                }
            });
        },
    },
    {
        name: 'Hub first-chunk timeout falls back at once; HTTP 200 empty stream retries once then falls back',
        body: async () => {
            await withEnv(
                { GEMINI_PROXY_FIRST_CHUNK_TIMEOUT_MS: '80', GEMINI_PROXY_RETRY_DELAY_MS: '10' },
                async () => {
                    // 1) First-chunk timeout
                    // A timed-out attempt already waited the whole budget: no second Hub try
                    hubStub.setQueue([sseHang(2_000)]);
                    const sinkTimeout = createUsageSink();
                    const platform = buildPlatform();
                    const resTimeout = await quietRun(async () => {
                        const stream = await platform.sendMessage(userMessages('slow hub'), {
                            model: 'gemini-4-hydrogen',
                            systemPrompt: 'sys',
                            usageSink: sinkTimeout,
                        });
                        return collectText(stream);
                    });
                    expect(resTimeout.text === 'from-vertex', `timeout fell back to vertex (${resTimeout.text})`);
                    expect(hubStub.received.length === 1, `timeout tried hub once (got ${hubStub.received.length})`);
                    expect(vertexStub.received.length === 1, `timeout served by vertex once`);
                    expect(sinkTimeout.totals().route === 'vertex-fallback', `timeout route is vertex-fallback`);

                    // 2) HTTP 200 empty SSE stream
                    resetAll();
                    hubStub.setQueue([sseEmpty(), sseEmpty()]);
                    const sinkEmpty = createUsageSink();
                    const resEmpty = await quietRun(async () => {
                        const stream = await platform.sendMessage(userMessages('empty hub'), {
                            model: 'gemini-4-hydrogen',
                            systemPrompt: 'sys',
                            usageSink: sinkEmpty,
                        });
                        return collectText(stream);
                    });
                    expect(resEmpty.text === 'from-vertex', `empty stream fell back to vertex (${resEmpty.text})`);
                    expect(hubStub.received.length === 2, `empty stream tried hub twice (got ${hubStub.received.length})`);
                    expect(vertexStub.received.length === 1, `empty stream served by vertex once`);
                    expect(sinkEmpty.totals().route === 'vertex-fallback', `empty route is vertex-fallback`);
                }
            );
        },
    },
    {
        name: 'Hub 402 / 401 skips retry, falls back immediately, and trips circuit breaker OPEN',
        body: async () => {
            for (const status of [402, 401]) {
                resetAll();
                let clock = 1_000;
                hubStub.setQueue([httpError(status, status === 402 ? 'Insufficient balance' : 'Unauthorized')]);
                const platform = buildPlatform(() => clock);
                const sink1 = createUsageSink();
                const res1 = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('first'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                        usageSink: sink1,
                    });
                    return collectText(stream);
                });
                expect(res1.text === 'from-vertex', `${status}: immediate fallback (${res1.text})`);
                expect(hubStub.received.length === 1, `${status}: skipped Hub retry (got ${hubStub.received.length})`);
                expect(vertexStub.received.length === 1, `${status}: served by Vertex`);
                expect(sink1.totals().route === 'vertex-fallback', `${status}: route is vertex-fallback`);

                // Next call during cooldown must bypass Hub completely
                clock += 5_000;
                const sink2 = createUsageSink();
                const res2 = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('second'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                        usageSink: sink2,
                    });
                    return collectText(stream);
                });
                expect(res2.text === 'from-vertex', `${status}: bypassed to Vertex`);
                expect(hubStub.received.length === 1, `${status}: Hub still at 1 request (CB OPEN)`);
                expect(vertexStub.received.length === 2, `${status}: Vertex served 2nd request`);
            }
        },
    },
    {
        name: '400, content_filter and Abort do not fall back to Vertex and do not trip circuit',
        body: async () => {
            expect(classifyHubFallback(Object.assign(new Error('Invalid argument'), { status: 400 }), false) === 'none', '400 -> none');
            expect(
                classifyHubFallback(
                    Object.assign(
                        new Error(
                            JSON.stringify({
                                error: {
                                    code: 400,
                                    message:
                                        'model not found: gemini-helium (dynamic channel binding resolved no channels for model "gemini-helium"; reason=no_scored_candidates)',
                                    status: 'INVALID_ARGUMENT',
                                },
                            })
                        ),
                        { status: 400 }
                    ),
                    false
                ) === 'immediate_fallback_no_cb',
                '400 model not found (dynamic channel binding) -> immediate_fallback_no_cb'
            );
            expect(
                classifyHubFallback(Object.assign(new Error('unsupported tool type "google_search"'), { status: 400 }), false) ===
                    'retry_then_fallback',
                '400 unsupported tool type -> retry_then_fallback'
            );
            expect(
                classifyHubFallback(
                    Object.assign(new Error('The tool definitions are invalid or unsupported.'), { status: 400 }),
                    false
                ) === 'retry_then_fallback',
                '400 invalid tool definitions -> retry_then_fallback'
            );
            expect(classifyHubFallback(new Error('Blocked by safety system content_filter'), false) === 'none', 'content_filter -> none');
            expect(classifyHubFallback(new Error('Aborted'), true) === 'none', 'stopped -> none');
            expect(classifyHubFallback(new EmptyGeminiStreamError(), false) === 'retry_then_fallback', 'empty stream -> retry_then_fallback');

            hubStub.setQueue([httpError(400, 'INVALID_ARGUMENT: bad payload', 'INVALID_ARGUMENT')]);
            const platform = buildPlatform();
            let threw400 = false;
            await quietRun(async () => {
                try {
                    await platform.sendMessage(userMessages('bad'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                    });
                } catch {
                    threw400 = true;
                }
            });
            expect(threw400, '400 error propagated');
            expect(vertexStub.received.length === 0, '400 did not fall back to Vertex');

            // Abort signal
            const controller = new AbortController();
            controller.abort();
            let threwAbort = false;
            await quietRun(async () => {
                try {
                    await platform.sendMessage(userMessages('aborted'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                        signal: controller.signal,
                    });
                } catch (err) {
                    threwAbort = err instanceof Error && err.message === 'Aborted';
                }
            });
            expect(threwAbort, 'aborted signal threw Aborted');
            expect(vertexStub.received.length === 0, 'aborted signal did not fall back to Vertex');
            const hubCircuit = platform.hubCircuitSnapshots().find((snapshot) => snapshot.lane === 'hub');
            expect(
                hubCircuit?.state === 'closed' && hubCircuit.consecutiveFailures === 0,
                `neither the 400 nor the stop counted on the Hub breaker (${JSON.stringify(hubCircuit)})`
            );
        },
    },
    {
        name: 'HubCircuitBreaker state machine: CLOSED -> OPEN -> HALF_OPEN (single probe) -> OPEN -> CLOSED',
        body: async () => {
            let now = 10_000;
            const cb = new HubCircuitBreaker({
                name: 'test-hub',
                failureThreshold: 3,
                cooldownMs: 60_000,
                now: () => now,
            });
            await quietRun(async () => {
                expect(cb.getState() === 'CLOSED', 'starts CLOSED');
                expect(cb.acquire() === 'hub', 'CLOSED acquires hub');
                cb.recordFailure('hub');
                cb.recordFailure('hub');
                expect(cb.getState() === 'CLOSED', 'still CLOSED after 2 failures');
                cb.recordFailure('hub');
                expect(cb.getState() === 'OPEN', 'trips OPEN on 3rd failure');
                expect(cb.acquire() === 'bypass', 'bypasses during cooldown');

                // Cooldown elapses: first caller gets single half-open probe, concurrent caller bypasses
                now += 60_000;
                const probe1 = cb.acquire();
                const concurrent = cb.acquire();
                expect(probe1 === 'half-open', `first caller gets half-open (got ${probe1})`);
                expect(concurrent === 'bypass', `concurrent caller bypasses stampede (got ${concurrent})`);
                expect(cb.getState() === 'HALF_OPEN', 'state is HALF_OPEN while probe in flight');

                // Probe fails -> back to OPEN with refreshed cooldown
                cb.recordFailure(probe1);
                expect(cb.getState() === 'OPEN', 'probe failure re-opens circuit');
                now += 30_000;
                expect(cb.acquire() === 'bypass', 'still bypassing mid-cooldown');

                // Second cooldown elapses -> probe succeeds -> CLOSED
                now += 30_000;
                const probe2 = cb.acquire();
                expect(probe2 === 'half-open', 'second cooldown allows half-open probe');
                cb.recordSuccess(probe2);
                expect(cb.getState() === 'CLOSED', 'probe success closes circuit');
                expect(cb.acquire() === 'hub', 'back to normal hub traffic');
            });
        },
    },
    {
        name: 'Tool loop Round 1 Hub -> Round 2 Vertex rewrites foreign thoughtSignature and latches one-way',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                // Round 1 on Hub returns functionCall with Hub thoughtSignature
                hubStub.setQueue([
                    sseParts([
                        {
                            functionCall: { id: 'call_r1', name: 'lookup_note', args: { key: 'a' } },
                            thoughtSignature: 'hub-sig-r1',
                        },
                    ]),
                    // Round 2 on Hub fails twice (503) -> falls back to Vertex
                    httpError(503, 'hub down 1'),
                    httpError(503, 'hub down 2'),
                ]);
                // Round 2 on Vertex returns a 2nd functionCall with Vertex thoughtSignature
                // Round 3 on Vertex returns final answer (must NOT touch Hub again)
                vertexStub.setQueue([
                    sseParts([
                        {
                            functionCall: { id: 'call_r2', name: 'lookup_note', args: { key: 'b' } },
                            thoughtSignature: 'vertex-sig-r2',
                        },
                    ]),
                    sseText('final-from-vertex'),
                ]);

                const sink = createUsageSink();
                const checkpoints: ToolLoopCheckpoint[] = [];
                const platform = buildPlatform();
                const result = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('use tools'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                        tools: makeTools(),
                        usageSink: sink,
                        checkpointSink: (cp) => checkpoints.push(cp),
                    });
                    return collectText(stream);
                });

                expect(result.text === 'final-from-vertex', `final answer from vertex (${result.text})`);
                // Hub saw Round 1 (1 req) + Round 2 (2 attempts) = 3; Round 3 stayed latched on Vertex!
                expect(hubStub.received.length === 3, `hub saw 3 requests total (got ${hubStub.received.length})`);
                expect(vertexStub.received.length === 2, `vertex saw Round 2 + Round 3 (got ${vertexStub.received.length})`);
                expect(sink.totals().route === 'vertex-fallback', `route updated to vertex-fallback`);

                // Inspect Round 2 body sent to Vertex: hub-sig-r1 must be rewritten to sentinel
                const r2Body = vertexStub.received[0]?.body ?? '';
                expect(!r2Body.includes('hub-sig-r1'), 'Round 2 to Vertex stripped hub-sig-r1');
                expect(
                    r2Body.includes(SKIP_THOUGHT_SIGNATURE_SENTINEL),
                    'Round 2 to Vertex carries skip_thought_signature_validator'
                );

                // Inspect Round 3 body sent to Vertex: hub-sig-r1 still sentinel, vertex-sig-r2 preserved!
                const r3Body = vertexStub.received[1]?.body ?? '';
                expect(!r3Body.includes('hub-sig-r1'), 'Round 3 to Vertex still rewrites hub-sig-r1');
                expect(r3Body.includes('vertex-sig-r2'), 'Round 3 to Vertex preserves own vertex-sig-r2');

                // Pure function check as well
                const sampleContents: Content[] = [
                    { role: 'user', parts: [{ text: 'hi' }] },
                    { role: 'model', parts: [{ text: 'r1', thoughtSignature: 'sig-1' }] },
                    { role: 'user', parts: [{ functionResponse: { name: 'fn', response: { output: 'ok' } } }] },
                    { role: 'model', parts: [{ text: 'r2', thoughtSignature: 'sig-2' }] },
                    { role: 'user', parts: [{ functionResponse: { name: 'fn', response: { output: 'ok2' } } }] },
                ];
                const rewritten = rewriteForeignThoughtSignatures(sampleContents, 1);
                expect(
                    rewritten[1]?.parts?.[0]?.thoughtSignature === SKIP_THOUGHT_SIGNATURE_SENTINEL,
                    'foreign round 1 signature rewritten'
                );
                expect(
                    rewritten[3]?.parts?.[0]?.thoughtSignature === 'sig-2',
                    'own round 2 signature preserved'
                );

                // Resume cross-backend: checkpoint from Hub resumed when CB is OPEN -> rewrites signatures
                const hubCheckpoint = checkpoints[0];
                expect(hubCheckpoint !== undefined, 'captured round 1 checkpoint from Hub');
                if (hubCheckpoint !== undefined) {
                    resetAll();
                    // Trip CB open with 402
                    hubStub.setQueue([httpError(402, 'no balance')]);
                    await quietRun(async () => {
                        const s = await platform.sendMessage(userMessages('trip'), {
                            model: 'gemini-4-hydrogen',
                            systemPrompt: 'sys',
                        });
                        await collectText(s);
                    });
                    vertexStub.received.length = 0;
                    vertexStub.setQueue([sseText('resumed-on-vertex')]);
                    const resumed = await quietRun(async () => {
                        const stream = await platform.sendMessage([], {
                            model: 'gemini-4-hydrogen',
                            systemPrompt: 'sys',
                            tools: makeTools(),
                            resumeFrom: hubCheckpoint,
                        });
                        return collectText(stream);
                    });
                    expect(resumed.text === 'resumed-on-vertex', `resumed cleanly on vertex (${resumed.text})`);
                    const resumeBody = vertexStub.received[0]?.body ?? '';
                    expect(!resumeBody.includes('hub-sig-r1'), 'resume stripped hub-sig-r1 from checkpoint');
                    expect(
                        resumeBody.includes(SKIP_THOUGHT_SIGNATURE_SENTINEL),
                        'resume injected sentinel for checkpoint foreign signature'
                    );
                }
            });
        },
    },
    {
        name: 'Image generation falls back from the dedicated image endpoint (non-streaming) to image-vertex-fallback (streaming)',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                imageHubStub.setQueue([httpError(403, 'Model price is not configured')]);
                vertexStub.setQueue([
                    sseParts([
                        { inlineData: { mimeType: 'image/png', data: PIXEL_PNG_BASE64 } },
                        { text: 'vertex-img-ok' },
                    ]),
                ]);
                const sink = createUsageSink();
                const platform = buildPlatform();
                const result = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('draw a cat'), {
                        model: GEMINI_IMAGE_MODEL,
                        systemPrompt: 'sys',
                        isImageModel: true,
                        maxRetries: 50,
                        usageSink: sink,
                    });
                    return collectText(stream);
                });
                expect(result.text === 'vertex-img-ok', `image fallback caption (${result.text})`);
                expect(result.chunks.some((chunk) => chunk.type === 'image'), 'image chunk returned from Vertex');
                expect(imageHubStub.received.length === 1, `image Hub tried once on 403 (got ${imageHubStub.received.length})`);
                expect(
                    vertexStub.received[0]?.path.endsWith(':streamGenerateContent') === true,
                    `Vertex fallback uses streaming endpoint (got ${vertexStub.received[0]?.path})`
                );
                expect(
                    sink.totals().route === 'image-vertex-fallback',
                    `route is image-vertex-fallback (got ${sink.totals().route})`
                );
            });
        },
    },
    {
        name: 'usage-cost applies GEMINI_HUB_COST_MULTIPLIER in force to unsnapshotted (v54) Hub lane usage, not to the route label',
        body: async () => {
            const makeGroup = (route: string | null, hubLane: LaneUsageTotals = EMPTY_LANE_USAGE): UsageGroupRow => ({
                model: 'gemini-4-hydrogen',
                route,
                replies: 1,
                repliesWithUsage: 1,
                promptTokens: 1_000_000,
                cachedTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                thoughtsTokens: 0,
                imageOutputTokens: 0,
                unsplitImageOutputTokens: 0,
                imagesWithoutUsage: 0,
                imageRowsWithoutUsage: 0,
                priorityRounds: 0,
                priorityPromptTokens: 0,
                priorityCachedTokens: 0,
                priorityOutputTokens: 0,
                hubLane,
                hubSecondaryLane: EMPTY_LANE_USAGE,
                laneExcess: EMPTY_LANE_TOKENS,
            });
            await withEnv({ GEMINI_HUB_COST_MULTIPLIER: '0.15' }, async () => {
                const direct = priceUsageGroup(makeGroup(null)).costUsd ?? 0;
                const hub = priceUsageGroup(makeGroup('hub', MILLION_PROMPT_LANE)).costUsd ?? 0;
                const imageHub = priceUsageGroup(makeGroup('image-hub', MILLION_PROMPT_LANE)).costUsd ?? 0;
                const largeMediaHub = priceUsageGroup(makeGroup('large-media', MILLION_PROMPT_LANE)).costUsd ?? 0;
                const legacyHubRow = priceUsageGroup(makeGroup('hub')).costUsd ?? 0;
                const fallback = priceUsageGroup(makeGroup('vertex-fallback')).costUsd ?? 0;
                const largeMedia = priceUsageGroup(makeGroup('vertex-large-media')).costUsd ?? 0;
                const imageFallback = priceUsageGroup(makeGroup('image-vertex-fallback')).costUsd ?? 0;

                expect(direct > 0, `direct cost > 0 (${direct})`);
                expect(Math.abs(hub - direct * 0.15) < 1e-9, `hub cost is 0.15x (${hub} vs ${direct * 0.15})`);
                expect(Math.abs(imageHub - direct * 0.15) < 1e-9, `image-hub cost is 0.15x (${imageHub})`);
                expect(Math.abs(largeMediaHub - direct * 0.15) < 1e-9, `large-media on the Hub is 0.15x (${largeMediaHub})`);
                expect(Math.abs(legacyHubRow - direct) < 1e-9, `a hub label without lane usage stays 1x (${legacyHubRow})`);
                expect(Math.abs(fallback - direct) < 1e-9, `vertex-fallback stays 1x (${fallback})`);
                expect(Math.abs(largeMedia - direct) < 1e-9, `vertex-large-media stays 1x (${largeMedia})`);
                expect(Math.abs(imageFallback - direct) < 1e-9, `image-vertex-fallback stays 1x (${imageFallback})`);
            });
        },
    },
    {
        name: 'GEMINI_DEFAULT_THINKING_EFFORT downgrades Gemini default without affecting explicit chat settings',
        body: async () => {
            await withEnv({ GEMINI_DEFAULT_THINKING_EFFORT: undefined }, async () => {
                const unset = resolveThinkingEffort('gemini-4-hydrogen', null);
                expect(unset.mode === 'default' && unset.value === null, 'unset stays mode=default');
                expect(codePolicyDefaultEffortOf('gemini-4-hydrogen') === 'xhigh', 'unset policy stays xhigh');
            });
            await withEnv({ GEMINI_DEFAULT_THINKING_EFFORT: 'medium' }, async () => {
                const downgraded = resolveThinkingEffort('gemini-4-hydrogen', null);
                expect(
                    downgraded.mode === 'explicit' &&
                        downgraded.value === 'medium' &&
                        downgraded.clamped === false &&
                        downgraded.source === 'model-default',
                    `medium default resolved (${JSON.stringify(downgraded)})`
                );
                const explicitLow = resolveThinkingEffort('gemini-4-hydrogen', 'low');
                expect(
                    explicitLow.mode === 'explicit' && explicitLow.value === 'low' && explicitLow.source === 'chat',
                    'explicit chat setting overrides env default'
                );
                expect(codePolicyDefaultEffortOf('gemini-4-hydrogen') === 'medium', 'codePolicyDefaultEffortOf returns medium');
            });
        },
    },
    {
        name: 'Dual-key Hub: Round 1 429 falls back to secondary Hub (1.0x), Round 2 tool loop upgrades to own Vertex',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([
                    httpError(429, 'rate limited', 'RESOURCE_EXHAUSTED'),
                    httpError(429, 'rate limited', 'RESOURCE_EXHAUSTED'),
                ]);
                secondaryHubStub.setQueue([
                    sseParts([
                        {
                            functionCall: { name: 'lookup_note', args: { key: 'ping' } },
                            thoughtSignature: 'foreign-hub-sig-r1',
                        },
                    ]),
                ]);
                vertexStub.setQueue([sseText('final-from-vertex')]);
                const platform = new GeminiPlatform({
                    client: makeHubClient(hubStub),
                    secondaryHubClient: makeHubClient(secondaryHubStub),
                    fallbackClient: makeVertexClient(vertexStub),
                    customEndpoint: true,
                    random: () => 0.5,
                });
                const sink = createUsageSink();
                const tools: TurnTools = makeTools();
                const result = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('use echo_tool'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                        tools,
                        usageSink: sink,
                    });
                    return collectText(stream);
                });
                expect(result.text.includes('final-from-vertex'), `expected vertex final text, got ${result.text}`);
                expect(hubStub.received.length === 2, `expected 2 primary hub attempts, got ${hubStub.received.length}`);
                expect(secondaryHubStub.received.length === 1, `expected 1 secondary hub attempt, got ${secondaryHubStub.received.length}`);
                expect(vertexStub.received.length === 1, `expected 1 vertex round-2 attempt, got ${vertexStub.received.length}`);
                expect(sink.totals().route === 'vertex-fallback', `expected final route=vertex-fallback, got ${sink.totals().route}`);
                expect(
                    vertexStub.received[0]!.body.includes(SKIP_THOUGHT_SIGNATURE_SENTINEL),
                    'round 2 on vertex rewrites round 1 foreign thoughtSignature'
                );
            });
        },
    },
    {
        name: 'Dual-key Hub: single-round reply stays on secondary Hub without touching Vertex and prices at secondary multiplier',
        body: async () => {
            hubStub.setQueue([httpError(403, 'waf blocked', 'PERMISSION_DENIED')]);
            secondaryHubStub.setQueue([sseText('ok-from-secondary', { 'x-axonhub-routed-via': '1727' })]);
            const platform = new GeminiPlatform({
                client: makeHubClient(hubStub),
                secondaryHubClient: makeHubClient(secondaryHubStub),
                fallbackClient: makeVertexClient(vertexStub),
                customEndpoint: true,
                random: () => 0.5,
            });
            const sink = createUsageSink();
            const result = await quietRun(async () => {
                const stream = await platform.sendMessage(userMessages('hello'), {
                    model: 'gemini-4-hydrogen',
                    systemPrompt: 'sys',
                    usageSink: sink,
                });
                return collectText(stream);
            });
            expect(result.text === 'ok-from-secondary', `expected secondary text, got ${result.text}`);
            expect(secondaryHubStub.received.length === 1, 'secondary hub served the reply');
            expect(vertexStub.received.length === 0, 'vertex not touched when secondary hub succeeds');
            expect(sink.totals().route === 'hub-secondary', `expected route=hub-secondary, got ${sink.totals().route}`);
            expect(
                sink.totals().hubSecondaryLane?.rounds === 1 && sink.totals().hubLane === null,
                `secondary round lands in the secondary lane (${JSON.stringify(sink.totals().hubSecondaryLane)})`
            );

            await withEnv(
                { GEMINI_HUB_COST_MULTIPLIER: '0.35', GEMINI_HUB_SECONDARY_COST_MULTIPLIER: '1' },
                async () => {
                    const baseRow: UsageGroupRow = {
                        model: 'gemini-4-hydrogen',
                        route: 'hub',
                        replies: 1,
                        repliesWithUsage: 1,
                        promptTokens: 1_000_000,
                        cachedTokens: 0,
                        cacheWriteTokens: 0,
                        outputTokens: 0,
                        thoughtsTokens: 0,
                        imageOutputTokens: 0,
                        unsplitImageOutputTokens: 0,
                        imagesWithoutUsage: 0,
                        imageRowsWithoutUsage: 0,
                        priorityRounds: 0,
                        priorityPromptTokens: 0,
                        priorityCachedTokens: 0,
                        priorityOutputTokens: 0,
                        hubLane: MILLION_PROMPT_LANE,
                        hubSecondaryLane: EMPTY_LANE_USAGE,
                        laneExcess: EMPTY_LANE_TOKENS,
                    };
                    const primaryCost = priceUsageGroup(baseRow).costUsd;
                    const secondaryCost = priceUsageGroup({
                        ...baseRow,
                        route: 'hub-secondary',
                        hubLane: EMPTY_LANE_USAGE,
                        hubSecondaryLane: MILLION_PROMPT_LANE,
                    }).costUsd;
                    expect(
                        primaryCost !== null && Math.abs(primaryCost - 0.525) < 1e-6,
                        `expected primary hub cost 0.525, got ${primaryCost}`
                    );
                    expect(
                        secondaryCost !== null && Math.abs(secondaryCost - 1.5) < 1e-6,
                        `expected secondary hub cost 1.5, got ${secondaryCost}`
                    );
                }
            );
        },
    },
    {
        name: 'gs:// large media with Hub largeMediaClient succeeds on Hub with route=large-media',
        body: async () => {
            hubStub.setQueue([sseText('video-from-hub', { 'x-axonhub-routed-via': '23782' })]);
            const platform = new GeminiPlatform({
                client: makeHubClient(hubStub),
                largeMediaClient: makeHubClient(hubStub),
                secondaryHubClient: makeHubClient(secondaryHubStub),
                fallbackClient: makeVertexClient(vertexStub),
                customEndpoint: true,
                random: () => 0.5,
            });
            const sink = createUsageSink();
            const result = await quietRun(async () => {
                const stream = await platform.sendMessage(largeMediaMessages(), {
                    model: 'gemini-4-hydrogen',
                    systemPrompt: 'sys',
                    usageSink: sink,
                });
                return collectText(stream);
            });
            expect(result.text === 'video-from-hub', `expected hub text, got ${result.text}`);
            expect(hubStub.received.length === 1, `hub received 1 request (got ${hubStub.received.length})`);
            expect(secondaryHubStub.received.length === 0, 'secondary hub untouched');
            expect(vertexStub.received.length === 0, 'vertex untouched');
            expect(sink.totals().route === 'large-media', `expected route=large-media, got ${sink.totals().route}`);
        },
    },
    {
        name: 'gs:// large media Hub 400 falls back directly to own Vertex SA skipping secondary Hub',
        body: async () => {
            hubStub.setQueue([
                httpError(400, 'Unable to submit request because it has an empty mimeType parameter in fileData', 'INVALID_ARGUMENT'),
            ]);
            const platform = new GeminiPlatform({
                client: makeHubClient(hubStub),
                largeMediaClient: makeHubClient(hubStub),
                secondaryHubClient: makeHubClient(secondaryHubStub),
                fallbackClient: makeVertexClient(vertexStub),
                customEndpoint: true,
                random: () => 0.5,
            });
            const sink = createUsageSink();
            const result = await quietRun(async () => {
                const stream = await platform.sendMessage(largeMediaMessages(), {
                    model: 'gemini-4-hydrogen',
                    systemPrompt: 'sys',
                    usageSink: sink,
                });
                return collectText(stream);
            });
            expect(result.text === 'from-vertex', `expected vertex fallback text, got ${result.text}`);
            expect(hubStub.received.length === 1, `hub tried once (got ${hubStub.received.length})`);
            expect(secondaryHubStub.received.length === 0, `secondary hub skipped for gs:// (got ${secondaryHubStub.received.length})`);
            expect(vertexStub.received.length === 1, `vertex served fallback (got ${vertexStub.received.length})`);
            expect(
                sink.totals().route === 'vertex-large-media',
                `expected route=vertex-large-media, got ${sink.totals().route}`
            );
        },
    },
    {
        name: 'primary Hub retries up to maxRetries=3 with exponential backoff and succeeds on attempt 3 without Vertex fallback',
        body: async () => {
            const cb = new HubCircuitBreaker({ name: 'hub', failureThreshold: 3, cooldownMs: 60_000 });
            const ticket = cb.acquire();
            expect(ticket !== 'bypass', 'closed circuit yields a ticket');
            const waits: number[] = [];
            let calls = 0;
            const outcome = await attemptOnHub({
                circuit: cb,
                ticket: ticket === 'bypass' ? 'hub' : ticket,
                open: async () => {
                    calls += 1;
                    if (calls < 3) throw Object.assign(new Error('rate limit'), { status: 429 });
                    return 'ok';
                },
                largeMedia: false,
                maxRetries: 3,
                isStopped: () => false,
                waitBeforeRetry: async (attempt) => {
                    waits.push(hubRetryWaitMs(800, attempt, () => 0.5));
                },
            });
            expect(outcome.kind === 'opened' && outcome.value === 'ok', 'attemptOnHub succeeded on attempt 3');
            expect(calls === 3, `expected 3 attempts, got ${calls}`);
            expect(
                waits.length === 2 && waits[0] === 800 && waits[1] === 1600,
                `expected exponential waits [800, 1600], got ${JSON.stringify(waits)}`
            );
            expect(hubRetryWaitMs(800, 6, () => 0.5) === 15_000, 'exponential backoff caps at 15000ms');
            expect(cb.snapshot().consecutiveFailures === 0, 'success resets circuit failures');

            await withEnv({ GEMINI_PROXY_MAX_RETRIES: '3', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([
                    httpError(429, 'rate limit', 'RESOURCE_EXHAUSTED'),
                    httpError(429, 'rate limit', 'RESOURCE_EXHAUSTED'),
                ]);
                const platform = buildPlatform();
                const result = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('hi'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                    });
                    return collectText(stream);
                });
                expect(result.text === 'from-hub', `expected hub text, got ${result.text}`);
                expect(hubStub.received.length === 3, `expected 3 hub attempts, got ${hubStub.received.length}`);
                expect(vertexStub.received.length === 0, `vertex untouched (got ${vertexStub.received.length})`);
            });
        },
    },
    {
        name: 'primary Hub exhausts maxRetries=2 on 429 and falls back to Vertex with a single circuit-breaker failure',
        body: async () => {
            await withEnv({ GEMINI_PROXY_MAX_RETRIES: '2', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([
                    httpError(429, 'rate limit', 'RESOURCE_EXHAUSTED'),
                    httpError(429, 'rate limit', 'RESOURCE_EXHAUSTED'),
                    httpError(429, 'rate limit', 'RESOURCE_EXHAUSTED'),
                ]);
                const platform = buildPlatform();
                const result = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('hi'), {
                        model: 'gemini-4-hydrogen',
                        systemPrompt: 'sys',
                    });
                    return collectText(stream);
                });
                expect(result.text === 'from-vertex', `expected vertex text, got ${result.text}`);
                expect(hubStub.received.length === 3, `expected 3 hub attempts (1 + 2 retries), got ${hubStub.received.length}`);
                expect(vertexStub.received.length === 1, `expected 1 vertex fallback, got ${vertexStub.received.length}`);
                const hubCircuit = platform.hubCircuitSnapshots().find((snapshot) => snapshot.lane === 'hub');
                expect(
                    hubCircuit?.state === 'closed' && hubCircuit.consecutiveFailures === 1,
                    `expected single CB failure record, got ${JSON.stringify(hubCircuit)}`
                );
            });
        },
    },
    {
        name: 'hub-secondary retries on 429 when secondaryMaxRetries=2 and succeeds without latching to Vertex',
        body: async () => {
            await withEnv(
                {
                    GEMINI_PROXY_MAX_RETRIES: '0',
                    GEMINI_HUB_SECONDARY_MAX_RETRIES: '2',
                    GEMINI_PROXY_RETRY_DELAY_MS: '10',
                },
                async () => {
                    hubStub.setQueue([httpError(429, 'primary rate limit', 'RESOURCE_EXHAUSTED')]);
                    secondaryHubStub.setQueue([
                        httpError(429, 'secondary rate limit 1', 'RESOURCE_EXHAUSTED'),
                        httpError(429, 'secondary rate limit 2', 'RESOURCE_EXHAUSTED'),
                    ]);
                    const platform = new GeminiPlatform({
                        client: makeHubClient(hubStub),
                        secondaryHubClient: makeHubClient(secondaryHubStub),
                        fallbackClient: makeVertexClient(vertexStub),
                        customEndpoint: true,
                        random: () => 0.5,
                    });
                    const sink = createUsageSink();
                    const result = await quietRun(async () => {
                        const stream = await platform.sendMessage(userMessages('hi'), {
                            model: 'gemini-4-hydrogen',
                            systemPrompt: 'sys',
                            tools: makeTools(),
                            usageSink: sink,
                        });
                        return collectText(stream);
                    });
                    expect(result.text === 'from-hub-secondary', `expected secondary hub text, got ${result.text}`);
                    expect(hubStub.received.length === 1, `expected 1 primary attempt, got ${hubStub.received.length}`);
                    expect(
                        secondaryHubStub.received.length === 3,
                        `expected 3 secondary attempts (1 + 2 retries), got ${secondaryHubStub.received.length}`
                    );
                    expect(vertexStub.received.length === 0, `vertex untouched (got ${vertexStub.received.length})`);
                    expect(
                        sink.totals().route === 'hub-secondary',
                        `expected route=hub-secondary, got ${sink.totals().route}`
                    );
                }
            );
        },
    },
    {
        name: 'attemptOnHub exits immediately without waiting on non-retryable error (403 or timeout)',
        body: async () => {
            const runNonRetryable = async (err: Error): Promise<{ calls: number; waits: number; kind: string }> => {
                const cb = new HubCircuitBreaker({ name: 'hub', failureThreshold: 3, cooldownMs: 60_000 });
                const ticket = cb.acquire();
                let calls = 0;
                let waits = 0;
                const outcome = await attemptOnHub({
                    circuit: cb,
                    ticket: ticket === 'bypass' ? 'hub' : ticket,
                    open: async () => {
                        calls += 1;
                        throw err;
                    },
                    largeMedia: false,
                    maxRetries: 3,
                    isStopped: () => false,
                    waitBeforeRetry: async () => {
                        waits += 1;
                    },
                });
                return { calls, waits, kind: outcome.kind };
            };

            const forbidden = await runNonRetryable(Object.assign(new Error('Forbidden'), { status: 403 }));
            expect(
                forbidden.calls === 1 && forbidden.waits === 0 && forbidden.kind === 'fall-back',
                `403 must exit immediately without waiting (got ${JSON.stringify(forbidden)})`
            );

            const timedOut = await runNonRetryable(new Error('Request timed out'));
            expect(
                timedOut.calls === 1 && timedOut.waits === 0 && timedOut.kind === 'fall-back',
                `timeout must exit immediately without waiting (got ${JSON.stringify(timedOut)})`
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    resetAll();
    results.push(await runCase(testCase.name, testCase.body));
}
await Promise.all([hubStub.server.close(), secondaryHubStub.server.close(), vertexStub.server.close(), imageHubStub.server.close()]);
reportResults(results);
