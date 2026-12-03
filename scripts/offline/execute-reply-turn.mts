/**
 * Offline regression cases for the unified `executeReplyTurn` pipeline
 * (Batch 2 / design 2026-1203-1040 §5):
 *   1. Retry inside a `/jb` tree preserves `jbPolicy` & `jbSession.model`,
 *      excludes the prior bot reply, and never leaks the `/jb` command line.
 *   2. Failed retry preserves the prior version and sets `buttonState === HAS_VERSIONS`.
 *   3. Aborting a retry mid-stream finalizes cleanly as user-stopped and keeps version 1.
 *   4. Unexpected throw after `createChatContext` / `buildContext` and before `sendMessage`
 *      hits the full-lifecycle safety net (exits `PROCESSING`, stops typing/editor, cleans session).
 *   5. Fresh reply refuses an image-output chat model before media wait and placeholder,
 *      and media wait passes `awaitOcr` according to `!supportsImageInput`.
 *   6. Retry path skips media/OCR wait completely.
 *
 * Run: npx tsx scripts/offline/execute-reply-turn.mts
 */
import type { ServerResponse } from 'node:http';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import {
    callbackUpdate,
    contextOf,
    createFakeTelegram,
    endOpenReplies,
    messageUpdate,
    quietly,
    startChatCompletionStub,
    systemPromptOf,
    waitUntil,
    type FakeTelegram,
} from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';

const OWNER_ID = 4242;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
delete process.env.ALLOWED_CHAT_IDS;

const stubServer = await startStubServer();
process.env.DEEPSEEK_API_URL = `${stubServer.url}/v1`;
process.env.DEEPSEEK_API_KEY = 'offline-stub';

await setupOfflineDb();

const dbIndex = await import('../../src/db/index.js');
const { ChatSettingsRecord } = await import('../../src/db/chatSettingsDTO.js');
const { ModelCatalogEntryRow } = await import('../../src/db/modelCatalogDTO.js');
const { runSchemaMigrations } = await import('../../src/db/schema-migrations.js');
const { GEMINI_IMAGE_MODEL } = await import('../../src/config/models.js');
const { emptyModelCapabilities } = await import('../../src/config/model-capabilities.js');
const { loadModelCatalog } = await import('../../src/services/model-catalog-service.js');
const settingsService = await import('../../src/services/chat-settings-service.js');
const templatesService = await import('../../src/services/prompt-templates-service.js');
const { getActiveSession, stopResponse } = await import('../../src/services/bot-message-service.js');
const {
    addAsyncFileSaveTask,
    removeAsyncFileSaveTask,
    addAsyncOcrTask,
    removeAsyncOcrTask,
} = await import('../../src/state.js');
const { handleReply, handleJbCommand } = await import('../../src/reply/chat-handler.js');
const { handleRetryRequest } = await import('../../src/reply/retry-handler.js');
const { executeReplyTurn } = await import('../../src/reply/execute-reply-turn.js');
const { parseJbCommand } = await import('../../src/reply/commands/jb-command.js');
const { imageChatModelRefusalText } = await import('../../src/reply/image-model-refusal.js');

await runSchemaMigrations();

const OWNER_ACTOR = { userId: OWNER_ID, isOwner: true };
const JB_ALT_MODEL = 'deepseek-jb-alt';
const TEXT_ONLY_MODEL = 'deepseek-text-only';
const POLICY_MARKER = 'JB_RETRY_POLICY_MARKER_42';

// Register two DeepSeek-routed test models: one for `/jb model:` override, one without vision
await ModelCatalogEntryRow.upsert({
    id: JB_ALT_MODEL,
    label: 'DeepSeek JB Alt',
    enabled: 1,
    platform: 'deepseek',
    capabilities: JSON.stringify({
        ...emptyModelCapabilities(),
        schema: 1,
        kind: 'chat',
        vision: true,
        tools: true,
        modalities: { input: ['text', 'image'], output: ['text'] },
    }),
    source: 'manual',
    checkedOn: '2026-12-03',
    confidence: 'high',
});
await ModelCatalogEntryRow.upsert({
    id: TEXT_ONLY_MODEL,
    label: 'DeepSeek Text Only',
    enabled: 1,
    platform: 'deepseek',
    capabilities: JSON.stringify({
        ...emptyModelCapabilities(),
        schema: 1,
        kind: 'chat',
        vision: false,
        tools: true,
        modalities: { input: ['text'], output: ['text'] },
    }),
    source: 'manual',
    checkedOn: '2026-12-03',
    confidence: 'high',
});
await loadModelCatalog();

