/**
 * Offline cases for core `src/ingest/auto-save.ts` orchestration & failure paths:
 * - replying to a bot non-first chunk normalizes `replyToId` to `firstMessageId`
 * - DB transaction throw & out-of-order/duplicate `update_id` (`revisionAccepted=false`)
 *   release ALL 5 async task locks (so `waitForFileSave` never hangs 65s) and still call `next()`
 * - `acquireMediaBytes` failure & boundary routing:
 *   unsupported MIME skips download, cache hit skips download, `>MAX_MEDIA_BYTES`,
 *   `>20MB` without GCS, spoofed extension rejected by `verifiedMediaMime` as `unsupported`,
 *   and `download_failed` updates `mediaHint` and releases the lock
 * - `autoUpdate`: ignores edit into `/share`, creates missing message on the fly,
 *   caption-only edit does not re-download media vs changed `fileUniqueId` re-downloads,
 *   and `BotResponse` edit coordination (`PROCESSING` / `NONE` / `'message is not modified'` silent)
 *
 * Run: npx tsx scripts/offline/auto-save-core.mts
 */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from 'grammy/types';
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import { callbackUpdate, createFakeBot, groupChat, lastToastOf, quietly, userOf, waitUntil } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';

const luoxuStub = await startStubServer();
luoxuStub.handle((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: 'none' }));
});

const tempDir = mkdtempSync(join(tmpdir(), 'k-on-bot-auto-save-core-'));
process.once('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
});

// Configure env BEFORE importing auto-save.ts and its transitive services.
process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.CUSTOM_EMOJI_ENABLED = '1';
process.env.MAX_MEDIA_BYTES = '50M';
process.env.LUOXU_PREVIEW_URL = luoxuStub.url;
process.env.LUOXU_OCR_URL = luoxuStub.url;
delete process.env.GCS_BUCKET;
delete process.env.TG_LOCAL_API_ROOT;

const { Message, putCachedMedia } = await setupOfflineDb();
const { sequelize } = await import('../../src/db/config.js');
const { BotResponse, ButtonState, createBotResponse } = await import('../../src/db/index.js');
const { claimMessageRevision } = await import('../../src/db/queries/message-revision-queries.js');
const { runInTransaction } = await import('../../src/db/transaction.js');
const { autoSave, autoUpdate } = await import('../../src/ingest/auto-save.js');
const { registerResponseCallbacks } = await import('../../src/cmd/menus/response-menu.js');
const {
    consumePendingEditWhileProcessing,
    isAsyncFileSavePending,
    isAsyncOcrPending,
    isAsyncPreviewPending,
} = await import('../../src/state.js');

const CHAT_ID = -1009700003001;
const USER_ID = 73_001;
const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

let nextUpdateId = 10_000;
let tempFileCounter = 0;

const writeTempFile = (name: string, bytes: Buffer): string => {
    tempFileCounter += 1;
    const filePath = join(tempDir, `${tempFileCounter}-${name}`);
    writeFileSync(filePath, bytes);
    return filePath;
};

const createSparseTempFile = (name: string, sizeBytes: number): string => {
    tempFileCounter += 1;
    const filePath = join(tempDir, `${tempFileCounter}-${name}`);
    writeFileSync(filePath, Buffer.alloc(0));
    truncateSync(filePath, sizeBytes);
    return filePath;
};

const allAsyncLocksSettled = (chatId: number, messageId: number): boolean =>
    !isAsyncFileSavePending(chatId, messageId) &&
    !isAsyncPreviewPending(chatId, messageId) &&
    !isAsyncOcrPending(chatId, messageId);

/** Message carrying all 5 async task triggers: photo, custom_emoji, web URL, t.me link, and OCR */
const fiveLockMessageUpdate = (input: {
    chatId: number;
    messageId: number;
    updateId: number;
    date: number;
}): Update => {
    const caption = '😀 check https://example.com/a and https://t.me/c/1234567/42';
    return {
        update_id: input.updateId,
        message: {
            message_id: input.messageId,
            date: input.date,
            chat: groupChat(input.chatId),
            from: userOf(USER_ID),
            caption,
            caption_entities: [
                {
                    type: 'custom_emoji',
                    offset: 0,
                    length: 2,
                    custom_emoji_id: '5368324170671202286',
                },
            ],
            photo: [
                {
                    file_id: `five-lock-photo-${input.messageId}`,
                    file_unique_id: `five-lock-uniq-${input.messageId}`,
                    width: 100,
                    height: 100,
                    file_size: 1024,
                },
            ],
        },
    };
};

