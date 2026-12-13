/**
 * Offline tests that close the Hub routing coverage gaps of audit 2026-12-12
 * (P2-35) and pin the anchored error reading and breaker snapshots of P2-11:
 * a stream that breaks before or after visible text, breakers left closed by
 * answers (400, content filter, a stop), image failures never opening the
 * text breaker, the env-built platform with GEMINI_VERTEX_FALLBACK=0, the
 * secondary key's same-host test, which 403s open the breaker at once, which
 * 403s are edge pages, and what a breaker snapshot shows.
 *
 * GEMINI_HUB_SECONDARY_MAX_TOOL_ROUNDS=0 and >=2 are covered in
 * gemini-hub-recovery (P2-2).
 *
 * Run: `pnpm test:offline gemini-hub-coverage`
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    httpError,
    makeHubClient,
    makeVertexClient,
    PIXEL_PNG_BASE64,
    quietRun,
    sseBreakAfter,
    sseHang,
    sseText,
    startScriptedStub,
    userMessages,
    withEnv,
    type ScriptedStub,
    type StubResponder,
} from './support/gemini-hub-stubs.mts';
import { GeminiPlatform, type GeminiPlatformOptions } from '../../src/ai/platforms/gemini-platform.js';
import { classifyHubFallback, HubCircuitBreaker } from '../../src/ai/platforms/gemini/gemini-hub-circuit.js';
import { isEdgeBlock, isSameHubHost } from '../../src/ai/platforms/gemini/gemini-hub-errors.js';
import { httpStatusOf } from '../../src/ai/platforms/gemini/gemini-tool-request.js';
import { createTurnTools, type TurnTools } from '../../src/ai/tools/index.js';
import type { StreamChunk } from '../../src/ai/types.js';
import { createUsageSink } from '../../src/ai/usage/usage-sink.js';
import { GEMINI_IMAGE_MODEL } from '../../src/config/models.js';

const HUB_TEXT = 'from-hub';
const VERTEX_TEXT = 'from-vertex';

const tempDirectory = mkdtempSync(join(tmpdir(), 'k-on-bot-gemini-hub-coverage-'));
process.once('exit', () => rmSync(tempDirectory, { recursive: true, force: true }));

const imageJson = (caption: string): StubResponder => (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
        JSON.stringify({
            candidates: [
                {
                    content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PIXEL_PNG_BASE64 } }, { text: caption }] },
                    finishReason: 'STOP',
                },
            ],
        })
    );
};

const hubStub = await startScriptedStub(sseText(HUB_TEXT));
const secondaryStub = await startScriptedStub(sseText('from-hub-secondary'));
const vertexStub = await startScriptedStub(sseText(VERTEX_TEXT));
const largeStub = await startScriptedStub(sseText('from-large-media'));
const imageStub = await startScriptedStub(imageJson('img-from-endpoint'));
const allStubs: readonly ScriptedStub[] = [hubStub, secondaryStub, vertexStub, largeStub, imageStub];

const resetStubs = (): void => {
    for (const stub of allStubs) {
        stub.received.length = 0;
        stub.setQueue([]);
    }
    hubStub.setDefault(sseText(HUB_TEXT));
    secondaryStub.setDefault(sseText('from-hub-secondary'));
    vertexStub.setDefault(sseText(VERTEX_TEXT));
    largeStub.setDefault(sseText('from-large-media'));
    imageStub.setDefault(imageJson('img-from-endpoint'));
};

interface PlatformSetup {
    readonly vertex?: boolean;
    readonly secondary?: boolean;
    readonly largeMedia?: boolean;
    readonly image?: boolean;
    readonly customEndpoint?: boolean;
}

const buildPlatform = (setup: PlatformSetup = {}): GeminiPlatform => {
    const options: GeminiPlatformOptions = {
        client: makeHubClient(hubStub),
        customEndpoint: setup.customEndpoint ?? true,
        random: () => 0.5,
        ...(setup.vertex === false ? {} : { fallbackClient: makeVertexClient(vertexStub) }),
        ...(setup.secondary === true ? { secondaryHubClient: makeHubClient(secondaryStub) } : {}),
        ...(setup.largeMedia === true ? { largeMediaClient: makeHubClient(largeStub) } : {}),
        ...(setup.image === true ? { imageClient: makeHubClient(imageStub) } : {}),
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

interface ReplyOptions {
    readonly tools?: boolean;
    readonly image?: boolean;
    readonly signal?: AbortSignal;
    readonly maxRetries?: number;
    readonly sink?: ReturnType<typeof createUsageSink>;
}

interface ReplyResult {
    /** Text shown before the reply ended or failed */
    readonly text: string;
    readonly chunks: readonly StreamChunk[];
    readonly error: unknown;
}

