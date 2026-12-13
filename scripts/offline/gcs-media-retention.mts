/**
 * Offline cases for the GCS media retention (audit P2-14): a GCS object stays
 * 7 days after the last message that referenced its media, not 7 days after
 * its first upload.
 *
 * - putCachedMedia starts a full window; a reuse renews it to max(current, now + 7d)
 * - an expired row reads as a miss (the caller uploads again), never as a dead gs://
 * - legacy rows (gcsRetainUntil NULL) keep the createdAt window
 * - the sweep's SQL rule and isGcsMediaExpired agree; the LRU never lists GCS rows
 * - the sweep re-checks inside its delete: a renewal between list and delete
 *   keeps the row and its object; objects go only for rows actually removed
 * - every reader (context, link preview, message link) and every reuse path
 *   (autoSave, link preview, message link) uses the same rule
 *
 * The media storage switches read through envFlag (audit P2-8, applied with P2-15).
 *
 * No Storage call is made: the sweep takes an object deleter, and GCS_BUCKET is unset.
 *
 * Run: npx tsx scripts/offline/gcs-media-retention.mts
 */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import { createFakeBot, groupChat, quietly, userOf, waitUntil } from './fake-telegram.mts';
import { seedMessage } from './support/seed-message.mts';
import { startStubServer } from './support/stub-server.mts';

// The preview services snapshot LUOXU_PREVIEW_URL at import. Nothing here may
// reach it: every case is served from the caches.
const luoxuStub = await startStubServer();
const luoxuRequests: string[] = [];
luoxuStub.handle((request, response) => {
    luoxuRequests.push(request.url ?? '');
    response.writeHead(500, { 'Content-Type': 'text/plain' });
    response.end('not expected');
});

const tempDir = mkdtempSync(join(tmpdir(), 'k-on-bot-gcs-retention-'));
process.once('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
});

process.env.LUOXU_PREVIEW_URL = luoxuStub.url;
process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.CUSTOM_EMOJI_ENABLED = '0';
process.env.MAX_MEDIA_BYTES = '50M';
delete process.env.LUOXU_OCR_URL;
delete process.env.GCS_BUCKET;
delete process.env.TG_LOCAL_API_ROOT;

const db = await setupOfflineDb();
const { putCachedMedia } = db;
const { MediaCache } = await import('../../src/db/mediaCacheDTO.js');
const { LinkPreviewCache } = await import('../../src/db/linkPreviewCacheDTO.js');
const { TgMessageLinkCache } = await import('../../src/db/tgMessageLinkCacheDTO.js');
const {
    GCS_MEDIA_RETENTION_MS,
    gcsMediaExpiresAtMs,
    isGcsMediaExpired,
    isMediaExternalizeMigrationEnabled,
    isMediaExternalWriteEnabled,
} = await import('../../src/config/media-store-config.js');
const {
    deleteExpiredGcsMediaCacheRows,
    listStaleGcsMediaCacheRows,
    listStaleMediaCacheRows,
} = await import('../../src/db/queries/retention-cleanup-queries.js');
const { extendGcsRetention, getCachedMedia, getReusableCachedMedia, sweepExpiredGcsMedia } = await import(
    '../../src/services/media-cache-service.js'
);
const { getFileContentsOfMessage } = await import('../../src/services/context-media-service.js');
const { acquireLinkPreview, getLinkPreviewParts } = await import('../../src/services/luoxu-preview-service.js');
const { acquireTgMessageLinkPreviews, getTgMessageLinkPreviewParts, planTgMessageLinkPreviews } = await import(
    '../../src/services/tg-message-link-service.js'
);
const { autoSave } = await import('../../src/ingest/auto-save.js');
const { isAsyncFileSavePending } = await import('../../src/state.js');
const { sequelize } = await import('../../src/db/config.js');

const DAY_MS = 24 * 60 * 60 * 1000;
/** Slack for "about now + 7 days": a case takes far less than this */
const CLOCK_SLACK_MS = 60 * 1000;

const daysFromNow = (days: number): Date => new Date(Date.now() + days * DAY_MS);

