/**
 * Offline cases for the edit coordinator.
 *
 * The time scale of the Telegram call pacing: the harness runs the pacing a
 * hundred times faster so the suite does not wait out real 500ms gaps. These
 * cases pin the two things that makes safe: a scale really shortens the gap,
 * and a broken value (empty, not a number, zero) falls back to production
 * pacing instead of switching it off.
 *
 * Rich states (rich_message markdown): a different format is a change even
 * with the same string, a refusal goes back to the submitter once and is
 * never degraded to entities, a 429 is retried and "not modified" settles.
 *
 * Gone messages (deleted mid-stream, uneditable, bot removed): the first
 * refusal is the only call; later submits resolve false without calling
 * Telegram, an entity state is not degraded first, and a streaming editor's
 * spinner stops.
 *
 * Run: pnpm test:offline edit-coordinator
 */
import { GrammyError } from 'grammy';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { createFakeTelegram, type TelegramCall, type TelegramRefusal } from './fake-telegram.mts';

const { isMessageGone, isMessageGoneError, parseTimeScale, primeSentState, runApiCall, submitEdit } = await import(
    '../../src/telegram/edit-coordinator.js'
);
const { createStreamingEditor } = await import('../../src/telegram/streaming-editor.js');

/** Production gap between two calls in the same chat */
const BURST_INTERVAL_MS = 500;

/** Wall time of two back-to-back calls in a chat nothing else has used */
const timeTwoCalls = async (chatId: number): Promise<number> => {
    const startedAt = performance.now();
    await runApiCall(chatId, async () => undefined);
    await runApiCall(chatId, async () => undefined);
    return performance.now() - startedAt;
};

const withTimeScale = async <T,>(value: string | undefined, body: () => Promise<T>): Promise<T> => {
    const previous = process.env.EDIT_COORDINATOR_TIME_SCALE;
    if (value === undefined) delete process.env.EDIT_COORDINATOR_TIME_SCALE;
    else process.env.EDIT_COORDINATOR_TIME_SCALE = value;
    try {
        return await body();
    } finally {
        if (previous === undefined) delete process.env.EDIT_COORDINATOR_TIME_SCALE;
        else process.env.EDIT_COORDINATOR_TIME_SCALE = previous;
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('a finite positive scale is used as given', () => {
        expect(parseTimeScale('0.01') === 0.01, 'a fraction');
        expect(parseTimeScale('2') === 2, 'a value above one');
    })
);

results.push(
    await runCase('any other value keeps production pacing', () => {
        for (const raw of [undefined, '', '   ', 'abc', '0', '-1', 'Infinity', 'NaN']) {
            expect(parseTimeScale(raw) === 1, `${JSON.stringify(raw)} means 1`);
        }
    })
);

results.push(
    await runCase('the harness scale shortens the gap between two calls', async () => {
        expect(process.env.EDIT_COORDINATOR_TIME_SCALE === '0.01', 'the harness set the scale on import');
        const elapsedMs = await timeTwoCalls(880001);
        expect(elapsedMs < BURST_INTERVAL_MS / 2, `two calls took ${elapsedMs.toFixed(0)}ms`);
    })
);

results.push(
    await runCase('the scale is read on every call, not once at import', async () => {
        const elapsedMs = await withTimeScale('0.2', () => timeTwoCalls(880002));
        expect(elapsedMs >= 90, `a fifth of the production gap was waited out (${elapsedMs.toFixed(0)}ms)`);
        expect(elapsedMs < BURST_INTERVAL_MS, `and not the whole gap (${elapsedMs.toFixed(0)}ms)`);
    })
);

results.push(
    await runCase('an empty scale leaves the production gap in place', async () => {
        const elapsedMs = await withTimeScale('', () => timeTwoCalls(880003));
        // A few ms of slack: timers may fire slightly early
        expect(elapsedMs >= BURST_INTERVAL_MS - 20, `the full gap was waited out (${elapsedMs.toFixed(0)}ms)`);
    })
);

// ---------------------------------------------------------------------------
// Rich states
// ---------------------------------------------------------------------------

const RICH_MESSAGE_ID = 77;
let nextRichChat = 880100;

/** A fake API that refuses the first calls with the given answers, then takes every call */
const refusingTelegram = (refusals: readonly TelegramRefusal[]) => {
    const queue = [...refusals];
    return createFakeTelegram({ refuse: () => queue.shift() ?? null });
};

const isRichEdit = (call: TelegramCall | undefined): boolean =>
    call?.method === 'editMessageText' && call.payload.text === undefined && call.payload.rich_message !== undefined;

const STOP_BUTTON = { inline_keyboard: [[{ text: '停止', callback_data: 'resp:stop' }]] };

results.push(
    await runCase('a rich state is a change even with the string the message already shows as text', async () => {
        const telegram = createFakeTelegram();
        const chatId = (nextRichChat += 1);
        primeSentState(chatId, RICH_MESSAGE_ID, '**x**');
        const delivered = await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, '**x**', { isFinal: true, rich: {} });
        expect(delivered, 'the rich edit is delivered');
        const [edit] = telegram.calls;
        expect(telegram.calls.length === 1 && isRichEdit(edit), `one rich edit went out (got ${JSON.stringify(telegram.calls)})`);
        expect(JSON.stringify(edit?.payload.rich_message) === JSON.stringify({ markdown: '**x**' }), 'the markdown rides in rich_message');

        // And back: the same string as text after a rich state is a change too
        const plain = await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, '**x**', { isFinal: true });
        expect(plain && telegram.calls.length === 2, 'the text edit after it is sent as well');
        expect(telegram.calls[1]?.payload.text === '**x**', 'as text');
    })
);

