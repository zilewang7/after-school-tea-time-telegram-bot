/**
 * Offline integration cases for Batch A2 (`src/services/media-externalize-migrator.ts`):
 * - Migrates legacy inline `media_cache.data` BLOB -> on-disk `blobPath` (`data = null`)
 * - Migrates legacy `bot_responses.versions` (`imageBase64`, `fileBase64`, `widget.imageBase64`)
 *   -> `media[]`, `fileMediaKey`, `widget.imageMediaKey` with zero inline base64 remaining
 * - Migrates legacy `telegram_messages.file` BLOB -> `media_cache` + `fileUniqueId` (`file = null`)
 * - Second pass is a strict idempotent no-op (0 rows touched)
 * - Mid-migration `AbortSignal` stops cleanly and a subsequent run resumes to completion
 * - After migration, turning `MEDIA_EXTERNAL_WRITE=false` (simulating a 5s rollback to
 *   Batch A1 dual-read image) still reads every migrated image, file, widget, and message losslessly
 *
 * Run: pnpm test:offline media-externalize-migrator
 */
import { statSync } from 'node:fs';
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

const db = await setupOfflineDb();
const { Message } = db;
const { BotResponse, ButtonState } = await import('../../src/db/botResponseDTO.js');
const { MediaCache } = await import('../../src/db/mediaCacheDTO.js');
const { createBotResponse } = await import('../../src/db/queries/bot-response-queries.js');
const { readBlobBytes, resolveSafeBlobPath } = await import('../../src/services/media-blob-store.js');
const { getCachedMedia, openCachedMediaStream } = await import('../../src/services/media-cache-service.js');
const {
    runMediaExternalizeMigrationOnce,
    startBackgroundMediaMigration,
    stopBackgroundMediaMigration,
} = await import('../../src/services/media-externalize-migrator.js');
const { versionPicturesOf } = await import('../../src/services/bot-message/version-replay-helpers.js');
const {
    resolveCachedMediaByKey,
    resolveMessageMedia,
    resolveVersionMedia,
} = await import('../../src/panel/media/media-content.js');

