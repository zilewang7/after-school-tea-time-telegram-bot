/**
 * Offline cases for model-facing image derivatives on the database-backed
 * paths (design docs/2026-1213-0215): a built context carries the derivative
 * beside the original, while `#N` references (crop_image in both units, the
 * generate_image / send_image loader) still read the original bytes; the
 * panel's dry run never asks the sidecar; a picture that arrives mid-reply is
 * drained as its derivative; a GIF the bot sent replays on Gemini as its first
 * frame while `#N:k` keeps the GIF (audit P2-17).
 *
 * A fake resizer stands in for the sidecar.
 *
 * Run: npx tsx scripts/offline/model-image-context.mts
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
import { createFakeGifStill, createFakeResizer } from './support/fake-resizer.mts';
import { paddedGif, paddedPng } from './support/synthetic-images.mts';
import type { ModelCapabilities, UnifiedMessage } from '../../src/ai/types.js';
import type { CropImageInput, CropImageOutcome } from '../../src/services/tgs-client.js';

delete process.env.LUOXU_PREVIEW_URL;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { buildContext } = await import('../../src/reply/context-builder.js');
const { MODEL_IMAGE_DEFAULTS } = await import('../../src/config/model-media.js');
const { createModelImageDeriver } = await import('../../src/services/model-image/model-image-deriver.js');
const { setModelImageDeriverForTests } = await import('../../src/services/model-image/model-image-service.js');
const { loadContextImages } = await import('../../src/reply/tools/image-references.js');
const { createCropImageTool } = await import('../../src/reply/tools/crop-image-tool.js');
const { createReplyMediaState } = await import('../../src/reply/tools/reply-media-state.js');
const { toGeminiInterjectionParts } = await import('../../src/ai/platforms/gemini/gemini-round-contents.js');
const { transformToGemini } = await import('../../src/ai/message-transformer.js');
const { replaceMessageMedia } = await import('../../src/db/queries/message-media-queries.js');
const {
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    createInterjectionHook,
    openInterjectionChannel,
} = await import('../../src/reply/interjection/index.js');

const VISION: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
    supportsClientTools: true,
};

const BIG_PNG = paddedPng(3000, 2000, 600_000);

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

const seedMessage = async (
    options: { text?: string; replyToId?: number | null; fileUniqueId?: string | null } = {}
): Promise<number> => {
    const messageId = takeMessageId();
    await Message.create({
        chatId: OFFLINE_CHAT_ID,
        messageId,
        fromBotSelf: false,
        userId: 42,
        date: new Date(messageId * 1000),
        userName: 'tester',
        text: options.text ?? `message ${messageId}`,
        quoteText: null,
        file: null,
        fileMime: options.fileUniqueId ? 'image/png' : null,
        fileUniqueId: options.fileUniqueId ?? null,
        replyToId: options.replyToId ?? null,
        chatCommand: null,
        modelParts: null,
        mediaHint: options.fileUniqueId ? 'a picture' : null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
    return messageId;
};

const seedPhoto = async (uniqueId: string, replyToId: number | null = null): Promise<number> => {
    await putCachedMedia({ fileUniqueId: uniqueId, data: BIG_PNG, sizeBytes: BIG_PNG.length, mime: 'image/png', kind: 'photo' });
    return seedMessage({ text: '一张大图', fileUniqueId: uniqueId, replyToId });
};

const rowOf = async (messageId: number) => {
    const row = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId } });
    if (!row) throw new Error(`seeded message ${messageId} not found`);
    return row;
};

const imagePartsOf = (messages: readonly UnifiedMessage[]) =>
    messages.flatMap((message) => message.content.filter((part) => part.type === 'image'));

const cases: CaseResult[] = [];

cases.push(
    await runCase('a built context carries the derivative; #N references still read the original', async () => {
        const resizer = createFakeResizer();
        setModelImageDeriverForTests(createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: resizer.resize }));
        try {
            const photo = await seedPhoto('model-image-context-1');
            const trigger = await seedMessage({ text: '这张图里写了什么', replyToId: photo });
            const built = await quietly(async () =>
                buildContext(await rowOf(trigger), {
                    capabilities: VISION,
                    model: 'gemini-3.8-flash',
                    signal: new AbortController().signal,
                })
            );

            const [image] = imagePartsOf(built.messages);
            expect(image?.imageData === BIG_PNG.toString('base64'), 'the part keeps the original');
            expect(
                image?.modelImageData !== undefined && image.modelMimeType === 'image/jpeg',
                'and carries a JPEG derivative for the model'
            );
            expect(resizer.calls.length === 1 && resizer.calls[0]?.maxSide === 1567, 'one budget-bounded call (3000×2000 in 1280²)');

            const entry = [...built.contextIndex.values()].find((candidate) => candidate.messageId === photo);
            if (entry === undefined) throw new Error('photo not in the context index');
            const indexed = entry.images[0]?.part;
            expect(indexed?.imageData === BIG_PNG.toString('base64'), 'the index keeps the original part');
            expect(indexed?.modelImageData === undefined, 'the index part was not mutated');

            const loaded = await loadContextImages(OFFLINE_CHAT_ID, entry, async () => []);
            const first = loaded[0];
            expect(first?.kind === 'bytes' && first.data.equals(BIG_PNG), 'generate_image / send_image load the original');

            const crops: CropImageInput[] = [];
            const crop = async (input: CropImageInput): Promise<CropImageOutcome> => {
                crops.push(input);
                return {
                    ok: true,
                    data: paddedPng(400, 300, 2000),
                    mimeType: 'image/png',
                    sourceWidth: 3000,
                    sourceHeight: 2000,
                    box: { x1: 0, y1: 0, x2: 400, y2: 300 },
                    outputWidth: 400,
                    outputHeight: 300,
                    flags: [],
                };
            };
            const tool = createCropImageTool({
                state: createReplyMediaState(),
                context: { chatId: OFFLINE_CHAT_ID, contextIndex: built.contextIndex, signal: new AbortController().signal },
                dependencies: { crop, loadMessageImages: async () => [] },
            });
            const normalized = await quietly(() => tool.execute({ source: `#${entry.number}`, region: 'center' }, AbortSignal.abort()));
            const pixels = await quietly(() =>
                tool.execute(
                    { source: `#${entry.number}`, bbox: { x1: 0, y1: 0, x2: 400, y2: 300 }, unit: 'px' },
                    AbortSignal.abort()
                )
            );
            expect(!normalized.isError && !pixels.isError, `both crops ran (got ${normalized.content} / ${pixels.content})`);
            expect(
                crops.length === 2 && crops.every((input) => input.data.equals(BIG_PNG)),
                'crop_image (norm1000 and px) crops the original'
            );
            expect(crops[1]?.unit === 'px', 'the px unit is passed through');

            // The next reply in the tree reuses the cached derivative byte for byte
            const rebuilt = await quietly(async () =>
                buildContext(await rowOf(trigger), { capabilities: VISION, model: 'gemini-3.8-flash' })
            );
            expect(imagePartsOf(rebuilt.messages)[0]?.modelImageData === image?.modelImageData, 'identical bytes');
            expect(resizer.calls.length === 1, 'served from the cache');
        } finally {
            setModelImageDeriverForTests(null);
        }
    })
);

cases.push(
    await runCase('the panel dry run and a text-only model never ask the sidecar', async () => {
        const resizer = createFakeResizer();
        setModelImageDeriverForTests(createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: resizer.resize }));
        try {
            const photo = await seedPhoto('model-image-context-2');
            const trigger = await seedMessage({ text: '看看', replyToId: photo });
            const dry = await buildContext(await rowOf(trigger), {
                capabilities: VISION,
                model: 'gemini-3.8-flash',
                dryRun: true,
            });
            expect(imagePartsOf(dry.messages)[0]?.modelImageData === undefined, 'dry run: no derivative');
            const textOnly = await buildContext(await rowOf(trigger), {
                capabilities: { ...VISION, supportsImageInput: false },
                model: 'gemini-3.8-flash',
            });
            expect(imagePartsOf(textOnly.messages).length === 0, 'text-only model: no images at all');
            expect(resizer.calls.length === 0, 'no sidecar call');
        } finally {
            setModelImageDeriverForTests(null);
        }
    })
);

cases.push(
    await runCase('a picture posted mid-reply is drained as its derivative', async () => {
        const resizer = createFakeResizer();
        setModelImageDeriverForTests(createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: resizer.resize }));
        clearInterjectionStoreForTests();
        const controller = new AbortController();
        const rootId = await seedMessage({ text: '先聊这个' });
        const channel = openInterjectionChannel({
            chatId: OFFLINE_CHAT_ID,
            firstMessageId: takeMessageId(),
            userMessageId: rootId,
            rootId,
            conversationRootIds: [rootId],
            capabilities: VISION,
            chatTitle: '测试群',
            signal: controller.signal,
            includedMessageIds: new Set([rootId]),
            contextNumbering: { numberOf: new Map([[rootId, 1]]), byId: new Map() },
            mutableContextIndex: new Map(),
            displayNumbering: new Map([[1, rootId]]),
        });
        try {
            const hook = createInterjectionHook(channel);
            const photo = await seedPhoto('model-image-context-3', rootId);
            const turns = await quietly(() => hook.drainForNextRound(2));
            const [image] = imagePartsOf(turns);
            expect(image !== undefined, `the passive picture was drained (got ${turns.length} turns)`);
            expect(image?.imageData === BIG_PNG.toString('base64'), 'its original stays on the part');
            expect(image?.modelImageData !== undefined, 'and it carries the derivative');
            const inline = toGeminiInterjectionParts(turns).find((part) => part.inlineData !== undefined)?.inlineData;
            expect(inline?.data === image?.modelImageData && inline?.mimeType === 'image/jpeg', 'Gemini sends the derivative');
            const indexed = [...channel.mutableContextIndex.values()].find((entry) => entry.messageId === photo);
            expect(
                indexed?.images[0]?.part.imageData === BIG_PNG.toString('base64') &&
                    indexed.images[0].part.modelImageData === undefined,
                'the appended #N keeps the original for references'
            );
        } finally {
            closeInterjectionChannel(channel);
            clearInterjectionStoreForTests();
            setModelImageDeriverForTests(null);
        }
    })
);

cases.push(
    await runCase('a GIF the bot sent replays on Gemini as its first frame; #N:k keeps the GIF', async () => {
        const still = createFakeGifStill();
        const resizer = createFakeResizer();
        setModelImageDeriverForTests(
            createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: resizer.resize, gifStill: still.make })
        );
        try {
            const gif = paddedGif(480, 270, 180_000);
            const mediaKey = 'model-image-context-bot-gif';
            await putCachedMedia({ fileUniqueId: mediaKey, data: gif, sizeBytes: gif.length, mime: 'image/gif', kind: 'photo' });
            const ask = await seedMessage({ text: '发个动图' });
            const botMessageId = takeMessageId();
            await Message.create({
                chatId: OFFLINE_CHAT_ID,
                messageId: botMessageId,
                fromBotSelf: true,
                userId: 7777,
                date: new Date(botMessageId * 1000),
                userName: 'Bot',
                text: '给你',
                quoteText: null,
                file: null,
                fileMime: 'image/gif',
                fileUniqueId: mediaKey,
                replyToId: ask,
                chatCommand: null,
                modelParts: null,
                mediaHint: 'an animation',
                forwardOrigin: null,
                forwardFromId: null,
                viaBot: null,
                ocrText: null,
            });
            await replaceMessageMedia(OFFLINE_CHAT_ID, botMessageId, [
                { ordinal: 1, mediaKey, mimeType: 'image/gif', sizeBytes: gif.length, placement: 'attachment' },
            ]);
            const trigger = await seedMessage({ text: '刚才那张动图是什么', replyToId: botMessageId });

            const built = await quietly(async () =>
                buildContext(await rowOf(trigger), { capabilities: VISION, model: 'gemini-3.8-flash' })
            );
            const [image] = imagePartsOf(built.messages);
            expect(image?.imageData === gif.toString('base64') && image.mimeType === 'image/gif', 'the part keeps the GIF');
            expect(image?.modelImageData !== undefined && image.modelMimeType === 'image/jpeg', 'and carries its first frame');
            expect(still.calls.length === 1 && resizer.calls.length === 0, 'one still, no resize');

            const entry = [...built.contextIndex.values()].find((candidate) => candidate.messageId === botMessageId);
            const indexed = entry?.images[0]?.part;
            expect(
                indexed?.imageData === gif.toString('base64') && indexed.modelImageData === undefined,
                '#N:k (send_image) reads the GIF'
            );

            const wire = transformToGemini(built.messages).flatMap((content) => content.parts);
            expect(wire.every((part) => part.inlineData?.mimeType !== 'image/gif'), 'no image/gif on the Gemini wire');
            expect(
                wire.some((part) => part.inlineData?.mimeType === 'image/jpeg' && part.inlineData.data === image?.modelImageData),
                'the carrier turn holds the still'
            );

            // Without a still (the sidecar is down) the carrier gets a line, not a gap
            setModelImageDeriverForTests(
                createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: resizer.resize })
            );
            const bare = await quietly(async () =>
                buildContext(await rowOf(trigger), { capabilities: VISION, model: 'gemini-3.8-flash' })
            );
            const bareWire = await quietly(async () => transformToGemini(bare.messages).flatMap((content) => content.parts));
            expect(
                bareWire.some((part) => part.text?.startsWith('[system] animated GIF not shown') === true),
                'no still: a placeholder line stands in'
            );
        } finally {
            setModelImageDeriverForTests(null);
        }
    })
);

reportResults(cases);