const results: CaseResult[] = [];

results.push(
    await runCase('replying to a bot non-first chunk normalizes replyToId to firstMessageId', async () => {
        const { bot } = createFakeBot();
        autoSave(bot);

        const userTriggerId = takeMessageId();
        const firstBotChunkId = takeMessageId();
        const secondBotChunkId = takeMessageId();
        const followUpId = takeMessageId();

        const response = await createBotResponse(CHAT_ID, firstBotChunkId, userTriggerId, {
            commandType: 'chat',
            model: 'gemini-3-flash-preview',
            hasImage: false,
        });
        response.addVersion({
            versionId: 1,
            createdAt: new Date().toISOString(),
            messageIds: [firstBotChunkId, secondBotChunkId],
            currentMessageId: secondBotChunkId,
            text: 'chunked reply',
            wasStoppedByUser: false,
        });
        response.buttonState = ButtonState.NONE;
        await response.save();

        const replyUpdate: Update = {
            update_id: (nextUpdateId += 1),
            message: {
                message_id: followUpId,
                date: Math.floor(Date.now() / 1000),
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                text: 'follow-up on chunk 2',
                reply_to_message: {
                    message_id: secondBotChunkId,
                    date: Math.floor(Date.now() / 1000) - 5,
                    chat: groupChat(CHAT_ID),
                    text: 'second chunk text',
                    reply_to_message: undefined,
                },
            },
        };
        await bot.handleUpdate(replyUpdate);

        const saved = await Message.findOne({ where: { chatId: CHAT_ID, messageId: followUpId } });
        expect(saved !== null, 'follow-up message was persisted');
        expect(
            saved?.replyToId === firstBotChunkId,
            `replyToId normalized from ${secondBotChunkId} to firstMessageId ${firstBotChunkId} (got ${saved?.replyToId})`
        );
    })
);

results.push(
    await runCase('DB transaction throw releases all 5 async task locks and still invokes next()', async () => {
        const { bot } = createFakeBot();
        autoSave(bot);
        let nextCalled = false;
        bot.use(async (_ctx, next) => {
            nextCalled = true;
            await next();
        });

        const failingMsgId = takeMessageId();
        const triggerName = `fail_insert_${failingMsgId}`;
        await sequelize.query(
            `CREATE TRIGGER ${triggerName} BEFORE INSERT ON telegram_messages ` +
                `WHEN NEW.messageId = ${failingMsgId} ` +
                `BEGIN SELECT RAISE(ABORT, 'simulated db transaction error'); END;`
        );
        try {
            await quietly(async () => {
                await bot.handleUpdate(
                    fiveLockMessageUpdate({
                        chatId: CHAT_ID,
                        messageId: failingMsgId,
                        updateId: (nextUpdateId += 1),
                        date: Math.floor(Date.now() / 1000),
                    })
                );
            });
        } finally {
            await sequelize.query(`DROP TRIGGER IF EXISTS ${triggerName};`);
        }

        expect(nextCalled, 'downstream middleware next() still runs after DB throw');
        expect(!isAsyncFileSavePending(CHAT_ID, failingMsgId), 'file-save lock (primary-media + custom-emoji) released');
        expect(!isAsyncPreviewPending(CHAT_ID, failingMsgId), 'preview lock (link-preview + tg-message-link) released');
        expect(!isAsyncOcrPending(CHAT_ID, failingMsgId), 'OCR lock released');
        const row = await Message.findOne({ where: { chatId: CHAT_ID, messageId: failingMsgId } });
        expect(row === null, 'rolled-back message was not persisted');
    })
);

