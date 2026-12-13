/**
 * Offline cases for Anthropic's per-image limits on AI SDK requests (audit
 * P2-18): which 400s blame an image's size, which images a request must
 * replace (no side above 8000px, base64 at most 5MB, no side above 2000px
 * once a request carries more than 20 images), the text line for an image
 * that cannot be shrunk, replacements kept for the whole reply, and the
 * Anthropic platform end to end: the pre-flight cap and exactly one retry
 * after an image-size 400, composed with the max_tokens downgrade.
 *
 * One local stub plays both the Messages API and tgs-converter's
 * `/resize-image`. No database.
 *
 * Run: npx tsx scripts/offline/ai-sdk-image-limits.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { startStubServer } from './support/stub-server.mts';
import { paddedJpeg, paddedPng } from './support/synthetic-images.mts';
import type { ModelMessage } from 'ai';
import type { StreamChunk, UnifiedMessage } from '../../src/ai/types.js';

const stub = await startStubServer();
// Read by the platform constructor and by tgs-client at import
process.env.ANTHROPIC_API_URL = `${stub.url}/anthropic`;
process.env.ANTHROPIC_API_KEY = 'offline-stub';
process.env.TGS_CONVERTER_URL = stub.url;

const {
    IMAGE_MAX_BASE64_LENGTH,
    MANY_IMAGE_MAX_SIDE,
    OVERSIZED_IMAGE_PLACEHOLDER,
    capRequestImages,
    countRequestImages,
    createImageCapState,
    isImageSizeRejection,
    lowerImageSideAfter,
} = await import('../../src/ai/platforms/ai-sdk/index.js');
const { AnthropicPlatform } = await import('../../src/ai/platforms/anthropic-platform.js');
const { readImageSizeOfBytes } = await import('../../src/shared/image-size.js');

const json = (value: unknown): string => JSON.stringify(value);

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const base64Of = (data: Buffer): string => data.toString('base64');

const quietly = async <Result,>(body: () => Promise<Result>): Promise<{ result: Result; lines: string[] }> => {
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

// ---- a fake shrinker for the unit cases ----

interface FakeShrinker {
    readonly shrink: (data: Buffer, maxSide: number) => Promise<Buffer | null>;
    readonly sides: number[];
}

const fakeShrinker = (answer: (data: Buffer, maxSide: number) => Buffer | null = (_data, maxSide) =>
    paddedJpeg(Math.min(maxSide, 2048), 600, 4000)): FakeShrinker => {
    const sides: number[] = [];
    return {
        sides,
        shrink: async (data, maxSide) => {
            sides.push(maxSide);
            return answer(data, maxSide);
        },
    };
};

const SMALL = paddedPng(800, 600, 20_000);
const WIDE = paddedPng(9000, 3000, 40_000);
const HEAVY = paddedJpeg(3000, 2000, Math.ceil((IMAGE_MAX_BASE64_LENGTH * 3) / 4) + 4096);
const TALL_TOOL_IMAGE = paddedJpeg(1200, 8400, 30_000);

const userImages = (...images: Buffer[]): ModelMessage => ({
    role: 'user',
    content: [
        { type: 'text', text: '看图' },
        ...images.map((image) => ({ type: 'image' as const, image: base64Of(image), mediaType: 'image/png' })),
    ],
});

const toolImages = (...images: Buffer[]): ModelMessage => ({
    role: 'tool',
    content: [
        {
            type: 'tool-result',
            toolCallId: 'toolu_1',
            toolName: 'fetch_image',
            output: {
                type: 'content',
                value: [
                    { type: 'text', text: 'img1' },
                    ...images.map((image) => ({ type: 'image-data' as const, data: base64Of(image), mediaType: 'image/jpeg' })),
                ],
            },
        },
    ],
});

interface Block {
    readonly kind: 'image' | 'text';
    readonly value: string;
    readonly mediaType?: string;
}

/** Every image block's base64 (user images and tool-result image-data), and every text */
const blocksOf = (messages: readonly ModelMessage[]): Block[] =>
    messages.flatMap((message) => {
        const content = asArray(asRecord(message).content);
        return content.flatMap((rawPart): Block[] => {
            const part = asRecord(rawPart);
            if (part.type === 'image') {
                return [{ kind: 'image', value: String(part.image), mediaType: String(part.mediaType) }];
            }
            if (part.type === 'text') return [{ kind: 'text', value: String(part.text) }];
            if (part.type !== 'tool-result') return [];
            return asArray(asRecord(asRecord(part.output)).value).flatMap((rawItem): Block[] => {
                const item = asRecord(rawItem);
                if (item.type === 'image-data') {
                    return [{ kind: 'image', value: String(item.data), mediaType: String(item.mediaType) }];
                }
                return item.type === 'text' ? [{ kind: 'text', value: String(item.text) }] : [];
            });
        });
    });

