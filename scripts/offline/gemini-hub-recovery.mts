/**
 * Offline tests for the Hub routing fixes of audit 2026-12-12: circuit
 * tickets settled on every path (P0-1), checkpoint backends (P1-1), resume
 * restoring the lane latch (P1-2), prompt blocks are answers (P1-3), timeout
 * defaults and no Hub retry after a timeout (P1-4), gs:// media arriving
 * mid-reply (P1-5), the image lane's budget (P1-6), per-round lanes in usage
 * (P1-7), a disabled primary key still trying the secondary key on the same
 * host, and the fallback log excerpt / GCS service agent (P1-12).
 *
 * Run: `pnpm test:offline gemini-hub-recovery`
 */
import type { ServerResponse } from 'node:http';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    collectText,
    httpError,
    largeMediaMessages,
    makeHubClient,
    makeVertexClient,
    PIXEL_PNG_BASE64,
    quietRun,
    sseHang,
    sseParts,
    sseText,
    startScriptedStub,
    userMessages,
    withEnv,
    type ScriptedStub,
    type StubResponder,
} from './support/gemini-hub-stubs.mts';
import { GeminiPlatform, type GeminiPlatformOptions } from '../../src/ai/platforms/gemini-platform.js';
import {
    GEMINI_CHECKPOINT_BACKENDS,
    geminiSnapshotOf,
} from '../../src/ai/platforms/gemini/gemini-checkpoint.js';
import { classifyHubFallback, HubCircuitBreaker } from '../../src/ai/platforms/gemini/gemini-hub-circuit.js';
import { errorExcerptOf, gcsServiceAgentOf, isEdgeBlock } from '../../src/ai/platforms/gemini/gemini-hub-errors.js';
import { SKIP_THOUGHT_SIGNATURE_SENTINEL } from '../../src/ai/platforms/gemini/gemini-round-contents.js';
import { createUsageSink } from '../../src/ai/usage/usage-sink.js';
import { createTurnTools, type TurnTools } from '../../src/ai/tools/index.js';
import type { ToolLoopCheckpoint } from '../../src/ai/tools/tool-loop-checkpoint.js';
import type { InterjectionHook, StreamChunk, UnifiedMessage } from '../../src/ai/types.js';
import { GEMINI_IMAGE_MODEL } from '../../src/config/models.js';
import {
    getGeminiLargeMediaProxyTimeoutMs,
    getGeminiProxyFirstChunkTimeoutMs,
    isGeminiVertexFallbackEnabled,
} from '../../src/config/tuning.js';

const HUB_TEXT = 'from-hub';
const SECONDARY_TEXT = 'from-hub-secondary';
const VERTEX_TEXT = 'from-vertex';
const LARGE_TEXT = 'from-large-media';

const imageJson =
    (caption: string, delayMs = 0): StubResponder =>
    (_request, response) => {
        const send = (): void => {
            if (response.writableEnded) return;
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(
                JSON.stringify({
                    candidates: [
                        {
                            content: {
                                role: 'model',
                                parts: [{ inlineData: { mimeType: 'image/png', data: PIXEL_PNG_BASE64 } }, { text: caption }],
                            },
                            finishReason: 'STOP',
                        },
                    ],
                })
            );
        };
        if (delayMs === 0) send();
        else {
            const timer = setTimeout(send, delayMs);
            response.on('close', () => clearTimeout(timer));
        }
    };

const blockedSse = (): StubResponder => (_request, response: ServerResponse) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(
        `data: ${JSON.stringify({
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
        })}\n\n`
    );
};

const htmlForbidden = (): StubResponder => (_request, response) => {
    response.writeHead(403, { 'Content-Type': 'text/html' });
    response.end('<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>blocked</body></html>');
};

const hubStub = await startScriptedStub(sseText(HUB_TEXT));
const secondaryStub = await startScriptedStub(sseText(SECONDARY_TEXT));
const vertexStub = await startScriptedStub(sseText(VERTEX_TEXT));
const largeStub = await startScriptedStub(sseText(LARGE_TEXT));
const imageHubStub = await startScriptedStub(imageJson('img-from-hub'));
const allStubs: readonly ScriptedStub[] = [hubStub, secondaryStub, vertexStub, largeStub, imageHubStub];