results.push(
    await runCase('a rich edit carries the buttons but no entities and no link preview', async () => {
        const telegram = createFakeTelegram();
        const chatId = (nextRichChat += 1);
        await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, 'a **b**', {
            entities: [{ type: 'bold', offset: 0, length: 1 }],
            linkPreviewOptions: { is_disabled: true },
            replyMarkup: STOP_BUTTON,
            isFinal: true,
            rich: {},
        });
        const payload = telegram.calls[0]?.payload ?? {};
        expect(
            JSON.stringify(payload) ===
                JSON.stringify({ chat_id: chatId, message_id: RICH_MESSAGE_ID, rich_message: { markdown: 'a **b**' }, reply_markup: STOP_BUTTON }),
            `exactly the markdown and the buttons (got ${JSON.stringify(payload)})`
        );
    })
);

results.push(
    await runCase('a refused rich state is reported once and never degraded to entities', async () => {
        const telegram = refusingTelegram([{ error_code: 400, description: 'Bad Request: can\'t parse rich message' }]);
        const chatId = (nextRichChat += 1);
        const rejections: GrammyError[] = [];
        const delivered = await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, '| a |', {
            entities: [{ type: 'bold', offset: 0, length: 1 }],
            isFinal: true,
            rich: { onRejected: (error) => rejections.push(error) },
        });
        expect(!delivered, 'the final rich state is not delivered');
        expect(rejections.length === 1, `the submitter hears it once (got ${rejections.length})`);
        expect(
            rejections[0] instanceof GrammyError && rejections[0].error_code === 400 && rejections[0].description.includes('rich message'),
            'with the GrammyError grammY made of the refusal'
        );
        expect(telegram.calls.length === 1, `nothing else is tried (got ${telegram.calls.map((call) => call.method).join(', ')})`);

        // A streaming (non-final) rich state too
        const streaming = refusingTelegram([{ error_code: 400, description: 'Bad Request: too many blocks' }]);
        const streamingRejections: GrammyError[] = [];
        const accepted = await submitEdit(streaming.api, (nextRichChat += 1), RICH_MESSAGE_ID, 'frame', {
            rich: { onRejected: (error) => streamingRejections.push(error) },
        });
        expect(!accepted && streamingRejections.length === 1 && streaming.calls.length === 1, 'a streaming state: reported once, not retried');
    })
);

