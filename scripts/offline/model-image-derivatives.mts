/**
 * Offline cases for the model-facing image derivatives (design
 * docs/2026-1213-0215, audit P1-8 / P1-9): the policy (formats, alpha, the
 * pixel budget), the deriver (cache, shared calls, concurrency cap, failure
 * cooldown, batch deadline, stop), the settings, the wire transformers, the
 * tool-result pass and fetch_image's model view with its thumbnail fallback.
 *
 * No database and no sidecar: a fake resizer answers like `/resize-image`,
 * and the one case about the HTTP client talks to a local stub.
 *
 * Run: npx tsx scripts/offline/model-image-derivatives.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { FAKE_GIF_STILL_SIZE, createFakeGifStill, createFakeResizer, type FakeResizer } from './support/fake-resizer.mts';
import { startStubServer } from './support/stub-server.mts';
import {
    alphaWebp,
    paddedGif,
    paddedJpeg,
    paddedPng,
    rgbaPng,
} from './support/synthetic-images.mts';
import type { ModelImageConfig } from '../../src/config/model-media.js';
import type { ToolHandler, ToolResult } from '../../src/ai/tools/tool-types.js';
import type { UnifiedMessage } from '../../src/ai/types.js';
import type { HistoryImageItem, HistoryService } from '../../src/services/luoxu-history-service.js';
import type { SearchCandidate } from '../../src/reply/tools/reply-media-state.js';
import type { ImageFetch } from '../../src/reply/tools/image-source-download.js';

// The platforms build their clients at import time; nothing here sends a request
for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}

const { MODEL_IMAGE_DEFAULTS, readModelImageConfig } = await import('../../src/config/model-media.js');
const { maxSideForBudget, planModelImage } = await import('../../src/services/model-image/model-image-plan.js');
const { GIF_STILL_MAX_INPUT_BYTES, GIF_STILL_RETRY_AFTER_MS, createModelImageDeriver } = await import(
    '../../src/services/model-image/model-image-deriver.js'
);
const { deriveModelImages, setModelImageDeriverForTests } = await import(
    '../../src/services/model-image/model-image-service.js'
);
const { deriveMessageImages } = await import('../../src/services/model-image/message-images.js');
const { requestImageResize } = await import('../../src/services/tgs-client.js');
const { readImageSizeOfBytes } = await import('../../src/shared/image-size.js');
const { geminiDroppedPartNote, transformToGemini } = await import('../../src/ai/message-transformer.js');
const { toAiSdkMessages, toAiSdkUserParts } = await import('../../src/ai/platforms/ai-sdk/ai-sdk-stream.js');
const { toGeminiInterjectionParts, extractInterjectionMediaParts, splitInterjectionMediaParts } = await import(
    '../../src/ai/platforms/gemini/gemini-round-contents.js'
);
const { contextImagesOf, inlineImageBytes } = await import('../../src/reply/context-images.js');
const { withModelImageDerivatives } = await import('../../src/reply/tools/tool-result-model-images.js');
const { MODEL_VIEW_HINT } = await import('../../src/reply/tools/fetch-model-view.js');
const { createFetchImageTool, createReplyMediaState, createHistoryState } = await import(
    '../../src/reply/tools/index.js'
);

const MB = 1024 * 1024;
const signal = (): AbortSignal => new AbortController().signal;

const deriverWith = (
    resizer: FakeResizer,
    overrides: Partial<ModelImageConfig> = {},
    now?: () => number
) =>
    createModelImageDeriver({
        config: { ...MODEL_IMAGE_DEFAULTS, ...overrides },
        resize: resizer.resize,
        ...(now === undefined ? {} : { now }),
    });

/** Install a deriver for the code paths that use the process-wide one */
const usingDeriver = async <Result,>(
    deriver: ReturnType<typeof deriverWith>,
    body: () => Promise<Result>
): Promise<Result> => {
    setModelImageDeriverForTests(deriver);
    try {
        return await body();
    } finally {
        setModelImageDeriverForTests(null);
    }
};

const quietlySync = <Result,>(body: () => Result): Result => {
    const { warn } = console;
    console.warn = () => undefined;
    try {
        return body();
    } finally {
        console.warn = warn;
    }
};

const quietly = async <Result,>(body: () => Promise<Result>): Promise<Result> => {
    const { log, warn } = console;
    console.log = () => undefined;
    console.warn = () => undefined;
    try {
        return await body();
    } finally {
        console.log = log;
        console.warn = warn;
    }
};

const BIG_PNG = paddedPng(3000, 2000, 600_000);
const BIG_JPEG = paddedJpeg(4000, 3000, 900_000);
const SMALL_PNG = paddedPng(640, 480, 40_000);

const cases: CaseResult[] = [];

// ---------------------------------------------------------------------------
// Settings and policy
// ---------------------------------------------------------------------------

cases.push(
    await runCase('settings: new names win, legacy names fall back, values are clamped', () => {
        const defaults = readModelImageConfig({});
        expect(defaults.enabled && defaults.maxSide === 1280 && defaults.quality === 80, 'defaults');
        expect(defaults.minBytes === 250_000 && defaults.cacheBytes === 64 * MB, 'default threshold and cache');

        const legacy = readModelImageConfig({
            GEMINI_HUB_IMAGE_MAX_SIDE: '1280',
            GEMINI_HUB_IMAGE_QUALITY: '30',
            GEMINI_HUB_IMAGE_COMPRESS_MIN_BYTES: '100000',
        });
        expect(legacy.maxSide === 1280, 'legacy max side read');
        expect(legacy.quality === 50, `legacy quality clamped to the sidecar minimum (got ${legacy.quality})`);
        expect(legacy.minBytes === 100_000, 'legacy threshold read');

        const both = readModelImageConfig({
            MODEL_IMAGE_MAX_SIDE: '9999',
            GEMINI_HUB_IMAGE_MAX_SIDE: '1024',
            MODEL_IMAGE_QUALITY: 'abc',
            MODEL_IMAGE_CACHE_MB: '8',
            MODEL_IMAGE_TIMEOUT_MS: '50',
        });
        expect(both.maxSide === 2048, `new name wins and is clamped to 2048 (got ${both.maxSide})`);
        expect(both.quality === 80, 'a non-integer keeps the default');
        expect(both.cacheBytes === 8 * MB, 'cache budget in MB');
        expect(both.timeoutMs === 1000, 'timeout clamped to its minimum');

        expect(!readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: '0' }).enabled, 'switch off');
        expect(!readModelImageConfig({ GEMINI_HUB_COMPRESS_IMAGES: 'off' }).enabled, 'legacy switch off');
        expect(
            readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: '1', GEMINI_HUB_COMPRESS_IMAGES: '0' }).enabled,
            'the new switch wins'
        );
    })
);