const resetStubs = (): void => {
    for (const stub of allStubs) {
        stub.received.length = 0;
        stub.setQueue([]);
    }
    hubStub.setDefault(sseText(HUB_TEXT));
    secondaryStub.setDefault(sseText(SECONDARY_TEXT));
    vertexStub.setDefault(sseText(VERTEX_TEXT));
    largeStub.setDefault(sseText(LARGE_TEXT));
    imageHubStub.setDefault(imageJson('img-from-hub'));
};

interface PlatformSetup {
    readonly now?: () => number;
    readonly secondary?: boolean;
    readonly secondarySameHost?: boolean;
    readonly vertex?: boolean;
    readonly largeMedia?: boolean;
    readonly image?: boolean;
}

const buildPlatform = (setup: PlatformSetup = {}): GeminiPlatform => {
    const options: GeminiPlatformOptions = {
        client: makeHubClient(hubStub),
        customEndpoint: true,
        random: () => 0.5,
        ...(setup.now === undefined ? {} : { now: setup.now }),
        ...(setup.secondary === true ? { secondaryHubClient: makeHubClient(secondaryStub) } : {}),
        ...(setup.secondarySameHost === undefined ? {} : { secondaryHubSameHost: setup.secondarySameHost }),
        ...(setup.vertex === false ? {} : { fallbackClient: makeVertexClient(vertexStub) }),
        ...(setup.largeMedia === true ? { largeMediaClient: makeHubClient(largeStub) } : {}),
        ...(setup.image === true ? { imageClient: makeHubClient(imageHubStub) } : {}),
    };
    return new GeminiPlatform(options);
};

const makeTools = (): TurnTools =>
    createTurnTools([
        {
            definition: {
                name: 'lookup_note',
                description: 'Lookup a note',
                inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
            },
            execute: async (args) => ({ content: `result:${JSON.stringify(args)}`, isError: false, images: [], record: null }),
        },
    ]);

const callPart = (id: string, signature: string): unknown => ({
    functionCall: { id, name: 'lookup_note', args: { key: id } },
    thoughtSignature: signature,
});

interface ReplyOptions {
    readonly tools?: boolean;
    readonly signal?: AbortSignal;
    readonly resumeFrom?: ToolLoopCheckpoint;
    readonly checkpoints?: ToolLoopCheckpoint[];
    readonly interjection?: InterjectionHook;
    readonly messages?: UnifiedMessage[];
    readonly sink?: ReturnType<typeof createUsageSink>;
}

interface ReplyResult {
    readonly text: string;
    readonly chunks: StreamChunk[];
    readonly error: unknown;
}

/** One chat reply through the platform; resolves its text, or the error it failed with */
const replyLoud = async (platform: GeminiPlatform, options: ReplyOptions = {}): Promise<ReplyResult> => {
        try {
            const stream = await platform.sendMessage(options.messages ?? userMessages('hi'), {
                model: 'gemini-4-hydrogen',
                systemPrompt: 'sys',
                ...(options.tools === true || options.resumeFrom !== undefined ? { tools: makeTools() } : {}),
                ...(options.signal === undefined ? {} : { signal: options.signal }),
                ...(options.resumeFrom === undefined ? {} : { resumeFrom: options.resumeFrom }),
                ...(options.checkpoints === undefined
                    ? {}
                    : { checkpointSink: (checkpoint: ToolLoopCheckpoint) => options.checkpoints?.push(checkpoint) }),
                ...(options.interjection === undefined ? {} : { interjection: options.interjection }),
                ...(options.sink === undefined ? {} : { usageSink: options.sink }),
            });
            const collected = await collectText(stream);
            return { ...collected, error: null };
        } catch (error) {
            return { text: '', chunks: [], error };
        }
};

const reply = (platform: GeminiPlatform, options: ReplyOptions = {}): Promise<ReplyResult> =>
    quietRun(() => replyLoud(platform, options));

/** Console warnings written while `run` runs (other console output is muted) */
const captureWarnings = async (run: () => Promise<unknown>): Promise<string[]> => {
    const warnings: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = () => {};
    console.error = () => {};
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
    };
    try {
        await run();
    } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;
    }
    return warnings;
};