const cases: CaseResult[] = [];

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

cases.push(
    await runCase('image-size 400s are recognised; other 400s and other statuses are not', () => {
        const manyImage = {
            statusCode: 400,
            message:
                'messages.24.content.0.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels',
        };
        const single = {
            statusCode: 400,
            responseBody: json({
                type: 'error',
                error: {
                    type: 'invalid_request_error',
                    message: 'messages.0.content.1.image.source.base64.data: At least one of the image dimensions exceed max allowed size: 8000 pixels',
                },
            }),
        };
        const bytes = { status: 400, error: { message: 'messages.0.content.1.image.source.base64: image exceeds 5 MB maximum: 5308416 bytes > 5242880 bytes' } };
        const coded = { statusCode: 400, message: 'image_dimensions_too_large' };
        for (const [label, error] of [['many-image', manyImage], ['8000px', single], ['5MB', bytes], ['code', coded]] as const) {
            expect(isImageSizeRejection(error), `${label} is an image-size rejection`);
        }
        const notImage = [
            { statusCode: 400, message: 'max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens' },
            { statusCode: 400, message: 'prompt is too long: 1200000 tokens > 1000000 maximum' },
            { statusCode: 400, message: 'output_config.effort: xhigh is not supported by this model' },
            { statusCode: 413, message: 'image exceeds 5 MB maximum' },
            { statusCode: 429, message: 'many-image requests are rate limited' },
            new Error('image dimensions exceed max allowed size'),
        ];
        expect(notImage.every((error) => !isImageSizeRejection(error)), 'none of the others is');

        const state = createImageCapState();
        expect(lowerImageSideAfter(state, manyImage) && state.rejectedMaxSide === 2000, 'the named 2000px limit');
        expect(!lowerImageSideAfter(state, manyImage), 'only once per reply');
        const fromSingle = createImageCapState();
        lowerImageSideAfter(fromSingle, single);
        expect(fromSingle.rejectedMaxSide === MANY_IMAGE_MAX_SIDE, `8000px named: never above ${MANY_IMAGE_MAX_SIDE}`);
        const fromBytes = createImageCapState();
        lowerImageSideAfter(fromBytes, bytes);
        expect(fromBytes.rejectedMaxSide === MANY_IMAGE_MAX_SIDE, 'no pixel limit named: the many-image side');
        const untouched = createImageCapState();
        expect(!lowerImageSideAfter(untouched, notImage[0]) && untouched.rejectedMaxSide === null, 'another 400 changes nothing');
    })
);

cases.push(
    await runCase('only images over the limits are replaced; the rest stay byte-identical', async () => {
        const shrinker = fakeShrinker();
        const state = createImageCapState();
        const messages = [userImages(SMALL, WIDE, HEAVY), toolImages(TALL_TOOL_IMAGE, SMALL)];
        const { result: capped } = await quietly(() => capRequestImages(messages, state, { shrink: shrinker.shrink, logPrefix: '[test]' }));
        expect(capped.imageCount === 5 && countRequestImages(messages) === 5, `five images counted (got ${capped.imageCount})`);
        expect(capped.replacedCount === 3, `three replaced (got ${capped.replacedCount})`);
        expect(capped.limits.maxSide === 8000, 'few images: the 8000px limit');
        const blocks = blocksOf(capped.messages).filter((block) => block.kind === 'image');
        expect(blocks[0]?.value === base64Of(SMALL) && blocks[0].mediaType === 'image/png', 'the small user image is untouched');
        for (const [index, label] of [[1, '9000px wide'], [2, 'over 5MB of base64'], [3, '8400px tall tool image']] as const) {
            const block = blocks[index];
            const size = block === undefined ? null : readImageSizeOfBytes(Buffer.from(block.value, 'base64'));
            expect(
                block?.mediaType === 'image/jpeg' && size !== null && Math.max(size.width, size.height) <= 8000,
                `the ${label} one became a JPEG within the limits`
            );
        }
        expect(blocks[4]?.value === base64Of(SMALL), 'the small tool image is untouched');
        expect(shrinker.sides.length === 3 && shrinker.sides.every((side) => side === 8000), `asked for ${json(shrinker.sides)}`);
        expect(blocksOf(messages).filter((block) => block.kind === 'image')[1]?.value === base64Of(WIDE), 'the input messages are not mutated');

        const none = await capRequestImages([{ role: 'user', content: 'plain text' }], createImageCapState(), {
            shrink: shrinker.shrink,
            logPrefix: '[test]',
        });
        expect(none.imageCount === 0 && none.replacedCount === 0 && shrinker.sides.length === 3, 'no images: nothing to do');
    })
);