const isAbout = (actual: Date | null | undefined, expectedMs: number): boolean =>
    actual instanceof Date && Math.abs(actual.getTime() - expectedMs) < CLOCK_SLACK_MS;

const describeDate = (value: Date | null | undefined): string =>
    value instanceof Date ? value.toISOString() : String(value);

/** One GCS-backed row, its age and retention set directly */
const seedGcsRow = async (
    fileUniqueId: string,
    options: { createdDaysAgo: number; retainDaysFromNow: number | null; fileUri?: string }
): Promise<void> => {
    await putCachedMedia({
        fileUniqueId,
        fileUri: options.fileUri ?? `gs://offline-bucket/media/${fileUniqueId}`,
        sizeBytes: 30 * 1024 * 1024,
        mime: 'video/mp4',
        kind: 'video',
    });
    await MediaCache.update(
        {
            createdAt: daysFromNow(-options.createdDaysAgo),
            gcsRetainUntil: options.retainDaysFromNow === null ? null : daysFromNow(options.retainDaysFromNow),
        },
        { where: { fileUniqueId } }
    );
};

const retainUntilOf = async (fileUniqueId: string): Promise<Date | null | undefined> =>
    (await MediaCache.findByPk(fileUniqueId))?.gcsRetainUntil;

/** Each sweep case starts from an empty table, so its candidate list is its own */
const clearMediaCache = async (): Promise<void> => {
    await MediaCache.destroy({ where: {} });
};

const cases: CaseResult[] = [];

cases.push(
    await runCase('putCachedMedia gives a GCS row a full window and a local row none', async () => {
        await putCachedMedia({
            fileUniqueId: 'put-gcs',
            fileUri: 'gs://offline-bucket/media/put-gcs',
            sizeBytes: 25 * 1024 * 1024,
            mime: 'video/mp4',
            kind: 'video',
        });
        const gcsRetain = await retainUntilOf('put-gcs');
        expect(
            isAbout(gcsRetain, Date.now() + GCS_MEDIA_RETENTION_MS),
            `a fresh upload is kept 7 days (got ${describeDate(gcsRetain)})`
        );

        await putCachedMedia({ fileUniqueId: 'put-local', data: Buffer.from('local'), mime: 'image/png', kind: 'photo' });
        const localRetain = await retainUntilOf('put-local');
        expect(localRetain === null, `a local row has no GCS retention (got ${describeDate(localRetain)})`);
    })
);

cases.push(
    await runCase('a reuse on day 6 renews the retention to now + 7 days', async () => {
        await seedGcsRow('reuse-day-6', { createdDaysAgo: 6, retainDaysFromNow: 1 });
        const reused = await getReusableCachedMedia('reuse-day-6');
        expect(reused?.fileUri === 'gs://offline-bucket/media/reuse-day-6', 'the reference is reused');
        const expectedMs = Date.now() + GCS_MEDIA_RETENTION_MS;
        expect(isAbout(reused?.gcsRetainUntil, expectedMs), `the returned row carries the renewal (got ${describeDate(reused?.gcsRetainUntil)})`);
        const stored = await retainUntilOf('reuse-day-6');
        expect(isAbout(stored, expectedMs), `the row is renewed in the database (got ${describeDate(stored)})`);
    })
);

cases.push(
    await runCase('a renewal takes the max: a later retention is never shortened', async () => {
        await seedGcsRow('reuse-keeps-max', { createdDaysAgo: 1, retainDaysFromNow: 10 });
        const before = await retainUntilOf('reuse-keeps-max');
        const reused = await getReusableCachedMedia('reuse-keeps-max');
        const after = await retainUntilOf('reuse-keeps-max');
        expect(reused !== null, 'the row is reused');
        expect(
            before instanceof Date && after instanceof Date && after.getTime() === before.getTime(),
            `the 10-day retention stays (before ${describeDate(before)}, after ${describeDate(after)})`
        );
    })
);

