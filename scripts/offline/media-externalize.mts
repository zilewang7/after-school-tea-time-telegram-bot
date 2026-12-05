/**
 * Offline integration cases for Batch A1 media externalization:
 * - Default Batch A1 mode (`MEDIA_EXTERNAL_WRITE=false`) keeps inline SQLite writes
 * - Dual-read priority (`blobPath -> data -> fileUri`), ENOENT fallback & zero `fileUri` reuse
 * - External write mode (`MEDIA_EXTERNAL_WRITE=true`) writes blobs to disk with `data=null`
 *   and strips inline base64 / `telegram_messages.file` copies
 * - Panel streaming (`resolveVersionMedia` / `resolveMessageMedia` / `resolveCachedMediaByKey`)
 *   returns `blobPath` + `cacheKey` with `inlineData=null` and serves exact Range slices
 * - A2 -> A1 rollback safety: payloads written with `MEDIA_EXTERNAL_WRITE=true` remain 100%
 *   readable when `MEDIA_EXTERNAL_WRITE` is turned back to `false`
 * - `clearExpiredData` unlinks disk files after deleting rows, enforces byte-budget LRU
 *   eviction (protecting recent 24h & active `share_links`), and sweeps orphan blobs
 *
 * Run: pnpm test:offline media-externalize
 */
import { createHash } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buffer as readStreamToBuffer } from 'node:stream/consumers';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import {
    contextOf,
    createFakeTelegram,
    endOpenReplies,
    messageUpdate,
    trackReply,
} from './fake-telegram.mts';

const db = await setupOfflineDb();
const { Message } = db;
const { BotResponse } = await import('../../src/db/botResponseDTO.js');
const { MediaCache } = await import('../../src/db/mediaCacheDTO.js');
const { sequelize } = await import('../../src/db/config.js');
const { insertShareLinkRow } = await import('../../src/db/queries/share-links.js');
const { createChatContext } = await import('../../src/reply/delivery/chat-context.js');
const {
    clearExpiredData,
    evictMediaBlobsOverBudget,
    resetOrphanBlobSweepClockForTests,
} = await import('../../src/ingest/auto-save.js');
const {
    deleteBlob,
    readBlobBytes,
    statBlobSize,
    writeBlobBytes,
} = await import('../../src/services/media-blob-store.js');
const {
    getCachedMedia,
    openCachedMediaStream,
    putCachedMedia,
    readCachedMediaBytes,
} = await import('../../src/services/media-cache-service.js');
const { persistFinalizedVersion } = await import('../../src/services/bot-message/version-store.js');
const { versionPicturesOf } = await import('../../src/services/bot-message/version-replay-helpers.js');
const {
    resolveCachedMediaByKey,
    resolveMessageMedia,
    resolveVersionMedia,
} = await import('../../src/panel/media/media-content.js');
const {
    replyFileMediaKeyOf,
    replyMediaKeyOf,
    replyWidgetMediaKeyOf,
} = await import('../../src/shared/reply-media.js');

