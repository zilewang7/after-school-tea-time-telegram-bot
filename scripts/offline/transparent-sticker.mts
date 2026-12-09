/**
 * Offline cases for Nano Banana 3 transparent image generation, extended
 * aspect ratios (1:4, 4:1, 1:8, 8:1), static WebP sticker conversion via
 * tgs-converter, and Telegram sendSticker delivery.
 *
 * Run: npx tsx scripts/offline/transparent-sticker.mts
 */
import type { ContextIndex } from '../../src/reply/context-index.js';
import type { ImageFetch } from '../../src/reply/tools/image-source-download.js';
import { expect, OFFLINE_CHAT_ID, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { createFakeTelegram } from './fake-telegram.mts';
import { startStubServer, type StubHandler } from './support/stub-server.mts';

for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}

const converter = await startStubServer();
process.env.TGS_CONVERTER_URL = converter.url;

await setupOfflineDb();

const { parseGenerateImageArgs } = await import('../../src/reply/tools/image-tool-args.js');
const { parseSendImageArgs } = await import('../../src/reply/tools/media-tool-args.js');
const { createSendImageTool } = await import('../../src/reply/tools/send-image-tool.js');
const { createReplyMediaState } = await import('../../src/reply/tools/reply-media-state.js');
const { loadMessageImages } = await import('../../src/reply/commands/reference-images.js');
const { convertToStickerWebp } = await import('../../src/services/tgs-client.js');
const { sendReplyImageMessage } = await import('../../src/telegram/reply-image-send.js');
const { sendReplyImagesMessage } = await import('../../src/telegram/reply-images-send.js');
const { imageToolSuccess } = await import('../../src/reply/tools/image-tool-result.js');
const { resolveOpenAIImageParams } = await import('../../src/ai/platforms/openai/openai-image.js');

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=',
    'base64'
);
const GIF = Buffer.from('GIF89a offline animated bytes');
const WEBP = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from('VP8X'),
    Buffer.alloc(16),
]);

const NO_CONTEXT: ContextIndex = new Map();
const SIGNAL = new AbortController().signal;
const noNetworkFetch: ImageFetch = async () => {
    throw new Error('unexpected download in transparent-sticker case');
};
const runDirect = <T,>(operation: () => Promise<T>): Promise<T> => operation();
const EMPTY_CAPTION = { caption: undefined, caption_entities: undefined };

interface Captured {
    readonly path: string;
    readonly body: Buffer;
}

const withConverter = async (
    answer: (request: Captured, response: Parameters<StubHandler>[1]) => void,
    body: (captured: readonly Captured[]) => Promise<void>
): Promise<void> => {
    const captured: Captured[] = [];
    converter.handle((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const url = new URL(request.url ?? '/', 'http://localhost');
            const entry: Captured = { path: url.pathname, body: Buffer.concat(chunks) };
            captured.push(entry);
            response.setHeader('Connection', 'close');
            answer(entry, response);
        });
    });
    try {
        await body(captured);
    } finally {
        converter.handle((_request, response) => {
            response.statusCode = 500;
            response.end('unhandled');
        });
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('generate_image args accept transparent=true on banana and extended ratios', async () => {
        for (const ratio of ['1:4', '4:1', '1:8', '8:1']) {
            const parsed = parseGenerateImageArgs({ prompt: 'wide banner', aspect_ratio: ratio, transparent: true });
            expect(parsed.ok, `ratio ${ratio} should parse`);
            if (!parsed.ok) return;
            expect(parsed.args.aspectRatio === ratio, `expected aspectRatio=${ratio}`);
            expect(parsed.args.transparent === true, 'expected transparent=true');
            expect(parsed.args.model === 'banana', 'expected default model banana');
        }
    })
);