cases.push(
    await runCase('an expired GCS row reads as a miss and is not renewed', async () => {
        await seedGcsRow('reuse-expired', { createdDaysAgo: 10, retainDaysFromNow: -1 });
        const reused = await getReusableCachedMedia('reuse-expired');
        expect(reused === null, 'the caller gets a miss and uploads again');
        const stored = await retainUntilOf('reuse-expired');
        expect(
            stored instanceof Date && stored.getTime() < Date.now(),
            `the expired retention is left to the sweep (got ${describeDate(stored)})`
        );
        expect((await getCachedMedia('reuse-expired')) !== null, 'the row itself is untouched');
    })
);

cases.push(
    await runCase('a legacy row with NULL retention follows its createdAt window', async () => {
        await seedGcsRow('legacy-young', { createdDaysAgo: 3, retainDaysFromNow: null });
        await seedGcsRow('legacy-old', { createdDaysAgo: 8, retainDaysFromNow: null });
        const young = await getReusableCachedMedia('legacy-young');
        expect(young !== null, 'a 3-day-old legacy row is reused');
        expect(
            isAbout(await retainUntilOf('legacy-young'), Date.now() + GCS_MEDIA_RETENTION_MS),
            'and gets its first explicit retention'
        );
        expect((await getReusableCachedMedia('legacy-old')) === null, 'an 8-day-old legacy row is expired');
    })
);

cases.push(
    await runCase('a local row is returned as it is read', async () => {
        await putCachedMedia({ fileUniqueId: 'reuse-local', data: Buffer.from('bytes'), mime: 'image/png', kind: 'photo' });
        const reused = await getReusableCachedMedia('reuse-local');
        expect(reused?.data?.toString() === 'bytes', 'the bytes are read');
        expect(reused?.gcsRetainUntil === null, 'no retention is added to a local row');
        expect((await getReusableCachedMedia('reuse-missing')) === null, 'a missing key is a miss');
    })
);

cases.push(
    await runCase('extendGcsRetention renews live GCS rows only', async () => {
        await seedGcsRow('extend-live', { createdDaysAgo: 5, retainDaysFromNow: 2 });
        await seedGcsRow('extend-expired', { createdDaysAgo: 9, retainDaysFromNow: -2 });
        await putCachedMedia({ fileUniqueId: 'extend-local', data: Buffer.from('x'), mime: 'image/png', kind: 'photo' });
        const renewed = await extendGcsRetention(['extend-live', 'extend-expired', 'extend-local', 'extend-missing', 'extend-live']);
        expect(renewed === 1, `exactly the live GCS row is renewed (got ${renewed})`);
        expect(isAbout(await retainUntilOf('extend-live'), Date.now() + GCS_MEDIA_RETENTION_MS), 'it moves to now + 7 days');
        const expired = await retainUntilOf('extend-expired');
        expect(expired instanceof Date && expired.getTime() < Date.now(), 'the expired row is not revived');
        expect((await retainUntilOf('extend-local')) === null, 'the local row is not touched');
    })
);

cases.push(
    await runCase('the sweep query and isGcsMediaExpired agree on every combination', async () => {
        await clearMediaCache();
        const createdOptions = [1, 6.9, 7.1, 30];
        const retainOptions: Array<number | null> = [null, -3, -0.01, 0.5, 9];
        const expectedExpired = new Set<string>();
        const nowMs = Date.now();
        for (const createdDaysAgo of createdOptions) {
            for (const retainDaysFromNow of retainOptions) {
                const key = `matrix-${createdDaysAgo}-${retainDaysFromNow}`;
                await seedGcsRow(key, { createdDaysAgo, retainDaysFromNow });
                const row = await MediaCache.findByPk(key);
                if (row === null) throw new Error(`seeded row ${key} missing`);
                const facts = { createdAt: row.createdAt, gcsRetainUntil: row.gcsRetainUntil ?? null };
                if (isGcsMediaExpired(facts, nowMs + 1000)) expectedExpired.add(key);
            }
        }
        const listed = new Set((await listStaleGcsMediaCacheRows(new Date(nowMs + 1000))).map((row) => row.fileUniqueId));
        const mismatched = [...new Set([...listed, ...expectedExpired])].filter(
            (key) => listed.has(key) !== expectedExpired.has(key)
        );
        expect(mismatched.length === 0, `SQL and JS disagree on ${JSON.stringify(mismatched)}`);
        expect(expectedExpired.size === 6, `7.1/30 days old with NULL or past retention expire (got ${expectedExpired.size})`);
        const someRow = await MediaCache.findByPk('matrix-30-9');
        if (someRow === null) throw new Error('matrix-30-9 missing');
        expect(
            gcsMediaExpiresAtMs({ createdAt: someRow.createdAt, gcsRetainUntil: someRow.gcsRetainUntil ?? null }) >
                nowMs + 8 * DAY_MS,
            'the effective expiry is the later of the two'
        );
    })
);