const PNG_HEADER = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const fakePng = (tag: string, padBytes = 64): Buffer =>
    Buffer.concat([PNG_HEADER, Buffer.from(tag, 'utf8'), Buffer.alloc(padBytes, 0x41)]);

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    body: () => Promise<void>
): Promise<void> => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await body();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('MEDIA_EXTERNAL_WRITE=false keeps inline BLOB; default/true writes disk blob with data=null and fileUri=null', async () => {
        const inlineBytes = fakePng('inline-default');
        const externalBytes = fakePng('external-on');

        await withEnv({ MEDIA_EXTERNAL_WRITE: 'false' }, async () => {
            await putCachedMedia({
                fileUniqueId: 'test-inline-default',
                mime: 'image/png',
                kind: 'photo',
                data: inlineBytes,
            });
            const row = await MediaCache.findByPk('test-inline-default');
            expect(row !== null && row.data !== null && row.data.equals(inlineBytes), 'explicit false keeps inline data BLOB');
            expect(row?.blobPath === null && row?.fileUri === null, 'explicit false leaves blobPath and fileUri null');
        });

        await withEnv({ MEDIA_EXTERNAL_WRITE: undefined }, async () => {
            await putCachedMedia({
                fileUniqueId: 'test-external-on',
                mime: 'image/png',
                kind: 'photo',
                data: externalBytes,
            });
            const row = await MediaCache.findByPk('test-external-on');
            expect(row !== null && row.data === null, 'external write keeps SQLite data column null');
            expect(typeof row?.blobPath === 'string' && row.blobPath.endsWith('.bin'), 'external write records relative blobPath');
            expect(row?.fileUri === null, 'external write NEVER reuses fileUri for local paths');

            const disk = row?.blobPath ? await readBlobBytes(row.blobPath) : null;
            expect(disk !== null && disk.equals(externalBytes), 'on-disk file matches written bytes');

            // Reading back while MEDIA_EXTERNAL_WRITE is turned OFF (A2 -> A1 rollback simulation)
            await withEnv({ MEDIA_EXTERNAL_WRITE: 'false' }, async () => {
                const cached = await getCachedMedia('test-external-on');
                expect(cached !== null && cached.data !== null && cached.data.equals(externalBytes), 'rollback dual-read loads on-disk blob');
                const streamRes = await openCachedMediaStream('test-external-on', { start: 0, end: 7 });
                expect(streamRes !== null && streamRes.source === 'blob', 'streaming prefers blob backend');
                const slice = streamRes !== null ? await readStreamToBuffer(streamRes.stream) : Buffer.alloc(0);
                expect(slice.equals(externalBytes.subarray(0, 8)), 'streaming Range slice matches first 8 bytes');
            });
        });
    })
);

results.push(
    await runCase('dual-read falls back from missing disk blob to legacy data BLOB or null without throwing', async () => {
        const diskBytes = fakePng('disk-primary');
        const legacyBytes = fakePng('legacy-fallback');

        const written = await writeBlobBytes('dual-read-priority', diskBytes);
        await MediaCache.upsert({
            fileUniqueId: 'dual-read-priority',
            mime: 'image/png',
            kind: 'photo',
            data: legacyBytes,
            blobPath: written.relPath,
            fileUri: null,
            sizeBytes: diskBytes.length,
            durationSeconds: null,
            lastUsedAt: new Date(),
        });

        // 1. Both exist -> blobPath wins
        const first = await getCachedMedia('dual-read-priority');
        expect(first?.data?.equals(diskBytes) === true, 'blobPath takes priority over legacy data BLOB');

        // 2. Disk file vanishes -> falls back to legacy data BLOB
        await deleteBlob(written.relPath);
        const second = await getCachedMedia('dual-read-priority');
        expect(second?.data?.equals(legacyBytes) === true, 'missing disk blob falls back to legacy data BLOB');

        // 3. Disk file vanishes and data is null -> returns null cleanly (no throw)
        await MediaCache.update({ data: null }, { where: { fileUniqueId: 'dual-read-priority' } });
        const third = await getCachedMedia('dual-read-priority');
        const fourth = await readCachedMediaBytes('dual-read-priority');
        expect(third === null && fourth === null, 'missing disk blob without fallback returns null cleanly');
    })
);

