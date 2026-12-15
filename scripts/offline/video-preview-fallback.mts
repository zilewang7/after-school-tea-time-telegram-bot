/**
 * Offline cases for still-frame preview fallback when a model sees images
 * (`supportsImageInput: true`) but cannot take native video (`supportsMediaInput: false`).
 *
 * Run: npx tsx scripts/offline/video-preview-fallback.mts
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
import type { ModelCapabilities, UnifiedContentPart } from '../../src/ai/types.js';

delete process.env.LUOXU_PREVIEW_URL;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { buildContext } = await import('../../src/reply/context-builder.js');
const { applyModelCapabilities } = await import('../../src/ai/message-transformer.js');
const { setVideoPreviewExtractorForTests } = await import('../../src/reply/context-video-preview.js');

const VISION_ONLY: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
};
const ALL_MODAL: ModelCapabilities = { ...VISION_ONLY, supportsMediaInput: true };

const FAKE_VIDEO_BYTES = Buffer.from('fake-mp4-bytes');
const FAKE_WEBM_BYTES = Buffer.from('fake-webm-bytes');
const FAKE_AUDIO_BYTES = Buffer.from('fake-ogg-bytes');
const FAKE_JPEG_FRAME = Buffer.from('fake-jpeg-preview-frame');
const FAKE_PNG_FRAME = Buffer.from('fake-png-preview-frame');

const seedMessage = async (options: {
    text?: string;
    replyToId?: number | null;
    fileMime?: string | null;
    fileUniqueId?: string | null;
    mediaHint?: string | null;
}) => {
    const messageId = takeMessageId();
    return Message.create({
        chatId: OFFLINE_CHAT_ID,
        messageId,
        fromBotSelf: false,
        userId: 42,
        date: new Date(messageId * 1000),
        userName: 'tester',
        text: options.text ?? '',
        quoteText: null,
        file: null,
        fileMime: options.fileMime ?? null,
        fileUniqueId: options.fileUniqueId ?? null,
        replyToId: options.replyToId ?? null,
        chatCommand: null,
        modelParts: null,
        mediaHint: options.mediaHint ?? null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
};

const allText = (parts: readonly UnifiedContentPart[]): string =>
    parts
        .filter((p): p is UnifiedContentPart & { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');

const results: CaseResult[] = [];

results.push(
    await runCase('GIF animation gets still preview frame for vision-only model and hits LRU cache', async () => {
        let extractCalls = 0;
        setVideoPreviewExtractorForTests(async (_video, mime) => {
            extractCalls += 1;
            return {
                data: mime === 'video/webm' ? FAKE_PNG_FRAME : FAKE_JPEG_FRAME,
                mimeType: mime === 'video/webm' ? 'image/png' : 'image/jpeg',
            };
        });
        try {
            const uid = `preview-gif-${takeMessageId()}`;
            await putCachedMedia({
                fileUniqueId: uid,
                data: FAKE_VIDEO_BYTES,
                sizeBytes: FAKE_VIDEO_BYTES.length,
                durationSeconds: 3,
                mime: 'video/mp4',
                kind: 'animation',
            });
            const msgId = await seedMessage({
                fileUniqueId: uid,
                fileMime: 'video/mp4',
                mediaHint: 'an animation',
                text: '看看这个动图',
            });

            const built1 = await buildContext(msgId, { capabilities: VISION_ONLY });
            const filtered = applyModelCapabilities(built1.messages, VISION_ONLY);
            const parts = filtered.flatMap((m) => m.content);
            const imagePart = parts.find((p) => p.type === 'image');
            const text = allText(parts);

            expect(extractCalls === 1, `extractor called once (got ${extractCalls})`);
            expect(imagePart !== undefined, 'preview image part is present after capability filter');
            expect(imagePart?.imageData === FAKE_JPEG_FRAME.toString('base64'), 'preview JPEG bytes match');
            expect(imagePart?.mimeType === 'image/jpeg', `mime is image/jpeg (got ${imagePart?.mimeType})`);
            expect(!text.includes('not visible'), 'header no longer says not visible');
            expect(text.includes('still preview frame') && text.includes('extract_frames'), 'preview note mentions extract_frames');

            // Second build with same GIF hits in-memory LRU cache
            await buildContext(msgId, { capabilities: VISION_ONLY });
            expect(extractCalls === 1, `second build hits cache (calls=${extractCalls})`);
        } finally {
            setVideoPreviewExtractorForTests(null);
        }
    })
);

results.push(
    await runCase('animated sticker gets PNG still preview and sticker note', async () => {
        setVideoPreviewExtractorForTests(async () => ({
            data: FAKE_PNG_FRAME,
            mimeType: 'image/png',
        }));
        try {
            const uid = `preview-sticker-${takeMessageId()}`;
            await putCachedMedia({
                fileUniqueId: uid,
                data: FAKE_WEBM_BYTES,
                sizeBytes: FAKE_WEBM_BYTES.length,
                durationSeconds: 2,
                mime: 'video/webm',
                kind: 'video_sticker',
            });
            const msgId = await seedMessage({
                fileUniqueId: uid,
                fileMime: 'video/webm',
                mediaHint: 'a video sticker (pack emoji: 🌟)',
            });

            const built = await buildContext(msgId, { capabilities: VISION_ONLY });
            const parts = applyModelCapabilities(built.messages, VISION_ONLY).flatMap((m) => m.content);
            const imagePart = parts.find((p) => p.type === 'image');
            const text = allText(parts);

            expect(imagePart?.mimeType === 'image/png', 'sticker preview is PNG');
            expect(text.includes('animated sticker'), 'sticker preview note is present');
        } finally {
            setVideoPreviewExtractorForTests(null);
        }
    })
);

results.push(
    await runCase('multimodal model, audio, GCS video and dryRun skip preview extraction', async () => {
        let extractCalls = 0;
        setVideoPreviewExtractorForTests(async () => {
            extractCalls += 1;
            return { data: FAKE_JPEG_FRAME, mimeType: 'image/jpeg' };
        });
        try {
            const gifUid = `preview-allmodal-${takeMessageId()}`;
            await putCachedMedia({
                fileUniqueId: gifUid,
                data: FAKE_VIDEO_BYTES,
                sizeBytes: FAKE_VIDEO_BYTES.length,
                mime: 'video/mp4',
                kind: 'animation',
            });
            const gifMsg = await seedMessage({ fileUniqueId: gifUid, fileMime: 'video/mp4', mediaHint: 'an animation' });

            // All-modal keeps native media
            const builtAll = await buildContext(gifMsg, { capabilities: ALL_MODAL });
            const mediaPart = builtAll.messages.flatMap((m) => m.content).find((p) => p.type === 'media');
            expect(mediaPart !== undefined, 'all-modal keeps native media part');
            expect(extractCalls === 0, 'extractor not called for all-modal');

            // dryRun skips extraction
            await buildContext(gifMsg, { capabilities: VISION_ONLY, dryRun: true });
            expect(extractCalls === 0, 'extractor not called in dryRun');

            // GCS >20MB video skips extraction
            const gcsUid = `preview-gcs-${takeMessageId()}`;
            await putCachedMedia({
                fileUniqueId: gcsUid,
                fileUri: 'gs://offline-bucket/big-video.mp4',
                sizeBytes: 50_000_000,
                mime: 'video/mp4',
                kind: 'video',
            });
            const gcsMsg = await seedMessage({ fileUniqueId: gcsUid, fileMime: 'video/mp4', mediaHint: 'a video' });
            await buildContext(gcsMsg, { capabilities: VISION_ONLY });
            expect(extractCalls === 0, 'extractor not called for GCS video');

            // Audio skips extraction
            const audioUid = `preview-audio-${takeMessageId()}`;
            await putCachedMedia({
                fileUniqueId: audioUid,
                data: FAKE_AUDIO_BYTES,
                sizeBytes: FAKE_AUDIO_BYTES.length,
                mime: 'audio/ogg',
                kind: 'voice',
            });
            const audioMsg = await seedMessage({ fileUniqueId: audioUid, fileMime: 'audio/ogg', mediaHint: 'a voice message' });
            await buildContext(audioMsg, { capabilities: VISION_ONLY });
            expect(extractCalls === 0, 'extractor not called for audio');
        } finally {
            setVideoPreviewExtractorForTests(null);
        }
    })
);

results.push(
    await runCase('extractor failure degrades gracefully to existing not-visible behavior', async () => {
        setVideoPreviewExtractorForTests(async () => null);
        try {
            const uid = `preview-fail-${takeMessageId()}`;
            await putCachedMedia({
                fileUniqueId: uid,
                data: FAKE_VIDEO_BYTES,
                sizeBytes: FAKE_VIDEO_BYTES.length,
                mime: 'video/mp4',
                kind: 'animation',
            });
            const msgId = await seedMessage({ fileUniqueId: uid, fileMime: 'video/mp4', mediaHint: 'an animation' });

            const built = await buildContext(msgId, { capabilities: VISION_ONLY });
            const parts = applyModelCapabilities(built.messages, VISION_ONLY).flatMap((m) => m.content);
            const imagePart = parts.find((p) => p.type === 'image');
            const text = allText(parts);

            expect(imagePart === undefined, 'no image part on extraction failure');
            expect(!text.includes('still preview frame'), 'no preview note on failure');
        } finally {
            setVideoPreviewExtractorForTests(null);
        }
    })
);

reportResults(results);