cases.push(
    await runCase('the LRU sweep never lists a GCS row', async () => {
        await clearMediaCache();
        await seedGcsRow('lru-gcs', { createdDaysAgo: 2, retainDaysFromNow: 5 });
        await putCachedMedia({ fileUniqueId: 'lru-local', data: Buffer.from('old'), mime: 'image/png', kind: 'photo' });
        await MediaCache.update({ lastUsedAt: daysFromNow(-30) }, { where: {} });
        const listed = (await listStaleMediaCacheRows(daysFromNow(-7))).map((row) => row.fileUniqueId);
        expect(
            listed.length === 1 && listed[0] === 'lru-local',
            `only the local row is an LRU candidate (got ${JSON.stringify(listed)})`
        );
    })
);

cases.push(
    await runCase('a renewal between list and delete keeps the row', async () => {
        await clearMediaCache();
        await seedGcsRow('race-renewed', { createdDaysAgo: 9, retainDaysFromNow: -1 });
        await seedGcsRow('race-expired', { createdDaysAgo: 9, retainDaysFromNow: -1 });
        const now = new Date();
        const listed = await listStaleGcsMediaCacheRows(now);
        expect(listed.length === 2, `both rows are listed (got ${listed.length})`);
        // A new message re-uploaded the first one after the list
        await putCachedMedia({
            fileUniqueId: 'race-renewed',
            fileUri: 'gs://offline-bucket/media/race-renewed',
            sizeBytes: 1,
            mime: 'video/mp4',
            kind: 'video',
        });
        const removed = await deleteExpiredGcsMediaCacheRows(
            listed.map((row) => row.fileUniqueId),
            now
        );
        expect(
            removed.length === 1 && removed[0]?.fileUniqueId === 'race-expired',
            `only the still-expired row is removed (got ${JSON.stringify(removed)})`
        );
        expect((await MediaCache.findByPk('race-renewed')) !== null, 'the renewed row stays');
        expect((await deleteExpiredGcsMediaCacheRows([], now)).length === 0, 'an empty id list deletes nothing');
    })
);

cases.push(
    await runCase('the sweep deletes objects only for removed rows, even when a reuse renews mid-sweep', async () => {
        await clearMediaCache();
        // Eleven expired rows: the sweep re-checks in batches of ten, so the
        // last one is re-checked after the first batch's objects are deleted.
        const expiredKeys = Array.from({ length: 11 }, (_, index) => `sweep-${String(index).padStart(2, '0')}`);
        for (const key of expiredKeys) {
            await seedGcsRow(key, { createdDaysAgo: 8, retainDaysFromNow: null });
        }
        await seedGcsRow('sweep-live', { createdDaysAgo: 8, retainDaysFromNow: 3 });
        // An expired row whose object a live row references again (re-uploaded under the same name)
        await seedGcsRow('sweep-shared-old', {
            createdDaysAgo: 20,
            retainDaysFromNow: -10,
            fileUri: 'gs://offline-bucket/media/shared',
        });
        await seedGcsRow('sweep-shared-new', {
            createdDaysAgo: 0,
            retainDaysFromNow: 7,
            fileUri: 'gs://offline-bucket/media/shared',
        });

        const deletedObjects: string[] = [];
        let renewedMidSweep = false;
        const removedCount = await sweepExpiredGcsMedia({
            now: new Date(),
            deleteObject: async (fileUri) => {
                deletedObjects.push(fileUri);
                if (!renewedMidSweep) {
                    renewedMidSweep = true;
                    // A message re-uploads the last listed medium while the sweep runs
                    await putCachedMedia({
                        fileUniqueId: 'sweep-10',
                        fileUri: 'gs://offline-bucket/media/sweep-10',
                        sizeBytes: 1,
                        mime: 'video/mp4',
                        kind: 'video',
                    });
                }
            },
        });

        const remaining = (await MediaCache.findAll({ attributes: ['fileUniqueId'] })).map((row) => row.fileUniqueId).sort();
        expect(
            JSON.stringify(remaining) === JSON.stringify(['sweep-10', 'sweep-live', 'sweep-shared-new']),
            `the renewed, live and re-uploaded rows stay (got ${JSON.stringify(remaining)})`
        );
        expect(removedCount === 11, `ten expired rows plus the shared old one are removed (got ${removedCount})`);
        expect(!deletedObjects.includes('gs://offline-bucket/media/sweep-10'), 'the renewed row keeps its object');
        expect(!deletedObjects.includes('gs://offline-bucket/media/shared'), 'a re-referenced object is kept');
        expect(
            deletedObjects.length === 10 && deletedObjects.every((uri) => /sweep-0\d$/.test(uri)),
            `exactly the removed rows lose their objects (got ${JSON.stringify(deletedObjects)})`
        );
    })
);