cases.push(
    await runCase('pixel budget: area-bounded, capped by the sidecar, long screenshots stay legible', () => {
        expect(maxSideForBudget({ width: 3000, height: 3000 }, 1536, MB) === 1536, 'square photo → 1536');
        expect(maxSideForBudget({ width: 1500, height: 1500 }, 1536, MB) === 1500, 'within budget: re-encode only');
        const phone = maxSideForBudget({ width: 1080, height: 2520 }, 1536, MB);
        expect(phone === 2048, `tall phone screenshot keeps 878px width under the 2048 cap (got ${phone})`);
        const panorama = maxSideForBudget({ width: 4000, height: 2000 }, 1536, MB);
        expect(panorama === 2048, `2:1 photo is capped at 2048 (got ${panorama})`);
        expect(
            maxSideForBudget({ width: 1080, height: 8000 }, 1536, 3 * MB) === null,
            '1080×8000 scroll is kept rather than crushed to 276px wide'
        );
        expect(
            maxSideForBudget({ width: 1080, height: 8000 }, 1536, 6 * MB) === 2048,
            'an extreme original too large to send raw is capped anyway'
        );
        expect(
            maxSideForBudget({ width: 100, height: 9000 }, 1536, 50_000) === 2048,
            'a side above 8000 is never kept'
        );

        const config = { maxSide: 1536, quality: 80, minBytes: 250_000 };
        const longShot = planModelImage(paddedPng(1080, 8000, 3 * MB), config);
        expect(longShot.action === 'keep' && longShot.reason === 'extreme-aspect', 'plan keeps the scroll');
        const square = planModelImage(paddedPng(3000, 3000, 600_000), config);
        expect(square.action === 'resize' && square.maxSide === 1536, 'plan resizes the square photo');
        const smallButHuge = planModelImage(paddedJpeg(5000, 5000, 200_000), config);
        expect(
            smallButHuge.action === 'resize' && smallButHuge.maxSide === 1536,
            'few bytes but far over the pixel budget still resizes'
        );
    })
);

// ---------------------------------------------------------------------------
// The deriver
// ---------------------------------------------------------------------------

cases.push(
    await runCase('large PNG and JPEG get derivatives; small, GIF and transparent images are left alone', async () => {
        const resizer = createFakeResizer();
        const deriver = deriverWith(resizer);

        const png = await deriver.derive(BIG_PNG);
        expect(png.kind === 'derived', 'large PNG derived');
        if (png.kind === 'derived') {
            expect(png.mimeType === 'image/jpeg' && png.data.length < BIG_PNG.length, 'a smaller JPEG');
            expect(png.originalSize?.width === 3000 && png.originalSize.height === 2000, 'original size kept');
            expect(png.outputSize?.width === 1567 && png.outputSize.height === 1045, 'budget-bounded output');
        }
        const jpeg = await deriver.derive(BIG_JPEG);
        expect(jpeg.kind === 'derived', 'large JPEG derived');
        expect(resizer.calls.length === 2, 'two sidecar calls');
        expect(resizer.calls.every((call) => call.quality === 80), 'configured quality sent');

        const small = await deriver.derive(SMALL_PNG);
        expect(small.kind === 'original' && small.reason === 'small', 'small image untouched');
        const gif = await deriver.derive(paddedGif(2000, 2000, 900_000));
        expect(gif.kind === 'original' && gif.reason === 'animated', 'GIF skipped');
        const rgba = await deriver.derive(paddedPng(2000, 2000, 900_000, { colorType: 6 }));
        expect(rgba.kind === 'original' && rgba.reason === 'alpha', 'RGBA PNG with unreadable pixels counts as transparent');
        const trns = await deriver.derive(paddedPng(2000, 2000, 900_000, { transparencyChunk: true }));
        expect(trns.kind === 'original' && trns.reason === 'alpha', 'tRNS chunk skipped');
        const webp = await deriver.derive(alphaWebp(2000, 2000, 900_000));
        expect(webp.kind === 'original' && webp.reason === 'alpha', 'WebP with alpha skipped');
        const text = await deriver.derive(Buffer.alloc(900_000, 1));
        expect(text.kind === 'original' && text.reason === 'unsupported', 'non-image bytes skipped');
        expect(resizer.calls.length === 2, `none of those asked the sidecar (got ${resizer.calls.length})`);
    })
);

