/**
 * Offline cases for media a model cannot take (audit P2-20): for a model
 * without audio/video input, a message's non-image media are described from
 * the cache metadata instead of being read from disk and base64-encoded,
 * while their lastUsedAt is still renewed so the retention LRU keeps them.
 * Images keep their bytes (the tool index reads them before any capability
 * filter), and every entry yields a part exactly when a byte read would have,
 * so headers, nudges and the final messages stay as they were.
 *
 * Run: npx tsx scripts/offline/context-media-capability.mts
 */
import { chmodSync } from 'node:fs';
import path from 'node:path';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import type { ModelCapabilities, UnifiedContentPart, UnifiedMessage } from '../../src/ai/types.js';

delete process.env.LUOXU_PREVIEW_URL;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { MediaCache } = await import('../../src/db/mediaCacheDTO.js');
const { getMessageFileContents } = await import('../../src/services/context-media-service.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { applyModelCapabilities } = await import('../../src/ai/message-transformer.js');
const { resolveMediaBlobDir } = await import('../../src/config/media-store-config.js');

/** Sees pictures, cannot take audio or video */
const VISION: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
};
const ALL_MODAL: ModelCapabilities = { ...VISION, supportsMediaInput: true };

const VIDEO_BYTES = Buffer.from('offline-capability-video-bytes');
const AUDIO_BYTES = Buffer.from('offline-capability-audio-bytes');
const PNG_BYTES = Buffer.from('offline-capability-png-bytes');
const LONG_AGO = new Date('2026-01-01T00:00:00Z');

const seedMessage = async (
    options: {
        text?: string;
        replyToId?: number | null;
        file?: Buffer | null;
        fileMime?: string | null;
        fileUniqueId?: string | null;
        mediaHint?: string | null;
    } = {}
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
        file: options.file ?? null,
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
    return messageId;
};

const lastUsedAtOf = async (fileUniqueId: string): Promise<Date | null> =>
    (await MediaCache.findByPk(fileUniqueId, { attributes: ['lastUsedAt'] }))?.lastUsedAt ?? null;

/** lastUsedAt is renewed fire-and-forget: poll until it moved past `before` */
const waitForTouch = async (fileUniqueId: string, before: Date): Promise<boolean> => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        const lastUsedAt = await lastUsedAtOf(fileUniqueId);
        if (lastUsedAt !== null && lastUsedAt.getTime() > before.getTime()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
};

const ageEntry = async (fileUniqueId: string): Promise<void> => {
    await MediaCache.update({ lastUsedAt: LONG_AGO }, { where: { fileUniqueId } });
};

const describe = (chatMessageId: number) =>
    getMessageFileContents(OFFLINE_CHAT_ID, chatMessageId, undefined, { loadNonImageMedia: false });

const read = (chatMessageId: number) => getMessageFileContents(OFFLINE_CHAT_ID, chatMessageId);

/** The parts as the model would receive them after the capability filter */
const filteredFor = (parts: UnifiedContentPart[], capabilities: ModelCapabilities): string =>
    JSON.stringify(applyModelCapabilities([{ role: 'user', content: parts }], capabilities));

const allParts = (messages: readonly UnifiedMessage[]): UnifiedContentPart[] =>
    messages.flatMap((message) => message.content);

const results: CaseResult[] = [];