await templatesService.createPromptTemplate(
    { name: 'policy:retry-test', content: POLICY_MARKER, visibility: 'private', enabled: true },
    OWNER_ACTOR
);

const setChatModel = async (chatId: number, model: string): Promise<void> => {
    await settingsService.updateChatSettings({
        chatId,
        patch: { model },
        actor: OWNER_ACTOR,
    });
};

const saveUserMessage = async (
    chatId: number,
    messageId: number,
    text: string,
    replyToId?: number
): Promise<void> => {
    await dbIndex.saveMessage({
        chatId,
        messageId,
        userId: OWNER_ID,
        date: new Date(),
        userName: 'owner',
        message: text,
        ...(replyToId === undefined ? {} : { replyToId }),
    });
};

const replyCtxOf = (chatId: number, messageId: number, text: string, telegram: FakeTelegram) =>
    contextOf(messageUpdate({ chatId, messageId, userId: OWNER_ID, text }), telegram);

const retryCtxOf = (chatId: number, firstMessageId: number, telegram: FakeTelegram) =>
    contextOf(callbackUpdate({ chatId, messageId: firstMessageId, userId: OWNER_ID, data: 'resp:retry' }), telegram);

const sentTextsOf = (telegram: FakeTelegram): string[] =>
    telegram.calls
        .filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText')
        .map((call) => String(call.payload.text ?? ''));

const sse = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const chunkOf = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    id: 'offline-chunk',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'offline',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
});

const results: CaseResult[] = [];

// Case 1: /jb tree retry preserves jbPolicy & jbSession.model, excludes prior bot reply, no /jb command line
results.push(
    await runCase('case 1: /jb tree retry keeps jbPolicy & jbSession.model, excludes old bot reply and /jb line', async () => {
        const chatId = -8601;
        await setChatModel(chatId, 'deepseek-flash');

        const userMessageId = takeMessageId();
        const commandText = `/jb policy:policy:retry-test model:${JB_ALT_MODEL} 请帮我写一段关于秋天的短文`;
        await saveUserMessage(chatId, userMessageId, commandText);
        const command = parseJbCommand(commandText);
        if (command === null) throw new Error('expected /jb command to parse');

        const firstTelegram = createFakeTelegram();
        const firstStub = await startChatCompletionStub(stubServer, '第一版旧回复_UNIQUE_V1');
        await quietly(() => handleJbCommand(replyCtxOf(chatId, userMessageId, commandText, firstTelegram), command));
        await firstStub.close();

        const initialResponse = await dbIndex.BotResponse.findOne({ where: { chatId, userMessageId } });
        if (!initialResponse) throw new Error('expected initial BotResponse row');
        expect(initialResponse.getVersions().length === 1, 'initial reply saved version 1');

        // finalizeSession already persisted the bot reply row so buildContext would include it
        // unless retry mode excludes botResponse.messageId
        const savedBotRow = await dbIndex.getMessage(chatId, initialResponse.messageId);
        expect(
            savedBotRow?.fromBotSelf === true && savedBotRow.text === '第一版旧回复_UNIQUE_V1',
            `bot message row exists before retry (got ${savedBotRow?.text})`
        );

        const retryTelegram = createFakeTelegram();
        const retryStub = await startChatCompletionStub(stubServer, '第二版新回复_UNIQUE_V2');
        await quietly(() =>
            handleRetryRequest(retryCtxOf(chatId, initialResponse.messageId, retryTelegram), initialResponse.messageId)
        );

        expect(retryStub.requests.length === 1, `retry reached model once (got ${retryStub.requests.length})`);
        const requestBody = retryStub.requests[0] ?? {};
        const serialized = JSON.stringify(requestBody);
        expect(
            requestBody.model === JB_ALT_MODEL,
            `retry kept jbSession.model=${JB_ALT_MODEL} instead of chat default (got ${String(requestBody.model)})`
        );
        expect(
            systemPromptOf(requestBody).includes(POLICY_MARKER),
            'retry system prompt still carries jbPolicy'
        );
        expect(
            serialized.includes('请帮我写一段关于秋天的短文'),
            'retry keeps the stripped user prompt'
        );
        expect(
            !serialized.includes('/jb') && !serialized.includes('policy:policy:retry-test'),
            'retry never leaks the /jb command line'
        );
        expect(
            !serialized.includes('第一版旧回复_UNIQUE_V1'),
            'retry excludes the prior bot reply being retried'
        );

        const updated = await dbIndex.getBotResponse(chatId, initialResponse.messageId);
        const versions = updated?.getVersions() ?? [];
        expect(versions.length === 2, `retry appended version 2 (got ${versions.length})`);
        expect(versions[1]?.text === '第二版新回复_UNIQUE_V2', `version 2 holds new reply (got ${versions[1]?.text})`);
        expect(updated?.buttonState === dbIndex.ButtonState.HAS_VERSIONS, 'buttonState is HAS_VERSIONS');

        await retryStub.close();
    })
);

