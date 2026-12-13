/**
 * Offline cases for a finalization whose version cannot be stored (the write
 * lock held past its timeout, a full disk).
 *
 * - The session still leaves activeSessions and its in-flight marks, and the
 *   stored response does not stay PROCESSING: the stop button, the startup
 *   repair and deploy:check would all read it as a reply still being written.
 * - The three rows of a version (bot_responses, message_media, the bot's
 *   telegram_messages row) commit together: a failing last write leaves the
 *   first two as they were.
 * - The reply still gets its last visible edit, with 重试 for buttons, on the
 *   normal final path and on the error path, even when the database refuses
 *   the best-effort mark as well.
 * - A finalization that stores its version is unchanged.
 *
 * Every case drives the real `processStream` / `sendFinalResponse` /
 * `handleResponseError` against the fake Telegram API and a scratch database;
 * the failing writes are stand-ins installed on the model for one call only.
 *
 * Run: pnpm test:offline finalize-persist-failure
 */
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import {
    contextOf,
    createFakeTelegram,
    endOpenReplies,
    messageUpdate,
    quietly,
    trackReply,
    type FakeTelegram,
} from './fake-telegram.mts';
import type { StreamChunk } from '../../src/ai/types.js';

type ChatContext = import('../../src/reply/response-handler.js').ChatContext;

const db = await setupOfflineDb();
const responseHandler = await import('../../src/reply/response-handler.js');
const dbIndex = await import('../../src/db/index.js');
const { getActiveSession, persistFailedButtonStateOf } = await import('../../src/services/bot-message-service.js');
const { getRepliesInFlight, isBotReplyInFlight } = await import('../../src/state.js');
const { buildResponseButtons } = await import('../../src/telegram/response-buttons.js');

const { BotResponse, ButtonState } = dbIndex;
const { Message } = db;

const USER_ID = 603421700;
const MODEL = 'gemini-4-argon';
const ANSWER = '这是一条很短的回答。';

let nextChatId = -1009944000000;
const nextChat = (): number => (nextChatId -= 1);

const json = (value: unknown): string => JSON.stringify(value);

const RETRY_ONLY_MARKUP = json(buildResponseButtons(ButtonState.RETRY_ONLY));

// ---------------------------------------------------------------------------
// Failing writes
// ---------------------------------------------------------------------------

/** The error a locked database surfaces with */
const lockedDatabase = (): Error => new Error('SQLITE_BUSY: database is locked');

/**
 * Run `body` while `target[method]` throws. The method is inherited (from
 * Sequelize's Model), so the stand-in is an own property, deleted afterwards.
 */
const withFailing = async <T,>(target: object, method: string, body: () => Promise<T>): Promise<{ result: T; calls: number }> => {
    if (Object.prototype.hasOwnProperty.call(target, method)) throw new Error(`offline: ${method} is already an own property`);
    let calls = 0;
    Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        value: async (): Promise<never> => {
            calls += 1;
            throw lockedDatabase();
        },
    });
    try {
        return { result: await body(), calls };
    } finally {
        Reflect.deleteProperty(target, method);
    }
};

/** The bot's telegram_messages row cannot be written: insert and update both fail */
const withFailingBotRow = async <T,>(body: () => Promise<T>): Promise<{ result: T; calls: number }> => {
    const inner = await withFailing(Message, 'create', () => withFailing(Message.prototype, 'save', body));
    return { result: inner.result.result, calls: inner.calls + inner.result.calls };
};

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

interface OpenedReply {
    readonly telegram: FakeTelegram;
    readonly chatId: number;
    readonly userMessageId: number;
    readonly chatContext: ChatContext;
}

const openReply = async (): Promise<OpenedReply> => {
    const telegram = createFakeTelegram();
    const chatId = nextChat();
    const userMessageId = takeMessageId();
    const ctx = contextOf(messageUpdate({ chatId, messageId: userMessageId, userId: USER_ID, text: '问个问题' }), telegram);
    const chatContext = await quietly(() => responseHandler.createChatContext(ctx, { model: MODEL }));
    if (chatContext === null) throw new Error('offline: no chat context');
    trackReply(chatContext);
    return { telegram, chatId, userMessageId, chatContext };
};

const answerStream = (chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> => ({
    async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
    },
});

const streamAnswer = async (opened: OpenedReply) =>
    quietly(() =>
        responseHandler.processStream(answerStream([{ type: 'text', content: ANSWER }, { type: 'done' }]), opened.chatContext, 0)
    );