cases.push(
    await runCase('an image that cannot be shrunk below the limits becomes a text line', async () => {
        const shrinker = fakeShrinker((data) => (data.equals(WIDE) ? null : paddedJpeg(9000, 100, 2000)));
        const { result: capped } = await quietly(() =>
            capRequestImages([userImages(WIDE), toolImages(TALL_TOOL_IMAGE)], createImageCapState(), {
                shrink: shrinker.shrink,
                logPrefix: '[test]',
            })
        );
        const blocks = blocksOf(capped.messages);
        expect(blocks.every((block) => block.kind === 'text'), `no oversized image is left (got ${json(blocks.map((block) => block.kind))})`);
        expect(
            blocks.filter((block) => block.value === OVERSIZED_IMAGE_PLACEHOLDER).length === 2,
            'a failed shrink and a shrink still too large both leave the placeholder'
        );
        expect(capped.replacedCount === 2, 'both count as replaced');
    })
);

cases.push(
    await runCase('replacements last for the reply: later rounds send the same bytes without asking again', async () => {
        let call = 0;
        const shrinker = fakeShrinker((_data, maxSide) => {
            call += 1;
            return paddedJpeg(Math.min(maxSide, 2048), 600, 4000, call);
        });
        const state = createImageCapState();
        const first = await quietly(() => capRequestImages([userImages(WIDE)], state, { shrink: shrinker.shrink, logPrefix: '[test]' }));
        const second = await quietly(() =>
            capRequestImages([userImages(WIDE), toolImages(SMALL)], state, { shrink: shrinker.shrink, logPrefix: '[test]' })
        );
        const firstImage = blocksOf(first.result.messages)[1]?.value;
        const secondImage = blocksOf(second.result.messages)[1]?.value;
        expect(firstImage !== undefined && firstImage === secondImage, 'round two repeats round one byte for byte');
        expect(shrinker.sides.length === 1, `one shrink for the reply (got ${shrinker.sides.length})`);
        expect(first.lines.length === 1 && second.lines.length === 0, 'logged once, when the replacement was made');
    })
);

cases.push(
    await runCase('more than 20 images hold every image to 2000px; 20 or fewer do not', async () => {
        const derivative = paddedJpeg(2048, 1365, 30_000);
        const twenty = Array.from({ length: 20 }, (_, index) => paddedJpeg(2048, 1365, 30_000 + index));
        const twentyOne = [...twenty, derivative];

        const atThreshold = await capRequestImages([userImages(...twenty)], createImageCapState(), {
            shrink: fakeShrinker().shrink,
            logPrefix: '[test]',
        });
        expect(atThreshold.replacedCount === 0 && atThreshold.limits.maxSide === 8000, '20 images of 2048px are fine');

        const shrinker = fakeShrinker();
        const { result: over } = await quietly(() =>
            capRequestImages([userImages(...twentyOne.slice(0, 15)), toolImages(...twentyOne.slice(15))], createImageCapState(), {
                shrink: shrinker.shrink,
                logPrefix: '[test]',
            })
        );
        expect(over.limits.maxSide === MANY_IMAGE_MAX_SIDE, `21 images: ${MANY_IMAGE_MAX_SIDE}px`);
        expect(over.replacedCount === 21 && shrinker.sides.every((side) => side === MANY_IMAGE_MAX_SIDE), 'all 21 shrunk to 2000px');
        const sizes = blocksOf(over.messages)
            .filter((block) => block.kind === 'image')
            .map((block) => readImageSizeOfBytes(Buffer.from(block.value, 'base64')));
        expect(sizes.every((size) => size !== null && Math.max(size.width, size.height) <= MANY_IMAGE_MAX_SIDE), 'every side within 2000px');
    })
);

// ---------------------------------------------------------------------------
// The Anthropic platform against the stub
// ---------------------------------------------------------------------------

const MESSAGES_PATH = '/anthropic/v1/messages';

interface MessagesReply {
    readonly status: number;
    readonly body: string;
}

const namedEvent = (event: Record<string, unknown>): string => `event: ${String(event.type)}\ndata: ${json(event)}\n\n`;

const messagesAnswer = (text: string): MessagesReply => ({
    status: 200,
    body: [
        {
            type: 'message_start',
            message: {
                id: 'msg_offline',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 0 },
            },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
    ]
        .map(namedEvent)
        .join(''),
});