// Case 2: Failed retry preserves old version and buttonState === HAS_VERSIONS
results.push(
    await runCase('case 2: failed retry keeps version 1 intact and sets buttonState to HAS_VERSIONS', async () => {
        const chatId = -8602;
        await setChatModel(chatId, 'deepseek-flash');

        const userMessageId = takeMessageId();
        await saveUserMessage(chatId, userMessageId, '@AfterSchoolTeatimeBot 讲个笑话');

        const firstTelegram = createFakeTelegram();
        const firstStub = await startChatCompletionStub(stubServer, '稳定的第一版回答');
        await quietly(() =>
            handleReply(replyCtxOf(chatId, userMessageId, '@AfterSchoolTeatimeBot 讲个笑话', firstTelegram), { mention: true })
        );
        await firstStub.close();

        const initial = await dbIndex.BotResponse.findOne({ where: { chatId, userMessageId } });
        if (!initial) throw new Error('expected initial BotResponse');
        expect(initial.buttonState === dbIndex.ButtonState.NONE, 'initial 1-version successful buttonState is NONE');

        // Non-retryable 400 so the attempt fails promptly without backoff loops
        let failRequests = 0;
        stubServer.handle((request, response) => {
            request.resume();
            request.on('end', () => {
                failRequests += 1;
                response.writeHead(400, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'Simulated upstream 400 failure' } }));
            });
        });

        const retryTelegram = createFakeTelegram();
        try {
            await quietly(() =>
                handleRetryRequest(retryCtxOf(chatId, initial.messageId, retryTelegram), initial.messageId)
            );
        } finally {
            stubServer.reset();
        }

        expect(failRequests === 1, `failed retry hit stub once (got ${failRequests})`);
        const after = await dbIndex.getBotResponse(chatId, initial.messageId);
        const versions = after?.getVersions() ?? [];
        expect(versions.length === 2, `failed retry recorded version 2 alongside version 1 (got ${versions.length})`);
        expect(
            versions[0]?.text === '稳定的第一版回答' && versions[0]?.errorMessage === undefined,
            'version 1 is completely preserved'
        );
        expect(
            typeof versions[1]?.errorMessage === 'string' && versions[1].errorMessage.length > 0,
            `version 2 carries errorMessage (got ${String(versions[1]?.errorMessage)})`
        );
        expect(
            after?.buttonState === dbIndex.ButtonState.HAS_VERSIONS,
            `buttonState is HAS_VERSIONS (got ${String(after?.buttonState)})`
        );
        expect(
            getActiveSession(chatId, initial.messageId) === null,
            'active session is cleaned up after retry failure'
        );
    })
);