results.push(
    await runCase('a video for a model without media input is described from metadata, never read', async () => {
        const uniqueId = `capability-video-${takeMessageId()}`;
        await putCachedMedia({
            fileUniqueId: uniqueId,
            data: VIDEO_BYTES,
            sizeBytes: 4_321_000,
            durationSeconds: 12,
            mime: 'video/mp4',
            kind: 'video',
        });
        const messageId = await seedMessage({ fileUniqueId: uniqueId, fileMime: 'video/mp4', mediaHint: 'a video' });
        await ageEntry(uniqueId);

        const described = await describe(messageId);
        const part = described.parts[0];
        expect(described.parts.length === 1, `one part (got ${described.parts.length})`);
        expect(part?.type === 'media', `a media part (got ${part?.type})`);
        expect(part?.mediaData === undefined, 'no base64 bytes on the described part');
        expect(part?.fileUri === undefined, 'no gs:// reference on the described part');
        expect(part?.mimeType === 'video/mp4', `mime kept (got ${part?.mimeType})`);
        expect(part?.mediaKind === 'video', `kind kept (got ${part?.mediaKind})`);
        expect(part?.sizeBytes === 4_321_000, `size kept (got ${part?.sizeBytes})`);
        expect(part?.durationSeconds === 12, `duration kept (got ${part?.durationSeconds})`);
        expect(await waitForTouch(uniqueId, LONG_AGO), 'lastUsedAt renewed although nothing was read');

        const loaded = await read(messageId);
        expect(
            loaded.parts[0]?.mediaData === VIDEO_BYTES.toString('base64'),
            'the default call still reads and encodes the video'
        );

        // Proof that the described path does not open the blob: with the file
        // unreadable a byte read fails, the description still succeeds
        const metadata = await MediaCache.findByPk(uniqueId, { attributes: ['blobPath'] });
        const blobPath = metadata?.blobPath;
        expect(typeof blobPath === 'string' && blobPath !== '', 'the video lives in the blob store');
        if (typeof blobPath !== 'string' || blobPath === '' || process.getuid?.() === 0) return;
        const absolutePath = path.join(resolveMediaBlobDir(), blobPath);
        chmodSync(absolutePath, 0o000);
        try {
            const unreadable = await describe(messageId);
            expect(unreadable.parts[0]?.type === 'media', 'described with the blob unreadable');
            let readFailed = false;
            try {
                await read(messageId);
            } catch {
                readFailed = true;
            }
            expect(readFailed, 'a byte read of the unreadable blob fails (the check above is meaningful)');
        } finally {
            chmodSync(absolutePath, 0o644);
        }
    })
);

results.push(
    await runCase('images keep their bytes; legacy inline rows and file BLOBs are not encoded', async () => {
        const imageId = `capability-image-${takeMessageId()}`;
        await putCachedMedia({ fileUniqueId: imageId, data: PNG_BYTES, sizeBytes: PNG_BYTES.length, mime: 'image/png', kind: 'photo' });
        const imageMessage = await seedMessage({ fileUniqueId: imageId, fileMime: 'image/png', mediaHint: 'a picture' });
        const image = (await describe(imageMessage)).parts[0];
        expect(image?.type === 'image', `the picture stays an image part (got ${image?.type})`);
        expect(image?.imageData === PNG_BYTES.toString('base64'), 'the picture bytes are loaded');

        // A row from before the blob store: only a read can vouch for it
        const inlineId = `capability-inline-${takeMessageId()}`;
        const previous = process.env.MEDIA_EXTERNAL_WRITE;
        process.env.MEDIA_EXTERNAL_WRITE = 'false';
        try {
            await putCachedMedia({ fileUniqueId: inlineId, data: AUDIO_BYTES, sizeBytes: AUDIO_BYTES.length, mime: 'audio/ogg', kind: 'voice' });
        } finally {
            if (previous === undefined) delete process.env.MEDIA_EXTERNAL_WRITE;
            else process.env.MEDIA_EXTERNAL_WRITE = previous;
        }
        const inlineMessage = await seedMessage({ fileUniqueId: inlineId, fileMime: 'audio/ogg', mediaHint: 'a voice message' });
        const inline = (await describe(inlineMessage)).parts[0];
        expect(inline?.type === 'media' && inline.mediaData === undefined, 'the inline audio is described, not encoded');
        expect(inline?.mimeType === 'audio/ogg' && inline.mediaKind === 'voice', 'its facts are kept');

        // A legacy per-message BLOB without a cache entry
        const blobMessage = await seedMessage({ file: AUDIO_BYTES, fileMime: 'audio/mpeg', mediaHint: 'an audio file' });
        const legacy = (await describe(blobMessage)).parts[0];
        expect(legacy?.type === 'media' && legacy.mediaData === undefined, 'the legacy BLOB is described, not encoded');
        expect(legacy?.sizeBytes === AUDIO_BYTES.length, `its size is the BLOB length (got ${legacy?.sizeBytes})`);
        const legacyRead = (await read(blobMessage)).parts[0];
        expect(legacyRead?.mediaData === AUDIO_BYTES.toString('base64'), 'the default call encodes the BLOB');
    })
);

