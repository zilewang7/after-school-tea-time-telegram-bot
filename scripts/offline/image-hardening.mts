/**
 * Offline cases for stage 1.4 Batch 3 (generate_image hardening, tgs-converter
 * /resize-image auto-downscale + graceful fallback, Gemini image endpoint &
 * thinkingBudget caching, download/output byte validation, widget mutex, and
 * structured observability).
 *
 * Run: npx tsx scripts/offline/image-hardening.mts
 */
import http from 'node:http';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    type CaseResult,
} from './harness.mts';
import { createUnusedApi } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';
import OpenAI from 'openai';
import { isJsonObject } from '../../src/shared/json-object.js';
import type { CapabilityEvent } from '../../src/shared/capability-event.js';
import type { PlatformConfig, StreamChunk, UnifiedMessage } from '../../src/ai/types.js';
import type { ContextIndex } from '../../src/reply/context-index.js';
import type { MessageImageLoader } from '../../src/reply/tools/image-references.js';
import type { AnimationFrameLoader } from '../../src/reply/tools/animation-frame.js';
import type { ImageFetch } from '../../src/reply/tools/image-source-download.js';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const PNG_TINY = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=',
    'base64'
);
const JPEG_TINY = Buffer.concat([JPEG_HEADER, Buffer.from('offline-resized-jpeg-payload')]);

/** Create a synthetic Buffer with valid PNG magic bytes and exact target byte size */
const syntheticPng = (sizeBytes: number): Buffer => {
    const buf = Buffer.alloc(Math.max(sizeBytes, PNG_HEADER.length), 0x41);
    PNG_HEADER.copy(buf, 0);
    return buf;
};

const json = (value: unknown): string => JSON.stringify(value);

const captureConsole = async <T,>(body: () => Promise<T>): Promise<{ result: T; lines: string[] }> => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    const record = (...args: unknown[]): void => {
        lines.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    try {
        return { result: await body(), lines };
    } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;
    }
};

// Stub server shared by OpenAI URL download, Gemini dedicated image endpoint, and tgs-converter /resize-image
const stub = await startStubServer();

// Snapshot TGS_CONVERTER_URL before importing tgs-client
process.env.TGS_CONVERTER_URL = stub.url;
// Decoupled Gemini image endpoint test: GEMINI_API_URL deliberately unset!
delete process.env.GEMINI_API_URL;
process.env.GEMINI_API_KEY = 'offline-gemini-key';
process.env.GEMINI_IMAGE_API_URL = stub.url;
process.env.GEMINI_IMAGE_API_KEY = 'offline-gemini-image-key';

const {
    BANANA_MIN_RETRY_BUDGET_MS,
    GPT_IMAGE_GENERATION_TIMEOUT_MS,
    GPT_MIN_RETRY_BUDGET_MS,
    IMAGE_GENERATION_TIMEOUT_MS,
    generateImage,
    imageGenerationTimeoutOf,
} = await import('../../src/ai/image-generation/generate-image.js');
const { classifyGenerationError, isRetryableImageFailure } = await import(
    '../../src/ai/image-generation/image-generation-failure.js'
);
const { generateOpenAIImage } = await import('../../src/ai/platforms/openai/openai-image.js');
const { GeminiPlatform } = await import('../../src/ai/platforms/gemini-platform.js');
const { GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL } = await import('../../src/config/models.js');
const { resizeImageForUpload } = await import('../../src/services/tgs-client.js');
const { createGenerateImageTool } = await import('../../src/reply/tools/generate-image-tool.js');
const { createReplyMediaState, ONE_ATTACHMENT_PER_REPLY } = await import(
    '../../src/reply/tools/reply-media-state.js'
);
const { describeImageGenerationFailure } = await import('../../src/reply/tools/image-tool-result.js');
const { buildReplyToolContext } = await import('../../src/reply/tools/reply-tool-context.js');
const {
    GPT_MAX_TOTAL_REFERENCE_BYTES,
    MAX_TOTAL_REFERENCE_BYTES,
    maxTotalReferenceBytesOf,
} = await import('../../src/reply/tools/image-references.js');

const NO_CONTEXT: ContextIndex = new Map();
const noMessageImages: MessageImageLoader = async () => [];
const noAnimationFrame: AnimationFrameLoader = async () => null;
const noFetchImage: ImageFetch = async () => ({ ok: false, error: 'offline' });

const okStream = (data: Buffer = PNG_TINY, mimeType = 'image/png'): AsyncIterable<StreamChunk> =>
    (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'image', imageData: data, imageMimeType: mimeType };
        yield { type: 'done', rawResponse: { candidates: [{ finishReason: 'STOP' }] } };
    })();