results.push(
    await runCase('generate_image args support gpt ratio/resolution/quality/transparent and guard extremes', async () => {
        const gptOk = parseGenerateImageArgs({
            prompt: 'sticker',
            model: 'gpt',
            aspect_ratio: '16:9',
            resolution: '2k',
            quality: 'HIGH',
            transparent: true,
        });
        expect(gptOk.ok, 'gpt should accept 16:9, 2K, high, transparent=true');
        if (gptOk.ok) {
            expect(gptOk.args.aspectRatio === '16:9', 'expected 16:9');
            expect(gptOk.args.resolution === '2K', 'expected normalized 2K');
            expect(gptOk.args.quality === 'high', 'expected normalized high');
            expect(gptOk.args.transparent === true, 'expected transparent=true');
        }

        const gptExtreme = parseGenerateImageArgs({ prompt: 'banner', model: 'gpt', aspect_ratio: '1:8' });
        expect(!gptExtreme.ok, 'gpt should reject 1:8 extreme ratio');
        if (!gptExtreme.ok) {
            expect(gptExtreme.error.includes('banana'), `error should mention banana: ${gptExtreme.error}`);
        }

        const bananaQuality = parseGenerateImageArgs({ prompt: 'cat', model: 'banana', quality: 'high' });
        expect(!bananaQuality.ok, 'banana should reject quality');

        const banana4k = parseGenerateImageArgs({ prompt: 'cat', resolution: '4K' });
        expect(banana4k.ok && banana4k.args.resolution === '4K', 'banana should accept resolution=4K');
    })
);

results.push(
    await runCase('resolveOpenAIImageParams maps aspect ratios, resolutions, quality, and transparent', async () => {
        const auto = resolveOpenAIImageParams(undefined);
        expect(auto.size === 'auto' && auto.fallbackSize === undefined, 'default stays auto');

        const wide1k = resolveOpenAIImageParams({ aspectRatio: '16:9', background: 'transparent', quality: 'high' });
        expect(wide1k.size === '1536x864', `expected 1536x864, got ${wide1k.size}`);
        expect(wide1k.fallbackSize === '1536x1024', `expected 1536x1024 fallback, got ${String(wide1k.fallbackSize)}`);
        expect(wide1k.background === 'transparent' && wide1k.outputFormat === 'png', 'transparent sets png output_format');
        expect(wide1k.quality === 'high', 'quality forwarded');

        const stdPortrait = resolveOpenAIImageParams({ aspectRatio: '2:3', imageSize: '1K' });
        expect(stdPortrait.size === '1024x1536' && stdPortrait.fallbackSize === undefined, '2:3 1K uses standard 1024x1536');

        const ultraWide4k = resolveOpenAIImageParams({ aspectRatio: '16:9', imageSize: '4K' });
        expect(ultraWide4k.size === '3840x2160' && ultraWide4k.fallbackSize === '1536x1024', '16:9 4K maps to 3840x2160');

        const square2k = resolveOpenAIImageParams({ imageSize: '2K' });
        expect(square2k.size === '2048x2048' && square2k.fallbackSize === '1024x1024', '2K without ratio maps to 2048x2048');
    })
);

results.push(
    await runCase('imageToolSuccess hints send_image(as_sticker=true) for transparent output', async () => {
        const result = imageToolSuccess(
            { id: 'g1', data: PNG, mimeType: 'image/png' },
            {
                prompt: 'cute cat sticker',
                model: 'banana',
                aspectRatio: '1:1',
                resolution: undefined,
                quality: undefined,
                transparent: true,
                references: [],
                webReferences: [],
            },
            2
        );
        expect(
            result.content.includes("send_image(image_id='g1', as_sticker=true)"),
            `expected sticker hint, got: ${result.content}`
        );
    })
);