cases.push(
    await runCase('RGBA PNG: real transparency is kept, an all-opaque one is derived', async () => {
        const resizer = createFakeResizer({ outputBytes: 64 });
        // A zero threshold makes these small real PNGs eligible
        const deriver = deriverWith(resizer, { minBytes: 0 });

        const transparent = await deriver.derive(rgbaPng(40, 30, { transparentAt: { x: 31, y: 27 } }));
        expect(transparent.kind === 'original' && transparent.reason === 'alpha', 'a half-transparent pixel keeps it');
        expect(resizer.calls.length === 0, 'no sidecar call for the transparent one');

        const opaque = await deriver.derive(rgbaPng(40, 30));
        expect(opaque.kind === 'derived', `an opaque RGBA PNG is derived (got ${JSON.stringify(opaque.kind === 'original' ? opaque.reason : 'derived')})`);
        expect(resizer.calls.length === 1, 'one sidecar call');

        // The alpha verdict is cached like a derivative
        const again = await deriver.derive(rgbaPng(40, 30, { transparentAt: { x: 31, y: 27 } }));
        expect(again.kind === 'original' && again.reason === 'alpha', 'verdict stays the same');

        // Large enough that the scan unfilters in several slices; the pixel sits in the last row
        const tall = await deriver.derive(rgbaPng(1000, 800, { transparentAt: { x: 999, y: 799 } }));
        expect(tall.kind === 'original' && tall.reason === 'alpha', 'found in the last slice');
        const tallOpaque = await deriver.derive(rgbaPng(1000, 800));
        expect(tallOpaque.kind === 'derived', 'a large opaque one is derived');
    })
);

cases.push(
    await runCase('same picture twice: identical bytes, one sidecar call, also when requested concurrently', async () => {
        const resizer = createFakeResizer({ delayMs: 20 });
        const deriver = deriverWith(resizer);

        const [first, second] = await Promise.all([deriver.derive(BIG_PNG), deriver.derive(Buffer.from(BIG_PNG))]);
        expect(resizer.calls.length === 1, `concurrent requests share one call (got ${resizer.calls.length})`);
        const third = await deriver.derive(BIG_PNG);
        expect(resizer.calls.length === 1, 'a later request is a cache hit');
        expect(
            first.kind === 'derived' &&
                second.kind === 'derived' &&
                third.kind === 'derived' &&
                first.data.equals(second.data) &&
                first.data.equals(third.data),
            'every answer has the same bytes'
        );
        expect(third.kind === 'derived' && third.cached, 'the later one says it came from the cache');

        const otherQuality = deriverWith(resizer, { quality: 60 });
        await otherQuality.derive(BIG_PNG);
        expect(resizer.calls.length === 2, 'other parameters are another key (another deriver here)');

        const noCache = deriverWith(createFakeResizer(), { cacheBytes: 0 });
        await noCache.derive(BIG_PNG);
        const uncached = await noCache.derive(BIG_PNG);
        expect(uncached.kind === 'derived' && !uncached.cached, 'a zero budget caches nothing');
    })
);

cases.push(
    await runCase('at most two sidecar calls run at once', async () => {
        const resizer = createFakeResizer({ delayMs: 15 });
        const deriver = deriverWith(resizer);
        const pictures = Array.from({ length: 6 }, (_, index) => paddedPng(3000, 2000, 600_000 + index));
        const outcomes = await quietly(() => deriveModelImages(pictures, { label: 'test', deriver }));
        expect(outcomes.every((outcome) => outcome.kind === 'derived'), 'all six derived');
        expect(resizer.calls.length === 6, 'six calls');
        expect(resizer.peakConcurrency() === 2, `peak concurrency is 2 (got ${resizer.peakConcurrency()})`);
    })
);

cases.push(
    await runCase('sidecar failure keeps the original, then a cooldown skips the sidecar; a 4xx verdict is cached', async () => {
        let clock = 1_000_000;
        const resizer = createFakeResizer({
            failWith: (call) => (call === 1 ? { ok: false, reason: 'failed' } : call === 3 ? { ok: false, reason: 'rejected' } : null),
        });
        const deriver = deriverWith(resizer, {}, () => clock);

        const failed = await quietly(() => deriver.derive(BIG_PNG));
        expect(failed.kind === 'original' && failed.reason === 'failed', 'a 503 keeps the original');
        const cooling = await deriver.derive(BIG_JPEG);
        expect(cooling.kind === 'original' && cooling.reason === 'cooldown', 'the next picture skips the sidecar');
        expect(resizer.calls.length === 1, 'no call during the cooldown');

        clock += MODEL_IMAGE_DEFAULTS.cooldownMs + 1;
        const recovered = await deriver.derive(BIG_PNG);
        expect(recovered.kind === 'derived', 'after the cooldown the same picture is derived (failures are not cached)');

        const rejected = await deriver.derive(BIG_JPEG);
        expect(rejected.kind === 'original' && rejected.reason === 'rejected', 'a 4xx keeps the original');
        const rejectedAgain = await deriver.derive(BIG_JPEG);
        expect(rejectedAgain.kind === 'original' && rejectedAgain.reason === 'rejected', 'and is remembered');
        expect(resizer.calls.length === 3, `the refused picture is not sent again (got ${resizer.calls.length})`);

        const disabled = await createModelImageDeriver({
            config: { ...MODEL_IMAGE_DEFAULTS, enabled: false },
            resize: resizer.resize,
        }).derive(BIG_PNG);
        expect(disabled.kind === 'original' && disabled.reason === 'disabled', 'switched off: originals');
    })
);

cases.push(
    await runCase('the HTTP client maps the sidecar answers (dims headers, 503, 415, missing sidecar)', async () => {
        const stub = await startStubServer();
        try {
            const output = paddedJpeg(1536, 1024, 2048);
            stub.handle((request, response) => {
                request.resume();
                request.on('end', () => {
                    response.writeHead(200, {
                        'Content-Type': 'image/jpeg',
                        'X-Source-Width': '3000',
                        'X-Source-Height': '2000',
                        'X-Output-Width': '1536',
                        'X-Output-Height': '1024',
                    });
                    response.end(output);
                });
            });
            const ok = await requestImageResize(BIG_PNG, { converterUrl: stub.url, maxSide: 1536, quality: 80 });
            expect(
                ok.ok && ok.data.equals(output) && ok.sourceWidth === 3000 && ok.outputHeight === 1024,
                'success carries the bytes and the sizes'
            );

            stub.handle((request, response) => {
                request.resume();
                request.on('end', () => {
                    response.writeHead(503);
                    response.end('busy');
                });
            });
            const busy = await quietly(() => requestImageResize(BIG_PNG, { converterUrl: stub.url }));
            expect(!busy.ok && busy.reason === 'failed', '503 is a transient failure');

            stub.handle((request, response) => {
                request.resume();
                request.on('end', () => {
                    response.writeHead(415);
                    response.end('not an image');
                });
            });
            const refused = await quietly(() => requestImageResize(BIG_PNG, { converterUrl: stub.url }));
            expect(!refused.ok && refused.reason === 'rejected', '415 is a verdict on these bytes');

            const missing = await requestImageResize(BIG_PNG, { converterUrl: null });
            expect(!missing.ok && missing.reason === 'unavailable', 'no sidecar configured');
        } finally {
            await stub.close();
        }
    })
);