const emptyNoImageStream = (text = ''): AsyncIterable<StreamChunk> =>
    (async function* (): AsyncGenerator<StreamChunk> {
        if (text) yield { type: 'text', content: text };
        yield { type: 'done', rawResponse: { candidates: [{ finishReason: 'NO_IMAGE' }] } };
    })();

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'per-model timeout budgets: banana=120s, gpt=180s, and generateImage sends maxRetries=1',
        body: async () => {
            expect(IMAGE_GENERATION_TIMEOUT_MS === 120_000, 'banana timeout constant is 120s');
            expect(GPT_IMAGE_GENERATION_TIMEOUT_MS === 180_000, 'gpt timeout constant is 180s');
            expect(imageGenerationTimeoutOf('banana') === 120_000, 'banana helper returns 120s');
            expect(imageGenerationTimeoutOf('gpt') === 180_000, 'gpt helper returns 180s');
            expect(BANANA_MIN_RETRY_BUDGET_MS === 35_000 && GPT_MIN_RETRY_BUDGET_MS === 75_000, 'retry budget thresholds match');

            const seen: PlatformConfig[] = [];
            const sendMessage = async (_messages: UnifiedMessage[], config: PlatformConfig) => {
                seen.push(config);
                return okStream();
            };

            const banana = await generateImage(
                { prompt: '猫', references: [], model: 'banana' },
                { sendMessage, signal: new AbortController().signal, retryDelayMs: 0 }
            );
            const gpt = await generateImage(
                { prompt: '猫', references: [], model: 'gpt' },
                { sendMessage, signal: new AbortController().signal, retryDelayMs: 0 }
            );

            expect(banana.ok && banana.timeoutMs === 120_000 && banana.attempt === 1, 'banana ok with 120s');
            expect(gpt.ok && gpt.timeoutMs === 180_000 && gpt.attempt === 1, 'gpt ok with 180s');
            expect(
                seen[0]?.model === GEMINI_IMAGE_MODEL && seen[0].timeout === 120_000 && seen[0].maxRetries === 1,
                `banana config forwarded (got ${json({ ...seen[0], signal: undefined })})`
            );
            expect(
                seen[1]?.model === OPENAI_IMAGE_MODEL && seen[1].timeout === 180_000 && seen[1].maxRetries === 1,
                `gpt config forwarded (got ${json({ ...seen[1], signal: undefined })})`
            );
        },
    },
    {
        name: 'bounded 1x transient retry recovers transient failures and caps at 2 attempts',
        body: async () => {
            const retryableScenarios: ReadonlyArray<{
                readonly label: string;
                readonly model: 'banana' | 'gpt';
                readonly firstAttempt: () => Promise<AsyncIterable<StreamChunk>>;
                readonly clockStepMs?: number;
            }> = [
                {
                    label: 'HTTP 502 upstream',
                    model: 'gpt',
                    firstAttempt: async () => {
                        throw Object.assign(new Error('502 Bad Gateway'), { status: 502 });
                    },
                },
                {
                    label: 'network ECONNRESET',
                    model: 'banana',
                    firstAttempt: async () => {
                        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
                    },
                },
                {
                    label: '429 rate limit',
                    model: 'banana',
                    firstAttempt: async () => {
                        throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
                    },
                },
                {
                    label: 'non-safety no-image without text',
                    model: 'banana',
                    firstAttempt: async () => emptyNoImageStream(''),
                },
                {
                    label: 'corrupt non-image bytes',
                    model: 'banana',
                    firstAttempt: async () => okStream(Buffer.from('<html>not an image</html>'), 'image/png'),
                },
                {
                    label: 'empty image bytes',
                    model: 'gpt',
                    firstAttempt: async () => okStream(Buffer.alloc(0), 'image/png'),
                },
                {
                    label: '>30s generic 400 openai_error',
                    model: 'gpt',
                    clockStepMs: 45_000,
                    firstAttempt: async () => {
                        throw Object.assign(new Error('400 openai_error (request id: req_123)'), { status: 400 });
                    },
                },
            ];

            for (const scenario of retryableScenarios) {
                let calls = 0;
                let fakeNow = 1_000_000;
                const outcome = await generateImage(
                    { prompt: '猫', references: [], model: scenario.model },
                    {
                        signal: new AbortController().signal,
                        retryDelayMs: 0,
                        now: () => fakeNow,
                        sendMessage: async () => {
                            calls += 1;
                            if (calls === 1) {
                                if (scenario.clockStepMs !== undefined) fakeNow += scenario.clockStepMs;
                                return scenario.firstAttempt();
                            }
                            return okStream(PNG_TINY);
                        },
                    }
                );
                expect(
                    outcome.ok && calls === 2 && outcome.attempt === 2,
                    `${scenario.label}: recovered on attempt 2 (ok=${outcome.ok}, calls=${calls})`
                );
            }

            // Cap at 2 attempts when attempt 2 also fails transiently
            let persistentCalls = 0;
            const capped = await generateImage(
                { prompt: '猫', references: [], model: 'banana' },
                {
                    signal: new AbortController().signal,
                    retryDelayMs: 0,
                    sendMessage: async () => {
                        persistentCalls += 1;
                        throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
                    },
                }
            );
            expect(
                !capped.ok && capped.failure.kind === 'transient' && persistentCalls === 2 && capped.attempt === 2,
                `transient failure caps at 2 attempts (calls=${persistentCalls}, kind=${capped.ok ? 'ok' : capped.failure.kind})`
            );
        },
    },
    {
        name: 'non-retryable failures and low remaining budget never trigger a retry',
        body: async () => {
            const nonRetryable: ReadonlyArray<{
                readonly label: string;
                readonly expectedKind: string;
                readonly run: () => Promise<AsyncIterable<StreamChunk>>;
            }> = [
                {
                    label: 'OpenAI moderation_blocked',
                    expectedKind: 'blocked',
                    run: async () => {
                        throw Object.assign(new Error('400 Your request was rejected by safety system'), {
                            status: 400,
                            code: 'moderation_blocked',
                        });
                    },
                },
                {
                    label: 'OpenAI content_policy_violation',
                    expectedKind: 'blocked',
                    run: async () => {
                        throw Object.assign(new Error('400 content_policy_violation'), { status: 400 });
                    },
                },
                {
                    label: 'OpenAI safety_violations',
                    expectedKind: 'blocked',
                    run: async () => {
                        throw Object.assign(new Error('400 safety_violations'), { status: 400 });
                    },
                },
                {
                    label: 'explicit invalid_image 400',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('400 invalid_image format'), { status: 400 });
                    },
                },
                {
                    label: 'unsupported_image 400',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('400 unsupported_image'), { status: 400 });
                    },
                },
                {
                    label: 'prompt too long 400',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('400 prompt too long'), { status: 400 });
                    },
                },
                {
                    label: 'billing hard limit',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('429 billing hard limit reached'), { status: 429 });
                    },
                },
                {
                    label: '401 auth error',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('401 Unauthorized'), { status: 401 });
                    },
                },
                {
                    label: '403 forbidden',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('403 Forbidden'), { status: 403 });
                    },
                },
                {
                    label: 'fast (<30s) 400 openai_error',
                    expectedKind: 'error',
                    run: async () => {
                        throw Object.assign(new Error('400 openai_error (request id: fast_400)'), { status: 400 });
                    },
                },
                {
                    label: 'no-image with explanation text',
                    expectedKind: 'no-image',
                    run: async () => emptyNoImageStream('无法生成该画面'),
                },
                {
                    label: 'text-only response',
                    expectedKind: 'text-only',
                    run: async () =>
                        (async function* (): AsyncGenerator<StreamChunk> {
                            yield { type: 'text', content: '我只是回答文字' };
                            yield { type: 'done', rawResponse: { candidates: [{ finishReason: 'STOP' }] } };
                        })(),
                },
            ];

            for (const item of nonRetryable) {
                let calls = 0;
                const outcome = await generateImage(
                    { prompt: '猫', references: [], model: 'gpt' },
                    {
                        signal: new AbortController().signal,
                        retryDelayMs: 0,
                        sendMessage: async () => {
                            calls += 1;
                            return item.run();
                        },
                    }
                );
                expect(
                    !outcome.ok && outcome.failure.kind === item.expectedKind && calls === 1,
                    `${item.label}: never retries (calls=${calls}, kind=${outcome.ok ? 'ok' : outcome.failure.kind})`
                );
            }

            // Remaining budget exhausted: gpt used 110s of 180s -> 70s remaining < 75s threshold -> NO retry
            let gptCalls = 0;
            let gptNow = 500_000;
            const gptNoBudget = await generateImage(
                { prompt: '猫', references: [], model: 'gpt' },
                {
                    signal: new AbortController().signal,
                    retryDelayMs: 0,
                    now: () => gptNow,
                    sendMessage: async () => {
                        gptCalls += 1;
                        gptNow += 110_000;
                        throw Object.assign(new Error('502 Bad Gateway'), { status: 502 });
                    },
                }
            );
            expect(
                !gptNoBudget.ok && gptCalls === 1,
                `gpt with 70s left (<75s) skips retry (calls=${gptCalls})`
            );

            // banana used 90s of 120s -> 30s remaining < 35s threshold -> NO retry
            let bananaCalls = 0;
            let bananaNow = 500_000;
            const bananaNoBudget = await generateImage(
                { prompt: '猫', references: [], model: 'banana' },
                {
                    signal: new AbortController().signal,
                    retryDelayMs: 0,
                    now: () => bananaNow,
                    sendMessage: async () => {
                        bananaCalls += 1;
                        bananaNow += 90_000;
                        throw Object.assign(new Error('503 Unavailable'), { status: 503 });
                    },
                }
            );
            expect(
                !bananaNoBudget.ok && bananaCalls === 1,
                `banana with 30s left (<35s) skips retry (calls=${bananaCalls})`
            );

            // Abort signal set -> never retries
            const stop = new AbortController();
            let stopCalls = 0;
            const stopped = await generateImage(
                { prompt: '猫', references: [], model: 'banana' },
                {
                    signal: stop.signal,
                    retryDelayMs: 0,
                    sendMessage: async () => {
                        stopCalls += 1;
                        stop.abort();
                        throw new Error('502 Bad Gateway');
                    },
                }
            );
            expect(!stopped.ok && stopped.failure.kind === 'stopped' && stopCalls === 1, 'stopped never retries');

            // Undici / SDK timeout classification check
            const undiciTimeout = classifyGenerationError(
                Object.assign(new Error('headers timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
                { stopped: false, timedOut: false }
            );
            const sdkTimeout = classifyGenerationError(
                Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' }),
                { stopped: false, timedOut: false }
            );
            expect(
                undiciTimeout.kind === 'timeout' && sdkTimeout.kind === 'timeout' && isRetryableImageFailure(sdkTimeout),
                'UND_ERR_* and APIConnectionTimeoutError classify as timeout'
            );
        },
    },
    {
        name: 'web_references enforce 7MB + magic bytes, and total reference budget blocks >16MB banana / >12MB gpt',
        body: async () => {
            expect(MAX_TOTAL_REFERENCE_BYTES === 16 * 1024 * 1024, 'banana total ref limit is 16MB');
            expect(GPT_MAX_TOTAL_REFERENCE_BYTES === 12 * 1024 * 1024, 'gpt total ref limit is 12MB');
            expect(maxTotalReferenceBytesOf('banana') === 16 * 1024 * 1024, 'banana helper 16MB');
            expect(maxTotalReferenceBytesOf('gpt') === 12 * 1024 * 1024, 'gpt helper 12MB');

            const over7MB = syntheticPng(7 * 1024 * 1024 + 1024);
            const big6MB = syntheticPng(6 * 1024 * 1024);
            const big6_5MB = syntheticPng(Math.round(6.5 * 1024 * 1024));

            let modelCalls = 0;
            const state = createReplyMediaState();
            state.generated.set('g1', { id: 'g1', data: over7MB, mimeType: 'image/png' });
            state.fetched.set('img1', {
                id: 'img1',
                data: over7MB,
                mimeType: 'image/png',
                still: { data: over7MB, mimeType: 'image/png' },
                sourcePage: 'https://example.com',
                imageUrl: 'https://example.com/big.png',
            });
            state.candidates.set('s1', {
                id: 's1',
                searchId: 'q1',
                title: 'big',
                sourcePage: 'https://example.com',
                domain: 'example.com',
                imageUrl: 'https://example.com/s1.png',
                thumbnailUrl: 'https://example.com/s1-thumb.jpg',
                sendKind: 'static',
            });

            const tool = createGenerateImageTool(
                buildReplyToolContext({
                    chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                    triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                    contextIndex: NO_CONTEXT,
                    signal: new AbortController().signal,
                    api: createUnusedApi(),
                }),
                state,
                {
                    dependencies: {
                        sendMessage: async () => {
                            modelCalls += 1;
                            return okStream();
                        },
                        loadMessageImages: noMessageImages,
                        loadAnimationFrame: noAnimationFrame,
                        fetchImage: async () => ({
                            ok: true,
                            image: {
                                data: over7MB,
                                mimeType: 'image/png',
                                finalUrl: 'https://example.com/s1.png',
                            },
                        }),
                        resizeImage: async () => null,
                    },
                    generationOptions: { retryDelayMs: 0 },
                }
            );

            const g1TooBig = (await captureConsole(() => tool.execute({ prompt: '改图', web_references: [{ image_id: 'g1' }] }, new AbortController().signal))).result;
            const img1TooBig = (await captureConsole(() => tool.execute({ prompt: '改图', web_references: [{ image_id: 'img1' }] }, new AbortController().signal))).result;
            const s1TooBig = (await captureConsole(() => tool.execute({ prompt: '改图', web_references: [{ search_id: 's1' }] }, new AbortController().signal))).result;

            expect(g1TooBig.isError && g1TooBig.content.includes('超过 7MB'), `g1 >7MB refused (got ${json(g1TooBig.content)})`);
            expect(img1TooBig.isError && img1TooBig.content.includes('超过 7MB'), `img1 >7MB refused (got ${json(img1TooBig.content)})`);
            expect(s1TooBig.isError && s1TooBig.content.includes('超过 7MB'), `s1 >7MB refused (got ${json(s1TooBig.content)})`);

            // Total reference payload budget: banana 3 x 6MB = 18MB > 16MB
            const budgetState = createReplyMediaState();
            budgetState.generated.set('g1', { id: 'g1', data: big6MB, mimeType: 'image/png' });
            budgetState.generated.set('g2', { id: 'g2', data: big6MB, mimeType: 'image/png' });
            budgetState.generated.set('g3', { id: 'g3', data: big6MB, mimeType: 'image/png' });
            budgetState.generated.set('g4', { id: 'g4', data: big6_5MB, mimeType: 'image/png' });

            const budgetTool = createGenerateImageTool(
                buildReplyToolContext({
                    chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                    triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                    contextIndex: NO_CONTEXT,
                    signal: new AbortController().signal,
                    api: createUnusedApi(),
                }),
                budgetState,
                {
                    dependencies: {
                        sendMessage: async () => {
                            modelCalls += 1;
                            return okStream();
                        },
                        loadMessageImages: noMessageImages,
                        loadAnimationFrame: noAnimationFrame,
                        fetchImage: noFetchImage,
                        resizeImage: async () => null,
                    },
                    generationOptions: { retryDelayMs: 0 },
                }
            );

            const bananaOverTotal = await captureConsole(() =>
                budgetTool.execute(
                    {
                        prompt: '合图',
                        model: 'banana',
                        web_references: [{ image_id: 'g1' }, { image_id: 'g2' }, { image_id: 'g3' }],
                    },
                    new AbortController().signal
                )
            );
            expect(
                bananaOverTotal.result.isError &&
                    bananaOverTotal.result.content.includes('16MB') &&
                    bananaOverTotal.result.content.includes('减少参考图'),
                `banana >16MB refused with Chinese guidance (got ${json(bananaOverTotal.result.content)})`
            );
            expect(
                bananaOverTotal.lines.some((line) => line.includes('[generate_image]') && line.includes('reference_bytes_exceeded')),
                'precheck failure logs structured [generate_image] line'
            );

            // GPT 2 x 6.5MB = 13MB > 12MB (when resize returns null)
            const gptOverTotal = (
                await captureConsole(() =>
                    budgetTool.execute(
                        {
                            prompt: '合图',
                            model: 'gpt',
                            web_references: [{ image_id: 'g4' }, { image_id: 'g4' }],
                        },
                        new AbortController().signal
                    )
                )
            ).result;
            expect(
                gptOverTotal.isError && gptOverTotal.content.includes('12MB') && gptOverTotal.content.includes('减少参考图'),
                `gpt >12MB refused with Chinese guidance (got ${json(gptOverTotal.content)})`
            );
            expect(modelCalls === 0, `no oversized request ever reached the image model (calls=${modelCalls})`);
        },
    },
    {
        name: 'OpenAI URL download enforces timeout, 20MB cap, magic bytes, and empty/corrupt output rejection',
        body: async () => {
            const client = new OpenAI({ baseURL: `${stub.url}/v1`, apiKey: 'offline-stub' });

            const runOpenAI = async (downloadTimeoutMs = 5_000): Promise<StreamChunk[]> => {
                const chunks: StreamChunk[] = [];
                const stream = generateOpenAIImage({
                    client,
                    model: OPENAI_IMAGE_MODEL,
                    messages: [{ role: 'user', content: [{ type: 'text', text: '猫' }] }],
                    signal: new AbortController().signal,
                    timeout: 10_000,
                    maxRetries: 1,
                    downloadTimeoutMs,
                    sendWithRetry: async (operation) => operation(new AbortController().signal),
                });
                for await (const chunk of stream) chunks.push(chunk);
                return chunks;
            };

            // 1. Download timeout
            stub.handle((request, response) => {
                const path = new URL(request.url ?? '/', 'http://stub').pathname;
                if (path === '/v1/images/generations') {
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify({ created: 0, data: [{ url: `${stub.url}/slow.png` }] }));
                    return;
                }
                const timer = setTimeout(() => {
                    if (!response.destroyed && !response.writableEnded) {
                        response.writeHead(200, { 'Content-Type': 'image/png' });
                        response.end(PNG_TINY);
                    }
                }, 2_000);
                request.once('close', () => clearTimeout(timer));
            });
            let timeoutErr: unknown = null;
            await captureConsole(async () => {
                try {
                    await runOpenAI(60);
                } catch (error) {
                    timeoutErr = error;
                }
            });
            expect(
                timeoutErr instanceof Error &&
                    classifyGenerationError(timeoutErr, { stopped: false, timedOut: false }).kind === 'timeout',
                `slow URL download aborts as timeout (got ${timeoutErr instanceof Error ? timeoutErr.message : String(timeoutErr)})`
            );

            // 2. >20MB declared Content-Length rejected
            stub.handle((request, response) => {
                const path = new URL(request.url ?? '/', 'http://stub').pathname;
                if (path === '/v1/images/generations') {
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify({ created: 0, data: [{ url: `${stub.url}/huge.png` }] }));
                    return;
                }
                response.writeHead(200, {
                    'Content-Type': 'image/png',
                    'Content-Length': String(21 * 1024 * 1024),
                });
                response.end();
            });
            let oversizedErr: unknown = null;
            await captureConsole(async () => {
                try {
                    await runOpenAI();
                } catch (error) {
                    oversizedErr = error;
                }
            });
            expect(
                oversizedErr instanceof Error && oversizedErr.message.includes('exceeds'),
                `>20MB download rejected (got ${oversizedErr instanceof Error ? oversizedErr.message : String(oversizedErr)})`
            );

            // 3. Non-image magic bytes (HTML with HTTP 200) rejected
            stub.handle((request, response) => {
                const path = new URL(request.url ?? '/', 'http://stub').pathname;
                if (path === '/v1/images/generations') {
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify({ created: 0, data: [{ url: `${stub.url}/html.png` }] }));
                    return;
                }
                response.writeHead(200, { 'Content-Type': 'image/png' });
                response.end('<html>error page</html>');
            });
            let badMagicErr: unknown = null;
            await captureConsole(async () => {
                try {
                    await runOpenAI();
                } catch (error) {
                    badMagicErr = error;
                }
            });
            expect(
                badMagicErr instanceof Error &&
                    badMagicErr.message.includes('not a valid PNG/JPEG/WebP') &&
                    classifyGenerationError(badMagicErr, { stopped: false, timedOut: false }).kind === 'transient',
                `non-image bytes rejected as transient (got ${badMagicErr instanceof Error ? badMagicErr.message : String(badMagicErr)})`
            );

            // 4. Valid JPEG URL downloads and preserves sniffed MIME
            stub.handle((request, response) => {
                const path = new URL(request.url ?? '/', 'http://stub').pathname;
                if (path === '/v1/images/generations') {
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify({ created: 0, data: [{ url: `${stub.url}/ok.jpg` }] }));
                    return;
                }
                response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
                response.end(JPEG_TINY);
            });
            const validChunks = (await captureConsole(() => runOpenAI())).result;
            expect(
                validChunks[0]?.type === 'image' &&
                    validChunks[0].imageMimeType === 'image/jpeg' &&
                    validChunks[0].imageData?.equals(JPEG_TINY) === true,
                'valid URL image downloads with sniffed image/jpeg'
            );
            stub.reset();
        },
    },
    {
        name: 'hasReplyWidget mutex, model-specific safety/timeout messages, and onCapabilityEvent forwarding',
        body: async () => {
            // Model-specific safety and timeout wording
            const gptBlocked = describeImageGenerationFailure(
                { kind: 'blocked', reason: 'moderation_blocked', text: '' },
                'gpt'
            );
            const bananaBlocked = describeImageGenerationFailure(
                { kind: 'blocked', reason: 'IMAGE_SAFETY', text: '' },
                'banana'
            );
            expect(gptBlocked.includes('GPT 的安全过滤'), `gpt safety message names GPT (got ${json(gptBlocked)})`);
            expect(bananaBlocked.includes('Gemini 的安全过滤'), `banana safety message names Gemini (got ${json(bananaBlocked)})`);

            const gptTimeout = describeImageGenerationFailure({ kind: 'timeout' }, 'gpt');
            const bananaTimeout = describeImageGenerationFailure({ kind: 'timeout' }, 'banana');
            expect(gptTimeout.includes('180 秒'), `gpt timeout message says 180s (got ${json(gptTimeout)})`);
            expect(bananaTimeout.includes('120 秒'), `banana timeout message says 120s (got ${json(bananaTimeout)})`);

            // hasReplyWidget mutual exclusion
            const widgetState = createReplyMediaState();
            widgetState.hasReplyWidget = true;
            let called = false;
            const widgetTool = createGenerateImageTool(
                buildReplyToolContext({
                    chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                    triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                    contextIndex: NO_CONTEXT,
                    signal: new AbortController().signal,
                    api: createUnusedApi(),
                }),
                widgetState,
                {
                    dependencies: {
                        sendMessage: async () => {
                            called = true;
                            return okStream();
                        },
                        loadMessageImages: noMessageImages,
                        loadAnimationFrame: noAnimationFrame,
                        fetchImage: noFetchImage,
                    },
                    generationOptions: { retryDelayMs: 0 },
                }
            );
            const mutexOut = await captureConsole(() =>
                widgetTool.execute({ prompt: '猫' }, new AbortController().signal)
            );
            expect(
                mutexOut.result.isError && mutexOut.result.content === ONE_ATTACHMENT_PER_REPLY && !called,
                `hasReplyWidget blocks generate_image (got ${json(mutexOut.result.content)})`
            );
            expect(
                mutexOut.lines.some((line) => line.includes('[generate_image]') && line.includes('attachment_mutex')),
                'widget mutex logs precheck_failed'
            );

            // onCapabilityEvent forwarded through generate_image usageSink
            const events: CapabilityEvent[] = [];
            const capTool = createGenerateImageTool(
                buildReplyToolContext({
                    chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                    triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                    contextIndex: NO_CONTEXT,
                    signal: new AbortController().signal,
                    api: createUnusedApi(),
                }),
                createReplyMediaState(),
                {
                    dependencies: {
                        sendMessage: async (_messages, config) => {
                            config.usageSink?.noteCapabilityEvent({ kind: 'thinking_budget_fallback', from: null });
                            return okStream();
                        },
                        loadMessageImages: noMessageImages,
                        loadAnimationFrame: noAnimationFrame,
                        fetchImage: noFetchImage,
                    },
                    onCapabilityEvent: (event) => events.push(event),
                    generationOptions: { retryDelayMs: 0 },
                }
            );
            const capRes = await captureConsole(() =>
                capTool.execute({ prompt: '猫' }, new AbortController().signal)
            );
            expect(
                !capRes.result.isError &&
                    events.length === 1 &&
                    events[0]?.kind === 'thinking_budget_fallback',
                `usageSink forwards onCapabilityEvent (got ${json(events)})`
            );
            expect(
                capRes.lines.some(
                    (line) =>
                        line.startsWith('[generate_image]') &&
                        line.includes('model=banana') &&
                        line.includes('refs=0') &&
                        line.includes('refKB=0') &&
                        line.includes('attempt=1') &&
                        line.includes('durMs=') &&
                        line.includes('outcome=ok')
                ),
                `success emits unified structured log (got ${json(capRes.lines)})`
            );
        },
    },
    {
        name: 'Gemini decouples GEMINI_IMAGE_API_URL from GEMINI_API_URL, logs [gemini-usage:err], and caches rejected thinkingBudget',
        body: async () => {
            const requests: Array<{ readonly path: string; readonly body: Record<string, unknown> }> = [];
            let step = 0;
            stub.handle((request, response) => {
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    const path = new URL(request.url ?? '/', 'http://stub').pathname;
                    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const body = isJsonObject(parsed) ? parsed : {};
                    requests.push({ path, body });
                    step += 1;
                    // Step 1: reject thinkingBudget: -1 with 400
                    if (step === 1) {
                        response.writeHead(400, { 'Content-Type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                error: {
                                    code: 400,
                                    message: 'Thinking budget is not supported for this model.',
                                    status: 'INVALID_ARGUMENT',
                                },
                            })
                        );
                        return;
                    }
                    // Step 2 & 3: succeed with inline PNG image
                    if (step === 2 || step === 3) {
                        response.writeHead(200, { 'Content-Type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                candidates: [
                                    {
                                        finishReason: 'STOP',
                                        content: {
                                            parts: [
                                                {
                                                    inlineData: {
                                                        mimeType: 'image/png',
                                                        data: PNG_TINY.toString('base64'),
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                ],
                            })
                        );
                        return;
                    }
                    // Step 4: fail with 503 to verify [gemini-usage:err]
                    response.writeHead(503, { 'Content-Type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            error: { code: 503, message: 'Service Unavailable', status: 'UNAVAILABLE' },
                        })
                    );
                });
            });

            const platform = new GeminiPlatform();
            const sendImageCall = async () => {
                const stream = await platform.sendMessage(
                    [{ role: 'user', content: [{ type: 'text', text: '画一只猫' }] }],
                    {
                        model: GEMINI_IMAGE_MODEL,
                        isImageModel: true,
                        maxRetries: 1,
                        timeout: 10_000,
                        signal: new AbortController().signal,
                    }
                );
                const collected: StreamChunk[] = [];
                for await (const chunk of stream) collected.push(chunk);
                return collected;
            };

            // Call 1: hits dedicated image endpoint (even with GEMINI_API_URL unset!), gets 400 on thinkingBudget, retries without it
            const first = await captureConsole(sendImageCall);
            expect(
                first.result.some((chunk) => chunk.type === 'image') && requests.length === 2,
                `call 1 routed to GEMINI_IMAGE_API_URL and recovered from 400 thinkingBudget (requests=${requests.length})`
            );
            const firstGenConfig = requests[0]?.body.generationConfig;
            const retryGenConfig = requests[1]?.body.generationConfig;
            const firstThinking =
                typeof firstGenConfig === 'object' && firstGenConfig !== null && 'thinkingConfig' in firstGenConfig
                    ? firstGenConfig.thinkingConfig
                    : undefined;
            const retryThinking =
                typeof retryGenConfig === 'object' && retryGenConfig !== null && 'thinkingConfig' in retryGenConfig
                    ? retryGenConfig.thinkingConfig
                    : undefined;
            expect(
                typeof firstThinking === 'object' &&
                    firstThinking !== null &&
                    'thinkingBudget' in firstThinking &&
                    firstThinking.thinkingBudget === -1 &&
                    (typeof retryThinking !== 'object' ||
                        retryThinking === null ||
                        !('thinkingBudget' in retryThinking) ||
                        retryThinking.thinkingBudget === undefined),
                'first attempt tried -1, fallback omitted thinkingBudget'
            );

            // Call 2: cached unsupported state skips thinkingBudget: -1 immediately (1 request, zero 400 RTT!)
            const second = await captureConsole(sendImageCall);
            expect(
                second.result.some((chunk) => chunk.type === 'image') && requests.length === 3,
                `call 2 skipped thinkingBudget: -1 immediately without hitting 400 (requests=${requests.length})`
            );
            const cachedGenConfig = requests[2]?.body.generationConfig;
            const cachedThinking =
                typeof cachedGenConfig === 'object' && cachedGenConfig !== null && 'thinkingConfig' in cachedGenConfig
                    ? cachedGenConfig.thinkingConfig
                    : undefined;
            expect(
                typeof cachedThinking !== 'object' ||
                    cachedThinking === null ||
                    !('thinkingBudget' in cachedThinking) ||
                    cachedThinking.thinkingBudget === undefined,
                'cached image channel sends no thinkingBudget'
            );

            // Call 3: upstream 503 throws and logs [gemini-usage:err] with via=image, durMs, status=503
            let errCaught: unknown = null;
            const third = await captureConsole(async () => {
                try {
                    await sendImageCall();
                } catch (error) {
                    errCaught = error;
                }
            });
            expect(errCaught !== null, '503 error is rethrown');
            expect(
                third.lines.some(
                    (line) =>
                        line.startsWith('[gemini-usage:err]') &&
                        line.includes(`model=${GEMINI_IMAGE_MODEL}`) &&
                        line.includes('via=image') &&
                        line.includes('fallback=') &&
                        line.includes('durMs=') &&
                        line.includes('status=503')
                ),
                `[gemini-usage:err] logs via/fallback/durMs/status (got ${json(third.lines)})`
            );
            stub.reset();
        },
    },
    {
        name: 'tgs-converter /resize-image client happy path, validation, and GPT auto-resize with graceful fallback',
        body: async () => {
            const largePng = syntheticPng(2 * 1024 * 1024); // 2MB > 1.5MB threshold
            const huge6_5MB = syntheticPng(Math.round(6.5 * 1024 * 1024));

            // 1. resizeImageForUpload happy path
            let capturedQuery = '';
            stub.handle((request, response) => {
                const url = new URL(request.url ?? '/', 'http://stub');
                capturedQuery = `${url.pathname}?${url.searchParams.toString()}`;
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    response.writeHead(200, {
                        'Content-Type': 'image/jpeg',
                        'Content-Length': String(JPEG_TINY.length),
                    });
                    response.end(JPEG_TINY);
                });
            });
            const okResized = (await captureConsole(() => resizeImageForUpload(largePng))).result;
            expect(
                okResized !== null &&
                    okResized.mimeType === 'image/jpeg' &&
                    okResized.data.equals(JPEG_TINY) &&
                    capturedQuery === '/resize-image?maxSide=1536&quality=88',
                `resizeImageForUpload returns validated smaller JPEG (got ${capturedQuery}, size=${okResized?.data.length ?? 'null'})`
            );

            // 2. Non-JPEG magic bytes or output >= input rejected -> null
            stub.handle((_request, response) => {
                response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                response.end(PNG_TINY);
            });
            const badMagic = (await captureConsole(() => resizeImageForUpload(largePng))).result;
            expect(badMagic === null, 'non-JPEG response returns null');

            stub.handle((_request, response) => {
                response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                response.end(Buffer.concat([JPEG_HEADER, Buffer.alloc(largePng.length)]));
            });
            const notSmaller = (await captureConsole(() => resizeImageForUpload(largePng))).result;
            expect(notSmaller === null, 'output >= input returns null');

            // 3. Full generate_image GPT auto-resize happy path:
            //    Two 6.5MB PNG refs (13MB > 12MB GPT budget) shrink to small JPEGs -> total < 12MB -> upload succeeds!
            stub.handle((request, response) => {
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                    response.end(JPEG_TINY);
                });
            });
            const gptState = createReplyMediaState();
            gptState.generated.set('g1', { id: 'g1', data: huge6_5MB, mimeType: 'image/png' });
            gptState.generated.set('g2', { id: 'g2', data: huge6_5MB, mimeType: 'image/png' });
            const receivedRefs: Array<Array<{ mimeType: string; sizeBytes: number }>> = [];
            const gptToolWithRealClient = (converterUrl?: string | null, timeoutMs?: number) =>
                createGenerateImageTool(
                    buildReplyToolContext({
                        chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                        triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                        contextIndex: NO_CONTEXT,
                        signal: new AbortController().signal,
                        api: createUnusedApi(),
                    }),
                    gptState,
                    {
                        dependencies: {
                            sendMessage: async (messages) => {
                                const imgs = messages[0]?.content
                                    .filter((part) => part.type === 'image')
                                    .map((part) => ({
                                        mimeType: part.mimeType ?? '',
                                        sizeBytes: part.sizeBytes ?? 0,
                                    })) ?? [];
                                receivedRefs.push(imgs);
                                return okStream();
                            },
                            loadMessageImages: noMessageImages,
                            loadAnimationFrame: noAnimationFrame,
                            fetchImage: noFetchImage,
                            resizeImage: (data, signal) =>
                                resizeImageForUpload(data, {
                                    signal,
                                    ...(converterUrl === undefined ? {} : { converterUrl }),
                                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                                }),
                        },
                        generationOptions: { retryDelayMs: 0 },
                    }
                );

            const resizedRun = await captureConsole(() =>
                gptToolWithRealClient().execute(
                    {
                        prompt: '合图',
                        model: 'gpt',
                        web_references: [{ image_id: 'g1' }, { image_id: 'g2' }],
                    },
                    new AbortController().signal
                )
            );
            expect(
                !resizedRun.result.isError &&
                    receivedRefs[0]?.length === 2 &&
                    receivedRefs[0].every((ref) => ref.mimeType === 'image/jpeg' && ref.sizeBytes === JPEG_TINY.length),
                `GPT auto-resized 2x6.5MB PNG -> tiny JPEGs and succeeded (got ${json(receivedRefs[0])})`
            );

            // 4. Banana does NOT call resizeImage even on >1.5MB ref
            let bananaResizeCalls = 0;
            const bananaState = createReplyMediaState();
            bananaState.generated.set('g1', { id: 'g1', data: largePng, mimeType: 'image/png' });
            const bananaTool = createGenerateImageTool(
                buildReplyToolContext({
                    chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                    triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                    contextIndex: NO_CONTEXT,
                    signal: new AbortController().signal,
                    api: createUnusedApi(),
                }),
                bananaState,
                {
                    dependencies: {
                        sendMessage: async () => okStream(),
                        loadMessageImages: noMessageImages,
                        loadAnimationFrame: noAnimationFrame,
                        fetchImage: noFetchImage,
                        resizeImage: async () => {
                            bananaResizeCalls += 1;
                            return { data: JPEG_TINY, mimeType: 'image/jpeg' };
                        },
                    },
                    generationOptions: { retryDelayMs: 0 },
                }
            );
            const bananaRes = (
                await captureConsole(() =>
                    bananaTool.execute(
                        { prompt: '改图', model: 'banana', web_references: [{ image_id: 'g1' }] },
                        new AbortController().signal
                    )
                )
            ).result;
            expect(!bananaRes.isError && bananaResizeCalls === 0, 'banana skips auto-resize');

            // 5. Graceful fallback on sidecar: timeout, HTTP 500, unreachable port, and unconfigured URL
            const runFallbackScenario = async (converterUrl: string | null | undefined, timeoutMs?: number) => {
                let sentSize = 0;
                let sentMime = '';
                const contextIndex: ContextIndex = new Map([
                    [1, { number: 1, messageId: 100, fromBot: false, images: [], imageCount: 1 }],
                ]);
                const toolWithContext = createGenerateImageTool(
                    buildReplyToolContext({
                        chat: { id: OFFLINE_CHAT_ID, type: 'supergroup', title: '测试群' },
                        triggerMessage: { messageId: 1, userId: 42, userName: '张三', text: null },
                        contextIndex,
                        signal: new AbortController().signal,
                        api: createUnusedApi(),
                    }),
                    createReplyMediaState(),
                    {
                        dependencies: {
                            sendMessage: async (messages) => {
                                const img = messages[0]?.content.find((part) => part.type === 'image');
                                sentSize = img?.sizeBytes ?? 0;
                                sentMime = img?.mimeType ?? '';
                                return okStream();
                            },
                            loadMessageImages: async () => [{ data: largePng.toString('base64'), mimeType: 'image/png' }],
                            loadAnimationFrame: noAnimationFrame,
                            fetchImage: noFetchImage,
                            resizeImage: (data, signal) =>
                                resizeImageForUpload(data, {
                                    signal,
                                    ...(converterUrl === undefined ? {} : { converterUrl }),
                                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                                }),
                        },
                        generationOptions: { retryDelayMs: 0 },
                    }
                );
                const res = await captureConsole(() =>
                    toolWithContext.execute(
                        { prompt: '改图', model: 'gpt', references: [{ message: 1 }] },
                        new AbortController().signal
                    )
                );
                return { result: res.result, sentSize, sentMime };
            };

            // 5a. Sidecar timeout -> falls back to original 2MB PNG
            stub.handle((request, response) => {
                const timer = setTimeout(() => {
                    if (!response.destroyed && !response.writableEnded) {
                        response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                        response.end(JPEG_TINY);
                    }
                }, 2_000);
                request.once('close', () => clearTimeout(timer));
            });
            const onTimeout = await runFallbackScenario(stub.url, 60);
            expect(
                !onTimeout.result.isError &&
                    onTimeout.sentSize === largePng.length &&
                    onTimeout.sentMime === 'image/png',
                `sidecar timeout falls back to original image (size=${onTimeout.sentSize}, mime=${onTimeout.sentMime})`
            );

            // 5b. Sidecar HTTP 500 -> falls back to original 2MB PNG
            stub.handle((_request, response) => {
                response.writeHead(500, { 'Content-Type': 'text/plain' });
                response.end('resize failed');
            });
            const on500 = await runFallbackScenario(stub.url);
            expect(
                !on500.result.isError && on500.sentSize === largePng.length && on500.sentMime === 'image/png',
                'sidecar 500 falls back to original image'
            );

            // 5c. Sidecar unreachable (closed port) -> falls back to original 2MB PNG
            const ephemeral = http.createServer();
            await new Promise<void>((resolve) => ephemeral.listen(0, '127.0.0.1', resolve));
            const address = ephemeral.address();
            const closedPort = typeof address === 'object' && address !== null ? address.port : 1;
            await new Promise<void>((resolve) => ephemeral.close(() => resolve()));
            const onUnreachable = await runFallbackScenario(`http://127.0.0.1:${closedPort}`);
            expect(
                !onUnreachable.result.isError &&
                    onUnreachable.sentSize === largePng.length &&
                    onUnreachable.sentMime === 'image/png',
                'unreachable sidecar falls back to original image'
            );

            // 5d. Unconfigured TGS_CONVERTER_URL -> falls back to original 2MB PNG
            const onUnconfigured = await runFallbackScenario(null);
            expect(
                !onUnconfigured.result.isError &&
                    onUnconfigured.sentSize === largePng.length &&
                    onUnconfigured.sentMime === 'image/png',
                'unconfigured sidecar falls back to original image'
            );
            stub.reset();
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
await stub.close();
reportResults(results);