results.push(
    await runCase('send_image args validate as_sticker incompatibilities', async () => {
        const ok = parseSendImageArgs({ image_id: 'g1', as_sticker: true });
        expect(ok.ok, 'single image_id + as_sticker=true should parse');
        if (ok.ok) expect(ok.args.asSticker === true, 'expected asSticker=true');

        const withCaption = parseSendImageArgs({ image_id: 'g1', as_sticker: true, caption: 'hi' });
        expect(!withCaption.ok, 'as_sticker + caption should be rejected');

        const withSpoiler = parseSendImageArgs({ image_id: 'g1', as_sticker: true, spoiler: true });
        expect(!withSpoiler.ok, 'as_sticker + spoiler should be rejected');

        const withBatch = parseSendImageArgs({ image_ids: ['g1', 'g2'], as_sticker: true });
        expect(!withBatch.ok, 'as_sticker + batch should be rejected');
    })
);

results.push(
    await runCase('send_image(as_sticker=true) converts PNG to WebP sticker and rejects GIF', async () => {
        const state = createReplyMediaState();
        state.generated.set('g1', { id: 'g1', data: PNG, mimeType: 'image/png' });
        state.fetched.set('img1', {
            id: 'img1',
            data: GIF,
            mimeType: 'image/gif',
            still: { data: PNG, mimeType: 'image/png' },
            sourcePage: 'https://example.invalid',
            imageUrl: 'https://example.invalid/anim.gif',
        });

        let converterCalls = 0;
        const tool = createSendImageTool({
            state,
            context: { chatId: OFFLINE_CHAT_ID, contextIndex: NO_CONTEXT, signal: SIGNAL },
            dependencies: { fetchImage: noNetworkFetch, loadMessageImages },
            convertStickerWebp: async (data) => {
                converterCalls += 1;
                expect(data.equals(PNG), 'converter should receive original PNG bytes');
                return { data: WEBP, mimeType: 'image/webp' };
            },
        });

        const sent = await tool.execute({ image_id: 'g1', as_sticker: true }, SIGNAL);
        expect(converterCalls === 1, `expected 1 converter call, got ${converterCalls}`);
        expect(!sent.isError, `expected success, got: ${sent.content}`);
        expect(sent.content.includes('贴纸'), `expected sticker label in content: ${sent.content}`);
        expect(sent.images?.length === 1, `expected 1 image, got ${sent.images?.length ?? 0}`);
        expect(sent.images?.[0]?.mimeType === 'image/webp', 'expected image/webp');
        expect(sent.images?.[0]?.asSticker === true, 'expected asSticker=true');
        expect(Boolean(sent.images?.[0]?.data.equals(WEBP)), 'expected converted WebP bytes');

        const gifRejected = await tool.execute({ image_id: 'img1', as_sticker: true }, SIGNAL);
        expect(Boolean(gifRejected.isError), 'GIF + as_sticker should fail');
        expect((gifRejected.images?.length ?? 0) === 0, 'rejected GIF must not attach images');
        expect(gifRejected.content.includes('动图'), `expected GIF error text: ${gifRejected.content}`);
    })
);

results.push(
    await runCase('send_image(as_sticker=true) surfaces converter failure cleanly', async () => {
        const state = createReplyMediaState();
        state.generated.set('g1', { id: 'g1', data: PNG, mimeType: 'image/png' });
        const tool = createSendImageTool({
            state,
            context: { chatId: OFFLINE_CHAT_ID, contextIndex: NO_CONTEXT, signal: SIGNAL },
            dependencies: { fetchImage: noNetworkFetch, loadMessageImages },
            convertStickerWebp: async () => null,
        });

        const failed = await tool.execute({ image_id: 'g1', as_sticker: true }, SIGNAL);
        expect(Boolean(failed.isError), 'converter failure should return tool error');
        expect((failed.images?.length ?? 0) === 0, 'failed conversion must not attach images');
        expect(failed.content.includes('贴纸'), `expected sticker failure message: ${failed.content}`);
    })
);