const rejection = (message: string): MessagesReply => ({
    status: 400,
    body: json({ type: 'error', error: { type: 'invalid_request_error', message } }),
});

const MANY_IMAGE_REJECTION = rejection(
    'messages.0.content.1.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels'
);

interface StubRecord {
    readonly messageBodies: Array<Record<string, unknown>>;
    readonly resizeSides: number[];
}

/** Script the Messages answers; `/resize-image` answers a JPEG bounded by the asked side */
const scriptStub = (replies: MessagesReply[]): StubRecord => {
    const record: StubRecord = { messageBodies: [], resizeSides: [] };
    const queue = [...replies];
    stub.handle((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const url = new URL(request.url ?? '/', stub.url);
            if (url.pathname === '/resize-image') {
                const side = Number(url.searchParams.get('maxSide'));
                record.resizeSides.push(side);
                response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                response.end(paddedJpeg(side, Math.round(side / 3), 6000));
                return;
            }
            const raw = Buffer.concat(chunks).toString('utf8');
            record.messageBodies.push(asRecord(raw === '' ? {} : JSON.parse(raw)));
            const next = queue.shift();
            if (url.pathname !== MESSAGES_PATH || next === undefined) {
                response.writeHead(500, { 'Content-Type': 'application/json' });
                response.end(json({ error: { message: `unexpected request to ${url.pathname}` } }));
                return;
            }
            response.writeHead(next.status, {
                'Content-Type': next.status === 200 ? 'text/event-stream' : 'application/json',
            });
            response.end(next.body);
        });
    });
    return record;
};

/** The base64 images a recorded Messages body carries, in order */
const wireImagesOf = (body: Record<string, unknown>): Array<{ data: string; mediaType: string }> =>
    asArray(body.messages).flatMap((message) =>
        asArray(asRecord(message).content).flatMap((rawBlock) => {
            const block = asRecord(rawBlock);
            if (block.type !== 'image') return [];
            const source = asRecord(block.source);
            return [{ data: String(source.data), mediaType: String(source.media_type) }];
        })
    );

const wireTextsOf = (body: Record<string, unknown>): string[] =>
    asArray(body.messages).flatMap((message) =>
        asArray(asRecord(message).content).flatMap((rawBlock) => {
            const block = asRecord(rawBlock);
            return block.type === 'text' ? [String(block.text)] : [];
        })
    );

const unifiedImages = (...images: Buffer[]): UnifiedMessage[] => [
    {
        role: 'user',
        content: [
            { type: 'text', text: '这些图里有什么' },
            ...images.map((image) => ({ type: 'image' as const, imageData: base64Of(image), mimeType: 'image/jpeg' })),
        ],
    },
];

const drain = async (stream: AsyncIterable<StreamChunk>): Promise<string> => {
    let text = '';
    for await (const chunk of stream) {
        if (chunk.type === 'text') text += chunk.content ?? '';
    }
    return text;
};

const send = (messages: UnifiedMessage[]) =>
    quietly(async () => {
        try {
            const platform = new AnthropicPlatform();
            return { text: await drain(await platform.sendMessage(messages, { model: 'claude-sonnet-5-5', timeout: 20_000, maxRetries: 1 })), error: null };
        } catch (error) {
            return { text: '', error: error instanceof Error ? error.message : String(error) };
        }
    });

cases.push(
    await runCase('anthropic: an image over 8000px is replaced before the request is sent', async () => {
        const record = scriptStub([messagesAnswer('看到了')]);
        try {
            const huge = paddedJpeg(9000, 3000, 50_000);
            const { result } = await send(unifiedImages(SMALL, huge));
            expect(result.text === '看到了', `the reply streams (got ${json(result)})`);
            expect(record.messageBodies.length === 1, `one Messages request (got ${record.messageBodies.length})`);
            const images = wireImagesOf(record.messageBodies[0] ?? {});
            expect(images[0]?.data === base64Of(SMALL), 'the small image is sent as it is');
            const sent = images[1] === undefined ? null : readImageSizeOfBytes(Buffer.from(images[1].data, 'base64'));
            expect(
                images[1]?.mediaType === 'image/jpeg' && sent !== null && Math.max(sent.width, sent.height) <= 8000,
                `the 9000px one went out as the sidecar's JPEG (got ${json(sent)})`
            );
            expect(json(record.resizeSides) === json([2048]), `the sidecar was asked for its largest side (got ${json(record.resizeSides)})`);
        } finally {
            stub.reset();
        }
    })
);