cases.push(
    await runCase('an aborted sweep stops before the next batch', async () => {
        await clearMediaCache();
        await seedGcsRow('abort-a', { createdDaysAgo: 8, retainDaysFromNow: null });
        const controller = new AbortController();
        controller.abort();
        const deletedObjects: string[] = [];
        const removedCount = await sweepExpiredGcsMedia({
            now: new Date(),
            signal: controller.signal,
            deleteObject: async (fileUri) => {
                deletedObjects.push(fileUri);
            },
        });
        expect(removedCount === 0 && deletedObjects.length === 0, 'nothing is removed after an abort');
        expect((await MediaCache.findByPk('abort-a')) !== null, 'the row stays for the next pass');
    })
);

cases.push(
    await runCase('the context reader keeps a medium first cached 10 days ago but reused yesterday', async () => {
        await seedGcsRow('ctx-renewed', { createdDaysAgo: 10, retainDaysFromNow: 6 });
        await seedGcsRow('ctx-expired', { createdDaysAgo: 10, retainDaysFromNow: -1 });
        const renewedId = await seedMessage(db, { fileUniqueId: 'ctx-renewed', text: 'renewed' });
        const expiredId = await seedMessage(db, { fileUniqueId: 'ctx-expired', text: 'expired' });

        const renewedParts = await getFileContentsOfMessage(OFFLINE_CHAT_ID, renewedId);
        expect(
            renewedParts.length === 1 && renewedParts[0]?.fileUri === 'gs://offline-bucket/media/ctx-renewed',
            `the renewed medium travels as gs:// (got ${JSON.stringify(renewedParts)})`
        );
        const expiredParts = await getFileContentsOfMessage(OFFLINE_CHAT_ID, expiredId);
        expect(
            expiredParts.length === 1 &&
                expiredParts[0]?.type === 'text' &&
                (expiredParts[0].text ?? '').includes('media expired'),
            `the expired medium becomes a note (got ${JSON.stringify(expiredParts)})`
        );
    })
);