// Case 3: User abort mid-retry stops cleanly and keeps version 1
results.push(
    await runCase('case 3: aborting a retry mid-stream stops cleanly and keeps version 1', async () => {
        const chatId = -8603;
        await setChatModel(chatId, 'deepseek-flash');

        const userMessageId = takeMessageId();
        await saveUserMessage(chatId, userMessageId, '@AfterSchoolTeatimeBot 写一首长诗');

        const firstTelegram = createFakeTelegram();
        const firstStub = await startChatCompletionStub(stubServer, '第一版完整诗歌');
        await quietly(() =>
            handleReply(replyCtxOf(chatId, userMessageId, '@AfterSchoolTeatimeBot 写一首长诗', firstTelegram), { mention: true })
        );
        await firstStub.close();

        const initial = await dbIndex.BotResponse.findOne({ where: { chatId, userMessageId } });
        if (!initial) throw new Error('expected initial BotResponse');

        // Stream a partial chunk then stay open until the client aborts
        let streamOpened = false;
        const openResponses: ServerResponse[] = [];
        stubServer.handle((request, response) => {
            request.resume();
            request.on('end', () => {
                streamOpened = true;
                openResponses.push(response);
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.write(sse(chunkOf({ role: 'assistant', content: '' })));
                response.write(sse(chunkOf({ content: '重试说到一半...' })));
                response.on('close', () => {
                    if (!response.writableEnded) response.end();
                });
            });
        });

        const retryTelegram = createFakeTelegram();
        const retryPromise = quietly(() =>
            handleRetryRequest(retryCtxOf(chatId, initial.messageId, retryTelegram), initial.messageId)
        );
        try {
            await waitUntil('retry stream to open', () => streamOpened && getActiveSession(chatId, initial.messageId) !== null);
            // Wait until the first text chunk reaches the active session
            await waitUntil(
                'partial chunk to reach session',
                () => (getActiveSession(chatId, initial.messageId)?.textBuffer ?? '').includes('重试说到一半')
            );
            const stopped = await stopResponse(chatId, initial.messageId);
            expect(stopped, 'stopResponse found and aborted the active retry session');
            await retryPromise;
        } finally {
            for (const response of openResponses) {
                if (!response.writableEnded) response.end();
            }
            stubServer.reset();
        }

        const after = await dbIndex.getBotResponse(chatId, initial.messageId);
        const versions = after?.getVersions() ?? [];
        expect(versions.length === 2, `aborted retry saved version 2 (got ${versions.length})`);
        expect(versions[0]?.text === '第一版完整诗歌', 'version 1 stayed untouched');
        expect(
            versions[1]?.wasStoppedByUser === true && versions[1]?.errorMessage === undefined,
            `version 2 marked wasStoppedByUser without error (got ${JSON.stringify(versions[1])})`
        );
        expect(
            versions[1]?.text.includes('重试说到一半'),
            `version 2 kept streamed partial text (got ${String(versions[1]?.text)})`
        );
        expect(after?.buttonState === dbIndex.ButtonState.HAS_VERSIONS, 'buttonState is HAS_VERSIONS');
        expect(getActiveSession(chatId, initial.messageId) === null, 'active session cleaned up');
    })
);