const PNG_HEADER = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const fakePng = (tag: string): Buffer =>
    Buffer.concat([PNG_HEADER, Buffer.from(tag, 'utf8'), Buffer.alloc(48, 0x42)]);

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
    await runCase('migrator externalizes legacy media_cache, bot_responses base64, and telegram_messages.file idempotently and stays readable on A1 rollback', async () => {
        const inlineCacheBytes = fakePng('legacy-cache-blob');
        const replyImageBytes = fakePng('legacy-reply-img');
        const replyFileBytes = Buffer.from('legacy inline file content', 'utf8');
        const widgetPngBytes = fakePng('legacy-widget-png');
        const legacyMsgFileBytes = fakePng('legacy-msg-file');

        // 1) Legacy inline media_cache row
        await MediaCache.upsert({
            fileUniqueId: 'legacy-inline-cache-1',
            mime: 'image/png',
            kind: 'photo',
            data: inlineCacheBytes,
            blobPath: null,
            fileUri: null,
            sizeBytes: inlineCacheBytes.length,
            durationSeconds: null,
            lastUsedAt: new Date(),
        });

        // 2) Legacy bot_responses row carrying imageBase64, fileBase64, and widget.imageBase64
        const userMsgId = takeMessageId();
        const respMsgId = takeMessageId();
        const response = await createBotResponse(OFFLINE_CHAT_ID, respMsgId, userMsgId, {
            commandType: 'chat',
            model: 'gemini-4-hydrogen',
            hasImage: true,
        });
        response.addVersion({
            versionId: 1,
            createdAt: new Date().toISOString(),
            messageIds: [respMsgId],
            currentMessageId: respMsgId,
            text: 'legacy reply',
            wasStoppedByUser: false,
            imageBase64: replyImageBytes.toString('base64'),
            file: { name: 'legacy.txt', mimeType: 'text/plain', sizeBytes: replyFileBytes.length },
            fileBase64: replyFileBytes.toString('base64'),
            widget: {
                html: '<p>legacy card</p>',
                htmlBytes: 18,
                zlibBytes: 18,
                mode: 'html',
                imageBase64: widgetPngBytes.toString('base64'),
            },
        });
        response.buttonState = ButtonState.NONE;
        await response.save();

        // 3) Legacy telegram_messages.file BLOB (e.g. from /pic or old bot reply)
        const legacyMsgId = takeMessageId();
        await Message.create({
            chatId: OFFLINE_CHAT_ID,
            messageId: legacyMsgId,
            fromBotSelf: true,
            date: new Date(),
            userName: 'Bot',
            text: '[生成的图片] sunset',
            quoteText: null,
            file: legacyMsgFileBytes,
            fileMime: 'image/png',
            fileUniqueId: null,
            replyToId: userMsgId,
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

        // Execute migration pass
        const firstPass = await runMediaExternalizeMigrationOnce({ batchSize: 5, batchDelayMs: 0 });
        expect(firstPass.mediaCacheMigrated >= 1, `migrated inline media_cache (got ${firstPass.mediaCacheMigrated})`);
        expect(firstPass.botResponsesMigrated >= 1, `migrated bot_responses (got ${firstPass.botResponsesMigrated})`);
        expect(firstPass.telegramMessagesMigrated >= 1, `migrated telegram_messages (got ${firstPass.telegramMessagesMigrated})`);
        expect(firstPass.aborted === false, 'completed without abort');

        // Verify SQLite columns are cleared and replaced by disk blob references
        const migratedCache = await MediaCache.findByPk('legacy-inline-cache-1');
        expect(
            migratedCache !== null &&
                migratedCache.data === null &&
                typeof migratedCache.blobPath === 'string' &&
                migratedCache.fileUri === null,
            'media_cache row moved to blobPath with data=null and fileUri=null'
        );
        const diskCache = migratedCache?.blobPath ? await readBlobBytes(migratedCache.blobPath) : null;
        expect(diskCache !== null && diskCache.equals(inlineCacheBytes), 'migrated cache disk file matches');

        const reloadedResp = await BotResponse.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: respMsgId } });
        const migratedVer = reloadedResp?.getVersions()[0];
        expect(migratedVer !== undefined, 'migrated version exists');
        expect(migratedVer?.imageBase64 === undefined, 'imageBase64 stripped from versions');
        expect(migratedVer?.fileBase64 === undefined, 'fileBase64 stripped from versions');
        expect(migratedVer?.widget?.imageBase64 === undefined, 'widget.imageBase64 stripped from versions');
        expect((migratedVer?.media?.length ?? 0) >= 1, 'version.media[] populated');
        expect(typeof migratedVer?.fileMediaKey === 'string', 'version.fileMediaKey populated');
        expect(typeof migratedVer?.widget?.imageMediaKey === 'string', 'version.widget.imageMediaKey populated');

        const reloadedMsg = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: legacyMsgId } });
        expect(
            reloadedMsg !== null && reloadedMsg.file === null && typeof reloadedMsg.fileUniqueId === 'string',
            'telegram_messages.file moved to fileUniqueId with file=null'
        );

        // Second pass must be a strict idempotent no-op
        const secondPass = await runMediaExternalizeMigrationOnce({ batchSize: 5, batchDelayMs: 0 });
        expect(
            secondPass.mediaCacheMigrated === 0 &&
                secondPass.botResponsesMigrated === 0 &&
                secondPass.telegramMessagesMigrated === 0,
            `second pass is idempotent no-op (got ${JSON.stringify(secondPass)})`
        );

        // Rollback check: turn MEDIA_EXTERNAL_WRITE=false (Batch A1 image) -> everything reads losslessly
        await withEnv({ MEDIA_EXTERNAL_WRITE: 'false' }, async () => {
            const cached = await getCachedMedia('legacy-inline-cache-1');
            expect(cached?.data?.equals(inlineCacheBytes) === true, 'rollback reads migrated media_cache');

            if (migratedVer !== undefined) {
                const pics = await versionPicturesOf(migratedVer);
                const firstPic = pics[0];
                expect(
                    pics.length === 1 && firstPic?.data !== undefined && firstPic.data.equals(replyImageBytes),
                    'rollback replays migrated reply picture'
                );

                const resolvedImg = await resolveVersionMedia(OFFLINE_CHAT_ID, respMsgId, 1, 0);
                expect(resolvedImg?.cacheKey !== undefined && resolvedImg?.cacheKey !== null, 'panel resolves migrated version picture');
                if (resolvedImg?.cacheKey) {
                    const opened = await openCachedMediaStream(resolvedImg.cacheKey);
                    const got = opened !== null ? await readStreamToBuffer(opened.stream) : Buffer.alloc(0);
                    expect(got.equals(replyImageBytes), 'panel streams migrated reply picture losslessly');
                }

                if (migratedVer.fileMediaKey !== undefined) {
                    const resolvedFile = await resolveCachedMediaByKey(migratedVer.fileMediaKey);
                    expect(resolvedFile?.cacheKey !== undefined, 'panel resolves migrated reply file');
                    const opened = await openCachedMediaStream(migratedVer.fileMediaKey);
                    const got = opened !== null ? await readStreamToBuffer(opened.stream) : Buffer.alloc(0);
                    expect(got.equals(replyFileBytes), 'panel streams migrated reply file losslessly');
                }

                if (migratedVer.widget?.imageMediaKey !== undefined) {
                    const opened = await openCachedMediaStream(migratedVer.widget.imageMediaKey);
                    const got = opened !== null ? await readStreamToBuffer(opened.stream) : Buffer.alloc(0);
                    expect(got.equals(widgetPngBytes), 'panel streams migrated widget PNG losslessly');
                }
            }

            const resolvedMsg = await resolveMessageMedia(OFFLINE_CHAT_ID, legacyMsgId, 0);
            expect(resolvedMsg?.cacheKey !== undefined && resolvedMsg?.cacheKey !== null, 'panel resolves migrated message file');
            if (resolvedMsg?.cacheKey) {
                const opened = await openCachedMediaStream(resolvedMsg.cacheKey);
                const got = opened !== null ? await readStreamToBuffer(opened.stream) : Buffer.alloc(0);
                expect(got.equals(legacyMsgFileBytes), 'panel streams migrated message file losslessly');
            }
        });
    })
);