results.push(
    await runCase('out-of-order/duplicate update_id (revisionAccepted=false) releases all 5 locks and still calls next()', async () => {
        const { bot } = createFakeBot();
        autoSave(bot);
        let nextCalled = false;
        bot.use(async (_ctx, next) => {
            nextCalled = true;
            await next();
        });

        const messageId = takeMessageId();
        const baseTimestamp = Math.floor(Date.now() / 1000);
        const newerUpdateId = (nextUpdateId += 10);
        const staleUpdateId = newerUpdateId - 5;

        const claimed = await runInTransaction((transaction) =>
            claimMessageRevision(
                {
                    chatId: CHAT_ID,
                    messageId,
                    updateId: newerUpdateId,
                    telegramTimestamp: baseTimestamp,
                },
                transaction
            )
        );
        expect(claimed, 'pre-claimed newer revision');

        await bot.handleUpdate(
            fiveLockMessageUpdate({
                chatId: CHAT_ID,
                messageId,
                updateId: staleUpdateId,
                date: baseTimestamp,
            })
        );

        expect(nextCalled, 'downstream middleware next() still runs when revisionAccepted=false');
        expect(!isAsyncFileSavePending(CHAT_ID, messageId), 'file-save lock released on stale revision');
        expect(!isAsyncPreviewPending(CHAT_ID, messageId), 'preview lock released on stale revision');
        expect(!isAsyncOcrPending(CHAT_ID, messageId), 'OCR lock released on stale revision');
        const row = await Message.findOne({ where: { chatId: CHAT_ID, messageId } });
        expect(row === null, 'stale revision did not write a message row');
    })
);