results.push(
    await runCase('externalized reply versions omit inline base64 and telegram_messages.file while remaining readable after rollback', async () => {
        const imageBytes = fakePng('reply-external-img', 128);
        const fileBytes = Buffer.from('hello externalized text file', 'utf8');
        const widgetPng = fakePng('widget-external-png', 96);

        const telegram = createFakeTelegram();
        const chatId = OFFLINE_CHAT_ID;
        let firstImgMsgId = 0;
        let firstFileMsgId = 0;
        let firstWidgetMsgId = 0;

        const openSession = async () => {
            const ctx = contextOf(
                messageUpdate({ chatId, messageId: takeMessageId(), userId: 77_001, text: 'hello' }),
                telegram
            );
            const chatContext = await createChatContext(ctx, {
                model: 'gemini-4-hydrogen',
            });
            if (chatContext === null) throw new Error('failed to open offline chat context');
            trackReply(chatContext);
            return chatContext.session;
        };

        await withEnv({ MEDIA_EXTERNAL_WRITE: 'true' }, async () => {
            // 1) Single-picture reply
            const imgSession = await openSession();
            firstImgMsgId = imgSession.firstMessageId;
            imgSession.textBuffer = '画好了';
            imgSession.deliveredImages = [
                {
                    placement: 'attachment',
                    messageId: firstImgMsgId,
                    mediaKey: replyMediaKeyOf(imageBytes),
                    data: imageBytes,
                    mimeType: 'image/png',
                },
            ];
            await persistFinalizedVersion(imgSession);

            // 2) File reply
            const fileSession = await openSession();
            firstFileMsgId = fileSession.firstMessageId;
            fileSession.textBuffer = '文件在此';
            fileSession.file = {
                data: fileBytes,
                name: 'notes.txt',
                mimeType: 'text/plain',
            };
            await persistFinalizedVersion(fileSession);

            // 3) Widget reply
            const widgetSession = await openSession();
            firstWidgetMsgId = widgetSession.firstMessageId;
            widgetSession.widget = {
                html: '<p>card</p>',
                htmlBytes: 11,
                zlibBytes: 11,
                mode: 'html',
            };
            widgetSession.widgetImageBase64 = widgetPng.toString('base64');
            await persistFinalizedVersion(widgetSession);
        });

        // Verify zero inline base64 and zero telegram_messages.file BLOBs
        const imgResp = await BotResponse.findOne({ where: { chatId, messageId: firstImgMsgId } });
        const imgVer = imgResp?.getVersions()[0];
        const imgRow = await Message.findOne({ where: { chatId, messageId: firstImgMsgId } });
        expect(imgVer?.imageBase64 === undefined, 'single-image version omits imageBase64');
        expect((imgVer?.media?.length ?? 0) === 1, 'single-image version stores media[] key');
        expect(imgRow?.file === null && typeof imgRow?.fileUniqueId === 'string', 'telegram_messages stores fileUniqueId with file=null');

        const fileResp = await BotResponse.findOne({ where: { chatId, messageId: firstFileMsgId } });
        const fileVer = fileResp?.getVersions()[0];
        expect(fileVer?.fileBase64 === undefined && typeof fileVer?.fileMediaKey === 'string', 'file version uses fileMediaKey without fileBase64');

        const widgetResp = await BotResponse.findOne({ where: { chatId, messageId: firstWidgetMsgId } });
        const widgetVer = widgetResp?.getVersions()[0];
        expect(
            widgetVer?.widget?.imageBase64 === undefined && typeof widgetVer?.widget?.imageMediaKey === 'string',
            'widget version uses imageMediaKey without imageBase64'
        );

        // Simulate 5s rollback to Batch A1 (MEDIA_EXTERNAL_WRITE=false): everything stays 100% readable
        await withEnv({ MEDIA_EXTERNAL_WRITE: 'false' }, async () => {
            expect(imgVer !== undefined, 'imgVer exists');
            if (imgVer !== undefined) {
                const replayed = await versionPicturesOf(imgVer);
                const firstReplayed = replayed[0];
                expect(
                    replayed.length === 1 &&
                        firstReplayed !== undefined &&
                        firstReplayed.data !== undefined &&
                        firstReplayed.data.equals(imageBytes),
                    'versionPicturesOf reads externalized image after rollback'
                );
                const panelImg = await resolveVersionMedia(chatId, firstImgMsgId, imgVer.versionId, 0);
                expect(
                    panelImg !== null &&
                        panelImg.inlineData === null &&
                        typeof panelImg.blobPath === 'string' &&
                        typeof panelImg.cacheKey === 'string',
                    'panel resolves externalized version image to on-disk blobPath'
                );
                if (panelImg?.cacheKey) {
                    const opened = await openCachedMediaStream(panelImg.cacheKey);
                    expect(opened !== null && opened.source === 'blob', 'panel stream opens from disk blob');
                    if (opened !== null) {
                        const got = await readStreamToBuffer(opened.stream);
                        expect(got.equals(imageBytes), 'panel stream bytes match original image');
                    }
                }
            }

            expect(fileVer !== undefined, 'fileVer exists');
            if (fileVer !== undefined) {
                const panelFile = await resolveVersionMedia(chatId, firstFileMsgId, fileVer.versionId, 0);
                expect(
                    panelFile !== null &&
                        panelFile.kind === 'file' &&
                        panelFile.inlineData === null &&
                        typeof panelFile.cacheKey === 'string',
                    'panel resolves externalized file to on-disk blobPath'
                );
                if (panelFile?.cacheKey) {
                    const opened = await openCachedMediaStream(panelFile.cacheKey);
                    const got = opened !== null ? await readStreamToBuffer(opened.stream) : Buffer.alloc(0);
                    expect(got.equals(fileBytes), 'panel file stream bytes match original file');
                }
            }

            const msgMedia = await resolveMessageMedia(chatId, firstImgMsgId, 0);
            expect(
                msgMedia !== null && msgMedia.inlineData === null && typeof msgMedia.blobPath === 'string',
                'resolveMessageMedia serves externalized bot message via disk blobPath'
            );

            if (widgetVer?.widget?.imageMediaKey !== undefined) {
                const resolvedWidget = await resolveCachedMediaByKey(widgetVer.widget.imageMediaKey);
                expect(
                    resolvedWidget !== null &&
                        resolvedWidget.inlineData === null &&
                        typeof resolvedWidget.blobPath === 'string',
                    'resolveCachedMediaByKey serves widget PNG via disk blobPath'
                );
            }
        });
    })
);