cases.push(
    await runCase('a batch stops waiting at its deadline; running calls still warm the cache', async () => {
        const resizer = createFakeResizer({ delayMs: 150 });
        const deriver = deriverWith(resizer, { passDeadlineMs: 40 });
        const pictures = [paddedPng(3000, 2000, 600_001), paddedPng(3000, 2000, 600_002), paddedPng(3000, 2000, 600_003)];

        const startedAt = Date.now();
        const late = await quietly(() => deriveModelImages(pictures, { label: 'test', deriver }));
        const elapsed = Date.now() - startedAt;
        expect(elapsed < 140, `the batch returned at its deadline (took ${elapsed}ms)`);
        expect(late.every((outcome) => outcome.kind === 'original' && outcome.reason === 'deadline'), 'all three keep originals');
        expect(resizer.calls.length === 2, `the queued third picture never reached the sidecar (got ${resizer.calls.length})`);

        await resizer.idle();
        const warmed = await quietly(() =>
            deriveModelImages(pictures, { label: 'test', deriver: deriverWith(resizer, { passDeadlineMs: 5000 }) })
        );
        expect(warmed.every((outcome) => outcome.kind === 'derived'), 'a patient batch derives all three');
        const again = await quietly(() => deriveModelImages(pictures.slice(0, 2), { label: 'test', deriver }));
        expect(
            again.every((outcome) => outcome.kind === 'derived' && outcome.cached),
            'the two calls that outlived the deadline were cached'
        );
    })
);

cases.push(
    await runCase('a stopped reply never waits for the sidecar', async () => {
        const resizer = createFakeResizer({ delayMs: 200 });
        const deriver = deriverWith(resizer);
        const stopped = new AbortController();
        stopped.abort();
        const before = await deriver.derive(BIG_PNG, { signal: stopped.signal });
        expect(before.kind === 'original' && before.reason === 'aborted', 'already stopped: original, no call');
        expect(resizer.calls.length === 0, 'no call');

        const stopping = new AbortController();
        const pending = deriver.derive(BIG_JPEG, { signal: stopping.signal });
        setTimeout(() => stopping.abort(), 10);
        const during = await pending;
        expect(during.kind === 'original' && during.reason === 'aborted', 'stopped mid-call: original');
        const after = await deriver.derive(BIG_PNG);
        expect(after.kind === 'derived', 'a stop does not start a cooldown');
    })
);

// ---------------------------------------------------------------------------
// Messages and wire formats
// ---------------------------------------------------------------------------

const userTurn = (...images: Buffer[]): UnifiedMessage => ({
    role: 'user',
    content: [
        { type: 'text', text: '看图' },
        ...images.map((image) => ({
            type: 'image' as const,
            imageData: image.toString('base64'),
            mimeType: 'image/png',
            sizeBytes: image.length,
        })),
    ],
});

cases.push(
    await runCase('messages: derivatives ride beside the originals; context readers keep the originals', async () => {
        const resizer = createFakeResizer();
        const messages = [userTurn(BIG_PNG, SMALL_PNG)];
        const derived = await quietly(() =>
            usingDeriver(deriverWith(resizer), () => deriveMessageImages(messages, { label: 'test' }))
        );
        const big = derived[0]?.content[1];
        const small = derived[0]?.content[2];
        expect(big?.modelImageData !== undefined && big.modelMimeType === 'image/jpeg', 'large picture has a derivative');
        expect(big?.imageData === BIG_PNG.toString('base64'), 'its original is untouched');
        expect(small?.modelImageData === undefined, 'small picture has none');
        expect(messages[0]?.content[1]?.modelImageData === undefined, 'the input parts are not mutated');
        expect(resizer.calls.length === 1, 'one call');

        // The context index captures the original parts; send/crop/generate read those
        const images = contextImagesOf(derived[0]?.content ?? [], 'attachment');
        expect(inlineImageBytes(images[0] ?? { origin: 'attachment', part: { type: 'text' } })?.equals(BIG_PNG) === true, 'inlineImageBytes reads the original even on a derived part');

        const none = await usingDeriver(deriverWith(resizer), () => deriveMessageImages([userTurn(SMALL_PNG)], { label: 'test' }));
        expect(none[0]?.content[1]?.modelImageData === undefined, 'nothing to derive: same parts');
    })
);

