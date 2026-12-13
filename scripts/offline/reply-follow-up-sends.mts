/**
 * Offline cases for the sends that follow a reply's first message, and for
 * what a stop hands over to them.
 *
 * - A question deleted while the bot answers (the user withdrew it, an admin or
 *   an anti-spam bot removed it): continuations, overflow chunks and the
 *   picture still go out, as standalone messages (`allow_sending_without_reply`).
 *   The placeholder alone stays strict: a question withdrawn before it went out
 *   gets no reply at all.
 * - A continuation Telegram refuses for another reason ends the reply as an
 *   error, not as a short reply stored as finished.
 * - A stop that reaches the stream as its error (the SDK's Aborted) delivers
 *   the pictures with the flags the model gave them: a spoiler stays blurred, a
 *   sticker stays a sticker.
 *
 * Every case drives the real `processStream` / `sendFinalResponse` /
 * `handleResponseError` against the fake Telegram API and a scratch database.
 *
 * Run: pnpm test:offline reply-follow-up-sends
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
    type TelegramCall,
    type TelegramRefusal,
} from './fake-telegram.mts';
import type { StreamChunk } from '../../src/ai/types.js';

type ChatContext = import('../../src/reply/response-handler.js').ChatContext;

const db = await setupOfflineDb();
const responseHandler = await import('../../src/reply/response-handler.js');
const dbIndex = await import('../../src/db/index.js');
const { CONTINUATION_PLACEHOLDER } = await import('../../src/shared/reply-copy.js');
const { buildErrorLine } = await import('../../src/telegram/formatters/error-display.js');
const { formatErrorForUser } = await import('../../src/shared/errors.js');

const USER_ID = 603421700;
/** The reply's model; nothing here depends on which one */
const MODEL = 'gemini-4-argon';

/** A PNG's first bytes: enough for the mime sniff the image delivery does */
const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=',
    'base64'
);