results.push(
    await runCase('a 429 on a rich state is retried as rich; "message is not modified" settles', async () => {
        const telegram = refusingTelegram([{ error_code: 429, description: 'Too Many Requests' }]);
        const chatId = (nextRichChat += 1);
        const rejections: GrammyError[] = [];
        const delivered = await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, '## 标题', {
            isFinal: true,
            rich: { onRejected: (error) => rejections.push(error) },
        });
        expect(delivered, 'delivered after the penalty');
        expect(telegram.calls.length === 2 && telegram.calls.every(isRichEdit), `two rich attempts (got ${telegram.calls.length})`);
        expect(rejections.length === 0, 'a 429 is not a refusal');

        const unchanged = refusingTelegram([{ error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' }]);
        const unchangedRejections: GrammyError[] = [];
        const settled = await submitEdit(unchanged.api, (nextRichChat += 1), RICH_MESSAGE_ID, '## 标题', {
            isFinal: true,
            rich: { onRejected: (error) => unchangedRejections.push(error) },
        });
        expect(settled && unchanged.calls.length === 1 && unchangedRejections.length === 0, '"not modified" counts as delivered');
    })
);

results.push(
    await runCase('a rejected entity edit retries without links before going plain', async () => {
        // Last line of defence behind the splitter budget: if the server still
        // refuses the entities, drop the links only. Stripping every entity is
        // what turned a collapsed block into a wall of bare text.
        const telegram = createFakeTelegram({
            refuse: (call) => {
                const entities = Array.isArray(call.payload.entities) ? call.payload.entities : [];
                const hasUrl = entities.some(
                    (entity) =>
                        typeof entity === 'object' &&
                        entity !== null &&
                        'url' in entity &&
                        Boolean(entity.url)
                );
                return hasUrl
                    ? { error_code: 400, description: 'Bad Request: ENTITIES_TOO_LONG' }
                    : null;
            },
        });

        const delivered = await submitEdit(
            telegram.api,
            -1009999001,
            7,
            'GoogleSearch body',
            {
                entities: [
                    { type: 'expandable_blockquote', offset: 0, length: 18 },
                    {
                        type: 'text_link',
                        offset: 0,
                        length: 7,
                        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x',
                    },
                ],
                isFinal: true,
            }
        );

        expect(delivered, 'the linkless retry is delivered, not dropped');
        const edits = telegram.callsOf('editMessageText');
        expect(edits.length === 2, `exactly one retry (got ${edits.length})`);
        const retried = Array.isArray(edits[1]?.payload.entities) ? edits[1].payload.entities : [];
        const firstEntity = retried[0];
        expect(
            retried.length === 1 &&
                typeof firstEntity === 'object' &&
                firstEntity !== null &&
                'type' in firstEntity &&
                firstEntity.type === 'expandable_blockquote',
            `only the link is dropped, the fold survives (got ${JSON.stringify(retried)})`
        );
    })
);

// ---------------------------------------------------------------------------
// Gone messages
// ---------------------------------------------------------------------------

const NOT_FOUND: TelegramRefusal = { error_code: 400, description: 'Bad Request: message to edit not found' };
const GONE_MESSAGE_ID = 91;
let nextGoneChat = 880200;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A fake API that refuses every edit of `messageId` with `refusal` */
const goneTelegram = (messageId: number, refusal: TelegramRefusal) =>
    createFakeTelegram({
        refuse: (call) => (call.method === 'editMessageText' && call.payload.message_id === messageId ? refusal : null),
    });

const LINKED_ENTITIES = [
    { type: 'bold' as const, offset: 0, length: 2 },
    { type: 'text_link' as const, offset: 3, length: 2, url: 'https://example.com/a' },
];

results.push(
    await runCase('message to edit not found -> one call, later submits send nothing', async () => {
        const telegram = goneTelegram(GONE_MESSAGE_ID, NOT_FOUND);
        const chatId = (nextGoneChat += 1);
        let goneSignals = 0;
        const onMessageGone = (): void => {
            goneSignals += 1;
        };
        // Entities with a link: before, this state was retried without links
        // and then as plain text, three doomed calls per state
        const delivered = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '正文 链接', {
            entities: LINKED_ENTITIES,
            isFinal: true,
            onMessageGone,
        });
        expect(!delivered, 'the final state is not delivered');
        expect(telegram.calls.length === 1, `exactly one call (got ${telegram.calls.length})`);
        expect(goneSignals === 1, `the submitter hears it is gone (got ${goneSignals})`);
        expect(isMessageGone(chatId, GONE_MESSAGE_ID), 'the message is remembered as gone');

        const later = await Promise.all([
            submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '转圈', { priority: 'spinner', onMessageGone }),
            submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '更多正文', { priority: 'content', onMessageGone }),
            submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '最终', { isFinal: true, onMessageGone }),
        ]);
        expect(later.every((accepted) => !accepted), `every later submit resolves false (got ${JSON.stringify(later)})`);
        await sleep(30);
        expect(telegram.calls.length === 1, `and none of them calls Telegram (got ${telegram.calls.length})`);
        expect(goneSignals === 4, `each later submitter hears it too (got ${goneSignals})`);

        // Another message of the same chat is untouched
        const other = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID + 1, '别的消息', { isFinal: true });
        expect(other && telegram.calls.length === 2, 'another message of the chat is still edited');
        expect(!isMessageGone(chatId, GONE_MESSAGE_ID + 1), 'and is not marked gone');
        expect(!isMessageGone(chatId + 1, GONE_MESSAGE_ID), 'the same id in another chat is not gone');
    })
);