cases.push(
    await runCase('wire formats send the derivative when there is one, the original otherwise', () => {
        const derivative = paddedJpeg(1536, 1024, 3000);
        const messages: UnifiedMessage[] = [
            {
                role: 'user',
                content: [
                    {
                        type: 'image',
                        imageData: BIG_PNG.toString('base64'),
                        mimeType: 'image/png',
                        modelImageData: derivative.toString('base64'),
                        modelMimeType: 'image/jpeg',
                    },
                    { type: 'image', imageData: SMALL_PNG.toString('base64'), mimeType: 'image/png' },
                ],
            },
        ];

        const gemini = transformToGemini(messages);
        const [geminiDerived, geminiOriginal] = gemini[0]?.parts ?? [];
        expect(
            geminiDerived?.inlineData?.data === derivative.toString('base64') &&
                geminiDerived.inlineData.mimeType === 'image/jpeg',
            'Gemini sends the derivative as JPEG'
        );
        expect(geminiOriginal?.inlineData?.data === SMALL_PNG.toString('base64'), 'Gemini sends the plain original');

        const sdk = toAiSdkMessages(messages);
        const content = sdk[0]?.content;
        const sdkParts = Array.isArray(content) ? content : [];
        const first = sdkParts[0];
        expect(
            first !== undefined &&
                first.type === 'image' &&
                first.image === derivative.toString('base64') &&
                first.mediaType === 'image/jpeg',
            'Anthropic/OpenAI/Grok/DeepSeek (AI SDK) send the derivative'
        );
        const second = sdkParts[1];
        expect(second !== undefined && second.type === 'image' && second.image === SMALL_PNG.toString('base64'), 'and the plain original');
    })
);

cases.push(
    await runCase('an interjected picture reaches every wire format as its derivative', async () => {
        const resizer = createFakeResizer();
        const interjection = [userTurn(BIG_PNG)];
        const drained = await quietly(() =>
            usingDeriver(deriverWith(resizer), () => deriveMessageImages(interjection, { label: 'interjection' }))
        );
        const derivative = drained[0]?.content[1]?.modelImageData;
        expect(derivative !== undefined, 'the drained turn carries a derivative');

        const siblingParts = toGeminiInterjectionParts(drained);
        const inline = siblingParts.find((part) => part.inlineData !== undefined)?.inlineData;
        expect(
            inline !== undefined && inline.data === derivative && inline.mimeType === 'image/jpeg',
            'Gemini sibling part is the derivative'
        );
        const fallbackMedia = extractInterjectionMediaParts(siblingParts);
        expect(fallbackMedia[0]?.inlineData?.data === derivative, 'the 400 fallback (functionResponse.parts) too');

        const sdkParts = toAiSdkUserParts(drained);
        const sdkImage = sdkParts.find((part) => part.type === 'image');
        expect(sdkImage !== undefined && sdkImage.type === 'image' && sdkImage.image === derivative, 'DeepSeek/Grok trailing user parts');
        const sdkMessages = toAiSdkMessages(drained);
        const anthropicContent = sdkMessages[0]?.content;
        const anthropicImage = Array.isArray(anthropicContent)
            ? anthropicContent.find((part) => part.type === 'image')
            : undefined;
        expect(
            anthropicImage !== undefined && anthropicImage.type === 'image' && anthropicImage.image === derivative,
            'OpenAI/Anthropic interjection messages'
        );
    })
);

// ---------------------------------------------------------------------------
// GIF stills and the Gemini placeholders (audit P2-17)
// ---------------------------------------------------------------------------

const GIF = paddedGif(480, 270, 300_000);

const gifTurn = (gif: Buffer): UnifiedMessage => ({
    role: 'user',
    content: [
        { type: 'text', text: '[system] 以下是你在 #3 那条回复里发出的附件' },
        { type: 'image', imageData: gif.toString('base64'), mimeType: 'image/gif', sizeBytes: gif.length },
    ],
});

cases.push(
    await runCase('a GIF becomes its first frame only when the caller allows it and a still maker is wired', async () => {
        const resizer = createFakeResizer();
        const still = createFakeGifStill({ delayMs: 10 });
        const deriver = createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: resizer.resize, gifStill: still.make });

        const notAllowed = await deriver.derive(GIF);
        expect(notAllowed.kind === 'original' && notAllowed.reason === 'animated', 'not allowed: the GIF stays (tool results, fetch_image)');
        const unwired = await deriverWith(resizer).derive(GIF, { allowGifStill: true });
        expect(unwired.kind === 'original' && unwired.reason === 'animated', 'no still maker: the GIF stays');
        expect(still.calls.length === 0, 'neither asked for a still');

        const [first, second] = await Promise.all([
            deriver.derive(GIF, { allowGifStill: true }),
            deriver.derive(Buffer.from(GIF), { allowGifStill: true }),
        ]);
        expect(first.kind === 'derived' && first.mimeType === 'image/jpeg', 'the still is a JPEG derivative');
        if (first.kind === 'derived') {
            expect(first.originalSize?.width === 480 && first.originalSize.height === 270, 'original size from the GIF header');
            expect(
                first.outputSize?.width === FAKE_GIF_STILL_SIZE.width && first.outputSize.height === FAKE_GIF_STILL_SIZE.height,
                'output size from the still'
            );
        }
        expect(still.calls.length === 1, `concurrent requests share one still (got ${still.calls.length})`);
        expect(
            second.kind === 'derived' && first.kind === 'derived' && second.data.equals(first.data),
            'the concurrent caller gets the same still'
        );
        const third = await deriver.derive(GIF, { allowGifStill: true });
        expect(
            third.kind === 'derived' && third.cached && first.kind === 'derived' && third.data.equals(first.data),
            'a later request is the cached still, byte for byte'
        );
        expect(still.calls.length === 1 && resizer.calls.length === 0, 'no further call, and /resize-image is never asked for a GIF');

        const oversized = Buffer.concat([paddedGif(480, 270, 64), Buffer.alloc(GIF_STILL_MAX_INPUT_BYTES)]);
        const tooLarge = await deriver.derive(oversized, { allowGifStill: true });
        expect(tooLarge.kind === 'original' && tooLarge.reason === 'animated', 'a GIF over the sidecar input cap is not sent');
        expect(still.calls.length === 1, 'no call for it');
    })
);