// Case 4: Unexpected throw after createChatContext / buildContext and before sendMessage hits full-lifecycle cleanup
results.push(
    await runCase('case 4: unexpected throw after createChatContext and before sendMessage finalizes cleanly', async () => {
        const chatId = -8604;
        await setChatModel(chatId, 'deepseek-flash');

        const stub = await startChatCompletionStub(stubServer, '不应到达模型');

        // Helper that returns a valid title on the 1st read (buildContext) and throws on the 2nd (buildReplyToolContext)
        const makeThrowingChat = (targetChatId: number, label: string) => {
            let titleReads = 0;
            const chat = { id: targetChatId, type: 'supergroup' as const, title: '' };
            Object.defineProperty(chat, 'title', {
                enumerable: true,
                get: () => {
                    titleReads += 1;
                    if (titleReads === 1) return '测试群';
                    throw new Error(`simulated pre-stream boom (${label})`);
                },
            });
            return chat;
        };

        // 4a. Fresh reply (`kind: 'new'`)
        const newMsgId = takeMessageId();
        await saveUserMessage(chatId, newMsgId, '@AfterSchoolTeatimeBot 测试发流前异常');
        const newTelegram = createFakeTelegram();
        const newUpdate = messageUpdate({ chatId, messageId: newMsgId, userId: OWNER_ID, text: '@AfterSchoolTeatimeBot 测试发流前异常' });
        if (!newUpdate.message) throw new Error('missing message in update');
        newUpdate.message.chat = makeThrowingChat(chatId, 'new');

        await quietly(() =>
            executeReplyTurn({
                ctx: contextOf(newUpdate, newTelegram),
                logTag: 'chat-handler',
                mode: { kind: 'new', userMessageId: newMsgId },
            })
        );

        expect(stub.requests.length === 0, `new turn never called sendMessage (got ${stub.requests.length})`);
        const failedNew = await dbIndex.BotResponse.findOne({ where: { chatId, userMessageId: newMsgId } });
        if (!failedNew) throw new Error('expected BotResponse created before throw');
        expect(
            failedNew.buttonState === dbIndex.ButtonState.RETRY_ONLY,
            `new turn exited PROCESSING to RETRY_ONLY (got ${failedNew.buttonState})`
        );
        expect(
            getActiveSession(chatId, failedNew.messageId) === null,
            'new turn removed active session (typing/editor stopped)'
        );
        const newVersions = failedNew.getVersions();
        expect(
            newVersions.length === 1 && (newVersions[0]?.errorMessage ?? '').includes('simulated pre-stream boom (new)'),
            `new turn persisted the unexpected error (got ${JSON.stringify(newVersions)})`
        );

        // 4b. Retry (`kind: 'retry'`) with an existing version 1
        const retryMsgId = takeMessageId();
        await saveUserMessage(chatId, retryMsgId, '@AfterSchoolTeatimeBot 先正常回答一次');
        const okTelegram = createFakeTelegram();
        await quietly(() =>
            handleReply(replyCtxOf(chatId, retryMsgId, '@AfterSchoolTeatimeBot 先正常回答一次', okTelegram), { mention: true })
        );
        const existing = await dbIndex.BotResponse.findOne({ where: { chatId, userMessageId: retryMsgId } });
        if (!existing) throw new Error('expected baseline BotResponse for retry throw case');
        const requestsBeforeRetry = stub.requests.length;

        const retryTelegram = createFakeTelegram();
        const retryUpdate = callbackUpdate({
            chatId,
            messageId: existing.messageId,
            userId: OWNER_ID,
            data: 'resp:retry',
        });
        if (!retryUpdate.callback_query?.message) throw new Error('missing callback message');
        retryUpdate.callback_query.message.chat = makeThrowingChat(chatId, 'retry');

        await quietly(() =>
            executeReplyTurn({
                ctx: contextOf(retryUpdate, retryTelegram),
                logTag: 'retry-handler',
                mode: { kind: 'retry', botResponse: existing },
            })
        );

        expect(
            stub.requests.length === requestsBeforeRetry,
            'retry turn never called sendMessage after pre-stream throw'
        );
        const failedRetry = await dbIndex.getBotResponse(chatId, existing.messageId);
        expect(
            failedRetry?.buttonState === dbIndex.ButtonState.HAS_VERSIONS,
            `retry turn exited PROCESSING to HAS_VERSIONS (got ${String(failedRetry?.buttonState)})`
        );
        expect(
            getActiveSession(chatId, existing.messageId) === null,
            'retry turn removed active session (typing/editor stopped)'
        );
        const retryVersions = failedRetry?.getVersions() ?? [];
        expect(
            retryVersions.length === 2 &&
                retryVersions[0]?.text === '不应到达模型' &&
                (retryVersions[1]?.errorMessage ?? '').includes('simulated pre-stream boom (retry)'),
            `retry kept version 1 and recorded error in version 2 (got ${JSON.stringify(retryVersions)})`
        );

        await stub.close();
    })
);