results.push(
    await runCase('a 403 marks the message gone the same way', async () => {
        const telegram = goneTelegram(GONE_MESSAGE_ID, {
            error_code: 403,
            description: 'Forbidden: bot was kicked from the supergroup chat',
        });
        const chatId = (nextGoneChat += 1);
        const accepted = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '流式内容', {
            entities: LINKED_ENTITIES,
            priority: 'content',
        });
        expect(!accepted && telegram.calls.length === 1, `one call, not delivered (got ${telegram.calls.length})`);
        expect(isMessageGone(chatId, GONE_MESSAGE_ID), 'remembered as gone');
        const final = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '最终', { isFinal: true });
        expect(!final && telegram.calls.length === 1, 'the final state after it costs no call');
    })
);

results.push(
    await runCase('which refusals mean gone, and that any other refusal leaves the message editable', async () => {
        const grammyError = (refusal: TelegramRefusal): GrammyError =>
            new GrammyError(`Call to 'editMessageText' failed! (${refusal.error_code}: ${refusal.description})`, {
                ok: false,
                ...refusal,
            }, 'editMessageText', {});
        const gone: TelegramRefusal[] = [
            NOT_FOUND,
            { error_code: 400, description: 'Bad Request: MESSAGE_ID_INVALID' },
            { error_code: 400, description: "Bad Request: message can't be edited" },
            { error_code: 403, description: 'Forbidden: bot is not a member of the supergroup chat' },
        ];
        for (const refusal of gone) {
            expect(isMessageGoneError(grammyError(refusal)), `gone: ${refusal.description}`);
        }
        const notGone: TelegramRefusal[] = [
            { error_code: 400, description: "Bad Request: can't parse entities: unclosed tag" },
            { error_code: 400, description: 'Bad Request: message is not modified' },
            { error_code: 429, description: 'Too Many Requests: retry after 1' },
        ];
        for (const refusal of notGone) {
            expect(!isMessageGoneError(grammyError(refusal)), `not gone: ${refusal.description}`);
        }
        expect(!isMessageGoneError(new Error('message to edit not found')), 'a network-level error is never gone');

        // A plain refusal fails that state only: the next submit is sent
        const queue: TelegramRefusal[] = [{ error_code: 400, description: 'Bad Request: BUTTON_DATA_INVALID' }];
        const telegram = createFakeTelegram({ refuse: () => queue.shift() ?? null });
        const chatId = (nextGoneChat += 1);
        const first = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '一', { isFinal: true });
        const second = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '二', { isFinal: true });
        expect(!first && second && telegram.calls.length === 2, 'the refused state fails, the next one is delivered');
        expect(!isMessageGone(chatId, GONE_MESSAGE_ID), 'and the message is not gone');
    })
);

results.push(
    await runCase('a state submitted while the refused one is in flight fails without a call', async () => {
        const chatId = (nextGoneChat += 1);
        let newerResult: Promise<boolean> | undefined;
        let newerGone = 0;
        const telegram = createFakeTelegram({
            refuse: (call) => {
                // The refused call is in flight: a newer state arrives now
                if (newerResult === undefined) {
                    newerResult = submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '更新的内容', {
                        priority: 'content',
                        onMessageGone: () => {
                            newerGone += 1;
                        },
                    });
                }
                return call.method === 'editMessageText' ? NOT_FOUND : null;
            },
        });
        const firstResult = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '最初的内容', { priority: 'content' });
        expect(firstResult, 'the first state counts as superseded, not refused');
        const newer = newerResult === undefined ? undefined : await newerResult;
        expect(newer === false, `the newer state resolves false (got ${String(newer)})`);
        expect(newerGone === 1, `its submitter hears the message is gone (got ${newerGone})`);
        await sleep(30);
        expect(telegram.calls.length === 1, `only the refused call went out (got ${telegram.calls.length})`);
    })
);