results.push(
    await runCase('clearExpiredData unlinks expired blobs and evictMediaBlobsOverBudget respects 24h & share_links protection', async () => {
        const now = Date.now();
        const expiredDate = new Date(now - 10 * 24 * 60 * 60 * 1000);
        const oldEvictableDate = new Date(now - 3 * 24 * 60 * 60 * 1000);
        const recentDate = new Date(now - 2 * 60 * 60 * 1000);

        const seedDiskMedia = async (key: string, size: number, timestamp: Date): Promise<string> => {
            const payload = Buffer.alloc(size, createHash('sha256').update(key).digest()[0] ?? 0x55);
            const written = await writeBlobBytes(key, payload);
            await MediaCache.upsert({
                fileUniqueId: key,
                mime: 'image/png',
                kind: 'photo',
                data: null,
                blobPath: written.relPath,
                fileUri: null,
                sizeBytes: size,
                durationSeconds: null,
                createdAt: timestamp,
                lastUsedAt: timestamp,
            });
            await sequelize.query(
                'UPDATE media_cache SET createdAt = :ts, lastUsedAt = :ts WHERE fileUniqueId = :key',
                { replacements: { ts: timestamp.toISOString(), key } }
            );
            return written.relPath;
        };

        const expiredPath = await seedDiskMedia('cleanup-expired-blob', 512, expiredDate);
        const oldestPath = await seedDiskMedia('budget-oldest-blob', 1024, oldEvictableDate);
        const sharedPath = await seedDiskMedia('budget-shared-blob', 1024, oldEvictableDate);
        const recentPath = await seedDiskMedia('budget-recent-blob', 1024, recentDate);

        // Protect `budget-shared-blob` via an active share link on a message referencing it
        const sharedMsgId = takeMessageId();
        await Message.create({
            chatId: OFFLINE_CHAT_ID,
            messageId: sharedMsgId,
            fromBotSelf: false,
            date: oldEvictableDate,
            userName: 'sharer',
            text: 'shared photo',
            quoteText: null,
            file: null,
            fileMime: 'image/png',
            fileUniqueId: 'budget-shared-blob',
            replyToId: null,
            chatCommand: null,
            modelParts: null,
            mediaHint: null,
            messageKind: null,
            messageDetail: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
        });
        await insertShareLinkRow({
            token: `tok-${sharedMsgId}`,
            kind: 'reply',
            chatId: OFFLINE_CHAT_ID,
            firstMessageId: sharedMsgId,
            rootId: null,
            versionId: 1,
            createdBy: 12345,
            source: 'user',
            createdAt: oldEvictableDate.toISOString(),
        });

        // 1) TTL cleanup deletes expired row AND unlinks its on-disk blob
        resetOrphanBlobSweepClockForTests();
        await withEnv({ MEDIA_BLOB_MAX_BYTES: String(100 * 1024 * 1024) }, async () => {
            await clearExpiredData();
        });
        expect((await MediaCache.findByPk('cleanup-expired-blob')) === null, 'expired DB row deleted');
        expect((await statBlobSize(expiredPath)) === null, 'expired disk blob unlinked after row delete');

        // 2) Byte-budget LRU eviction (budget = 2200 bytes; 3 remaining blobs = 3072 bytes)
        // Must evict `budget-oldest-blob` only; `budget-shared-blob` and `budget-recent-blob` survive
        await withEnv({ MEDIA_BLOB_MAX_BYTES: '2200' }, async () => {
            const evicted = await evictMediaBlobsOverBudget();
            expect(evicted === 1, `evicted exactly 1 unprotected old blob (got ${evicted})`);
        });
        expect((await MediaCache.findByPk('budget-oldest-blob')) === null, 'oldest unprotected blob row evicted');
        expect((await statBlobSize(oldestPath)) === null, 'oldest unprotected disk blob unlinked');
        expect((await MediaCache.findByPk('budget-shared-blob')) !== null, 'active share_links blob protected');
        expect((await statBlobSize(sharedPath)) !== null, 'active share_links disk blob retained');
        expect((await MediaCache.findByPk('budget-recent-blob')) !== null, 'recent <24h blob protected');
        expect((await statBlobSize(recentPath)) !== null, 'recent <24h disk blob retained');
    })
);