results.push(
    await runCase('convertToStickerWebp posts to /sticker-webp and validates WebP response', async () => {
        await withConverter(
            (_req, res) => {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'image/webp');
                res.setHeader('X-Sticker-Width', '512');
                res.setHeader('X-Sticker-Height', '384');
                res.end(WEBP);
            },
            async (captured) => {
                const out = await convertToStickerWebp(PNG);
                expect(captured.length === 1, 'expected 1 HTTP call');
                expect(captured[0]?.path === '/sticker-webp', `expected /sticker-webp, got ${captured[0]?.path}`);
                expect(Boolean(captured[0]?.body.equals(PNG)), 'request body should match PNG');
                expect(out !== null, 'expected converted sticker result');
                if (out) {
                    expect(out.data.equals(WEBP), 'response bytes should match WebP');
                    expect(out.mimeType === 'image/webp', 'expected image/webp mimeType');
                }
            }
        );

        await withConverter(
            (_req, res) => {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'image/png');
                res.end(PNG);
            },
            async () => {
                const out = await convertToStickerWebp(PNG);
                expect(out === null, 'non-WebP magic bytes must be rejected');
            }
        );

        await withConverter(
            (_req, res) => {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'image/webp');
                res.end(Buffer.concat([WEBP, Buffer.alloc(525_000)]));
            },
            async () => {
                const out = await convertToStickerWebp(PNG);
                expect(out === null, 'payload > 512 KiB must be rejected');
            }
        );

        await withConverter(
            (_req, res) => {
                res.statusCode = 422;
                res.end(JSON.stringify({ error: 'bad image' }));
            },
            async () => {
                const out = await convertToStickerWebp(PNG);
                expect(out === null, 'non-2xx response must return null');
            }
        );
    })
);

results.push(
    await runCase('sendReplyImageMessage uses sendSticker and falls back to sendDocument on refusal', async () => {
        const tg = createFakeTelegram();
        const [error, messageId] = await sendReplyImageMessage({
            api: tg.api,
            chatId: OFFLINE_CHAT_ID,
            image: WEBP,
            captionFields: EMPTY_CAPTION,
            target: {},
            runApiCall: runDirect,
            asSticker: true,
        });
        expect(error === null && messageId > 0, `expected sendSticker success, got error=${String(error)}`);
        expect(tg.callsOf('sendSticker').length === 1, 'expected 1 sendSticker call');
        expect(tg.callsOf('sendPhoto').length === 0, 'expected 0 sendPhoto calls');
        expect(tg.callsOf('sendDocument').length === 0, 'expected 0 sendDocument calls');

        const tgFallback = createFakeTelegram({
            refuse: (call) =>
                call.method === 'sendSticker'
                    ? { error_code: 400, description: 'Bad Request: STICKER_PNG_DIMENSIONS' }
                    : null,
        });
        const [fallbackError, fallbackId] = await sendReplyImageMessage({
            api: tgFallback.api,
            chatId: OFFLINE_CHAT_ID,
            image: WEBP,
            captionFields: EMPTY_CAPTION,
            target: {},
            runApiCall: runDirect,
            asSticker: true,
        });
        expect(fallbackError === null && fallbackId > 0, `expected fallback success, got ${String(fallbackError)}`);
        expect(tgFallback.callsOf('sendSticker').length === 1, 'expected 1 sendSticker attempt');
        expect(tgFallback.callsOf('sendDocument').length === 1, 'expected 1 sendDocument fallback');
    })
);

results.push(
    await runCase('sendReplyImagesMessage keeps stickers out of sendMediaGroup albums', async () => {
        const tg = createFakeTelegram();
        const [error, ids] = await sendReplyImagesMessage({
            api: tg.api,
            chatId: OFFLINE_CHAT_ID,
            images: [{ data: PNG }, { data: PNG }, { data: WEBP, asSticker: true }],
            target: {},
            runApiCall: runDirect,
        });
        expect(error === null && ids.length === 3, `expected 3 sent messages, got error=${String(error)}`);
        expect(tg.callsOf('sendMediaGroup').length === 1, 'expected 1 album for the 2 normal photos');
        expect(tg.callsOf('sendSticker').length === 1, 'expected 1 standalone sendSticker');
        expect(tg.callsOf('sendPhoto').length === 0, 'expected 0 standalone sendPhoto');
    })
);

await converter.close();
reportResults(results);