// Case 5: Image model refused before media wait & placeholder; media wait passes awaitOcr from supportsImageInput
results.push(
    await runCase('case 5: image model refused before media wait/placeholder; awaitOcr follows supportsImageInput', async () => {
        // 5a. Image-output model stored in chat settings refuses BEFORE media wait and placeholder
        const imageChatId = -8605;
        await ChatSettingsRecord.create({ chatId: imageChatId, model: GEMINI_IMAGE_MODEL, updatedAt: new Date() });
        await settingsService.loadChatSettingsCache();

        const refusedMsgId = takeMessageId();
        await saveUserMessage(imageChatId, refusedMsgId, '@AfterSchoolTeatimeBot 看看图');
        const stub = await startChatCompletionStub(stubServer, '好的');
        const refuseTelegram = createFakeTelegram();

        // If media wait ran before refuseImageChatModel, this pending task would stall or post a wait notice
        addAsyncFileSaveTask(imageChatId, refusedMsgId, 'must-not-wait-on-refusal');
        const refuseStartedAt = Date.now();
        try {
            await quietly(() =>
                handleReply(replyCtxOf(imageChatId, refusedMsgId, '@AfterSchoolTeatimeBot 看看图', refuseTelegram), { mention: true })
            );
        } finally {
            removeAsyncFileSaveTask(imageChatId, refusedMsgId, 'must-not-wait-on-refusal');
        }
        const refuseElapsedMs = Date.now() - refuseStartedAt;

        expect(refuseElapsedMs < 500, `refusal returned immediately without waiting on media (took ${refuseElapsedMs}ms)`);
        const refuseSends = refuseTelegram.callsOf('sendMessage');
        expect(
            refuseSends.length === 1 && refuseSends[0]?.payload.text === imageChatModelRefusalText(GEMINI_IMAGE_MODEL),
            `only the refusal notice was sent (got ${JSON.stringify(refuseSends.map((call) => call.payload.text))})`
        );
        expect(
            refuseTelegram.callsOf('sendChatAction').length === 0 && refuseTelegram.callsOf('editMessageText').length === 0,
            'no typing action or placeholder edit before refusal'
        );
        expect(stub.requests.length === 0, 'no model request on refused image model');

        // 5b-1. Vision model (supportsImageInput === true) does NOT wait for pending OCR
        const ocrChatId = -8606;
        await setChatModel(ocrChatId, 'deepseek-flash');
        const visionMsgId = takeMessageId();
        await saveUserMessage(ocrChatId, visionMsgId, '@AfterSchoolTeatimeBot 图里写了啥');
        const visionTelegram = createFakeTelegram();

        addAsyncOcrTask(ocrChatId, visionMsgId, 'ocr-ignored-by-vision');
        const visionStartedAt = Date.now();
        try {
            await quietly(() =>
                handleReply(replyCtxOf(ocrChatId, visionMsgId, '@AfterSchoolTeatimeBot 图里写了啥', visionTelegram), { mention: true })
            );
        } finally {
            removeAsyncOcrTask(ocrChatId, visionMsgId, 'ocr-ignored-by-vision');
        }
        const visionElapsedMs = Date.now() - visionStartedAt;

        expect(visionElapsedMs < 500, `vision model skipped OCR wait (took ${visionElapsedMs}ms)`);
        expect(
            !sentTextsOf(visionTelegram).some((text) => text.includes('正在识别图片中的文字')),
            'vision model never posted OCR waiting notice'
        );
        expect(stub.requests.length === 1, 'vision model replied normally');

        // 5b-2. Text-only model (supportsImageInput === false) DOES wait for pending OCR
        await setChatModel(ocrChatId, TEXT_ONLY_MODEL);
        const textOnlyMsgId = takeMessageId();
        await saveUserMessage(ocrChatId, textOnlyMsgId, '@AfterSchoolTeatimeBot 帮我读图');
        const textOnlyTelegram = createFakeTelegram();

        addAsyncOcrTask(ocrChatId, textOnlyMsgId, 'ocr-awaited-by-text-only');
        const releaseTimer = setTimeout(() => {
            removeAsyncOcrTask(ocrChatId, textOnlyMsgId, 'ocr-awaited-by-text-only');
        }, 650);
        const textOnlyStartedAt = Date.now();
        try {
            await quietly(() =>
                handleReply(replyCtxOf(ocrChatId, textOnlyMsgId, '@AfterSchoolTeatimeBot 帮我读图', textOnlyTelegram), { mention: true })
            );
        } finally {
            clearTimeout(releaseTimer);
            removeAsyncOcrTask(ocrChatId, textOnlyMsgId, 'ocr-awaited-by-text-only');
        }
        const textOnlyElapsedMs = Date.now() - textOnlyStartedAt;

        expect(textOnlyElapsedMs >= 600, `text-only model waited for OCR to settle (took ${textOnlyElapsedMs}ms)`);
        expect(
            sentTextsOf(textOnlyTelegram).some((text) => text.includes('⏳ 正在识别图片中的文字，请稍候…')),
            `text-only model posted OCR waiting notice (got ${JSON.stringify(sentTextsOf(textOnlyTelegram))})`
        );
        expect(
            textOnlyTelegram.callsOf('deleteMessage').length >= 1,
            'OCR waiting notice was deleted once OCR settled'
        );
        expect(stub.requests.length === 2, 'text-only model replied after OCR settled');

        await stub.close();
    })
);