/** Telegram's answer to a strict reply whose target is gone */
const REPLIED_NOT_FOUND: TelegramRefusal = {
    error_code: 400,
    description: 'Bad Request: message to be replied not found',
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One chat per reply: the edit coordinator paces calls per chat */
let nextChatId = -1009955000000;
const nextChat = (): number => (nextChatId -= 1);

const json = (value: unknown): string => JSON.stringify(value);

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const replyParametersOf = (call: TelegramCall | undefined): Record<string, unknown> =>
    asRecord(call?.payload.reply_parameters);

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

const textChunk = (content: string): StreamChunk => ({ type: 'text', content });

/** Three paragraphs, past one streaming message: the answer opens a continuation */
const LONG_PARAGRAPHS: readonly string[] = Array.from(
    { length: 3 },
    (_, index) => `第 ${index + 1} 段：${'内容很长。'.repeat(300)}`
);
const LONG_ANSWER = LONG_PARAGRAPHS.join('\n\n');
const longAnswerChunks = (): StreamChunk[] =>
    LONG_PARAGRAPHS.map((paragraph, index) => textChunk(index === 0 ? paragraph : `\n\n${paragraph}`));

interface ScriptedStream {
    readonly chunks: readonly StreamChunk[];
    /** Runs after the last chunk was taken, before the stream ends or throws */
    readonly beforeEnd?: () => void;
    readonly failure?: Error;
}

interface CountedStream {
    readonly stream: AsyncIterable<StreamChunk>;
    /** How many chunks the consumer asked for */
    readonly pulled: () => number;
}

const scriptedStream = (script: ScriptedStream): CountedStream => {
    let pulled = 0;
    return {
        stream: {
            async *[Symbol.asyncIterator]() {
                for (const chunk of script.chunks) {
                    // The update throttle compares whole milliseconds
                    await sleep(2);
                    pulled += 1;
                    yield chunk;
                }
                script.beforeEnd?.();
                if (script.failure !== undefined) throw script.failure;
            },
        },
        pulled: () => pulled,
    };
};

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

interface OpenedReply {
    readonly telegram: FakeTelegram;
    readonly chatId: number;
    readonly userMessageId: number;
    /** Messages gone from the chat: a strict reply to one of them is refused */
    readonly deletedMessages: Set<number>;
    /** Every call Telegram refused */
    readonly refused: TelegramCall[];
    readonly chatContext: ChatContext | null;
}

interface OpenOptions {
    /** The question is gone before the placeholder goes out */
    readonly questionDeletedBeforeStart?: boolean;
    /** A refusal for another reason */
    readonly refuseAlso?: (call: TelegramCall) => TelegramRefusal | null;
}

/** What Telegram does with a reply to a deleted message: refused unless it may go without it */
const deletedTargetRefusal = (call: TelegramCall, deletedMessages: ReadonlySet<number>): TelegramRefusal | null => {
    const replyParameters = replyParametersOf(call);
    const target = replyParameters.message_id;
    if (typeof target !== 'number' || !deletedMessages.has(target)) return null;
    return replyParameters.allow_sending_without_reply === true ? null : REPLIED_NOT_FOUND;
};

const openReply = async (options: OpenOptions = {}): Promise<OpenedReply> => {
    const deletedMessages = new Set<number>();
    const refused: TelegramCall[] = [];
    const telegram = createFakeTelegram({
        refuse: (call) => {
            const refusal = deletedTargetRefusal(call, deletedMessages) ?? options.refuseAlso?.(call) ?? null;
            if (refusal !== null) refused.push(call);
            return refusal;
        },
    });
    const chatId = nextChat();
    const userMessageId = takeMessageId();
    if (options.questionDeletedBeforeStart === true) deletedMessages.add(userMessageId);
    const ctx = contextOf(
        messageUpdate({ chatId, messageId: userMessageId, userId: USER_ID, text: '问个问题' }),
        telegram
    );
    const chatContext = await quietly(() => responseHandler.createChatContext(ctx, { model: MODEL }));
    if (chatContext !== null) trackReply(chatContext);
    return { telegram, chatId, userMessageId, deletedMessages, refused, chatContext };
};

const chatContextOf = (opened: OpenedReply): ChatContext => {
    if (opened.chatContext === null) throw new Error('offline: no chat context');
    return opened.chatContext;
};

/** Stream, then deliver the final as the chat handler does (the error path on a throw) */
const runReply = async (opened: OpenedReply, stream: AsyncIterable<StreamChunk>): Promise<void> => {
    const chatContext = chatContextOf(opened);
    await quietly(async () => {
        try {
            const response = await responseHandler.processStream(stream, chatContext, 0);
            await responseHandler.sendFinalResponse(chatContext, response);
        } catch (error) {
            await responseHandler.handleResponseError(
                chatContext,
                error instanceof Error ? error : new Error(String(error))
            );
        }
    });
};

const latestVersionOf = async (opened: OpenedReply) => {
    const firstMessageId = chatContextOf(opened).session.firstMessageId;
    return (await dbIndex.getBotResponse(opened.chatId, firstMessageId))?.getVersions().at(-1);
};

const results: CaseResult[] = [];

// ---------------------------------------------------------------------------
// A deleted question
// ---------------------------------------------------------------------------

results.push(
    await runCase('a question deleted while the answer streams: the continuation and the picture still go out, standalone', async () => {
        const opened = await openReply();
        const { telegram, userMessageId } = opened;
        // The placeholder is out; then the question disappears
        opened.deletedMessages.add(userMessageId);
        const chunks: StreamChunk[] = [
            ...longAnswerChunks(),
            { type: 'image', imageData: PNG_BYTES, imageCaption: '配图' },
            { type: 'done' },
        ];
        const counted = scriptedStream({ chunks });
        await runReply(opened, counted.stream);

        expect(
            opened.refused.length === 0,
            `Telegram refused nothing (got ${json(opened.refused.map((call) => call.method))})`
        );
        const [placeholder] = telegram.callsOf('sendMessage');
        expect(
            json(replyParametersOf(placeholder)) === json({ message_id: userMessageId }),
            `the placeholder replied strictly, before the question was gone (got ${json(replyParametersOf(placeholder))})`
        );
        const followUp = json({ message_id: userMessageId, allow_sending_without_reply: true });
        const continuations = telegram
            .callsOf('sendMessage')
            .filter((call) => call.payload.text === CONTINUATION_PLACEHOLDER);
        expect(continuations.length >= 1, `the answer opened a continuation (got ${continuations.length})`);
        expect(
            continuations.every((call) => json(replyParametersOf(call)) === followUp),
            `each continuation may go out without the question (got ${json(continuations.map(replyParametersOf))})`
        );
        const photos = telegram.callsOf('sendPhoto');
        expect(
            photos.length === 1 && json(replyParametersOf(photos[0])) === followUp,
            `the picture went out, without the question too (got ${json(photos.map(replyParametersOf))})`
        );
        expect(counted.pulled() === chunks.length, `the whole answer was generated (pulled ${counted.pulled()} of ${chunks.length})`);

        const version = await latestVersionOf(opened);
        expect(version?.text === LONG_ANSWER, `the stored text is the whole answer (got ${version?.text.length} chars)`);
        expect(
            version !== undefined && version.errorMessage === undefined && version.wasStoppedByUser !== true,
            `a finished reply (got ${json({ error: version?.errorMessage, stopped: version?.wasStoppedByUser })})`
        );
        expect(version?.media?.length === 1, `the delivered picture is stored (got ${version?.media?.length})`);
    })
);

results.push(
    await runCase('a question withdrawn before the placeholder: no reply starts', async () => {
        const opened = await openReply({ questionDeletedBeforeStart: true });
        const sends = opened.telegram.callsOf('sendMessage');
        expect(opened.chatContext === null, 'no chat context, so no model call');
        expect(
            sends.length === 1 && json(replyParametersOf(sends[0])) === json({ message_id: opened.userMessageId }),
            `only the strict placeholder was tried (got ${json(sends.map(replyParametersOf))})`
        );
        expect(opened.refused.length === 1, `and Telegram refused it (got ${opened.refused.length})`);
    })
);

results.push(
    await runCase('a continuation Telegram refuses for another reason ends the reply as an error, not as a finished one', async () => {
        const opened = await openReply({
            refuseAlso: (call) =>
                call.method === 'sendMessage' && call.payload.text === CONTINUATION_PLACEHOLDER
                    ? { error_code: 400, description: 'Bad Request: not enough rights to send text messages to the chat' }
                    : null,
        });
        const chunks: StreamChunk[] = [...longAnswerChunks(), { type: 'done' }];
        const counted = scriptedStream({ chunks });
        await runReply(opened, counted.stream);

        expect(opened.refused.length === 1, `the continuation was refused once (got ${opened.refused.length})`);
        expect(counted.pulled() < chunks.length, `the stream ended there (pulled ${counted.pulled()} of ${chunks.length})`);
        const version = await latestVersionOf(opened);
        expect(
            version?.errorMessage === 'Failed to create a continuation message',
            `the version records the failure (got ${json(version?.errorMessage)})`
        );
        expect(
            version !== undefined && version.text.length > 0 && LONG_ANSWER.startsWith(version.text),
            `and keeps the text generated so far (got ${version?.text.length} chars)`
        );
        const firstMessageId = chatContextOf(opened).session.firstMessageId;
        const lastEdit = opened.telegram
            .callsOf('editMessageText')
            .filter((call) => call.payload.message_id === firstMessageId)
            .at(-1);
        const errorLine = buildErrorLine(formatErrorForUser(new Error('Failed to create a continuation message'))).text;
        const shown = typeof lastEdit?.payload.text === 'string' ? lastEdit.payload.text : '';
        expect(shown.endsWith(errorLine), `the message says the reply failed (got …${json(shown.slice(-40))})`);
    })
);

// ---------------------------------------------------------------------------
// A stop that reaches the stream as its error
// ---------------------------------------------------------------------------

/** A reply whose stream hands over a picture, then is stopped: the SDK throws Aborted */
const stopAfterPicture = async (picture: StreamChunk): Promise<OpenedReply> => {
    const opened = await openReply();
    const session = chatContextOf(opened).session;
    await runReply(
        opened,
        scriptedStream({
            chunks: [textChunk('图来了。'), picture],
            beforeEnd: () => session.streamController.abort(),
            failure: new Error('Aborted'),
        }).stream
    );
    return opened;
};

results.push(
    await runCase('a stop after a spoiler picture still sends it under the spoiler', async () => {
        const opened = await stopAfterPicture({
            type: 'image',
            imageData: PNG_BYTES,
            imageCaption: '剧透',
            imageSpoiler: true,
        });
        const photos = opened.telegram.callsOf('sendPhoto');
        expect(
            photos.length === 1 && photos[0]?.payload.has_spoiler === true,
            `the picture went out blurred (got ${json(photos.map((call) => call.payload.has_spoiler))})`
        );
        const version = await latestVersionOf(opened);
        expect(
            version?.wasStoppedByUser === true && version.media?.length === 1,
            `the reply is stored as stopped, with its picture (got ${json(version?.media?.length)})`
        );
    })
);

results.push(
    await runCase('a stop after a picture meant as a sticker still sends it as a sticker', async () => {
        const opened = await stopAfterPicture({ type: 'image', imageData: PNG_BYTES, imageAsSticker: true });
        const stickers = opened.telegram.callsOf('sendSticker');
        const photos = opened.telegram.callsOf('sendPhoto');
        expect(
            stickers.length === 1 && photos.length === 0,
            `a sticker, not a photo (got ${stickers.length} stickers, ${photos.length} photos)`
        );
        const version = await latestVersionOf(opened);
        expect(version?.wasStoppedByUser === true, 'the reply is stored as stopped');
    })
);

const { sequelize } = await import('../../src/db/config.js');
await sequelize.close();
void db;

// The replies' spinner and typing timers still run: without this the file would not end on its own
endOpenReplies();
reportResults(results);