/** One reply with the console quiet; keeps the text shown before an error */
const reply = (platform: GeminiPlatform, options: ReplyOptions = {}): Promise<ReplyResult> =>
    quietRun(async () => {
        const chunks: StreamChunk[] = [];
        let error: unknown = null;
        try {
            const stream = await platform.sendMessage(userMessages('hi'), {
                model: options.image === true ? GEMINI_IMAGE_MODEL : 'gemini-4-hydrogen',
                systemPrompt: 'sys',
                ...(options.image === true ? { isImageModel: true, maxRetries: 1 } : {}),
                ...(options.tools === true ? { tools: makeTools() } : {}),
                ...(options.signal === undefined ? {} : { signal: options.signal }),
                ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
                ...(options.sink === undefined ? {} : { usageSink: options.sink }),
            });
            for await (const chunk of stream) chunks.push(chunk);
        } catch (caught) {
            error = caught;
        }
        const text = chunks
            .filter((chunk) => chunk.type === 'text')
            .map((chunk) => chunk.content ?? '')
            .join('');
        return { text, chunks, error };
    });

const abortAfter = (ms: number): AbortSignal => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
};

/** Console lines written while `run` runs (all output is muted, the SDK's debug notes included) */
const captureConsole = async (run: () => Promise<void>): Promise<string[]> => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
    const record = (...args: unknown[]): void => {
        lines.push(args.map(String).join(' '));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    console.info = record;
    console.debug = record;
    try {
        await run();
    } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;
        console.info = original.info;
        console.debug = original.debug;
    }
    return lines;
};

const snapshotOf = (platform: GeminiPlatform, lane: string) =>
    platform.hubCircuitSnapshots().find((snapshot) => snapshot.lane === lane);

const lanesOf = (platform: GeminiPlatform): string =>
    platform.hubCircuitSnapshots().map((snapshot) => snapshot.lane).join(',');

/** A 403/401 SDK error as the platform sees it: the body JSON as the message */
const apiError = (status: number, inner: Readonly<Record<string, unknown>>): Error =>
    Object.assign(new Error(JSON.stringify({ error: { code: status, ...inner } })), { status });

/** Every env key the env-built constructor reads for its lanes, cleared */
const ENV_BUILT_CLEAR: Readonly<Record<string, undefined>> = {
    GEMINI_API_URL: undefined,
    GEMINI_API_KEY: undefined,
    GOOGLE_CLOUD_PROJECT: undefined,
    GOOGLE_CLOUD_LOCATION: undefined,
    GOOGLE_APPLICATION_CREDENTIALS: undefined,
    GOOGLE_GENAI_USE_VERTEXAI: undefined,
    GEMINI_VERTEX_FALLBACK: undefined,
    GEMINI_HUB_SECONDARY_API_KEY: undefined,
    GEMINI_HUB_SECONDARY_API_URL: undefined,
    GEMINI_LARGE_MEDIA_API_KEY: undefined,
    GEMINI_LARGE_MEDIA_API_URL: undefined,
    GEMINI_IMAGE_API_KEY: undefined,
    GEMINI_IMAGE_API_URL: undefined,
    GEMINI_IMAGE_USE_VERTEX: undefined,
    OPENCODE_GO_API_KEY: undefined,
};

/** A non-empty file where the constructor looks for a service account; never read by a request here */
const serviceAccountFile = (): string => {
    const path = join(tempDirectory, 'offline-sa.json');
    writeFileSync(path, JSON.stringify({ type: 'service_account', project_id: 'offline-project' }));
    return path;
};