const abortAfter = (ms: number): AbortSignal => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
};

/** A platform whose Hub circuit is open, with the clock right at the end of its cooldown */
const platformWithOpenHub = async (
    setup: Omit<PlatformSetup, 'now'> = {}
): Promise<{ readonly platform: GeminiPlatform; readonly advance: (ms: number) => void }> => {
    let clock = 1_000;
    const platform = buildPlatform({ ...setup, now: () => clock });
    hubStub.setQueue([httpError(402, 'Insufficient balance')]);
    await reply(platform);
    resetStubs();
    return { platform, advance: (ms) => (clock += ms) };
};

const COOLDOWN_ENV = { GEMINI_HUB_CB_COOLDOWN_MS: '1000', GEMINI_PROXY_RETRY_DELAY_MS: '10' };

const cases: Array<{ readonly name: string; readonly body: () => Promise<void> }> = [
    {
        name: 'breaker: release hands a half-open probe back, a lost probe expires, opening forgets the probe',
        body: async () => {
            let now = 0;
            const breaker = new HubCircuitBreaker({
                name: 'unit',
                failureThreshold: 1,
                cooldownMs: 1_000,
                probeTimeoutMs: 5_000,
                now: () => now,
            });
            await quietRun(async () => {
                breaker.recordFailure('hub');
                expect(breaker.getState() === 'OPEN', 'one failure opens at threshold 1');
                now += 1_000;
                const probe = breaker.acquire();
                expect(probe === 'half-open', `first caller after cooldown probes (got ${probe})`);
                expect(breaker.acquire() === 'bypass', 'a second caller bypasses while the probe is out');
                breaker.release(probe);
                expect(breaker.getState() === 'HALF_OPEN', 'release keeps HALF_OPEN');
                const reprobe = breaker.acquire();
                expect(reprobe === 'half-open', `a released probe lets the next caller probe at once (got ${reprobe})`);

                // The re-probe is never settled: after probeTimeoutMs it counts as lost
                now += 4_999;
                expect(breaker.acquire() === 'bypass', 'probe still trusted before its timeout');
                now += 1;
                expect(breaker.acquire() === 'half-open', 'a lost probe is replaced after probeTimeoutMs');

                // A stale 'hub' ticket fails while a probe is out: the circuit re-opens and forgets the probe
                breaker.recordFailure('hub');
                expect(breaker.getState() === 'OPEN', 'stale failure re-opens');
                now += 1_000;
                expect(breaker.acquire() === 'half-open', 'next cooldown probes again (probe flag was cleared)');
                breaker.release('hub');
                expect(breaker.getState() === 'HALF_OPEN', 'releasing a hub ticket changes nothing');
            });
        },
    },
    {
        name: 'P0-1: half-open probe stopped by the user releases the probe (single request)',
        body: async () => {
            await withEnv(COOLDOWN_ENV, async () => {
                const { platform, advance } = await platformWithOpenHub();
                advance(1_000);
                hubStub.setQueue([sseHang(5_000)]);
                const stopped = await reply(platform, { signal: abortAfter(150) });
                expect(stopped.error instanceof Error && stopped.error.message === 'Aborted', 'probe request was stopped');
                expect(vertexStub.received.length === 0, 'a stop does not fall back');
                const next = await reply(platform);
                expect(next.text === HUB_TEXT, `next request probes the Hub again (got ${next.text || String(next.error)})`);
            });
        },
    },
    {
        name: 'P0-1: half-open probe answered 400 closes the circuit',
        body: async () => {
            await withEnv(COOLDOWN_ENV, async () => {
                const { platform, advance } = await platformWithOpenHub();
                advance(1_000);
                hubStub.setQueue([httpError(400, 'INVALID_ARGUMENT: bad payload', 'INVALID_ARGUMENT')]);
                const rejected = await reply(platform);
                expect(rejected.error !== null, '400 reaches the caller');
                expect(vertexStub.received.length === 0, '400 does not fall back');
                const next = await reply(platform);
                expect(next.text === HUB_TEXT, `circuit closed: next request on Hub (got ${next.text || String(next.error)})`);
                const third = await reply(platform);
                expect(third.text === HUB_TEXT, 'and stays on Hub');
            });
        },
    },
    {
        name: 'P0-1: half-open probe stopped while waiting to retry releases the probe',
        body: async () => {
            await withEnv({ ...COOLDOWN_ENV, GEMINI_PROXY_RETRY_DELAY_MS: '800' }, async () => {
                const { platform, advance } = await platformWithOpenHub();
                advance(1_000);
                hubStub.setQueue([httpError(503, 'upstream busy', 'UNAVAILABLE')]);
                const stopped = await reply(platform, { signal: abortAfter(250) });
                expect(stopped.error instanceof Error && stopped.error.message === 'Aborted', 'stopped during the retry wait');
                expect(hubStub.received.length === 1, `one Hub attempt before the stop (got ${hubStub.received.length})`);
                const next = await reply(platform);
                expect(next.text === HUB_TEXT, `next request probes the Hub (got ${next.text || String(next.error)})`);
            });
        },
    },
    {
        name: 'P0-1: secondary half-open probe stopped by the user releases hubSecondaryCircuit',
        body: async () => {
            await withEnv(COOLDOWN_ENV, async () => {
                let clock = 1_000;
                const platform = buildPlatform({ now: () => clock, secondary: true });
                // Primary 429 twice, secondary 401: the secondary circuit opens at once
                hubStub.setQueue([httpError(429, 'busy', 'RESOURCE_EXHAUSTED'), httpError(429, 'busy', 'RESOURCE_EXHAUSTED')]);
                secondaryStub.setQueue([httpError(401, 'Unauthorized', 'UNAUTHENTICATED')]);
                const first = await reply(platform);
                expect(first.text === VERTEX_TEXT, `secondary 401 fell back to Vertex (got ${first.text})`);
                resetStubs();
                clock += 1_000;
                hubStub.setDefault(httpError(429, 'busy', 'RESOURCE_EXHAUSTED'));
                secondaryStub.setQueue([sseHang(5_000)]);
                const stopped = await reply(platform, { signal: abortAfter(200) });
                expect(stopped.error instanceof Error && stopped.error.message === 'Aborted', 'secondary probe was stopped');
                expect(secondaryStub.received.length === 1, 'the stopped request was the secondary probe');
                const next = await reply(platform);
                expect(next.text === SECONDARY_TEXT, `secondary probed again (got ${next.text || String(next.error)})`);
            });
        },
    },
    {
        name: 'P0-1: tool loop half-open probe stopped mid-round releases the probe',
        body: async () => {
            await withEnv(COOLDOWN_ENV, async () => {
                const { platform, advance } = await platformWithOpenHub();
                advance(1_000);
                hubStub.setQueue([sseHang(5_000)]);
                const stopped = await reply(platform, { tools: true, signal: abortAfter(150) });
                expect(stopped.error !== null, 'tool loop reply was stopped');
                const next = await reply(platform, { tools: true });
                expect(next.text === HUB_TEXT, `tool loop probes the Hub again (got ${next.text || String(next.error)})`);
                expect(vertexStub.received.length === 0, 'Vertex never touched');
            });
        },
    },
    {
        name: 'P1-1: every checkpoint backend round-trips; a reply that ran Round 1 on hub-secondary resumes',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([httpError(429, 'busy', 'RESOURCE_EXHAUSTED'), httpError(429, 'busy', 'RESOURCE_EXHAUSTED')]);
                secondaryStub.setQueue([sseParts([callPart('call_r1', 'secondary-sig-r1')])]);
                vertexStub.setQueue([sseText('final-after-secondary')]);
                const checkpoints: ToolLoopCheckpoint[] = [];
                const platform = buildPlatform({ secondary: true });
                const first = await reply(platform, { tools: true, checkpoints });
                expect(first.text === 'final-after-secondary', `first reply finished on Vertex (${first.text})`);
                const afterRound1 = checkpoints[0];
                expect(afterRound1 !== undefined, 'checkpoint after Round 1');
                if (afterRound1 === undefined) return;
                expect(
                    geminiSnapshotOf(afterRound1).backend === 'hub-secondary',
                    `checkpoint names hub-secondary (got ${geminiSnapshotOf(afterRound1).backend})`
                );

                for (const backend of GEMINI_CHECKPOINT_BACKENDS) {
                    const state = Object.assign({}, afterRound1.state, { backend, switchedAtToolRound: 1 });
                    const snapshot = geminiSnapshotOf({ ...afterRound1, state });
                    expect(snapshot.backend === backend, `${backend} round-trips`);
                    expect(snapshot.switchedAtToolRound === 1, `${backend}: switchedAtToolRound round-trips`);
                }

                resetStubs();
                vertexStub.setQueue([sseText('resumed-after-secondary')]);
                const resumed = await reply(buildPlatform({ secondary: true }), { resumeFrom: afterRound1 });
                expect(resumed.error === null, `resume did not throw (${String(resumed.error)})`);
                expect(resumed.text === 'resumed-after-secondary', `resumed on Vertex (got ${resumed.text})`);
                expect(hubStub.received.length === 0, 'resume did not go back to the primary Hub');
                const body = vertexStub.received[0]?.body ?? '';
                expect(!body.includes('secondary-sig-r1'), 'secondary signature rewritten for Vertex');
                expect(body.includes(SKIP_THOUGHT_SIGNATURE_SENTINEL), 'sentinel in place');
            });
        },
    },
    {
        name: 'P1-2: a checkpoint taken on vertex-fallback resumes on Vertex even with the Hub healthy',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([
                    sseParts([callPart('call_r1', 'hub-sig-r1')]),
                    httpError(503, 'down', 'UNAVAILABLE'),
                    httpError(503, 'down', 'UNAVAILABLE'),
                ]);
                vertexStub.setQueue([sseParts([callPart('call_r2', 'vertex-sig-r2')]), sseText('final')]);
                const checkpoints: ToolLoopCheckpoint[] = [];
                await reply(buildPlatform(), { tools: true, checkpoints });
                const onVertex = checkpoints.find((checkpoint) => geminiSnapshotOf(checkpoint).backend === 'vertex-fallback');
                expect(onVertex !== undefined, `a checkpoint taken on Vertex (backends: ${checkpoints.map((checkpoint) => geminiSnapshotOf(checkpoint).backend).join(',')})`);
                if (onVertex === undefined) return;
                const snapshot = geminiSnapshotOf(onVertex);
                expect(snapshot.backend === 'vertex-fallback', `backend vertex-fallback (got ${snapshot.backend})`);
                expect(snapshot.switchedAtToolRound === 1, `switch recorded at round 1 (got ${snapshot.switchedAtToolRound})`);

                resetStubs();
                vertexStub.setQueue([sseText('resumed-on-vertex')]);
                const resumed = await reply(buildPlatform(), { resumeFrom: onVertex });
                expect(resumed.text === 'resumed-on-vertex', `resumed on Vertex (got ${resumed.text || String(resumed.error)})`);
                expect(hubStub.received.length === 0, `Hub untouched by the resume (got ${hubStub.received.length})`);
                const body = vertexStub.received[0]?.body ?? '';
                expect(!body.includes('hub-sig-r1'), 'Hub round signature rewritten');
                expect(body.includes('vertex-sig-r2'), "Vertex's own signature kept");

                // No Vertex client any more: the resume goes to the Hub with every earlier signature rewritten
                resetStubs();
                hubStub.setQueue([sseText('resumed-on-hub')]);
                const onHub = await reply(buildPlatform({ vertex: false }), { resumeFrom: onVertex });
                expect(onHub.text === 'resumed-on-hub', `resumed on Hub (got ${onHub.text || String(onHub.error)})`);
                const hubBody = hubStub.received[0]?.body ?? '';
                expect(!hubBody.includes('vertex-sig-r2') && !hubBody.includes('hub-sig-r1'), 'no foreign signature reaches the Hub');
            });
        },
    },
    {
        name: 'P1-3: a prompt block is an answer: no fallback, no circuit count, image endpoint keeps the block',
        body: async () => {
            await withEnv({ GEMINI_HUB_CB_FAILURE_THRESHOLD: '2', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                const platform = buildPlatform();
                for (let index = 0; index < 3; index += 1) {
                    hubStub.setQueue([blockedSse()]);
                    const blocked = await reply(platform, { tools: true });
                    expect(blocked.error === null, `blocked round ${index + 1} ends cleanly (${String(blocked.error)})`);
                }
                expect(hubStub.received.length === 3, `each blocked reply sent once (got ${hubStub.received.length})`);
                expect(vertexStub.received.length === 0, 'no fallback on a prompt block');
                const next = await reply(platform, { tools: true });
                expect(next.text === HUB_TEXT, 'circuit stayed closed');
                expect(
                    classifyHubFallback(new Error('Blocked by safety system content_filter'), false) === 'none',
                    'content filter outranks the empty-stream rule'
                );

                // Non-streaming image endpoint: the block reaches the caller as a response
                resetStubs();
                imageHubStub.setQueue([
                    (_request, response) => {
                        response.writeHead(200, { 'Content-Type': 'application/json' });
                        response.end(JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }));
                    },
                ]);
                const imagePlatform = buildPlatform({ image: true });
                const done = await quietRun(async () => {
                    const stream = await imagePlatform.sendMessage(userMessages('draw'), {
                        model: GEMINI_IMAGE_MODEL,
                        isImageModel: true,
                        maxRetries: 1,
                    });
                    return collectText(stream);
                });
                const last = done.chunks.at(-1);
                expect(
                    last?.type === 'done' && JSON.stringify(last.rawResponse).includes('PROHIBITED_CONTENT'),
                    'done chunk carries the block reason'
                );
                expect(vertexStub.received.length === 0, 'image block did not fall back');
            });
        },
    },
    {
        name: 'P1-4: timeout defaults; large-media lane never retries the Hub',
        body: async () => {
            await withEnv(
                { GEMINI_PROXY_FIRST_CHUNK_TIMEOUT_MS: undefined, GEMINI_LARGE_MEDIA_PROXY_TIMEOUT_MS: undefined },
                async () => {
                    expect(getGeminiProxyFirstChunkTimeoutMs() === 90_000, 'Hub first-chunk default is 90s');
                    expect(getGeminiLargeMediaProxyTimeoutMs() === 300_000, 'large-media Hub default is 300s');
                }
            );
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                largeStub.setQueue([httpError(503, 'down', 'UNAVAILABLE')]);
                const result = await reply(buildPlatform({ largeMedia: true }), { messages: largeMediaMessages() });
                expect(result.text === VERTEX_TEXT, `large media fell back to Vertex (got ${result.text})`);
                expect(largeStub.received.length === 1, `large-media Hub tried once (got ${largeStub.received.length})`);
            });
        },
    },
    {
        name: 'P1-5: gs:// media arriving mid-reply moves the rest of the reply to the large-media lane',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                const interjectionOnce = (): InterjectionHook => {
                    let drained = false;
                    return {
                        drainForNextRound: async () => {
                            if (drained) return [];
                            drained = true;
                            return [
                                {
                                    role: 'user',
                                    content: [
                                        { type: 'text', text: '看这个视频' },
                                        { type: 'media', fileUri: 'gs://tg-bot-large-files/late.mp4', mimeType: 'video/mp4' },
                                    ],
                                },
                            ];
                        },
                    };
                };

                hubStub.setQueue([sseParts([callPart('call_r1', 'hub-sig-r1')])]);
                largeStub.setQueue([sseText('video-seen')]);
                const sink = createUsageSink();
                const result = await reply(buildPlatform({ largeMedia: true }), {
                    tools: true,
                    interjection: interjectionOnce(),
                    sink,
                });
                expect(result.text === 'video-seen', `round 2 answered on the large-media lane (got ${result.text || String(result.error)})`);
                expect(hubStub.received.length === 1, `primary Hub only saw round 1 (got ${hubStub.received.length})`);
                const body = largeStub.received[0]?.body ?? '';
                expect(body.includes('gs://tg-bot-large-files/late.mp4'), 'the gs:// reference went to the bucket-capable lane');
                expect(!body.includes('hub-sig-r1'), 'round-1 signature rewritten for the new lane');
                expect(sink.totals().route === 'large-media', `route is large-media (got ${sink.totals().route})`);

                // Without a dedicated key the injected own-Vertex client reads the bucket
                resetStubs();
                hubStub.setQueue([sseParts([callPart('call_r1', 'hub-sig-r1')])]);
                vertexStub.setQueue([sseText('video-seen-on-vertex')]);
                const onVertex = await reply(buildPlatform(), { tools: true, interjection: interjectionOnce() });
                expect(onVertex.text === 'video-seen-on-vertex', `own Vertex read it (got ${onVertex.text || String(onVertex.error)})`);
                expect((vertexStub.received[0]?.body ?? '').includes('gs://tg-bot-large-files/late.mp4'), 'gs:// sent to Vertex');
                expect(hubStub.received.length === 1, 'Hub never saw the gs:// reference');

                // No client can read the bucket: the reference is replaced by a note
                resetStubs();
                hubStub.setQueue([sseParts([callPart('call_r1', 'hub-sig-r1')]), sseText('answered-without-video')]);
                const stripped = await reply(buildPlatform({ vertex: false }), { tools: true, interjection: interjectionOnce() });
                expect(stripped.text === 'answered-without-video', `reply survives (got ${stripped.text || String(stripped.error)})`);
                expect(!(hubStub.received[1]?.body ?? '').includes('gs://'), 'no gs:// reference reached the Hub');
            });
        },
    },
    {
        name: 'P1-6: non-streaming image Hub gets the caller budget; the Vertex fallback retry budget is capped',
        body: async () => {
            await withEnv({ GEMINI_IMAGE_PROXY_TIMEOUT_MS: '100', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                imageHubStub.setQueue([imageJson('slow-but-healthy', 300)]);
                const platform = buildPlatform({ image: true });
                const slow = await quietRun(async () => {
                    const stream = await platform.sendMessage(userMessages('draw'), {
                        model: GEMINI_IMAGE_MODEL,
                        isImageModel: true,
                        maxRetries: 1,
                        timeout: 36_000,
                    });
                    return collectText(stream);
                });
                expect(slow.text === 'slow-but-healthy', `slow image served by the Hub (got ${slow.text})`);
                expect(imageHubStub.received.length === 1, 'one Hub request');
                expect(vertexStub.received.length === 0, 'no Vertex fallback');
            });
            resetStubs();
            await withEnv({ GEMINI_IMAGE_VERTEX_FALLBACK_MAX_RETRIES: '2', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                imageHubStub.setQueue([httpError(403, 'Model price is not configured', 'PERMISSION_DENIED')]);
                vertexStub.setDefault(httpError(503, 'vertex busy', 'UNAVAILABLE'));
                let failed = false;
                await quietRun(async () => {
                    try {
                        const stream = await buildPlatform({ image: true }).sendMessage(userMessages('draw'), {
                            model: GEMINI_IMAGE_MODEL,
                            isImageModel: true,
                            maxRetries: 50,
                        });
                        await collectText(stream);
                    } catch {
                        failed = true;
                    }
                });
                expect(failed, 'the request failed after the capped budget');
                expect(vertexStub.received.length === 2, `Vertex fallback tried 2 times, not 50 (got ${vertexStub.received.length})`);
            });
        },
    },
    {
        name: 'P1-7: each round reports the lane that served it',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([
                    sseParts([callPart('call_r1', 'hub-sig-r1')]),
                    httpError(503, 'down', 'UNAVAILABLE'),
                    httpError(503, 'down', 'UNAVAILABLE'),
                ]);
                vertexStub.setQueue([sseText('final')]);
                const sink = createUsageSink();
                await reply(buildPlatform(), { tools: true, sink });
                const totals = sink.totals();
                expect(totals.rounds === 2, `two rounds (got ${totals.rounds})`);
                expect(totals.hubLane?.rounds === 1, `one round on the Hub lane (got ${totals.hubLane?.rounds})`);
                expect(totals.route === 'vertex-fallback', `route is the last lane (got ${totals.route})`);
            });
        },
    },
    {
        name: '403 on a shared host: a disabled primary key still tries the secondary key; a WAF page skips it',
        body: async () => {
            const disabled = httpError(
                403,
                'API key has been automatically disabled due to upstream price change',
                'PERMISSION_DENIED'
            );
            hubStub.setQueue([disabled]);
            let result = { text: '' };
            const warnings = await captureWarnings(async () => {
                result = await replyLoud(buildPlatform({ secondary: true, secondarySameHost: true }));
            });
            expect(result.text === SECONDARY_TEXT, `disabled key → secondary (got ${result.text})`);
            expect(
                warnings.some((line) => line.includes('route=hub-secondary') && line.includes('msg="API key has been automatically disabled')),
                `fallback log carries the error excerpt (${warnings.join(' | ')})`
            );

            resetStubs();
            hubStub.setQueue([htmlForbidden()]);
            const blocked = await reply(buildPlatform({ secondary: true, secondarySameHost: true }));
            expect(blocked.text === VERTEX_TEXT, `WAF page → Vertex (got ${blocked.text})`);
            expect(secondaryStub.received.length === 0, 'secondary on the same host skipped');

            // Different hosts: even a WAF page on the primary leaves the secondary eligible
            resetStubs();
            hubStub.setQueue([htmlForbidden()]);
            const otherHost = await reply(buildPlatform({ secondary: true, secondarySameHost: false }));
            expect(otherHost.text === SECONDARY_TEXT, `other host → secondary (got ${otherHost.text})`);
        },
    },
    {
        name: 'error helpers: edge-block detection, excerpt masking, GCS service agent; large-media 403 logs the agent',
        body: async () => {
            const apiError = (message: string): Error => Object.assign(new Error(message), { status: 403 });
            expect(
                isEdgeBlock(apiError(JSON.stringify({ error: { message: '<!DOCTYPE html><html>blocked</html>', code: 403, status: 'Forbidden' } }))),
                'HTML page is an edge block'
            );
            expect(
                isEdgeBlock(apiError(JSON.stringify({ error: { message: 'Forbidden', code: 403, status: 'Forbidden' } }))),
                'plain non-JSON body is an edge block'
            );
            expect(
                !isEdgeBlock(apiError(JSON.stringify({ error: { message: 'API key has been automatically disabled', code: 403, status: 'PERMISSION_DENIED' } }))),
                'JSON API error is not an edge block'
            );
            expect(!isEdgeBlock(Object.assign(new Error('<html>'), { status: 500 })), 'only 403 counts');
            const excerpt = errorExcerptOf(new Error(`bad key AIzaSyA1234567890abcdefghij and token ${'x'.repeat(48)}`));
            expect(!excerpt.includes('AIzaSyA1234567890') && excerpt.includes('***'), `secrets masked (${excerpt})`);
            const agent = 'service-123456@gcp-sa-aiplatform.iam.gserviceaccount.com';
            expect(gcsServiceAgentOf(new Error(`${agent} does not have storage.objects.get access`)) === agent, 'agent found');

            largeStub.setQueue([httpError(403, `${agent} does not have storage.objects.get access to the Google Cloud Storage object`, 'PERMISSION_DENIED')]);
            const warnings = await captureWarnings(() =>
                replyLoud(buildPlatform({ largeMedia: true }), { messages: largeMediaMessages() })
            );
            expect(
                warnings.some((line) => line.includes(`[gemini-gcs-denied] sa=${agent}`)),
                `service agent logged (${warnings.join(' | ')})`
            );
        },
    },
    {
        name: 'boolean env flags accept 0/false/no/off',
        body: async () => {
            for (const value of ['0', 'false', 'No', 'off']) {
                await withEnv({ GEMINI_VERTEX_FALLBACK: value }, async () => {
                    expect(!isGeminiVertexFallbackEnabled(), `GEMINI_VERTEX_FALLBACK=${value} disables`);
                });
            }
            await withEnv({ GEMINI_VERTEX_FALLBACK: undefined }, async () => {
                expect(isGeminiVertexFallbackEnabled(), 'unset keeps the default (enabled)');
            });
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    resetStubs();
    results.push(await runCase(testCase.name, testCase.body));
}
await Promise.all(allStubs.map((stub) => stub.server.close()));
reportResults(results);