cases.push(
    await runCase('anthropic: one retry after an image-size 400, with only the offending images shrunk', async () => {
        const record = scriptStub([MANY_IMAGE_REJECTION, messagesAnswer('重试成功')]);
        try {
            const derivative = paddedJpeg(2048, 1365, 40_000);
            const { result, lines } = await send(unifiedImages(SMALL, derivative));
            expect(result.text === '重试成功', `the retry answers (got ${json(result)})`);
            expect(record.messageBodies.length === 2, `exactly one retry (got ${record.messageBodies.length})`);
            const [firstImages, retryImages] = record.messageBodies.map(wireImagesOf);
            expect(firstImages?.[1]?.data === base64Of(derivative), 'the first attempt carried the 2048px image');
            expect(retryImages?.[0]?.data === base64Of(SMALL), 'the retry keeps the small image');
            const retried = retryImages?.[1] === undefined ? null : readImageSizeOfBytes(Buffer.from(retryImages[1].data, 'base64'));
            expect(retried !== null && Math.max(retried.width, retried.height) <= 2000, `the retry shrank the 2048px one (got ${json(retried)})`);
            expect(json(record.resizeSides) === json([2000]), `asked the sidecar for 2000px (got ${json(record.resizeSides)})`);
            expect(lines.some((line) => line.includes('rejected an image size; retrying with images capped at 2000px')), 'the retry is logged');
        } finally {
            stub.reset();
        }
    })
);

cases.push(
    await runCase('anthropic: a second image-size 400 is surfaced; a 400 nothing can fix is not retried', async () => {
        const twice = scriptStub([MANY_IMAGE_REJECTION, MANY_IMAGE_REJECTION]);
        try {
            const { result } = await send(unifiedImages(paddedJpeg(2048, 1365, 40_000)));
            expect(result.error !== null && result.error.includes('many-image'), `the error reaches the caller (got ${json(result)})`);
            expect(twice.messageBodies.length === 2, `one retry only (got ${twice.messageBodies.length})`);
        } finally {
            stub.reset();
        }

        const nothing = scriptStub([MANY_IMAGE_REJECTION]);
        try {
            const { result } = await send(unifiedImages(SMALL));
            expect(result.error !== null, 'surfaced');
            expect(nothing.messageBodies.length === 1, `no retry when every image already fits (got ${nothing.messageBodies.length})`);
            expect(nothing.resizeSides.length === 0, 'and no sidecar call');
        } finally {
            stub.reset();
        }
    })
);

cases.push(
    await runCase('anthropic: the image retry composes with the max_tokens downgrade; a failed shrink sends a text line', async () => {
        const record = scriptStub([
            rejection('max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-5-5'),
            MANY_IMAGE_REJECTION,
            messagesAnswer('两次降级后成功'),
        ]);
        try {
            const { result } = await send(unifiedImages(paddedJpeg(2048, 1365, 40_000)));
            expect(result.text === '两次降级后成功', `answered (got ${json(result)})`);
            expect(record.messageBodies.length === 3, `max_tokens retry, then the image retry (got ${record.messageBodies.length})`);
            expect(record.messageBodies[2]?.max_tokens === 16000, 'the image retry keeps the lowered max_tokens');
            const finalImage = wireImagesOf(record.messageBodies[2] ?? {})[0];
            const finalSize = finalImage === undefined ? null : readImageSizeOfBytes(Buffer.from(finalImage.data, 'base64'));
            expect(finalSize !== null && Math.max(finalSize.width, finalSize.height) <= 2000, 'and the shrunk image');
        } finally {
            stub.reset();
        }

        // The sidecar refuses: the oversized image becomes the placeholder line
        const refused: Array<Record<string, unknown>> = [];
        stub.handle((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.on('end', () => {
                const url = new URL(request.url ?? '/', stub.url);
                if (url.pathname === '/resize-image') {
                    response.writeHead(415, { 'Content-Type': 'text/plain' });
                    response.end('input is not PNG/JPEG/WebP');
                    return;
                }
                refused.push(asRecord(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
                const answer = messagesAnswer('只看到文字');
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(answer.body);
            });
        });
        try {
            const { result } = await send(unifiedImages(paddedJpeg(9000, 3000, 50_000)));
            expect(result.text === '只看到文字', `answered (got ${json(result)})`);
            const body = refused[0] ?? {};
            expect(wireImagesOf(body).length === 0, 'no image left in the request');
            expect(wireTextsOf(body).includes(OVERSIZED_IMAGE_PLACEHOLDER), `the placeholder stands in (got ${json(wireTextsOf(body))})`);
        } finally {
            stub.reset();
        }
    })
);

await stub.close();
reportResults(cases);