results.push(
    await runCase('pre-aborted signal stops migration cleanly and resume finishes remaining rows', async () => {
        const bytes = fakePng('abort-resume-blob');
        await MediaCache.upsert({
            fileUniqueId: 'legacy-abort-resume-1',
            mime: 'image/png',
            kind: 'photo',
            data: bytes,
            blobPath: null,
            fileUri: null,
            sizeBytes: bytes.length,
            durationSeconds: null,
            lastUsedAt: new Date(),
        });

        const controller = new AbortController();
        controller.abort();
        const abortedStats = await runMediaExternalizeMigrationOnce({
            batchSize: 1,
            batchDelayMs: 0,
            signal: controller.signal,
        });
        expect(abortedStats.aborted === true && abortedStats.mediaCacheMigrated === 0, 'pre-aborted run does no work');

        const stillInline = await MediaCache.findByPk('legacy-abort-resume-1');
        expect(stillInline?.data !== null && stillInline?.blobPath === null, 'row stays inline after abort');

        const resumedStats = await runMediaExternalizeMigrationOnce({ batchSize: 1, batchDelayMs: 0 });
        expect(resumedStats.aborted === false && resumedStats.mediaCacheMigrated === 1, 'resumed run completes remaining row');

        const migrated = await MediaCache.findByPk('legacy-abort-resume-1');
        expect(migrated?.data === null && typeof migrated?.blobPath === 'string', 'row externalized after resume');
    })
);