cases.push(
    await runCase('a failed GIF still keeps the GIF and backs off for that GIF only; only a JPEG may stand in', async () => {
        let clock = 5_000_000;
        const resizer = createFakeResizer();
        const still = createFakeGifStill({
            answerWith: (call) => (call === 1 ? null : call === 2 ? paddedPng(480, 270, 4000) : undefined),
        });
        const deriver = createModelImageDeriver({
            config: MODEL_IMAGE_DEFAULTS,
            resize: resizer.resize,
            gifStill: still.make,
            now: () => clock,
        });

        const failed = await quietly(() => deriver.derive(GIF, { allowGifStill: true }));
        expect(failed.kind === 'original' && failed.reason === 'failed', 'a failed still keeps the GIF');
        const resized = await deriver.derive(BIG_PNG);
        expect(resized.kind === 'derived', 'a failed still does not cool the shared sidecar down');
        expect(resizer.calls.length === 1, 'the next picture still reaches /resize-image');

        const replayed = await deriver.derive(GIF, { allowGifStill: true });
        expect(replayed.kind === 'original' && replayed.reason === 'failed', 'the same GIF replayed soon after keeps its bytes');
        expect(still.calls.length === 1, `no retry inside the back-off (got ${still.calls.length})`);

        clock += GIF_STILL_RETRY_AFTER_MS + 1;
        const png = await quietly(() => deriver.derive(GIF, { allowGifStill: true }));
        expect(png.kind === 'original' && png.reason === 'failed', 'a PNG answer is refused: the outcome promises a JPEG');

        clock += GIF_STILL_RETRY_AFTER_MS + 1;
        const recovered = await deriver.derive(GIF, { allowGifStill: true });
        expect(recovered.kind === 'derived', 'after the back-off the next try makes the still');
        expect(still.calls.length === 3, `three attempts (got ${still.calls.length})`);

        const stopped = new AbortController();
        stopped.abort();
        const aborted = await deriver.derive(paddedGif(320, 240, 5000), { allowGifStill: true, signal: stopped.signal });
        expect(aborted.kind === 'original' && aborted.reason === 'aborted', 'a stopped reply asks for nothing');
        expect(still.calls.length === 3, 'no call after the stop');
    })
);

cases.push(
    await runCase('a GIF in the context reaches Gemini as its still; the part keeps the GIF for #N:k', async () => {
        const still = createFakeGifStill();
        const deriver = createModelImageDeriver({
            config: MODEL_IMAGE_DEFAULTS,
            resize: createFakeResizer().resize,
            gifStill: still.make,
        });
        const messages = [gifTurn(GIF)];
        const derived = await quietly(() => usingDeriver(deriver, () => deriveMessageImages(messages, { label: 'context' })));
        const part = derived[0]?.content[1];
        expect(part?.modelImageData !== undefined && part.modelMimeType === 'image/jpeg', 'the part carries the still');
        expect(part?.imageData === GIF.toString('base64') && part.mimeType === 'image/gif', 'and keeps the GIF itself');
        expect(messages[0]?.content[1]?.modelImageData === undefined, 'the input part is not mutated');
        const images = contextImagesOf(derived[0]?.content ?? [], 'attachment');
        expect(
            inlineImageBytes(images[0] ?? { origin: 'attachment', part: { type: 'text' } })?.equals(GIF) === true,
            'send_image / #N:k read the GIF'
        );

        const gemini = transformToGemini(derived);
        const inline = gemini[0]?.parts[1]?.inlineData;
        expect(
            inline?.mimeType === 'image/jpeg' && inline.data === part?.modelImageData,
            `Gemini gets the still as inline JPEG (got ${JSON.stringify(gemini[0]?.parts.map((p) => p.inlineData?.mimeType ?? p.text))})`
        );
        const sdkContent = toAiSdkMessages(derived)[0]?.content;
        const sdkImage = Array.isArray(sdkContent) ? sdkContent.find((item) => item.type === 'image') : undefined;
        expect(
            sdkImage !== undefined && sdkImage.type === 'image' && sdkImage.mediaType === 'image/jpeg',
            'the AI SDK platforms get the still too (OpenAI refuses an animated GIF)'
        );

        const toolPass = await quietly(() => deriveModelImages([GIF], { label: 'tool', deriver }));
        expect(toolPass[0]?.kind === 'original', 'a pass that does not allow stills keeps the GIF');
        expect(still.calls.length === 1, 'one still for the context pass only');
    })
);

cases.push(
    await runCase('Gemini wire: a part it cannot ingest leaves a placeholder line, never a silent gap', () => {
        const zip = Buffer.from('PK\u0003\u0004 archive');
        const messages: UnifiedMessage[] = [
            gifTurn(GIF),
            {
                role: 'user',
                content: [
                    { type: 'text', text: '这个压缩包' },
                    { type: 'media', mediaData: zip.toString('base64'), mimeType: 'application/zip' },
                    { type: 'image', imageData: SMALL_PNG.toString('base64'), mimeType: 'image/png' },
                ],
            },
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: '收到' },
                    { type: 'image', imageData: GIF.toString('base64'), mimeType: 'image/gif' },
                ],
            },
        ];
        const gemini = quietlySync(() => transformToGemini(messages));
        const [carrier, archive, reply] = gemini;
        expect(carrier?.parts.length === 2, 'the carrier keeps one part per unified part');
        expect(carrier?.parts[1]?.text === geminiDroppedPartNote('image/gif'), `the GIF without a still becomes its note (got ${JSON.stringify(carrier?.parts[1])})`);
        expect(carrier?.parts[1]?.text?.includes('animated GIF') === true, 'the note says what was there');
        expect(
            archive?.parts[1]?.text === geminiDroppedPartNote('application/zip') &&
                archive.parts[1].text.includes('application/zip'),
            'an unsupported file names its type'
        );
        expect(archive?.parts[2]?.inlineData?.mimeType === 'image/png', 'a supported picture next to it is sent');
        expect(reply?.role === 'model' && reply.parts[1]?.text === geminiDroppedPartNote('image/gif'), 'a model turn too');
        expect(
            gemini.flatMap((content) => content.parts).every((part) => part.inlineData?.mimeType !== 'image/gif'),
            'no image/gif ever reaches the wire'
        );

        // The interjection downgrade folds sibling parts into a function response: the note survives
        const split = splitInterjectionMediaParts(carrier?.parts ?? []);
        expect(split.media.length === 0, 'nothing to attach');
        expect(split.omittedNote === geminiDroppedPartNote('image/gif'), `the note rides in response.interjection (got ${split.omittedNote})`);
        const plainText = splitInterjectionMediaParts([{ text: '普通插话文本' }]);
        expect(plainText.omittedNote === '', 'ordinary interjection text is not duplicated');
    })
);

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