results.push(
    await runCase('acquireMediaBytes routes unsupported, cache hit, oversized, >20MB without GCS, spoofed extension and download_failed', async () => {
        const { bot } = createFakeBot();
        autoSave(bot);

        const getFileCalls: string[] = [];
        let nextGetFileImpl: (fileId: string) => Promise<{ file_id: string; file_unique_id: string; file_path?: string }> =
            async (fileId) => ({ file_id: fileId, file_unique_id: `u-${fileId}` });

        bot.api.getFile = async (fileId) => {
            getFileCalls.push(fileId);
            return nextGetFileImpl(fileId);
        };

        const nowSec = Math.floor(Date.now() / 1000);

        // 1) Unsupported MIME type skips download entirely
        const unsupportedId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: unsupportedId,
                date: nowSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                document: {
                    file_id: 'doc-zip-id',
                    file_unique_id: 'doc-zip-uniq',
                    file_name: 'archive.zip',
                    mime_type: 'application/zip',
                    file_size: 2048,
                },
            },
        });
        await waitUntil('unsupported media settles', () => allAsyncLocksSettled(CHAT_ID, unsupportedId));
        const unsupportedRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: unsupportedId } });
        expect(getFileCalls.length === 0, 'unsupported MIME never calls getFile');
        expect(
            unsupportedRow?.mediaHint === 'a file: archive.zip, application/zip — file type not supported, you cannot see it',
            `unsupported hint updated (got ${JSON.stringify(unsupportedRow?.mediaHint)})`
        );
        expect(unsupportedRow?.fileUniqueId === null, 'unsupported file leaves fileUniqueId null');

        // 2) Cache hit skips download entirely and links cached media
        await putCachedMedia({
            fileUniqueId: 'cached-photo-uniq',
            data: PNG_BYTES,
            sizeBytes: PNG_BYTES.length,
            mime: 'image/png',
            kind: 'photo',
        });
        const cacheHitId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: cacheHitId,
                date: nowSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                photo: [
                    {
                        file_id: 'cached-photo-file-id',
                        file_unique_id: 'cached-photo-uniq',
                        width: 100,
                        height: 100,
                        file_size: 100,
                    },
                ],
            },
        });
        await waitUntil('cache hit media settles', () => allAsyncLocksSettled(CHAT_ID, cacheHitId));
        const cacheHitRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: cacheHitId } });
        expect(getFileCalls.length === 0, 'cache hit skips getFile');
        expect(cacheHitRow?.fileUniqueId === 'cached-photo-uniq', 'cache hit stores fileUniqueId');
        expect(cacheHitRow?.fileMime === 'image/png', 'cache hit preserves cached MIME');
        expect(cacheHitRow?.mediaHint === 'a picture', 'cache hit keeps clean mediaHint');

        // 3) >MAX_MEDIA_BYTES (50M) skips download
        const overMaxId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: overMaxId,
                date: nowSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                video: {
                    file_id: 'huge-video-id',
                    file_unique_id: 'huge-video-uniq',
                    width: 1920,
                    height: 1080,
                    duration: 120,
                    mime_type: 'video/mp4',
                    file_size: 60 * 1024 * 1024,
                },
            },
        });
        await waitUntil('over-max media settles', () => allAsyncLocksSettled(CHAT_ID, overMaxId));
        const overMaxRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: overMaxId } });
        expect(getFileCalls.length === 0, '>MAX_MEDIA_BYTES skips getFile');
        expect(
            overMaxRow?.mediaHint === 'a video — too large to process, you cannot see it',
            `>MAX_MEDIA_BYTES hint updated (got ${JSON.stringify(overMaxRow?.mediaHint)})`
        );

        // 4) >20MB (INLINE_MAX_BYTES) without GCS configured -> too_large after resolve
        const sparsePath = createSparseTempFile('large.mp4', 20 * 1024 * 1024 + 1);
        nextGetFileImpl = async (fileId) => ({
            file_id: fileId,
            file_unique_id: 'over-20m-uniq',
            file_path: sparsePath,
        });
        const over20mId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: over20mId,
                date: nowSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                video: {
                    file_id: 'over-20m-video-id',
                    file_unique_id: 'over-20m-uniq',
                    width: 1280,
                    height: 720,
                    duration: 30,
                    mime_type: 'video/mp4',
                    file_size: 21 * 1024 * 1024,
                },
            },
        });
        await waitUntil('>20MB without GCS settles', () => allAsyncLocksSettled(CHAT_ID, over20mId));
        const over20mRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: over20mId } });
        expect(getFileCalls.includes('over-20m-video-id'), '>20MB under MAX_MEDIA_BYTES resolved file first');
        expect(
            over20mRow?.mediaHint === 'a video — too large to process, you cannot see it',
            `>20MB without GCS marked too_large (got ${JSON.stringify(over20mRow?.mediaHint)})`
        );
        expect(over20mRow?.fileUniqueId === null, '>20MB without GCS does not store fileUniqueId');

        // 5) Spoofed extension (.png with ZIP bytes) rejected by verifiedMediaMime as unsupported
        const spoofedPath = writeTempFile('spoofed.png', ZIP_BYTES);
        nextGetFileImpl = async (fileId) => ({
            file_id: fileId,
            file_unique_id: 'spoofed-png-uniq',
            file_path: spoofedPath,
        });
        const spoofedId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: spoofedId,
                date: nowSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                document: {
                    file_id: 'spoofed-png-file-id',
                    file_unique_id: 'spoofed-png-uniq',
                    file_name: 'renamed-archive.png',
                    mime_type: 'application/octet-stream',
                    file_size: ZIP_BYTES.length,
                },
            },
        });
        await waitUntil('spoofed extension settles', () => allAsyncLocksSettled(CHAT_ID, spoofedId));
        const spoofedRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: spoofedId } });
        expect(
            spoofedRow?.mediaHint === 'a picture — file type not supported, you cannot see it',
            `spoofed extension rejected as unsupported (got ${JSON.stringify(spoofedRow?.mediaHint)})`
        );
        expect(spoofedRow?.fileUniqueId === null, 'spoofed extension leaves fileUniqueId null');

        // 6) download_failed updates mediaHint and releases async file-save lock
        nextGetFileImpl = async () => {
            throw new Error('simulated telegram getFile outage');
        };
        const failedDlId = takeMessageId();
        await quietly(async () => {
            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                message: {
                    message_id: failedDlId,
                    date: nowSec,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    photo: [
                        {
                            file_id: 'broken-photo-file-id',
                            file_unique_id: 'broken-photo-uniq',
                            width: 640,
                            height: 480,
                            file_size: 4096,
                        },
                    ],
                },
            });
            await waitUntil('download_failed settles', () => allAsyncLocksSettled(CHAT_ID, failedDlId));
        });
        const failedDlRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: failedDlId } });
        expect(
            failedDlRow?.mediaHint === 'a picture — failed to download, you cannot see it',
            `download_failed updates mediaHint (got ${JSON.stringify(failedDlRow?.mediaHint)})`
        );
        expect(failedDlRow?.fileUniqueId === null, 'download_failed leaves fileUniqueId null');
        expect(!isAsyncFileSavePending(CHAT_ID, failedDlId), 'download_failed releases file-save lock');
    })
);