/** The last edit of the reply's first message */
const lastEditOf = (opened: OpenedReply) => {
    const firstMessageId = opened.chatContext.session.firstMessageId;
    return opened.telegram.callsOf('editMessageText').filter((call) => call.payload.message_id === firstMessageId).at(-1);
};

const storedResponseOf = (opened: OpenedReply) =>
    dbIndex.getBotResponse(opened.chatId, opened.chatContext.session.firstMessageId);

/** Neither the session nor any in-flight mark of the reply is left */
const expectReleased = (opened: OpenedReply): void => {
    const { session } = opened.chatContext;
    expect(getActiveSession(opened.chatId, session.firstMessageId) === null, 'the session left activeSessions');
    expect(!isBotReplyInFlight(opened.chatId, session.firstMessageId), 'the reply is no longer marked in flight');
    expect(!getRepliesInFlight(opened.chatId).includes(opened.userMessageId), 'the question is no longer marked as being answered');
};

const results: CaseResult[] = [];

results.push(
    await runCase('persist throws -> final edit with retry button, session removed', async () => {
        const opened = await openReply();
        const response = await streamAnswer(opened);
        const { calls } = await withFailingBotRow(() =>
            quietly(() => responseHandler.sendFinalResponse(opened.chatContext, response))
        );
        expect(calls >= 1, `the bot row write was attempted (got ${calls})`);

        const edit = lastEditOf(opened);
        expect(edit?.payload.text === ANSWER, `the answer is still shown (got ${json(edit?.payload.text)})`);
        expect(
            json(edit?.payload.reply_markup) === RETRY_ONLY_MARKUP,
            `with 重试 instead of no buttons (got ${json(edit?.payload.reply_markup)})`
        );
        expectReleased(opened);

        const stored = await storedResponseOf(opened);
        expect(stored?.getVersions().length === 0, `the version rolled back with the row (got ${stored?.getVersions().length})`);
        expect(stored?.buttonState === ButtonState.RETRY_ONLY, `the stored response is not left PROCESSING (got ${stored?.buttonState})`);
    })
);

results.push(
    await runCase('a failing bot row rolls back the version and the picture rows', async () => {
        const opened = await openReply();
        const { session } = opened.chatContext;
        // Pictures of an earlier version: a stored version replaces them whole
        const earlierMedia = [{ ordinal: 1, mediaKey: 'offline-earlier-picture', mimeType: 'image/png', sizeBytes: 4, placement: 'attachment' as const }];
        await dbIndex.replaceMessageMedia(opened.chatId, session.firstMessageId, earlierMedia);
        session.textBuffer = ANSWER;

        let finalizeError: unknown;
        await withFailingBotRow(() =>
            quietly(async () => {
                try {
                    await session.finalize({});
                } catch (error) {
                    finalizeError = error;
                }
            })
        );
        expect(finalizeError instanceof Error && finalizeError.message.includes('SQLITE_BUSY'), 'finalize rejects with the write error');
        const media = await dbIndex.listMessageMedia(opened.chatId, session.firstMessageId);
        expect(json(media.map((item) => item.mediaKey)) === json(['offline-earlier-picture']), `the picture rows are as they were (got ${json(media)})`);
        const stored = await storedResponseOf(opened);
        expect(stored?.getVersions().length === 0, 'no version was added');
        const botRow = await Message.findOne({ where: { chatId: opened.chatId, messageId: session.firstMessageId } });
        expect(botRow === null, 'no bot row was written');
        expectReleased(opened);

        // Finalizing again is a no-op: the session is finalized either way
        await quietly(() => session.finalize({}));
        expect((await storedResponseOf(opened))?.getVersions().length === 0, 'a second finalize stores nothing');
    })
);

results.push(
    await runCase('the error path still shows its error edit with 重试 when the version cannot be stored', async () => {
        const opened = await openReply();
        await streamAnswer(opened);
        await withFailingBotRow(() =>
            quietly(() => responseHandler.handleResponseError(opened.chatContext, new Error('upstream exploded')))
        );
        const edit = lastEditOf(opened);
        expect(typeof edit?.payload.text === 'string' && edit.payload.text.includes(ANSWER), 'the partial answer stays visible');
        expect(
            json(edit?.payload.reply_markup) === RETRY_ONLY_MARKUP,
            `the error edit carries 重试 (got ${json(edit?.payload.reply_markup)})`
        );
        expectReleased(opened);
        expect((await storedResponseOf(opened))?.buttonState === ButtonState.RETRY_ONLY, 'the stored response shows 重试');
    })
);