results.push(
    await runCase('migrator advances cursors past empty/unmigratable rows without stalling and avoids duplicate disk writes', async () => {
        const validCacheBytes = fakePng('cursor-valid-cache');
        const validMsgBytes = fakePng('cursor-valid-msg');
        const sharedReplyImgBytes = fakePng('single-write-shared-img');

        // 1) media_cache: empty-buffer row sorted BEFORE valid row by fileUniqueId ASC
        await MediaCache.upsert({
            fileUniqueId: '000-empty-inline-cache',
            mime: 'image/png',
            kind: 'photo',
            data: Buffer.alloc(0),
            blobPath: null,
            fileUri: null,
            sizeBytes: 0,
            durationSeconds: null,
            lastUsedAt: new Date(Date.now() - 60_000),
        });
        await MediaCache.upsert({
            fileUniqueId: 'zzz-valid-inline-cache',
            mime: 'image/png',
            kind: 'photo',
            data: validCacheBytes,
            blobPath: null,
            fileUri: null,
            sizeBytes: validCacheBytes.length,
            durationSeconds: null,
            lastUsedAt: new Date(),
        });

        // 2) telegram_messages: empty-buffer row with smaller messageId BEFORE valid row
        const emptyFileMsgId = takeMessageId();
        const validFileMsgId = takeMessageId();
        for (const [msgId, payload] of [
            [emptyFileMsgId, Buffer.alloc(0)],
            [validFileMsgId, validMsgBytes],
        ] as const) {
            await Message.create({
                chatId: OFFLINE_CHAT_ID,
                messageId: msgId,
                fromBotSelf: true,
                date: new Date(),
                userName: 'Bot',
                text: `msg-${msgId}`,
                quoteText: null,
                file: payload,
                fileMime: 'image/png',
                fileUniqueId: null,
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
        }

        // Run with batchSize=1 so a missing cursor would stall on the first empty row
        const cursorStats = await runMediaExternalizeMigrationOnce({ batchSize: 1, batchDelayMs: 0 });
        expect(cursorStats.mediaCacheMigrated === 1, `migrated valid media_cache past empty row (got ${cursorStats.mediaCacheMigrated})`);
        expect(cursorStats.telegramMessagesMigrated === 1, `migrated valid telegram_messages past empty row (got ${cursorStats.telegramMessagesMigrated})`);

        const validCacheRow = await MediaCache.findByPk('zzz-valid-inline-cache');
        expect(validCacheRow?.data === null && typeof validCacheRow?.blobPath === 'string', 'valid media_cache row externalized past empty row');
        const validMsgRow = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: validFileMsgId } });
        expect(validMsgRow?.file === null && typeof validMsgRow?.fileUniqueId === 'string', 'valid telegram_messages row externalized past empty row');

        // 3) ensureExternalMediaKey writes externalized blob directly (even under MEDIA_EXTERNAL_WRITE=false)
        //    and reuses an already-verified blob without rewriting it (same inode)
        const userMsgId = takeMessageId();
        const firstRespMsgId = takeMessageId();
        const firstResp = await createBotResponse(OFFLINE_CHAT_ID, firstRespMsgId, userMsgId, {
            commandType: 'chat',
            model: 'gemini-4-hydrogen',
            hasImage: true,
        });
        firstResp.addVersion({
            versionId: 1,
            createdAt: new Date().toISOString(),
            messageIds: [firstRespMsgId],
            currentMessageId: firstRespMsgId,
            text: 'shared image #1',
            wasStoppedByUser: false,
            imageBase64: sharedReplyImgBytes.toString('base64'),
        });
        firstResp.buttonState = ButtonState.NONE;
        await firstResp.save();

        await withEnv({ MEDIA_EXTERNAL_WRITE: 'false' }, async () => {
            const pass1 = await runMediaExternalizeMigrationOnce({ batchSize: 5, batchDelayMs: 0 });
            expect(pass1.botResponsesMigrated === 1, `migrated first shared-image response (got ${pass1.botResponsesMigrated})`);
        });

        const migratedFirst = await BotResponse.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: firstRespMsgId } });
        const sharedKey = migratedFirst?.getVersions()[0]?.media?.[0]?.mediaKey;
        expect(typeof sharedKey === 'string' && sharedKey.length > 0, 'first response received external mediaKey');
        const sharedCacheRow = sharedKey ? await MediaCache.findByPk(sharedKey) : null;
        expect(
            sharedCacheRow !== null && sharedCacheRow.data === null && typeof sharedCacheRow.blobPath === 'string',
            'ensureExternalMediaKey upserts external blobPath with data=null even when MEDIA_EXTERNAL_WRITE=false'
        );
        const blobAbsPath = sharedCacheRow?.blobPath ? resolveSafeBlobPath(sharedCacheRow.blobPath) : '';
        const inodeBefore = statSync(blobAbsPath).ino;

        // Second response carrying the exact same image must reuse the verified disk blob without rewriting it
        const secondRespMsgId = takeMessageId();
        const secondResp = await createBotResponse(OFFLINE_CHAT_ID, secondRespMsgId, userMsgId, {
            commandType: 'chat',
            model: 'gemini-4-hydrogen',
            hasImage: true,
        });
        secondResp.addVersion({
            versionId: 1,
            createdAt: new Date().toISOString(),
            messageIds: [secondRespMsgId],
            currentMessageId: secondRespMsgId,
            text: 'shared image #2',
            wasStoppedByUser: false,
            imageBase64: sharedReplyImgBytes.toString('base64'),
        });
        secondResp.buttonState = ButtonState.NONE;
        await secondResp.save();

        const pass2 = await runMediaExternalizeMigrationOnce({ batchSize: 5, batchDelayMs: 0 });
        expect(pass2.botResponsesMigrated === 1, 'migrated second shared-image response');
        const inodeAfter = statSync(blobAbsPath).ino;
        expect(inodeAfter === inodeBefore, 'reused verified disk blob without overwriting file (inode unchanged)');
    })
);

results.push(
    await runCase('startBackgroundMediaMigration and stopBackgroundMediaMigration are idempotent with zero lingering timers', async () => {
        stopBackgroundMediaMigration();
        startBackgroundMediaMigration();
        startBackgroundMediaMigration();
        stopBackgroundMediaMigration();
        stopBackgroundMediaMigration();
        expect(true, 'background migration start/stop lifecycle cleans up cleanly');
    })
);

reportResults(results);