// Case 6: Retry path skips media and OCR waiting completely
results.push(
    await runCase('case 6: retry path skips pending media and OCR waits', async () => {
        const chatId = -8607;
        await setChatModel(chatId, TEXT_ONLY_MODEL);

        const userMessageId = takeMessageId();
        await saveUserMessage(chatId, userMessageId, '@AfterSchoolTeatimeBot 回答这个问题');

        const firstTelegram = createFakeTelegram();
        const firstStub = await startChatCompletionStub(stubServer, '初版回复');
        await quietly(() =>
            handleReply(replyCtxOf(chatId, userMessageId, '@AfterSchoolTeatimeBot 回答这个问题', firstTelegram), { mention: true })
        );
        await firstStub.close();

        const initial = await dbIndex.BotResponse.findOne({ where: { chatId, userMessageId } });
        if (!initial) throw new Error('expected initial BotResponse');

        // Both a file save task and an OCR task are pending on the trigger message
        addAsyncFileSaveTask(chatId, userMessageId, 'retry-must-not-wait-file');
        addAsyncOcrTask(chatId, userMessageId, 'retry-must-not-wait-ocr');

        const retryTelegram = createFakeTelegram();
        const retryStub = await startChatCompletionStub(stubServer, '重试不等待媒体');
        const startedAt = Date.now();
        try {
            await quietly(() =>
                handleRetryRequest(retryCtxOf(chatId, initial.messageId, retryTelegram), initial.messageId)
            );
        } finally {
            removeAsyncFileSaveTask(chatId, userMessageId, 'retry-must-not-wait-file');
            removeAsyncOcrTask(chatId, userMessageId, 'retry-must-not-wait-ocr');
            await retryStub.close();
        }
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs < 500, `retry completed immediately without waiting on media/OCR (took ${elapsedMs}ms)`);
        expect(
            !sentTextsOf(retryTelegram).some((text) => text.includes('⏳ 正在获取') || text.includes('⏳ 正在识别')),
            'retry never posted any media or OCR wait notice'
        );
        expect(retryStub.requests.length === 1, 'retry called the model once');
        const updated = await dbIndex.getBotResponse(chatId, initial.messageId);
        expect(updated?.getVersions()[1]?.text === '重试不等待媒体', 'retry saved version 2');
    })
);

await stubServer.close();
endOpenReplies();
reportResults(results);