results.push(
    await runCase('autoUpdate ignores edit into /share, creates missing row, and handles media re-download boundaries', async () => {
        const { bot } = createFakeBot();
        autoSave(bot);
        autoUpdate(bot);

        const getFileCalls: string[] = [];
        const photo1Path = writeTempFile('photo1.jpg', JPEG_BYTES);
        const photo2Path = writeTempFile('photo2.jpg', JPEG_BYTES);
        bot.api.getFile = async (fileId) => {
            getFileCalls.push(fileId);
            if (fileId === 'edit-photo-1') {
                return { file_id: fileId, file_unique_id: 'edit-uniq-1', file_path: photo1Path };
            }
            if (fileId === 'edit-photo-2') {
                return { file_id: fileId, file_unique_id: 'edit-uniq-2', file_path: photo2Path };
            }
            return { file_id: fileId, file_unique_id: `u-${fileId}` };
        };

        const baseSec = Math.floor(Date.now() / 1000);

        // 1) Ignore edit into /share (both on missing row and existing row)
        const unseenShareEditId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            edited_message: {
                message_id: unseenShareEditId,
                date: baseSec,
                edit_date: baseSec + 2,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                text: '/share',
            },
        });
        expect(
            (await Message.findOne({ where: { chatId: CHAT_ID, messageId: unseenShareEditId } })) === null,
            'edit into /share does not create a row'
        );

        const existingBeforeShareId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: existingBeforeShareId,
                date: baseSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                text: 'original text before share edit',
            },
        });
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            edited_message: {
                message_id: existingBeforeShareId,
                date: baseSec,
                edit_date: baseSec + 3,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                text: '/share@AfterSchoolTeatimeBot extra',
            },
        });
        const untouched = await Message.findOne({ where: { chatId: CHAT_ID, messageId: existingBeforeShareId } });
        expect(
            untouched?.text === 'original text before share edit',
            `edit into /share leaves existing text untouched (got ${JSON.stringify(untouched?.text)})`
        );

        // 2) Missing message created on the fly via edited_message
        const createdOnEditId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            edited_message: {
                message_id: createdOnEditId,
                date: baseSec,
                edit_date: baseSec + 4,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                text: 'born in an edit',
            },
        });
        const createdRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: createdOnEditId } });
        expect(createdRow?.text === 'born in an edit', 'autoUpdate creates missing message row on the fly');

        // 3) Caption-only edit keeps existing fileUniqueId without re-downloading;
        //    replacing photo with a new fileUniqueId re-downloads media.
        const mediaEditId = takeMessageId();
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            message: {
                message_id: mediaEditId,
                date: baseSec,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                caption: 'first caption',
                photo: [
                    {
                        file_id: 'edit-photo-1',
                        file_unique_id: 'edit-uniq-1',
                        width: 200,
                        height: 200,
                        file_size: JPEG_BYTES.length,
                    },
                ],
            },
        });
        await waitUntil('initial photo saved', () => allAsyncLocksSettled(CHAT_ID, mediaEditId));
        expect(getFileCalls.length === 1 && getFileCalls[0] === 'edit-photo-1', 'initial photo downloaded once');

        // Caption-only edit with SAME file_unique_id -> 0 new getFile calls
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            edited_message: {
                message_id: mediaEditId,
                date: baseSec,
                edit_date: baseSec + 5,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                caption: 'updated caption only',
                photo: [
                    {
                        file_id: 'edit-photo-1',
                        file_unique_id: 'edit-uniq-1',
                        width: 200,
                        height: 200,
                        file_size: JPEG_BYTES.length,
                    },
                ],
            },
        });
        await waitUntil('caption-only edit settles', () => allAsyncLocksSettled(CHAT_ID, mediaEditId));
        const afterCaptionEdit = await Message.findOne({ where: { chatId: CHAT_ID, messageId: mediaEditId } });
        expect(afterCaptionEdit?.text === 'updated caption only', 'caption updated');
        expect(afterCaptionEdit?.fileUniqueId === 'edit-uniq-1', 'same fileUniqueId preserved');
        expect(getFileCalls.length === 1, `caption-only edit did not re-download media (calls=${getFileCalls.length})`);

        // Media replacement edit with NEW file_unique_id -> re-downloads
        await bot.handleUpdate({
            update_id: (nextUpdateId += 1),
            edited_message: {
                message_id: mediaEditId,
                date: baseSec,
                edit_date: baseSec + 10,
                chat: groupChat(CHAT_ID),
                from: userOf(USER_ID),
                caption: 'replaced photo caption',
                photo: [
                    {
                        file_id: 'edit-photo-2',
                        file_unique_id: 'edit-uniq-2',
                        width: 300,
                        height: 300,
                        file_size: JPEG_BYTES.length,
                    },
                ],
            },
        });
        await waitUntil('replaced photo edit settles', () => allAsyncLocksSettled(CHAT_ID, mediaEditId));
        const afterMediaSwap = await Message.findOne({ where: { chatId: CHAT_ID, messageId: mediaEditId } });
        expect(getFileCalls.length === 2 && getFileCalls[1] === 'edit-photo-2', 'changed fileUniqueId triggered re-download');
        expect(afterMediaSwap?.fileUniqueId === 'edit-uniq-2', 'new fileUniqueId stored on message row');
        expect(afterMediaSwap?.text === 'replaced photo caption', 'new caption stored');
    })
);