cases.push(
    await runCase('a cached link preview renews its GCS media and the reader honours the retention', async () => {
        const url = 'https://example.com/retention-preview';
        const mediaKey = 'luoxu-preview:retention:photo';
        await seedGcsRow(mediaKey, { createdDaysAgo: 10, retainDaysFromNow: 0.5 });
        await LinkPreviewCache.create({
            url,
            status: 'ready',
            title: '保留期',
            mediaItems: JSON.stringify([
                { which: 'video', kind: 'video', mime: 'video/mp4', mediaKey, sizeBytes: 30 * 1024 * 1024 },
            ]),
            mediaExpected: 1,
            mediaFailed: 0,
            source: 'message',
            lastAttemptAt: new Date(),
            lastUsedAt: new Date(),
        });

        const before = await getLinkPreviewParts(`看 ${url}`);
        expect(
            before.some((part) => part.fileUri === `gs://offline-bucket/media/${mediaKey}`),
            'a 10-day-old upload still inside its retention reaches the model'
        );

        const requestsBefore = luoxuRequests.length;
        const acquired = await acquireLinkPreview(OFFLINE_CHAT_ID, takeMessageId(), url);
        expect(acquired?.status === 'ready', 'the ready preview is served from the cache');
        expect(luoxuRequests.length === requestsBefore, 'luoxu is not asked again');
        expect(
            isAbout(await retainUntilOf(mediaKey), Date.now() + GCS_MEDIA_RETENTION_MS),
            'the new message renews the preview media'
        );

        await MediaCache.update({ gcsRetainUntil: daysFromNow(-1) }, { where: { fileUniqueId: mediaKey } });
        const after = await getLinkPreviewParts(`看 ${url}`);
        expect(!after.some((part) => part.fileUri !== undefined), 'an expired medium degrades to text only');
    })
);

cases.push(
    await runCase('a cached message-link snapshot renews its GCS media and the reader honours the retention', async () => {
        const url = 'https://t.me/c/1415974153/4242';
        const mediaKey = 'tg-message-link:retention:media';
        await seedGcsRow(mediaKey, { createdDaysAgo: 10, retainDaysFromNow: 0.5 });
        await TgMessageLinkCache.create({
            url,
            status: 'ready',
            source: 'luoxu',
            chatId: -1001415974153,
            messageId: 4242,
            senderName: 'linked author',
            text: '链接里的视频',
            mediaItems: JSON.stringify([
                {
                    partType: 'media',
                    mediaKind: 'video',
                    mime: 'video/mp4',
                    sizeBytes: 30 * 1024 * 1024,
                    durationSeconds: 12,
                    mediaKey,
                },
            ]),
            lastUsedAt: new Date(),
        });
        const messageId = takeMessageId();
        const text = `看这条 ${url}`;
        const renderParts = async (): Promise<string[]> => {
            const plan = planTgMessageLinkPreviews(OFFLINE_CHAT_ID, [{ messageId, text }]);
            const parts = await getTgMessageLinkPreviewParts(OFFLINE_CHAT_ID, plan.get(messageId), new Map());
            return parts.flatMap((part) => (part.fileUri === undefined ? [] : [part.fileUri]));
        };

        expect(
            (await renderParts()).includes(`gs://offline-bucket/media/${mediaKey}`),
            'a 10-day-old upload still inside its retention reaches the model'
        );

        const requestsBefore = luoxuRequests.length;
        await acquireTgMessageLinkPreviews(null, { chatId: OFFLINE_CHAT_ID, chatTitle: null, messageId, text });
        expect(luoxuRequests.length === requestsBefore, 'luoxu is not asked again');
        expect(
            isAbout(await retainUntilOf(mediaKey), Date.now() + GCS_MEDIA_RETENTION_MS),
            'the new message renews the snapshot media'
        );

        await MediaCache.update({ gcsRetainUntil: daysFromNow(-1) }, { where: { fileUniqueId: mediaKey } });
        expect((await renderParts()).length === 0, 'an expired medium degrades to text only');
    })
);