/** The env-built platform, plus what its constructor logged */
const buildFromEnv = async (): Promise<{ readonly platform: GeminiPlatform; readonly lines: readonly string[] }> => {
    const built: GeminiPlatform[] = [];
    const lines = await captureConsole(async () => {
        built.push(new GeminiPlatform({ random: () => 0.5 }));
    });
    const platform = built[0];
    if (platform === undefined) throw new Error('env-built platform was not constructed');
    return { platform, lines };
};

const cases: Array<{ readonly name: string; readonly body: () => Promise<void> }> = [
    {
        name: 'a Hub stream that breaks before visible text latches Vertex without duplicate text',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([sseBreakAfter([[{ text: 'planning the answer', thought: true }]])]);
                const platform = buildPlatform();
                const sink = createUsageSink();
                const result = await reply(platform, { tools: true, sink });
                expect(result.error === null, `the reply finished (${String(result.error)})`);
                expect(result.text === VERTEX_TEXT, `Vertex text exactly once (got ${JSON.stringify(result.text)})`);
                expect(hubStub.received.length === 1 && vertexStub.received.length === 1, 'one Hub and one Vertex request');
                expect(sink.totals().route === 'vertex-fallback', `route vertex-fallback (got ${sink.totals().route})`);
                expect(snapshotOf(platform, 'hub')?.consecutiveFailures === 1, 'the break counted on the Hub breaker');
            });
        },
    },
    {
        name: 'a stream that breaks after visible text does not fall back and counts nothing',
        body: async () => {
            await withEnv({ GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                hubStub.setQueue([sseBreakAfter([[{ text: 'partial answer' }]])]);
                const platform = buildPlatform();
                const result = await reply(platform, { tools: true });
                expect(result.error !== null, 'the break reaches the caller');
                expect(result.text === 'partial answer', `the shown text stays as it was (got ${JSON.stringify(result.text)})`);
                expect(vertexStub.received.length === 0, `no Vertex request (got ${vertexStub.received.length})`);
                const hub = snapshotOf(platform, 'hub');
                expect(hub?.state === 'closed' && hub.consecutiveFailures === 0, `Hub breaker untouched (${JSON.stringify(hub)})`);
            });
        },
    },
    {
        name: '400, content_filter and a stop leave every breaker closed even at threshold 1',
        body: async () => {
            await withEnv({ GEMINI_HUB_CB_FAILURE_THRESHOLD: '1', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                const platform = buildPlatform({ secondary: true, largeMedia: true, image: true });
                const answers: ReadonlyArray<readonly [string, StubResponder, boolean]> = [
                    ['400 single', httpError(400, 'INVALID_ARGUMENT: bad payload', 'INVALID_ARGUMENT'), false],
                    ['400 tool loop', httpError(400, 'INVALID_ARGUMENT: bad payload', 'INVALID_ARGUMENT'), true],
                    ['403 content_filter', httpError(403, 'Request blocked by content_filter', 'PERMISSION_DENIED'), false],
                ];
                for (const [label, responder, tools] of answers) {
                    hubStub.setQueue([responder]);
                    const result = await reply(platform, { tools, maxRetries: 1 });
                    expect(result.error !== null, `${label}: reaches the caller`);
                }
                hubStub.setQueue([sseHang(5_000)]);
                const stopped = await reply(platform, { signal: abortAfter(150) });
                expect(stopped.error instanceof Error && stopped.error.message === 'Aborted', 'the stop reaches the caller');
                expect(vertexStub.received.length === 0 && secondaryStub.received.length === 0, 'nothing fell back');
                const snapshots = platform.hubCircuitSnapshots();
                expect(lanesOf(platform) === 'hub,hub-secondary,large-media-hub,image-endpoint', `every lane reported (${lanesOf(platform)})`);
                expect(
                    snapshots.every((snapshot) => snapshot.state === 'closed' && snapshot.consecutiveFailures === 0),
                    `every breaker closed (${JSON.stringify(snapshots)})`
                );
                const next = await reply(platform);
                expect(next.text === HUB_TEXT, `the next reply rides the Hub (got ${next.text || String(next.error)})`);
            });
        },
    },
    {
        name: 'image endpoint failures open the image breaker only, never the text one',
        body: async () => {
            await withEnv({ GEMINI_HUB_CB_FAILURE_THRESHOLD: '1', GEMINI_PROXY_RETRY_DELAY_MS: '10' }, async () => {
                const platform = buildPlatform({ image: true });
                imageStub.setQueue([httpError(503, 'busy', 'UNAVAILABLE'), httpError(503, 'busy', 'UNAVAILABLE')]);
                const image = await reply(platform, { image: true });
                expect(image.error === null, `the image fell back (${String(image.error)})`);
                expect(imageStub.received.length === 2, `image endpoint retried once (got ${imageStub.received.length})`);
                expect(snapshotOf(platform, 'image-endpoint')?.state === 'open', 'image breaker open');
                expect(snapshotOf(platform, 'hub')?.state === 'closed', 'text breaker closed');
                const text = await reply(platform);
                expect(text.text === HUB_TEXT, `text rides the Hub (got ${text.text || String(text.error)})`);
                const again = await reply(platform, { image: true });
                expect(again.error === null && imageStub.received.length === 2, 'the next image bypasses the endpoint');
            });
        },
    },
    {
        name: 'env-built: GEMINI_VERTEX_FALLBACK=0 with a service account surfaces the Hub error; unset it builds own Vertex',
        body: async () => {
            const base = {
                ...ENV_BUILT_CLEAR,
                GEMINI_API_URL: hubStub.server.url,
                GEMINI_API_KEY: 'offline-hub-key',
                GOOGLE_CLOUD_PROJECT: 'offline-project',
                GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile(),
            };
            await withEnv({ ...base, GEMINI_VERTEX_FALLBACK: '0' }, async () => {
                const { platform } = await buildFromEnv();
                expect(platform.hubCircuitSnapshots().length === 0, `no fallback, no breaker (${lanesOf(platform)})`);
                hubStub.setQueue([httpError(503, 'down', 'UNAVAILABLE')]);
                const result = await reply(platform, { maxRetries: 1 });
                expect(httpStatusOf(result.error) === 503, `the Hub 503 surfaces (got ${String(result.error)})`);
                expect(hubStub.received.length === 1, `one Hub request (got ${hubStub.received.length})`);
            });
            // Same env with the fallback on: own Vertex is built (no request is sent to it here)
            await withEnv(base, async () => {
                const { platform, lines } = await buildFromEnv();
                expect(lines.some((line) => line.includes('Vertex SA (ADC) fallback enabled')), 'own Vertex fallback built');
                expect(lanesOf(platform) === 'hub,image-hub', `Hub and image lanes guarded (got ${lanesOf(platform)})`);
            });
        },
    },
    {
        name: 'env-built: the secondary key compares hosts, not URL strings',
        body: async () => {
            const base = {
                ...ENV_BUILT_CLEAR,
                GEMINI_API_URL: hubStub.server.url,
                GEMINI_API_KEY: 'offline-hub-key',
                GOOGLE_CLOUD_PROJECT: 'offline-project',
                GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile(),
                GEMINI_HUB_SECONDARY_API_KEY: 'offline-secondary-key',
            };
            const variants: ReadonlyArray<readonly [string, string | undefined, string]> = [
                ['unset (the primary URL)', undefined, 'sameHost=1'],
                ['trailing slash and path', `${hubStub.server.url}/v1beta/`, 'sameHost=1'],
                ['another port', secondaryStub.server.url, 'sameHost=0'],
            ];
            for (const [label, secondaryUrl, expected] of variants) {
                await withEnv({ ...base, GEMINI_HUB_SECONDARY_API_URL: secondaryUrl }, async () => {
                    const { platform, lines } = await buildFromEnv();
                    const enabled = lines.find((line) => line.includes('Secondary Hub key enabled'));
                    expect(enabled?.includes(expected) === true, `${label}: ${expected} (got ${enabled ?? 'no line'})`);
                    expect(snapshotOf(platform, 'hub-secondary') !== undefined, `${label}: secondary breaker reported`);
                });
            }
            expect(isSameHubHost('https://hub.example.com', 'https://HUB.example.com/v1beta/'), 'case and path ignored');
            expect(isSameHubHost('https://hub.example.com:443/', 'https://hub.example.com'), 'default port ignored');
            expect(!isSameHubHost('https://hub.example.com', 'https://hub.example.com:8443'), 'another port is another host');
            expect(!isSameHubHost('https://hub.example.com', 'https://origin.example.com'), 'another host');
            expect(isSameHubHost(' not a url ', 'not a url'), 'unparsable: trimmed text compared');
        },
    },
    {
        name: 'P2-11: a 403 opens the breaker at once only for known key-status codes and phrases',
        body: async () => {
            const openAtOnce: readonly Error[] = [
                apiError(403, { message: 'API key has been automatically disabled due to upstream price change', status: 'PERMISSION_DENIED' }),
                apiError(403, { message: 'API key expired. Please renew the API key.', status: 'PERMISSION_DENIED' }),
                apiError(403, { message: 'Your API key was reported as leaked. Please use another API key.', status: 'PERMISSION_DENIED' }),
                apiError(403, { message: 'Access denied', status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] }),
                apiError(403, { message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' }),
                apiError(403, { message: 'invalid_api_key', status: 'PERMISSION_DENIED' }),
                apiError(403, { message: 'You exceeded your current quota: insufficient_quota', status: 'PERMISSION_DENIED' }),
            ];
            for (const error of openAtOnce) {
                const action = classifyHubFallback(error, false);
                expect(action === 'immediate_fallback_open_cb', `${error.message} -> open_cb (got ${action})`);
            }
            // The old unanchored pattern opened the breaker for these
            const counted: readonly Error[] = [
                apiError(403, { message: 'metadata key "x-goog-user-project" refers to an invalid project', status: 'PERMISSION_DENIED' }),
                apiError(403, {
                    message: 'Permission denied on resource',
                    status: 'PERMISSION_DENIED',
                    details: [{ reason: 'IAM_PERMISSION_DENIED', metadata: { key: 'invalid' } }],
                }),
                apiError(403, { message: 'insufficient permissions to read the balance sheet', status: 'PERMISSION_DENIED' }),
            ];
            for (const error of counted) {
                const action = classifyHubFallback(error, false);
                expect(action === 'immediate_fallback', `${error.message} -> immediate_fallback (got ${action})`);
            }
            const billing = classifyHubFallback(
                apiError(403, { message: 'This API method requires billing to be enabled', status: 'PERMISSION_DENIED' }),
                false
            );
            expect(billing === 'retry_then_fallback', `requires billing still retries (got ${billing})`);
            const modelLevel: readonly Error[] = [
                apiError(403, { message: 'Model price is not configured', status: 'PERMISSION_DENIED' }),
                apiError(403, { message: 'You are not allowed to use model gemini-4-hydrogen', status: 'PERMISSION_DENIED' }),
                apiError(403, { message: 'The model gemini-4-neon is not supported by this channel', status: 'PERMISSION_DENIED' }),
            ];
            for (const error of modelLevel) {
                const action = classifyHubFallback(error, false);
                expect(action === 'immediate_fallback_no_cb', `${error.message} -> no_cb (got ${action})`);
            }
        },
    },
    {
        name: 'P2-11: an edge page is a non-JSON body or an HTML message, not words inside a JSON API error',
        body: async () => {
            expect(!isEdgeBlock(apiError(403, { message: 'Access denied', status: 'PERMISSION_DENIED' })), 'JSON "Access denied" is the API');
            expect(
                !isEdgeBlock(apiError(403, { message: 'upstream error: <html>blocked</html>', status: 'PERMISSION_DENIED' })),
                'an upstream page quoted in a JSON error is not our edge'
            );
            expect(
                isEdgeBlock(apiError(403, { message: '<!DOCTYPE html><html>Attention Required</html>', status: 'PERMISSION_DENIED' })),
                'a JSON error whose message is an HTML page'
            );
            expect(isEdgeBlock(apiError(403, { message: 'blocked', status: 'Forbidden' })), 'HTTP/1.1 reason phrase: non-JSON body');
            expect(isEdgeBlock(apiError(403, { message: 'blocked', status: '' })), 'HTTP/2 (no reason phrase): non-JSON body');
            expect(!isEdgeBlock(apiError(403, { message: 'API key not valid' })), 'JSON without a status is the API');
            expect(isEdgeBlock(Object.assign(new Error('<html>You have been blocked</html>'), { status: 403 })), 'raw HTML text');
            expect(!isEdgeBlock(Object.assign(new Error('<html>'), { status: 502 })), 'only 403 counts');
        },
    },
    {
        name: 'P2-11: a breaker snapshot reads the state without changing it and carries no URL or key',
        body: async () => {
            let now = Date.UTC(2026, 11, 13, 0, 0, 0);
            const breaker = new HubCircuitBreaker({
                name: 'hub',
                failureThreshold: 2,
                cooldownMs: 1_000,
                probeTimeoutMs: 5_000,
                now: () => now,
            });
            await quietRun(async () => {
                expect(
                    JSON.stringify(breaker.snapshot()) ===
                        JSON.stringify({ lane: 'hub', state: 'closed', consecutiveFailures: 0, openedAt: null, nextProbeAt: null }),
                    `closed snapshot (${JSON.stringify(breaker.snapshot())})`
                );
                breaker.recordFailure('hub');
                expect(breaker.snapshot().consecutiveFailures === 1 && breaker.snapshot().state === 'closed', 'one failure counted');
                breaker.recordFailure('hub');
                const opened = breaker.snapshot();
                expect(opened.state === 'open' && opened.openedAt === '2026-12-13T00:00:00.000Z', `open (${JSON.stringify(opened)})`);
                expect(opened.nextProbeAt === '2026-12-13T00:00:01.000Z', 'next probe at the end of the cooldown');
                now += 2_000;
                expect(breaker.snapshot().state === 'open', 'an elapsed cooldown is not turned half-open by reading');
                expect(breaker.getState() === 'OPEN', 'the breaker itself is unchanged');
                expect(breaker.acquire() === 'half-open', 'the next caller probes');
                const probing = breaker.snapshot();
                expect(probing.state === 'half-open' && probing.nextProbeAt === '2026-12-13T00:00:07.000Z', `probe out (${JSON.stringify(probing)})`);
                breaker.release('half-open');
                expect(breaker.snapshot().nextProbeAt === '2026-12-13T00:00:02.000Z', 'a released probe: the next request probes now');
                breaker.recordSuccess('half-open');
                const closed = breaker.snapshot();
                expect(closed.state === 'closed' && closed.consecutiveFailures === 0 && closed.openedAt === null, 'closed again');
            });

            expect(buildPlatform({ vertex: false }).hubCircuitSnapshots().length === 0, 'no own Vertex: nothing reported');
            expect(buildPlatform({ customEndpoint: false }).hubCircuitSnapshots().length === 0, 'no Hub: nothing reported');
            await withEnv({ GEMINI_IMAGE_USE_VERTEX: '1' }, async () => {
                expect(lanesOf(buildPlatform()) === 'hub', `images on own Vertex: no image lane (got ${lanesOf(buildPlatform())})`);
            });
            await withEnv({ GEMINI_IMAGE_USE_VERTEX: undefined }, async () => {
                expect(lanesOf(buildPlatform()) === 'hub,image-hub', `images on the primary Hub (got ${lanesOf(buildPlatform())})`);
            });
            const full = buildPlatform({ secondary: true, largeMedia: true, image: true }).hubCircuitSnapshots();
            const serialized = JSON.stringify(full);
            expect(!serialized.includes('127.0.0.1') && !serialized.includes('offline-'), `no URL or key (${serialized})`);
            expect(
                full.every((snapshot) => Object.keys(snapshot).sort().join(',') === 'consecutiveFailures,lane,nextProbeAt,openedAt,state'),
                'only the five fields'
            );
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