results.push(
    await runCase('cache write failure falls back to inline payloads without emitting dangling media keys', async () => {
        const dbPath = process.env.DB_PATH ?? '';
        const blockingFile = join(dirname(dbPath), 'media-blob-dir-blocked');
        writeFileSync(blockingFile, 'not-a-directory');

        const imageBytes = fakePng('cache-fail-picture', 64);
        const stickerBytes = Buffer.concat([
            Buffer.from('RIFF', 'ascii'),
            Buffer.from([0x24, 0x00, 0x00, 0x00]),
            Buffer.from('WEBP', 'ascii'),
            Buffer.from('cache-fail-sticker-payload', 'utf8'),
        ]);
        const fileBytes = Buffer.from('cache-fail-file-content', 'utf8');
        const widgetPng = fakePng('cache-fail-widget', 64);

        const telegram = createFakeTelegram();
        const chatId = OFFLINE_CHAT_ID;
        const openSession = async () => {
            const ctx = contextOf(
                messageUpdate({ chatId, messageId: takeMessageId(), userId: 77_002, text: 'fallback test' }),
                telegram
            );
            const chatContext = await createChatContext(ctx, { model: 'gemini-4-hydrogen' });
            if (chatContext === null) throw new Error('failed to open offline chat context');
            trackReply(chatContext);
            return chatContext.session;
        };

        let imgMsgId = 0;
        let stickerMsgId = 0;
        let fileMsgId = 0;
        let widgetMsgId = 0;

        try {
            await withEnv({ MEDIA_EXTERNAL_WRITE: 'true', MEDIA_BLOB_DIR: blockingFile }, async () => {
                // 1) Single picture reply when blob store write fails (ENOTDIR)
                const imgSession = await openSession();
                imgMsgId = imgSession.firstMessageId;
                imgSession.textBuffer = 'picture fallback';
                imgSession.deliveredImages = [
                    {
                        placement: 'attachment',
                        messageId: imgMsgId,
                        mediaKey: replyMediaKeyOf(imageBytes),
                        data: imageBytes,
                        mimeType: 'image/png',
                    },
                ];
                await persistFinalizedVersion(imgSession);

                // 2) Sticker reply when blob store write fails
                const stickerSession = await openSession();
                stickerMsgId = stickerSession.firstMessageId;
                stickerSession.sticker = {
                    packIndex: 1,
                    label: 'wave',
                    emoji: '👋',
                    fileId: 'fid-fail-sticker',
                    fileUniqueId: 'fuid-fail-sticker',
                };
                stickerSession.stickerBytes = stickerBytes;
                await persistFinalizedVersion(stickerSession);

                // 3) File reply when blob store write fails
                const fileSession = await openSession();
                fileMsgId = fileSession.firstMessageId;
                fileSession.file = {
                    data: fileBytes,
                    name: 'fallback.txt',
                    mimeType: 'text/plain',
                };
                await persistFinalizedVersion(fileSession);

                // 4) Widget reply when blob store write fails
                const widgetSession = await openSession();
                widgetMsgId = widgetSession.firstMessageId;
                widgetSession.widget = {
                    html: '<p>fallback widget</p>',
                    htmlBytes: 22,
                    zlibBytes: 22,
                    mode: 'html',
                };
                widgetSession.widgetImageBase64 = widgetPng.toString('base64');
                await persistFinalizedVersion(widgetSession);
            });
        } finally {
            unlinkSync(blockingFile);
        }

        // Verify none of the failed assets were written to media_cache
        expect((await MediaCache.findByPk(replyMediaKeyOf(imageBytes))) === null, 'failed picture is absent from media_cache');
        expect((await MediaCache.findByPk(replyMediaKeyOf(stickerBytes))) === null, 'failed sticker is absent from media_cache');
        expect((await MediaCache.findByPk(replyFileMediaKeyOf(fileBytes))) === null, 'failed file is absent from media_cache');
        expect((await MediaCache.findByPk(replyWidgetMediaKeyOf(widgetPng))) === null, 'failed widget PNG is absent from media_cache');

        // 1) Picture fell back to inline imageBase64 + telegram_messages.file with no dangling mediaKey
        const imgResp = await BotResponse.findOne({ where: { chatId, messageId: imgMsgId } });
        const imgVer = imgResp?.getVersions()[0];
        const imgRow = await Message.findOne({ where: { chatId, messageId: imgMsgId } });
        expect(imgVer?.imageBase64 === imageBytes.toString('base64'), 'failed picture falls back to inline imageBase64');
        expect(imgVer?.media === undefined, 'failed picture omits dangling version.media[]');
        expect(imgRow?.file?.equals(imageBytes) === true && imgRow.fileUniqueId === null, 'failed picture falls back to inline telegram_messages.file');
        if (imgVer !== undefined) {
            const replayed = await versionPicturesOf(imgVer);
            expect(replayed.length === 1 && replayed[0]?.data?.equals(imageBytes) === true, 'inline fallback picture replays losslessly');
            const resolved = await resolveVersionMedia(chatId, imgMsgId, imgVer.versionId, 0);
            expect(resolved?.inlineData?.equals(imageBytes) === true, 'panel resolves inline fallback picture');
        }

        // 2) Sticker fell back to inline imageBase64 + telegram_messages.file with no dangling stickerMediaEntry
        const stickerResp = await BotResponse.findOne({ where: { chatId, messageId: stickerMsgId } });
        const stickerVer = stickerResp?.getVersions()[0];
        const stickerRow = await Message.findOne({ where: { chatId, messageId: stickerMsgId } });
        expect(stickerVer?.imageBase64 === stickerBytes.toString('base64'), 'failed sticker falls back to inline imageBase64');
        expect(stickerVer?.media === undefined, 'failed sticker omits dangling version.media[]');
        expect(stickerRow?.file?.equals(stickerBytes) === true && stickerRow.fileUniqueId === null, 'failed sticker falls back to inline telegram_messages.file');

        // 3) File fell back to inline fileBase64 with no dangling fileMediaKey
        const fileResp = await BotResponse.findOne({ where: { chatId, messageId: fileMsgId } });
        const fileVer = fileResp?.getVersions()[0];
        expect(fileVer?.fileMediaKey === undefined, 'failed file omits dangling fileMediaKey');
        expect(fileVer?.fileBase64 === fileBytes.toString('base64'), 'failed file falls back to inline fileBase64');

        // 4) Widget fell back to inline widget.imageBase64 + telegram_messages.file with no dangling imageMediaKey
        const widgetResp = await BotResponse.findOne({ where: { chatId, messageId: widgetMsgId } });
        const widgetVer = widgetResp?.getVersions()[0];
        const widgetRow = await Message.findOne({ where: { chatId, messageId: widgetMsgId } });
        expect(widgetVer?.widget?.imageMediaKey === undefined, 'failed widget omits dangling imageMediaKey');
        expect(widgetVer?.widget?.imageBase64 === widgetPng.toString('base64'), 'failed widget falls back to inline imageBase64');
        expect(widgetRow?.file?.equals(widgetPng) === true && widgetRow.fileUniqueId === null, 'failed widget falls back to inline telegram_messages.file');
    })
);