const toolReturning = (result: ToolResult): ToolHandler => ({
    definition: { name: 'offline_tool', description: 'offline', inputSchema: { type: 'object' } },
    execute: async () => result,
});

cases.push(
    await runCase('tool results: model images become derivatives, delivered images and flagged ones stay', async () => {
        const resizer = createFakeResizer();
        const drawing = paddedPng(2048, 2048, 700_000);
        const ready = paddedPng(3000, 2000, 650_000);
        const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
        const original: ToolResult = {
            content: '已生成 g1（PNG，684KB）',
            isError: false,
            images: [{ data: drawing, mimeType: 'image/png' }],
            modelImages: [
                { data: drawing, mimeType: 'image/png', caption: 'g1' },
                { data: ready, mimeType: 'image/png', caption: 'img1', modelReady: true },
                { data: mp4, mimeType: 'video/mp4', caption: 'gif' },
            ],
            record: null,
        };
        const result = await quietly(() =>
            usingDeriver(deriverWith(resizer), () => withModelImageDerivatives(toolReturning(original)).execute({}, signal()))
        );
        const [derived, kept, video] = result.modelImages ?? [];
        expect(derived?.mimeType === 'image/jpeg' && derived.modelReady === true, 'the drawing is shown as a JPEG derivative');
        const shown = derived === undefined ? null : readImageSizeOfBytes(derived.data);
        const side = MODEL_IMAGE_DEFAULTS.maxSide;
        expect(shown?.width === side && shown.height === side, `2048² is bounded to ${side}²`);
        expect(kept?.data === ready, 'a model-ready image is left as is');
        expect(video?.data === mp4, 'the mp4 is left as is');
        expect(result.images[0]?.data === drawing, 'the delivered image is still the original');
        expect(resizer.calls.length === 1, 'one call');
        expect(
            result.content.includes(`第 1 张原图 2048×2048，显示 ${side}×${side}`) && result.content.includes('crop_image'),
            `the text names the original size (got ${result.content})`
        );

        const nothing: ToolResult = { content: 'ok', isError: false, images: [], record: null };
        const untouched = await usingDeriver(deriverWith(resizer), () =>
            withModelImageDerivatives(toolReturning(nothing)).execute({}, signal())
        );
        expect(untouched === nothing, 'a result without pictures is returned as is');
    })
);

// ---------------------------------------------------------------------------
// fetch_image (P1-9)
// ---------------------------------------------------------------------------

const candidateOf = (id: string): SearchCandidate => ({
    id,
    searchId: 'q1',
    title: `壁纸 ${id}`,
    sourcePage: `https://example.com/${id}`,
    domain: 'example.com',
    imageUrl: `https://cdn.example.com/${id}.png`,
    thumbnailUrl: `https://cdn.example.com/thumb-${id}.png`,
    // Search metadata is often wrong; the measured size must win once scaled
    width: 640,
    height: 480,
    format: 'png',
    sendKind: 'static',
});

const fetchFrom = (originals: ReadonlyMap<string, Buffer>, thumbnail: Buffer): ImageFetch =>
    async (url) => {
        const original = originals.get(url);
        const data = original ?? thumbnail;
        return { ok: true, image: { data, mimeType: 'image/png', finalUrl: url } };
    };

cases.push(
    await runCase('fetch_image: the model sees a derivative, the text gives the original size, the state keeps the original', async () => {
        const resizer = createFakeResizer();
        const state = createReplyMediaState();
        state.candidates.set('s1', candidateOf('s1'));
        state.candidates.set('s2', candidateOf('s2'));
        const second = paddedPng(3000, 2000, 640_000);
        const tool = createFetchImageTool({
            state,
            dependencies: {
                fetchImage: fetchFrom(
                    new Map([
                        ['https://cdn.example.com/s1.png', BIG_PNG],
                        ['https://cdn.example.com/s2.png', second],
                    ]),
                    SMALL_PNG
                ),
            },
        });

        const single = await quietly(() =>
            usingDeriver(deriverWith(resizer), () => tool.execute({ search_ids: ['s1'] }, signal()))
        );
        const shown = single.modelImages?.[0];
        expect(shown?.mimeType === 'image/jpeg' && shown.modelReady === true, 'a model-ready JPEG');
        expect(
            single.content.includes('3000x2000') && single.content.includes('给你看的是缩小到 1567×1045 的版本'),
            `original and shown size are stated (got ${single.content})`
        );
        expect(single.content.includes(MODEL_VIEW_HINT), 'the px hint is added');
        const fetched = state.fetched.get('img1');
        expect(fetched?.data === BIG_PNG && fetched.still.data === BIG_PNG, 'state.fetched keeps the original');

        const batch = await quietly(() =>
            usingDeriver(deriverWith(resizer), () => tool.execute({ search_ids: ['s1', 's2'] }, signal()))
        );
        expect(batch.modelImages?.length === 2, `two pictures (got ${batch.content})`);
        expect(
            batch.modelImages?.every((image) => image.mimeType === 'image/jpeg') === true,
            'both shown as derivatives'
        );
        expect(
            batch.content.split('\n').filter((line) => line.includes('给你看的是缩小到')).length === 2 &&
                batch.content.includes(MODEL_VIEW_HINT),
            `each line says so, plus one hint (got ${batch.content})`
        );
        expect(state.fetched.get('img3')?.data === second, 'the batch registers originals too');
    })
);