results.push(
    await runCase('a gone rich state is reported to its submitter and marked gone', async () => {
        const telegram = goneTelegram(RICH_MESSAGE_ID, NOT_FOUND);
        const chatId = (nextGoneChat += 1);
        const rejections: GrammyError[] = [];
        let goneSignals = 0;
        const delivered = await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, '## 标题', {
            isFinal: true,
            rich: { onRejected: (error) => rejections.push(error) },
            onMessageGone: () => {
                goneSignals += 1;
            },
        });
        expect(!delivered && telegram.calls.length === 1, 'one call, not delivered');
        expect(rejections.length === 1 && goneSignals === 1, `refusal and gone heard once each (got ${rejections.length}, ${goneSignals})`);
        // The demoted entities submit that follows costs nothing
        const demoted = await submitEdit(telegram.api, chatId, RICH_MESSAGE_ID, '标题', { isFinal: true });
        expect(!demoted && telegram.calls.length === 1, 'the demoted entities state makes no call');
    })
);

results.push(
    await runCase('a throwing gone listener does not stop the chat from draining', async () => {
        const telegram = goneTelegram(GONE_MESSAGE_ID, NOT_FOUND);
        const chatId = (nextGoneChat += 1);
        const errors: unknown[] = [];
        const originalError = console.error;
        console.error = (...args: unknown[]) => {
            errors.push(args);
        };
        try {
            const delivered = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID, '正文', {
                isFinal: true,
                onMessageGone: () => {
                    throw new Error('listener broke');
                },
            });
            expect(!delivered, 'the gone state still resolves false');
            const other = await submitEdit(telegram.api, chatId, GONE_MESSAGE_ID + 5, '别的消息', { isFinal: true });
            expect(other, 'another message of the chat is still delivered');
        } finally {
            console.error = originalError;
        }
        expect(errors.length >= 1, 'the listener failure was logged');
    })
);

results.push(
    await runCase('a streaming editor stops its spinner once the message is gone', async () => {
        const STREAM_MESSAGE_ID = 93;
        const idleInterval = 15;
        const goneChat = (nextGoneChat += 1);
        const telegram = goneTelegram(STREAM_MESSAGE_ID, NOT_FOUND);
        const editor = createStreamingEditor({
            api: telegram.api,
            chatId: goneChat,
            messageId: STREAM_MESSAGE_ID,
            idleInterval,
            getButtons: () => STOP_BUTTON,
        });
        try {
            const accepted = await editor.updateContent('第一段', { entities: LINKED_ENTITIES.slice(0, 1) });
            expect(accepted, 'the first streaming update is accepted (fire and forget)');
            await sleep(idleInterval * 8);
            expect(telegram.calls.length === 1, `only the first edit went out (got ${telegram.calls.length})`);
            expect(editor.isStopped(), 'the editor stopped itself');
            expect(!(await editor.updateContent('第二段')), 'a later streaming update is refused by the editor');
            expect(!(await editor.updateContent('最终', { isFinal: true })), 'the final update resolves false');
            expect(telegram.calls.length === 1, `still one call (got ${telegram.calls.length})`);
        } finally {
            editor.stop();
        }

        // Control: a refusal that is not "gone" keeps the spinner refreshing
        const controlChat = (nextGoneChat += 1);
        const queue: TelegramRefusal[] = [{ error_code: 400, description: 'Bad Request: BUTTON_DATA_INVALID' }];
        const control = createFakeTelegram({ refuse: () => queue.shift() ?? null });
        const controlEditor = createStreamingEditor({
            api: control.api,
            chatId: controlChat,
            messageId: STREAM_MESSAGE_ID,
            idleInterval,
            getButtons: () => STOP_BUTTON,
        });
        try {
            await controlEditor.updateContent('第一段');
            await sleep(idleInterval * 8);
            expect(control.calls.length >= 2, `the spinner went on after a plain refusal (got ${control.calls.length} calls)`);
            expect(!controlEditor.isStopped(), 'and the editor is still running');
        } finally {
            controlEditor.stop();
        }
    })
);

reportResults(results);