results.push(
    await runCase('errored reply skips cache writes without leaving dangling external media keys', async () => {
        const fileBytes = Buffer.from('errored-reply-file-bytes', 'utf8');
        const widgetPng = fakePng('errored-reply-widget', 64);
        const stickerBytes = Buffer.concat([
            Buffer.from('RIFF', 'ascii'),
            Buffer.from([0x24, 0x00, 0x00, 0x00]),
            Buffer.from('WEBP', 'ascii'),
            Buffer.from('errored-reply-sticker-bytes', 'utf8'),
        ]);

        const telegram = createFakeTelegram();
        const chatId = OFFLINE_CHAT_ID;
        const openSession = async () => {
            const ctx = contextOf(
                messageUpdate({ chatId, messageId: takeMessageId(), userId: 77_003, text: 'error path' }),
                telegram
            );
            const chatContext = await createChatContext(ctx, { model: 'gemini-4-hydrogen' });
            if (chatContext === null) throw new Error('failed to open offline chat context');
            trackReply(chatContext);
            return chatContext.session;
        };

        let fileErrMsgId = 0;
        let widgetErrMsgId = 0;
        let stickerErrMsgId = 0;

        await withEnv({ MEDIA_EXTERNAL_WRITE: 'true' }, async () => {
            const fileSession = await openSession();
            fileErrMsgId = fileSession.firstMessageId;
            fileSession.file = { data: fileBytes, name: 'err.txt', mimeType: 'text/plain' };
            await persistFinalizedVersion(fileSession, { errorMessage: 'stream interrupted' });

            const widgetSession = await openSession();
            widgetErrMsgId = widgetSession.firstMessageId;
            widgetSession.widget = { html: '<p>err</p>', htmlBytes: 10, zlibBytes: 10, mode: 'html' };
            widgetSession.widgetImageBase64 = widgetPng.toString('base64');
            await persistFinalizedVersion(widgetSession, { errorMessage: 'delivery failed' });

            const stickerSession = await openSession();
            stickerErrMsgId = stickerSession.firstMessageId;
            stickerSession.sticker = {
                packIndex: 0,
                label: 'oops',
                emoji: '😅',
                fileId: 'fid-err-sticker',
                fileUniqueId: 'fuid-err-sticker',
            };
            stickerSession.stickerBytes = stickerBytes;
            await persistFinalizedVersion(stickerSession, { errorMessage: 'edit failed' });
        });

        expect((await MediaCache.findByPk(replyFileMediaKeyOf(fileBytes))) === null, 'errored file skips media_cache write');
        expect((await MediaCache.findByPk(replyWidgetMediaKeyOf(widgetPng))) === null, 'errored widget skips media_cache write');
        expect((await MediaCache.findByPk(replyMediaKeyOf(stickerBytes))) === null, 'errored sticker skips media_cache write');

        const fileVer = (await BotResponse.findOne({ where: { chatId, messageId: fileErrMsgId } }))?.getVersions()[0];
        expect(fileVer?.fileMediaKey === undefined, 'errored file has no dangling fileMediaKey');
        expect(fileVer?.fileBase64 === fileBytes.toString('base64'), 'errored file preserves inline fileBase64');

        const widgetVer = (await BotResponse.findOne({ where: { chatId, messageId: widgetErrMsgId } }))?.getVersions()[0];
        const widgetRow = await Message.findOne({ where: { chatId, messageId: widgetErrMsgId } });
        expect(widgetVer?.widget?.imageMediaKey === undefined, 'errored widget has no dangling imageMediaKey');
        expect(widgetVer?.widget?.imageBase64 === widgetPng.toString('base64'), 'errored widget preserves inline imageBase64');
        expect(widgetRow?.fileUniqueId === null, 'errored widget message row has no dangling fileUniqueId');

        const stickerVer = (await BotResponse.findOne({ where: { chatId, messageId: stickerErrMsgId } }))?.getVersions()[0];
        const stickerRow = await Message.findOne({ where: { chatId, messageId: stickerErrMsgId } });
        expect(stickerVer?.media === undefined, 'errored sticker has no dangling version.media[]');
        expect(stickerVer?.imageBase64 === stickerBytes.toString('base64'), 'errored sticker preserves inline imageBase64');
        expect(stickerRow?.fileUniqueId === null, 'errored sticker message row has no dangling fileUniqueId');
    })
);

endOpenReplies();
reportResults(results);
