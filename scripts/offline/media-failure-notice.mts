/**
 * Offline cases for user-facing media failure notices in chat-handler:
 *   1. English internal `mediaHint` labels and reasons map cleanly to Chinese
 *      for group users while keeping the model-facing `mediaHint` intact.
 *   2. Fast-failing in-flight media (e.g. oversized/unsupported settling inside
 *      the 500ms grace window) still emits the failure notice.
 *   3. Replying directly to an already-persisted failed media message emits the
 *      notice even when nothing is in flight, without false positives on bot
 *      files/widgets or distant historical ancestors.
 *
 * Run: npx tsx scripts/offline/media-failure-notice.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import {
    contextOf,
    createFakeTelegram,
    endOpenReplies,
    messageUpdate,
    quietly,
    startChatCompletionStub,
} from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';

const OWNER_ID = 4242;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.ACCESS_TIERS = '0';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
delete process.env.ALLOWED_CHAT_IDS;

const stubServer = await startStubServer();
process.env.MIMO_API_URL = `${stubServer.url}/v1`;
process.env.MIMO_API_KEY = 'offline-stub';

const db = await setupOfflineDb();

const { handleReply } = await import('../../src/reply/chat-handler.js');
const {
    formatMediaFailureForUser,
    isFailedMediaHint,
} = await import('../../src/reply/media-hint.js');
const settingsService = await import('../../src/services/chat-settings-service.js');
const {
    addAsyncFileSaveTask,
    removeAsyncFileSaveTask,
} = await import('../../src/state.js');
const { runSchemaMigrations } = await import('../../src/db/schema-migrations.js');

await runSchemaMigrations();

const OWNER_ACTOR = { userId: OWNER_ID, isOwner: true };
const CHAT = -8201;

await settingsService.updateChatSettings({
    chatId: CHAT,
    patch: { model: 'mimo-v2.6-flash' },
    actor: OWNER_ACTOR,
});

const seedUserMessage = async (input: {
    messageId: number;
    text?: string | null;
    replyToId?: number;
    mediaHint?: string | null;
    fileUniqueId?: string | null;
    fileMime?: string | null;
    fromBotSelf?: boolean;
}): Promise<void> => {
    await db.Message.create({
        chatId: CHAT,
        messageId: input.messageId,
        fromBotSelf: input.fromBotSelf ?? false,
        userId: input.fromBotSelf ? 999999 : OWNER_ID,
        date: new Date(),
        userName: input.fromBotSelf ? 'bot' : 'owner',
        text: input.text ?? null,
        quoteText: null,
        file: null,
        fileMime: input.fileMime ?? null,
        fileUniqueId: input.fileUniqueId ?? null,
        replyToId: input.replyToId ?? null,
        chatCommand: null,
        modelParts: null,
        mediaHint: input.mediaHint ?? null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
};

const replyCtx = (
    messageId: number,
    text: string,
    telegram: ReturnType<typeof createFakeTelegram>,
    replyToMessageId?: number
) => {
    const update = messageUpdate({ chatId: CHAT, messageId, userId: OWNER_ID, text });
    if (replyToMessageId !== undefined && update.message) {
        update.message.reply_to_message = {
            message_id: replyToMessageId,
            date: 1_700_000_000,
            chat: { id: CHAT, type: 'supergroup', title: '测试群' },
            from: { id: OWNER_ID, is_bot: false, first_name: 'owner' },
            reply_to_message: undefined,
        };
    }
    return contextOf(update, telegram);
};

const sentTextsOf = (telegram: ReturnType<typeof createFakeTelegram>): string[] =>
    telegram.calls
        .filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText')
        .map((call) => String(call.payload.text ?? ''));

const results: CaseResult[] = [];

results.push(
    await runCase('media-hint maps English failure strings to Chinese without leaking English', async () => {
        expect(
            formatMediaFailureForUser('a video — too large to process, you cannot see it') ===
                '视频：文件过大，超出处理上限',
            'oversized video maps to Chinese'
        );
        expect(
            formatMediaFailureForUser('a file: archive.zip, application/zip — file type not supported, you cannot see it') ===
                '文件（archive.zip）：不支持的文件类型',
            'unsupported document preserves filename in Chinese'
        );
        expect(
            formatMediaFailureForUser('a picture — failed to download, you cannot see it') ===
                '图片：下载失败',
            'download failure maps to Chinese'
        );
        expect(
            formatMediaFailureForUser('an animated sticker (a short video clip, pack emoji: 😄) — failed to render, you cannot see it') ===
                '动态贴纸：渲染失败',
            'render failure maps to Chinese'
        );
        expect(
            formatMediaFailureForUser('a photo — recovered from history, the file itself is no longer available') ===
                '图片：历史消息中的文件已不可用',
            'backfilled missing media maps to Chinese'
        );
        expect(
            formatMediaFailureForUser('a picture (live photo)', { timedOut: true }) ===
                '实况图片：下载超时',
            'timeout maps to Chinese'
        );
        expect(
            formatMediaFailureForUser('a voice message, 8s — some unexpected error') ===
                '语音消息：获取失败',
            'unknown failure suffix falls back cleanly without English'
        );
        expect(
            !isFailedMediaHint('an animated sticker (a still frame only — the animation could not be rendered, pack emoji: 😄)'),
            'still-frame fallback hint is not treated as total failure'
        );
        expect(
            !isFailedMediaHint('a file: notes.md, text/markdown'),
            'bot file mediaHint without failure suffix is not treated as failure'
        );
        expect(
            !isFailedMediaHint('a widget'),
            'bot widget mediaHint is not treated as failure'
        );
    })
);

results.push(
    await runCase('slow in-flight media failure edits the wait notice into a Chinese report while keeping model mediaHint', async () => {
        const stub = await startChatCompletionStub(stubServer, '知道了');
        const telegram = createFakeTelegram();
        const messageId = takeMessageId();
        await seedUserMessage({
            messageId,
            text: '@AfterSchoolTeatimeBot 看看这个视频',
            mediaHint: 'a video',
        });

        addAsyncFileSaveTask(CHAT, messageId, 'slow-fail');
        setTimeout(() => {
            void db.Message.update(
                { mediaHint: 'a video — too large to process, you cannot see it' },
                { where: { chatId: CHAT, messageId } }
            ).finally(() => {
                removeAsyncFileSaveTask(CHAT, messageId, 'slow-fail');
            });
        }, 700);

        await quietly(() => handleReply(replyCtx(messageId, '@AfterSchoolTeatimeBot 看看这个视频', telegram), { mention: true }));

        const texts = sentTextsOf(telegram);
        expect(
            texts.some((text) => text.includes('⏳ 正在获取消息中的媒体')),
            `wait notice was posted (got ${JSON.stringify(texts)})`
        );
        const failureNotice = texts.find((text) => text.includes('⚠️ 以下媒体获取失败'));
        expect(
            failureNotice !== undefined &&
                failureNotice.includes('• 视频：文件过大，超出处理上限') &&
                !failureNotice.includes('too large to process') &&
                !failureNotice.includes('a video'),
            `failure notice uses Chinese without leaking English (got ${JSON.stringify(failureNotice)})`
        );

        const requestBody = JSON.stringify(stub.requests[0] ?? {});
        expect(
            requestBody.includes('[sent a video — too large to process, you cannot see it]'),
            'model context still receives the original English mediaHint'
        );
        await stub.close();
    })
);

results.push(
    await runCase('fast-settling media failure inside the 500ms grace window still notifies the user', async () => {
        const stub = await startChatCompletionStub(stubServer, '好的');
        const telegram = createFakeTelegram();
        const messageId = takeMessageId();
        await seedUserMessage({
            messageId,
            text: '@AfterSchoolTeatimeBot 分析这个压缩包',
            mediaHint: 'a file: bundle.zip, application/zip',
        });

        addAsyncFileSaveTask(CHAT, messageId, 'fast-fail');
        setTimeout(() => {
            void db.Message.update(
                { mediaHint: 'a file: bundle.zip, application/zip — file type not supported, you cannot see it' },
                { where: { chatId: CHAT, messageId } }
            ).finally(() => {
                removeAsyncFileSaveTask(CHAT, messageId, 'fast-fail');
            });
        }, 40);

        await quietly(() => handleReply(replyCtx(messageId, '@AfterSchoolTeatimeBot 分析这个压缩包', telegram), { mention: true }));

        const texts = sentTextsOf(telegram);
        expect(
            !texts.some((text) => text.includes('⏳ 正在获取消息中的媒体')),
            'fast-settling task skips the transient downloading notice'
        );
        const failureNotice = texts.find((text) => text.includes('⚠️ 以下媒体获取失败'));
        expect(
            failureNotice !== undefined &&
                failureNotice.includes('• 文件（bundle.zip）：不支持的文件类型') &&
                !failureNotice.includes('file type not supported'),
            `fast failure still sends Chinese failure notice (got ${JSON.stringify(failureNotice)})`
        );
        await stub.close();
    })
);

results.push(
    await runCase('replying to an already-persisted failed media message emits a Chinese notice', async () => {
        const stub = await startChatCompletionStub(stubServer, '我没看到图片');
        const telegram = createFakeTelegram();
        const failedPhotoId = takeMessageId();
        const triggerId = takeMessageId();

        await seedUserMessage({
            messageId: failedPhotoId,
            text: '看这张图',
            mediaHint: 'a picture — failed to download, you cannot see it',
        });
        await seedUserMessage({
            messageId: triggerId,
            text: '@AfterSchoolTeatimeBot 图里是什么',
            replyToId: failedPhotoId,
        });

        await quietly(() =>
            handleReply(replyCtx(triggerId, '@AfterSchoolTeatimeBot 图里是什么', telegram, failedPhotoId), { mention: true })
        );

        const texts = sentTextsOf(telegram);
        const failureNotice = texts.find((text) => text.includes('⚠️ 以下媒体获取失败'));
        expect(
            failureNotice !== undefined &&
                failureNotice.includes('• 图片：下载失败') &&
                !failureNotice.includes('failed to download'),
            `persisted failed reply target emits Chinese notice (got ${JSON.stringify(failureNotice)})`
        );
        const requestBody = JSON.stringify(stub.requests[0] ?? {});
        expect(
            requestBody.includes('[sent a picture — failed to download, you cannot see it]'),
            'model still gets the English mediaHint on the persisted reply target'
        );
        await stub.close();
    })
);

results.push(
    await runCase('no false notice for bot files, valid media, or distant failed ancestors', async () => {
        const stub = await startChatCompletionStub(stubServer, '收到');
        const telegram = createFakeTelegram();

        // 1) Bot-sent file row (mediaHint without failure suffix, fileUniqueId null)
        const botFileId = takeMessageId();
        const replyToBotFileId = takeMessageId();
        await seedUserMessage({
            messageId: botFileId,
            fromBotSelf: true,
            text: '附件已生成',
            mediaHint: 'a file: summary.md, text/markdown',
        });
        await seedUserMessage({
            messageId: replyToBotFileId,
            text: '@AfterSchoolTeatimeBot 谢谢',
            replyToId: botFileId,
        });
        await quietly(() =>
            handleReply(replyCtx(replyToBotFileId, '@AfterSchoolTeatimeBot 谢谢', telegram, botFileId), { mention: true })
        );

        // 2) Distant failed ancestor (grandparent), direct reply target is plain text
        const oldFailedId = takeMessageId();
        const middleTextId = takeMessageId();
        const latestTriggerId = takeMessageId();
        await seedUserMessage({
            messageId: oldFailedId,
            text: '早先的视频',
            mediaHint: 'a video — too large to process, you cannot see it',
        });
        await seedUserMessage({
            messageId: middleTextId,
            text: '中间那条文字消息',
            replyToId: oldFailedId,
        });
        await seedUserMessage({
            messageId: latestTriggerId,
            text: '@AfterSchoolTeatimeBot 继续聊文字',
            replyToId: middleTextId,
        });
        await quietly(() =>
            handleReply(replyCtx(latestTriggerId, '@AfterSchoolTeatimeBot 继续聊文字', telegram, middleTextId), { mention: true })
        );

        const texts = sentTextsOf(telegram);
        expect(
            !texts.some((text) => text.includes('⚠️ 以下媒体获取失败')),
            `no false media failure notice was sent (got ${JSON.stringify(texts)})`
        );
        await stub.close();
    })
);

await stubServer.close();
endOpenReplies();
reportResults(results);