cases.push(
    await runCase('fetch_image: a large original the sidecar cannot shrink falls back to the search thumbnail', async () => {
        const resizer = createFakeResizer({ failWith: () => ({ ok: false, reason: 'failed' }) });
        const state = createReplyMediaState();
        state.candidates.set('s1', candidateOf('s1'));
        const huge = paddedPng(6000, 4000, Math.round(2.5 * MB));
        const thumbnail = paddedPng(300, 200, 20_000);
        const tool = createFetchImageTool({
            state,
            dependencies: { fetchImage: fetchFrom(new Map([['https://cdn.example.com/s1.png', huge]]), thumbnail) },
        });
        const result = await quietly(() =>
            usingDeriver(deriverWith(resizer), () => tool.execute({ search_ids: ['s1'] }, signal()))
        );
        expect(result.modelImages?.[0]?.data.equals(thumbnail) === true, 'the model is shown the thumbnail');
        expect(
            result.content.includes('缩放服务暂时不可用，给你看的是缩略图 300×200') && result.content.includes('6000x4000'),
            `the text says so with the original size (got ${result.content})`
        );
        expect(state.fetched.get('img1')?.data === huge, 'send_image still gets the original');

        // A modest original is simply kept when the sidecar fails
        const modestState = createReplyMediaState();
        modestState.candidates.set('s1', candidateOf('s1'));
        const modestTool = createFetchImageTool({
            state: modestState,
            dependencies: { fetchImage: fetchFrom(new Map([['https://cdn.example.com/s1.png', BIG_PNG]]), thumbnail) },
        });
        const modest = await quietly(() =>
            usingDeriver(deriverWith(createFakeResizer({ failWith: () => ({ ok: false, reason: 'failed' }) })), () =>
                modestTool.execute({ search_ids: ['s1'] }, signal())
            )
        );
        expect(modest.modelImages?.[0]?.data === BIG_PNG, 'under 2MB the original is shown');
        expect(!modest.content.includes(MODEL_VIEW_HINT), 'and no hint is added');
    })
);

const photoItem = (size: number): HistoryImageItem => ({
    which: 'media',
    source: 'media',
    kind: 'photo',
    mime: 'image/jpeg',
    size,
    width: 4000,
    height: 3000,
    duration: null,
    fileName: null,
});

const archiveTool = (original: Buffer, thumbnail: Buffer) => {
    const state = createReplyMediaState();
    const historyState = createHistoryState();
    historyState.remember({
        channelId: 1415974153,
        messageId: 1124077,
        timestamp: 1_793_949_130,
        fromId: 603421700,
        fromName: '黑猫',
        fromIsBot: false,
        indexedHtml: '[image]',
    });
    const thumbRequests: boolean[] = [];
    const service: HistoryService = {
        search: async () => {
            throw new Error('offline: no search');
        },
        findSenders: async () => [],
        messages: async () => [],
        stats: async () => ({ groups: [] }),
        images: async () => ({ images: [photoItem(original.length)], media: null }),
        imageBytes: async (_channelId, _messageId, _which, options) => {
            thumbRequests.push(options?.thumb === true);
            return { data: options?.thumb === true ? thumbnail : original, mime: 'image/jpeg' };
        },
    };
    const tool = createFetchImageTool({
        state,
        dependencies: { fetchImage: async () => ({ ok: false, error: 'offline' }) },
        history: {
            state: historyState,
            service,
            channelId: 1415974153,
            ownerUserId: 603421700,
            requesterUserId: 603421700,
        },
    });
    return { tool, state, thumbRequests };
};

cases.push(
    await runCase('fetch_image history: archived originals are derived, or fall back to the archive thumbnail', async () => {
        const archived = paddedJpeg(4000, 3000, 900_000);
        const thumbnail = paddedJpeg(320, 240, 15_000);
        const harness = archiveTool(archived, thumbnail);
        const result = await quietly(() =>
            usingDeriver(deriverWith(createFakeResizer()), () => harness.tool.execute({ history: 'h1' }, signal()))
        );
        const shown = result.modelImages?.[0];
        const shownSize = shown === undefined ? null : readImageSizeOfBytes(shown.data);
        // The resizer rounds the short side, so allow a hair over the budget
        const withinBudget =
            shownSize !== null && shownSize.width * shownSize.height <= MODEL_IMAGE_DEFAULTS.maxSide ** 2 * 1.01;
        expect(withinBudget, 'within the pixel budget');
        expect(
            shownSize !== null &&
                result.content.includes(`给你看的是缩小到 ${shownSize.width}×${shownSize.height} 的版本`) &&
                result.content.includes('4000x3000'),
            `sizes stated (got ${result.content})`
        );
        expect(harness.state.fetched.get('img1')?.data === archived, 'the archived original is registered');
        expect(harness.thumbRequests.every((thumb) => !thumb), 'no thumbnail needed');

        const hugeArchived = paddedJpeg(4000, 3000, Math.round(2.5 * MB));
        const failing = archiveTool(hugeArchived, thumbnail);
        const fallback = await quietly(() =>
            usingDeriver(deriverWith(createFakeResizer({ failWith: () => ({ ok: false, reason: 'failed' }) })), () =>
                failing.tool.execute({ history: 'h1' }, signal())
            )
        );
        expect(fallback.modelImages?.[0]?.data.equals(thumbnail) === true, 'the archive thumbnail is shown');
        expect(fallback.content.includes('给你看的是缩略图 320×240'), `the text says so (got ${fallback.content})`);
        expect(failing.state.fetched.get('img1')?.data === hugeArchived, 'the original is registered');
        expect(failing.thumbRequests.includes(true), 'the thumbnail was asked for');
    })
);

reportResults(cases);