results.push(
    await runCase('GCS media, evicted entries and missing files resolve exactly as a byte read does', async () => {
        const gcsId = `capability-gcs-${takeMessageId()}`;
        await putCachedMedia({
            fileUniqueId: gcsId,
            fileUri: 'gs://offline-bucket/capability-video.mp4',
            sizeBytes: 90_000_000,
            durationSeconds: 300,
            mime: 'video/mp4',
            kind: 'video',
        });
        const gcsMessage = await seedMessage({ fileUniqueId: gcsId, fileMime: 'video/mp4', mediaHint: 'a video' });
        expect(
            JSON.stringify((await describe(gcsMessage)).parts) === JSON.stringify((await read(gcsMessage)).parts),
            'a gs:// medium yields the same part either way (no bytes are involved)'
        );

        // The cache entry is gone: the row's legacy BLOB is the fallback
        const evictedMessage = await seedMessage({
            fileUniqueId: `capability-evicted-${takeMessageId()}`,
            file: VIDEO_BYTES,
            fileMime: 'video/mp4',
            mediaHint: 'a video',
        });
        const evicted = (await describe(evictedMessage)).parts;
        expect(evicted.length === 1 && evicted[0]?.type === 'media', 'the legacy fallback still yields one part');
        expect(evicted[0]?.mediaData === undefined, 'and it is not encoded');

        // Neither an entry nor a BLOB: no part in either mode
        const missingMessage = await seedMessage({
            fileUniqueId: `capability-missing-${takeMessageId()}`,
            fileMime: 'video/mp4',
            mediaHint: 'a video',
        });
        expect((await describe(missingMessage)).parts.length === 0, 'no part without anything to describe');
        expect((await read(missingMessage)).parts.length === 0, 'and none from a byte read');
    })
);

results.push(
    await runCase('buildContext: unchanged messages for a vision model, video still loaded for a model that watches', async () => {
        const videoId = `capability-ctx-video-${takeMessageId()}`;
        const imageId = `capability-ctx-image-${takeMessageId()}`;
        await putCachedMedia({ fileUniqueId: videoId, data: VIDEO_BYTES, sizeBytes: VIDEO_BYTES.length, durationSeconds: 8, mime: 'video/mp4', kind: 'video' });
        await putCachedMedia({ fileUniqueId: imageId, data: PNG_BYTES, sizeBytes: PNG_BYTES.length, mime: 'image/png', kind: 'photo' });
        const videoMessage = await seedMessage({ text: '看这个视频', fileUniqueId: videoId, fileMime: 'video/mp4', mediaHint: 'a video' });
        const trigger = await seedMessage({
            text: '还有这张图',
            replyToId: videoMessage,
            fileUniqueId: imageId,
            fileMime: 'image/png',
            mediaHint: 'a picture',
        });

        // Part level: after the capability filter the described video and the
        // read one leave the same message behind
        expect(
            filteredFor((await describe(videoMessage)).parts, VISION) ===
                filteredFor((await read(videoMessage)).parts, VISION),
            'described and read parts filter to the same message for a vision model'
        );

        const row = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: trigger } });
        if (row === null) throw new Error('seeded trigger not found');
        const vision = await buildContext(row, { capabilities: VISION, model: 'gemini-3.8-flash' });
        const visionParts = allParts(vision.messages);
        const visionText = visionParts.map((part) => part.text ?? '').join('\n');
        expect(visionParts.every((part) => part.type !== 'media'), 'no media part reaches a vision model');
        expect(visionText.includes('[sent a video — not visible to you]'), 'the video header says it is not visible');
        expect(!visionText.includes('A video file is attached'), 'no watch nudge for a video it cannot see');
        expect(
            visionParts.some((part) => part.type === 'image' && part.imageData === PNG_BYTES.toString('base64')),
            'the picture reaches the model'
        );
        const triggerEntry = [...vision.contextIndex.values()].find((entry) => entry.messageId === trigger);
        expect(triggerEntry?.imageCount === 1, `the picture is indexed for tools (got ${triggerEntry?.imageCount})`);

        const allModal = await buildContext(row, { capabilities: ALL_MODAL, model: 'gemini-3.8-flash' });
        expect(
            allParts(allModal.messages).some(
                (part) => part.type === 'media' && part.mediaData === VIDEO_BYTES.toString('base64')
            ),
            'a model that watches video still gets its bytes'
        );
    })
);

reportResults(results);