results.push(
    await runCase('autoUpdate coordinates BotResponse edits for PROCESSING, NONE and message-is-not-modified', async () => {
        const nowSec = Math.floor(Date.now() / 1000);

        // 1) PROCESSING -> marks pending edit while processing, does not edit reply markup
        {
            const { bot, telegram } = createFakeBot();
            autoUpdate(bot);
            const userMsgId = takeMessageId();
            const botMsgId = takeMessageId();

            const response = await createBotResponse(CHAT_ID, botMsgId, userMsgId, {
                commandType: 'chat',
                model: 'gemini-3-flash-preview',
                hasImage: false,
            });
            response.buttonState = ButtonState.PROCESSING;
            await response.save();

            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                edited_message: {
                    message_id: userMsgId,
                    date: nowSec,
                    edit_date: nowSec + 2,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: 'edited while processing',
                },
            });

            expect(
                consumePendingEditWhileProcessing(CHAT_ID, userMsgId) === true,
                'PROCESSING response marks pending edit while processing'
            );
            expect(
                telegram.callsOf('editMessageReplyMarkup').length === 0,
                'PROCESSING response does not call editMessageReplyMarkup'
            );
        }

        // 2) NONE -> transitions to EDIT_DETECTED and edits reply markup on lastMessageId
        {
            const { bot, telegram } = createFakeBot();
            autoUpdate(bot);
            const userMsgId = takeMessageId();
            const botFirstId = takeMessageId();
            const botLastId = takeMessageId();

            const response = await createBotResponse(CHAT_ID, botFirstId, userMsgId, {
                commandType: 'chat',
                model: 'gemini-3-flash-preview',
                hasImage: false,
            });
            response.addVersion({
                versionId: 1,
                createdAt: new Date().toISOString(),
                messageIds: [botFirstId, botLastId],
                currentMessageId: botLastId,
                text: 'done reply',
                wasStoppedByUser: false,
            });
            response.buttonState = ButtonState.NONE;
            await response.save();

            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                edited_message: {
                    message_id: userMsgId,
                    date: nowSec,
                    edit_date: nowSec + 3,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: 'edited after finish',
                },
            });

            const reloaded = await BotResponse.findOne({ where: { chatId: CHAT_ID, messageId: botFirstId } });
            expect(reloaded?.buttonState === ButtonState.EDIT_DETECTED, 'buttonState transitions NONE -> EDIT_DETECTED');
            const markupCalls = telegram.callsOf('editMessageReplyMarkup');
            expect(markupCalls.length === 1, 'editMessageReplyMarkup called once');
            expect(markupCalls[0]?.payload.message_id === botLastId, 'edit targets lastMessageId of current version');
        }

        // 3) 'message is not modified' error is silenced (no console.error)
        {
            const { bot, telegram } = createFakeBot({
                refuse: (call) =>
                    call.method === 'editMessageReplyMarkup'
                        ? { error_code: 400, description: 'Bad Request: message is not modified' }
                        : null,
            });
            autoUpdate(bot);
            const userMsgId = takeMessageId();
            const botMsgId = takeMessageId();

            const response = await createBotResponse(CHAT_ID, botMsgId, userMsgId, {
                commandType: 'chat',
                model: 'gemini-3-flash-preview',
                hasImage: false,
            });
            response.addVersion({
                versionId: 1,
                createdAt: new Date().toISOString(),
                messageIds: [botMsgId],
                currentMessageId: botMsgId,
                text: 'already has button',
                wasStoppedByUser: false,
            });
            response.buttonState = ButtonState.EDIT_DETECTED;
            await response.save();

            const errorLines: string[] = [];
            const originalError = console.error;
            console.error = (...args: unknown[]) => {
                errorLines.push(args.map(String).join(' '));
            };
            try {
                await bot.handleUpdate({
                    update_id: (nextUpdateId += 1),
                    edited_message: {
                        message_id: userMsgId,
                        date: nowSec,
                        edit_date: nowSec + 4,
                        chat: groupChat(CHAT_ID),
                        from: userOf(USER_ID),
                        text: 'edited again',
                    },
                });
            } finally {
                console.error = originalError;
            }

            expect(telegram.callsOf('editMessageReplyMarkup').length === 1, 'attempted editMessageReplyMarkup');
            expect(
                errorLines.length === 0,
                `message-is-not-modified stays silent (logged ${JSON.stringify(errorLines)})`
            );
        }

        // 4) Edit -> dismiss -> edit again re-opens EDIT_DETECTED with retry + dismiss buttons
        {
            const { bot, telegram } = createFakeBot();
            autoUpdate(bot);
            registerResponseCallbacks(bot);
            const userMsgId = takeMessageId();
            const botMsgId = takeMessageId();

            await Message.create({
                chatId: CHAT_ID,
                messageId: userMsgId,
                fromBotSelf: false,
                userId: USER_ID,
                date: new Date(nowSec * 1000),
                userName: 'Alice',
                text: 'original question',
                quoteText: null,
                file: null,
                fileMime: null,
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
            const response = await createBotResponse(CHAT_ID, botMsgId, userMsgId, {
                commandType: 'chat',
                model: 'gemini-3-flash-preview',
                hasImage: false,
            });
            response.addVersion({
                versionId: 1,
                createdAt: new Date().toISOString(),
                messageIds: [botMsgId],
                currentMessageId: botMsgId,
                text: 'answer',
                wasStoppedByUser: false,
            });
            response.buttonState = ButtonState.NONE;
            await response.save();

            // First edit -> EDIT_DETECTED
            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                edited_message: {
                    message_id: userMsgId,
                    date: nowSec,
                    edit_date: nowSec + 5,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: 'original question (typo fixed)',
                },
            });
            expect(
                (await BotResponse.findOne({ where: { chatId: CHAT_ID, messageId: botMsgId } }))?.buttonState === ButtonState.EDIT_DETECTED,
                'first edit sets EDIT_DETECTED'
            );

            // Dismiss -> NONE + empty keyboard
            telegram.reset();
            await bot.handleUpdate(callbackUpdate({ chatId: CHAT_ID, messageId: botMsgId, userId: USER_ID, data: 'resp:dismiss' }));
            await waitUntil('dismiss editMessageReplyMarkup', () => telegram.callsOf('editMessageReplyMarkup').length === 1);
            expect(
                lastToastOf(telegram) === '已移除' &&
                    JSON.stringify(telegram.callsOf('editMessageReplyMarkup')[0]?.payload.reply_markup) === JSON.stringify({ inline_keyboard: [] }) &&
                    (await BotResponse.findOne({ where: { chatId: CHAT_ID, messageId: botMsgId } }))?.buttonState === ButtonState.NONE,
                'dismiss clears keyboard and resets to NONE'
            );

            // Second edit -> re-enters EDIT_DETECTED
            telegram.reset();
            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                edited_message: {
                    message_id: userMsgId,
                    date: nowSec,
                    edit_date: nowSec + 6,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: 'rewritten question',
                },
            });
            expect(
                telegram.callsOf('editMessageReplyMarkup').length === 1 &&
                    (await BotResponse.findOne({ where: { chatId: CHAT_ID, messageId: botMsgId } }))?.buttonState === ButtonState.EDIT_DETECTED,
                'subsequent edit after dismiss re-shows edit buttons'
            );
        }

        // 5) No-op edit (same text/media/quote/kind, e.g. link preview expansion) does not prompt retry
        {
            const { bot, telegram } = createFakeBot();
            autoUpdate(bot);
            const userMsgId = takeMessageId();
            const botMsgId = takeMessageId();

            await Message.create({
                chatId: CHAT_ID,
                messageId: userMsgId,
                fromBotSelf: false,
                userId: USER_ID,
                date: new Date(nowSec * 1000),
                userName: 'Alice',
                text: 'check https://example.com',
                quoteText: null,
                file: null,
                fileMime: null,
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
            const response = await createBotResponse(CHAT_ID, botMsgId, userMsgId, {
                commandType: 'chat',
                model: 'gemini-3-flash-preview',
                hasImage: false,
            });
            response.addVersion({
                versionId: 1,
                createdAt: new Date().toISOString(),
                messageIds: [botMsgId],
                currentMessageId: botMsgId,
                text: 'answer',
                wasStoppedByUser: false,
            });
            response.buttonState = ButtonState.NONE;
            await response.save();

            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                edited_message: {
                    message_id: userMsgId,
                    date: nowSec,
                    edit_date: nowSec + 7,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: 'check https://example.com',
                },
            });

            expect(
                telegram.callsOf('editMessageReplyMarkup').length === 0 &&
                    (await BotResponse.findOne({ where: { chatId: CHAT_ID, messageId: botMsgId } }))?.buttonState === ButtonState.NONE,
                'no-op edit skips edit-detected button'
            );
        }

        // 6) Multi-image album reply targets currentMessageId (text carrier), not trailing album photo messageIds.at(-1)
        {
            const { bot, telegram } = createFakeBot();
            autoUpdate(bot);
            const userMsgId = takeMessageId();
            const textCarrierId = takeMessageId();
            const albumPhoto1Id = takeMessageId();
            const albumPhoto2Id = takeMessageId();

            const response = await createBotResponse(CHAT_ID, textCarrierId, userMsgId, {
                commandType: 'chat',
                model: 'gemini-3-flash-preview',
                hasImage: true,
            });
            response.addVersion({
                versionId: 1,
                createdAt: new Date().toISOString(),
                messageIds: [textCarrierId, albumPhoto1Id, albumPhoto2Id],
                currentMessageId: textCarrierId,
                text: 'here are your pictures',
                wasStoppedByUser: false,
            });
            response.buttonState = ButtonState.NONE;
            await response.save();

            await bot.handleUpdate({
                update_id: (nextUpdateId += 1),
                edited_message: {
                    message_id: userMsgId,
                    date: nowSec,
                    edit_date: nowSec + 8,
                    chat: groupChat(CHAT_ID),
                    from: userOf(USER_ID),
                    text: 'edited prompt for album reply',
                },
            });

            const markupCalls = telegram.callsOf('editMessageReplyMarkup');
            expect(
                markupCalls.length === 1 && markupCalls[0]?.payload.message_id === textCarrierId,
                `album reply targets currentMessageId ${textCarrierId} (got ${String(markupCalls[0]?.payload.message_id)})`
            );
        }
    })
);

await luoxuStub.close();
reportResults(results);