cases.push(
    await runCase('the media storage switches accept every envFlag spelling', async () => {
        const previousWrite = process.env.MEDIA_EXTERNAL_WRITE;
        const previousMigrate = process.env.MEDIA_EXTERNALIZE_MIGRATE;
        try {
            const writeOf = (raw: string | undefined): boolean => {
                if (raw === undefined) delete process.env.MEDIA_EXTERNAL_WRITE;
                else process.env.MEDIA_EXTERNAL_WRITE = raw;
                return isMediaExternalWriteEnabled();
            };
            expect(writeOf(undefined) && writeOf('') && writeOf('maybe'), 'unset, blank or unknown keep the default on');
            expect(!writeOf('no') && !writeOf(' OFF ') && !writeOf('0') && !writeOf('false'), 'every off spelling turns writes off');
            expect(writeOf('yes') && writeOf('on'), 'every on spelling keeps them on');

            process.env.MEDIA_EXTERNAL_WRITE = 'on';
            process.env.MEDIA_EXTERNALIZE_MIGRATE = 'no';
            expect(!isMediaExternalizeMigrationEnabled(), 'MEDIA_EXTERNALIZE_MIGRATE=no pauses the migrator');
            delete process.env.MEDIA_EXTERNALIZE_MIGRATE;
            expect(isMediaExternalizeMigrationEnabled(), 'the migrator runs by default');
            process.env.MEDIA_EXTERNAL_WRITE = 'off';
            expect(!isMediaExternalizeMigrationEnabled(), 'no migration while external writes are off');
        } finally {
            if (previousWrite === undefined) delete process.env.MEDIA_EXTERNAL_WRITE;
            else process.env.MEDIA_EXTERNAL_WRITE = previousWrite;
            if (previousMigrate === undefined) delete process.env.MEDIA_EXTERNALIZE_MIGRATE;
            else process.env.MEDIA_EXTERNALIZE_MIGRATE = previousMigrate;
        }
    })
);

const CHAT_ID = -1009700014001;
let nextUpdateId = 50_000;

/** A photo message whose file is in the media cache under `uniqueId` */
const sendPhoto = async (bot: ReturnType<typeof createFakeBot>['bot'], uniqueId: string): Promise<number> => {
    const messageId = takeMessageId();
    await bot.handleUpdate({
        update_id: (nextUpdateId += 1),
        message: {
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: groupChat(CHAT_ID),
            from: userOf(73_014),
            photo: [{ file_id: `file-${uniqueId}`, file_unique_id: uniqueId, width: 100, height: 100, file_size: 100 }],
        },
    });
    await waitUntil(`media of ${messageId} settles`, () => !isAsyncFileSavePending(CHAT_ID, messageId));
    return messageId;
};

cases.push(
    await runCase('autoSave renews a live GCS hit and uploads an expired one again', async () => {
        const { bot } = createFakeBot();
        autoSave(bot);
        const getFileCalls: string[] = [];
        // A 25MB local-API file: above the inline boundary, and GCS is off here
        const largeFile = join(tempDir, 'large.jpg');
        writeFileSync(largeFile, Buffer.alloc(0));
        truncateSync(largeFile, 25 * 1024 * 1024);
        bot.api.getFile = async (fileId) => {
            getFileCalls.push(fileId);
            return { file_id: fileId, file_unique_id: fileId, file_path: largeFile };
        };

        await seedGcsRow('autosave-live', { createdDaysAgo: 6, retainDaysFromNow: 1 });
        await seedGcsRow('autosave-expired', { createdDaysAgo: 9, retainDaysFromNow: -1 });

        const liveId = await quietly(() => sendPhoto(bot, 'autosave-live'));
        const liveRow = await db.Message.findOne({ where: { chatId: CHAT_ID, messageId: liveId } });
        expect(getFileCalls.length === 0, 'a live hit downloads nothing');
        expect(liveRow?.fileUniqueId === 'autosave-live' && liveRow.mediaHint === 'a picture', 'the message links the cached medium');
        expect(
            isAbout(await retainUntilOf('autosave-live'), Date.now() + GCS_MEDIA_RETENTION_MS),
            'the reuse renews the GCS retention'
        );

        const expiredId = await quietly(() => sendPhoto(bot, 'autosave-expired'));
        const expiredRow = await db.Message.findOne({ where: { chatId: CHAT_ID, messageId: expiredId } });
        expect(
            getFileCalls.length === 1 && getFileCalls[0] === 'file-autosave-expired',
            `an expired hit is fetched again (got ${JSON.stringify(getFileCalls)})`
        );
        expect(
            (expiredRow?.mediaHint ?? '').endsWith('too large to process, you cannot see it'),
            `without GCS the new upload is refused instead of reusing the dead reference (got ${expiredRow?.mediaHint})`
        );
    })
);

await luoxuStub.close();
await sequelize.close();

reportResults(cases);