results.push(
    await runCase('when the database refuses the mark too, the reply still ends with 重试', async () => {
        const opened = await openReply();
        const response = await streamAnswer(opened);
        // bot_responses cannot be saved at all: the version write and the mark both fail
        const { calls } = await withFailing(BotResponse.prototype, 'save', () =>
            quietly(() => responseHandler.sendFinalResponse(opened.chatContext, response))
        );
        expect(calls >= 2, `the version save and the mark were both attempted (got ${calls})`);
        const edit = lastEditOf(opened);
        expect(json(edit?.payload.reply_markup) === RETRY_ONLY_MARKUP, `the final edit carries 重试 (got ${json(edit?.payload.reply_markup)})`);
        expectReleased(opened);
        expect((await storedResponseOf(opened))?.buttonState === ButtonState.PROCESSING, 'the database kept what it had (the startup repair handles it)');
    })
);

results.push(
    await runCase('the error path ends with 重试 even when the database refuses the mark too', async () => {
        const opened = await openReply();
        await streamAnswer(opened);
        // The stored response stays PROCESSING: its buttons would offer the stop button
        await withFailing(BotResponse.prototype, 'save', () =>
            quietly(() => responseHandler.handleResponseError(opened.chatContext, new Error('upstream exploded')))
        );
        const edit = lastEditOf(opened);
        expect(
            json(edit?.payload.reply_markup) === RETRY_ONLY_MARKUP,
            `the error edit carries 重试, not the stored state's buttons (got ${json(edit?.payload.reply_markup)})`
        );
        expectReleased(opened);
        expect((await storedResponseOf(opened))?.buttonState === ButtonState.PROCESSING, 'the database kept what it had');
    })
);

results.push(
    await runCase('an attachment reply gets 重试 on its last message when nothing could be stored', async () => {
        const opened = await openReply();
        const response = await streamAnswer(opened);
        const withFile = {
            ...response,
            files: [{ name: 'notes.md', mimeType: 'text/markdown', data: Buffer.from('# notes\n', 'utf8') }],
        };
        await withFailing(BotResponse.prototype, 'save', () =>
            quietly(() => responseHandler.sendFinalResponse(opened.chatContext, withFile))
        );
        const { session } = opened.chatContext;
        expect(opened.telegram.callsOf('sendDocument').length === 1, 'the attachment went out');
        expect(session.currentMessageId !== session.firstMessageId, 'the attachment is the reply\'s last message');
        const markupEdit = opened.telegram
            .callsOf('editMessageReplyMarkup')
            .filter((call) => call.payload.message_id === session.currentMessageId)
            .at(-1);
        expect(
            json(markupEdit?.payload.reply_markup) === RETRY_ONLY_MARKUP,
            `the attachment carries 重试 (got ${json(markupEdit?.payload.reply_markup)})`
        );
        expectReleased(opened);
    })
);

results.push(
    await runCase('a finalization that stores its version is unchanged', async () => {
        const opened = await openReply();
        const response = await streamAnswer(opened);
        await quietly(() => responseHandler.sendFinalResponse(opened.chatContext, response));
        const edit = lastEditOf(opened);
        expect(edit?.payload.text === ANSWER, 'the answer is shown');
        expect(edit?.payload.reply_markup === undefined, `a clean first reply shows no buttons (got ${json(edit?.payload.reply_markup)})`);
        expectReleased(opened);
        const stored = await storedResponseOf(opened);
        expect(stored?.getVersions().length === 1 && stored.getVersions()[0]?.text === ANSWER, 'the version is stored');
        expect(stored?.buttonState === ButtonState.NONE, `with no buttons (got ${stored?.buttonState})`);
        const botRow = await Message.findOne({ where: { chatId: opened.chatId, messageId: opened.chatContext.session.firstMessageId } });
        expect(botRow?.text === ANSWER && botRow.fromBotSelf, 'and the bot row');
    })
);

results.push(
    await runCase('an unsaved scheduled reply shows no buttons, any other 重试', () => {
        expect(persistFailedButtonStateOf('scheduled') === ButtonState.NONE, 'scheduled: none');
        expect(persistFailedButtonStateOf('chat') === ButtonState.RETRY_ONLY, 'chat: 重试');
    })
);

const { sequelize } = await import('../../src/db/config.js');
await sequelize.close();

endOpenReplies();
reportResults(results);
