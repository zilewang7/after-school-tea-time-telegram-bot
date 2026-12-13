/**
 * Offline cases for rich-message delivery of the reply body (scout rich-send
 * §7.2). With the chat's richReplies switch on, the body streams and ends as
 * one Telegram rich message; off (the default) every call stays as it was.
 *
 * Most cases drive the real `processStream` / `sendFinalResponse` /
 * `handleResponseError` against the fake Telegram API and a scratch database.
 * The retry and continue cases go through the real handlers on the resume
 * bench (support/resume-bench.mts), which also gives a kept checkpoint.
 *
 * Case 1 guards the default path, for the replies of GUARD_SCENARIOS only: with
 * the switch off, the full call log of each is compared, call by call, with
 * the log the code made before rich delivery existed
 * (fixtures/rich-guard-calls.json, recorded on a4beb40, the commit before the
 * delivery code; recorded again when the rotating idle status word was sealed
 * out of the log, which only normalizes that wall-clock-dependent text, and
 * when every send after the placeholder gained `allow_sending_without_reply`,
 * which only adds that flag to those calls). Only
 * when the default path changes on purpose is the fixture recorded again, on
 * the code of that change:
 * RICH_GUARD_RECORD=1 npx tsx scripts/offline/rich-replies.mts
 *
 * Run: pnpm test:offline rich-replies
 */
process.env.BOT_TOKEN = '123456:test-bot-token';
delete process.env.SEARCH_LINK;

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GrammyError, InputFile } from 'grammy';
import { renderMarkdown } from 'telegram-md-entities';
import { expect, reportResults, runCase, takeMessageId, type CaseResult } from './harness.mts';
import {
    callbackUpdate,
    contextOf,
    createFakeTelegram,
    endOpenReplies,
    messageUpdate,
    quietly,
    trackReply,
    waitUntil,
    type FakeTelegram,
    type FakeTelegramOptions,
    type TelegramCall,
} from './fake-telegram.mts';
import { answer } from './support/gemini-loop-fixtures.mts';
import {
    createResumeBench,
    FULL_USER_ID,
    keyboardLabels,
    OWNER_USER_ID,
    quietCase,
    stalledRound,
    takeChatId,
    webLookup,
} from './support/resume-bench.mts';
import type { AIResponse, GroundingData, StreamChunk } from '../../src/ai/types.js';
import type { CommandType } from '../../src/db/botResponseDTO.js';

type InteractiveChatContext = import('../../src/reply/response-handler.js').InteractiveChatContext;

// The bench sets the env (public URL, bot name, tool chats) and prepares the
// scratch database before anything from src is imported
const bench = await createResumeBench();
const responseHandler = await import('../../src/reply/response-handler.js');
const botMessageService = await import('../../src/services/bot-message-service.js');
const dbIndex = await import('../../src/db/index.js');
const { markPendingEditWhileProcessing, setContextNumbering } = await import('../../src/state.js');
const { updateChatSettings } = await import('../../src/services/chat-settings-service.js');
const checks = await import('../../src/reply/resume/continue-checks.js');
const { THINKING_LINK_LABEL } = await import('../../src/telegram/formatters/thinking-link.js');
const { SEARCH_LINK_LABEL } = await import('../../src/telegram/formatters/google-search-link.js');
const { RICH_MAX_SOURCE_LENGTH, prepareInlineReply, deliverRichFinal } = await import(
    '../../src/reply/rich-delivery.js'
);
const { buildGoogleSearchDocument } = await import('../../src/telegram/formatters/google-search-document.js');
const { createReplyMediaState } = await import('../../src/reply/tools/reply-media-state.js');
const { buildRichErrorDisplay } = await import('../../src/telegram/formatters/rich-reply-body.js');
const { buildErrorLine } = await import('../../src/telegram/formatters/error-display.js');
const { AppError, formatErrorForUser, userFacingError } = await import('../../src/shared/errors.js');
const {
    CONTINUATION_PLACEHOLDER,
    INITIAL_STREAM_STATUS,
    STOPPED_RESPONSE_TEXT,
} = await import('../../src/shared/reply-copy.js');

const USER_ID = 603421700;
const OWNER = { userId: OWNER_USER_ID, isOwner: true };
/** The reply's model; nothing here depends on which one */
const MODEL = 'gemini-4-argon';
const GUARD_FIXTURE = fileURLToPath(new URL('./fixtures/rich-guard-calls.json', import.meta.url));

/** A PNG's first bytes: enough for the mime sniff the image delivery does */
const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=',
    'base64'
);

/** The italic status paragraph a streaming rich frame ends with */
const RICH_STATUS_LINE = /\n\n<p><i>[^<]+<\/i><\/p>$/;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One chat per reply: the edit coordinator paces calls per chat */
let nextChatId = -1009977000000;
const nextChat = (): number => (nextChatId -= 1);

const json = (value: unknown): string => JSON.stringify(value);

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

const textChunk = (content: string): StreamChunk => ({ type: 'text', content });
const thinkingChunk = (content: string): StreamChunk => ({ type: 'thinking', content });

/** One step of a scripted stream */
interface StreamStep {
    readonly chunk: StreamChunk;
    /** Whether the chunk makes a Telegram call (a frame); default true */
    readonly frame?: boolean;
    /** Runs right before the chunk is handed over (a stop click) */
    readonly before?: () => void;
}

/** A failure the stream throws after its steps */
interface FailingStream {
    readonly steps: readonly StreamStep[];
    readonly failure?: Error;
}

/**
 * A stream that hands over one chunk at a time and, for a chunk that makes a
 * frame, waits until the call has reached the fake API. No frame is then
 * coalesced with the next one, so the call log is the same on every run.
 */
const steppedStream = (telegram: FakeTelegram, script: FailingStream): AsyncIterable<StreamChunk> => ({
    async *[Symbol.asyncIterator]() {
        for (const step of script.steps) {
            // The update throttle compares whole milliseconds since the last frame
            await sleep(2);
            step.before?.();
            const before = telegram.calls.length;
            yield step.chunk;
            if (step.frame === false) {
                await sleep(20);
                continue;
            }
            await waitUntil('the frame of a chunk', () => telegram.calls.length > before);
        }
        if (script.failure !== undefined) throw script.failure;
    },
});

const textSteps = (texts: readonly string[]): StreamStep[] => texts.map((content) => ({ chunk: textChunk(content) }));

/** One chunk per paragraph; the answer is the paragraphs joined by a blank line */
const paragraphSteps = (paragraphs: readonly string[]): StreamStep[] =>
    textSteps(paragraphs.map((paragraph, index) => (index === 0 ? paragraph : `\n\n${paragraph}`)));

const thinkingSteps = (thinking: string, chunkSize = 500): StreamStep[] => {
    const steps: StreamStep[] = [];
    for (let index = 0; index < thinking.length; index += chunkSize) {
        steps.push({ chunk: thinkingChunk(thinking.slice(index, index + chunkSize)) });
    }
    return steps;
};

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

interface StartedReply {
    readonly telegram: FakeTelegram;
    readonly chatContext: InteractiveChatContext;
    readonly chatId: number;
    readonly userMessageId: number;
    readonly firstMessageId: number;
}

interface ReplyOptions {
    /** The switch as the reply's settings snapshot has it */
    readonly richReplies: boolean;
    readonly commandType?: CommandType;
    /** Telegram refusals for this reply's calls */
    readonly refuse?: FakeTelegramOptions['refuse'];
    /** The blocks a rich call answers with (the default counts the media blocks of the markdown) */
    readonly richBlocks?: FakeTelegramOptions['richBlocks'];
}

const startReply = async (options: ReplyOptions): Promise<StartedReply> => {
    const fakeOptions: FakeTelegramOptions = {
        ...(options.refuse === undefined ? {} : { refuse: options.refuse }),
        ...(options.richBlocks === undefined ? {} : { richBlocks: options.richBlocks }),
    };
    const telegram = createFakeTelegram(fakeOptions);
    const chatId = nextChat();
    const userMessageId = takeMessageId();
    const ctx = contextOf(messageUpdate({ chatId, messageId: userMessageId, userId: USER_ID, text: '问个问题' }), telegram);
    const chatContext = await quietly(() =>
        responseHandler.createChatContext(ctx, {
            model: MODEL,
            richReplies: options.richReplies,
            ...(options.commandType === undefined ? {} : { commandType: options.commandType }),
        })
    );
    if (chatContext === null) throw new Error('offline: no chat context');
    trackReply(chatContext);
    return { telegram, chatContext, chatId, userMessageId, firstMessageId: chatContext.session.firstMessageId };
};

/** Run `body` with the console captured; returns what it logged */
const withLogs = async (body: () => Promise<void>): Promise<string[]> => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    const record = (...args: unknown[]): void => {
        lines.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    try {
        await body();
    } catch (error) {
        original.error(lines.slice(-30).join('\n'));
        throw error;
    } finally {
        Object.assign(console, original);
    }
    return lines;
};

/**
 * Stream the script, then deliver the final as the chat handler does (the
 * error path on a throw). Returns what the reply logged.
 */
const runReply = (
    started: StartedReply,
    script: FailingStream,
    options: { readonly beforeFinal?: () => void } = {}
): Promise<string[]> =>
    withLogs(async () => {
        const { chatContext, telegram } = started;
        try {
            const response = await responseHandler.processStream(steppedStream(telegram, script), chatContext, 0);
            options.beforeFinal?.();
            await responseHandler.sendFinalResponse(chatContext, response);
        } catch (error) {
            await responseHandler.handleResponseError(chatContext, error instanceof Error ? error : new Error(String(error)));
        }
    });

/** 重试 on a finished reply: a new session on its first message, streamed and delivered */
const runRetry = async (started: StartedReply, script: FailingStream): Promise<void> => {
    const session = await quietly(() =>
        botMessageService.startRetry(started.chatContext.ctx, started.firstMessageId, { model: MODEL })
    );
    if (session === null) throw new Error('offline: the retry session did not start');
    const chatContext = trackReply(responseHandler.createChatContextForRetry(started.chatContext.ctx, session));
    await runReply({ ...started, chatContext }, script);
};

const versionsOf = async (started: { readonly chatId: number; readonly firstMessageId: number }) =>
    (await dbIndex.getBotResponse(started.chatId, started.firstMessageId))?.getVersions() ?? [];

// ---------------------------------------------------------------------------
// Reading the calls
// ---------------------------------------------------------------------------

/** The markdown of a rich edit or send; undefined for any other call */
const richMarkdownOf = (call: TelegramCall | undefined): string | undefined => {
    const markdown = asRecord(call?.payload.rich_message).markdown;
    return typeof markdown === 'string' ? markdown : undefined;
};

const isRichCall = (call: TelegramCall): boolean =>
    call.method === 'sendRichMessage' || call.payload.rich_message !== undefined;

const editsOf = (telegram: FakeTelegram, messageId?: number): TelegramCall[] =>
    telegram
        .callsOf('editMessageText')
        .filter((call) => messageId === undefined || call.payload.message_id === messageId);

const labelsOf = (call: TelegramCall | undefined): string[] => keyboardLabels(call?.payload.reply_markup) ?? [];

const textOf = (call: TelegramCall | undefined): string =>
    typeof call?.payload.text === 'string' ? call.payload.text : '';

const fallbacksIn = (lines: readonly string[]): string[] =>
    lines.filter((line) => line.startsWith('[rich] fallback to entities'));

const deliveredIn = (lines: readonly string[]): string[] => lines.filter((line) => line.startsWith('[rich] delivered'));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** One anchor per query, so every query becomes a text_link */
const queryAnchors = (queries: readonly string[]): string =>
    queries.map((query, index) => `<a href="https://www.google.com/search?q=query-${index + 1}">${query}</a>`).join('\n');

const searchFooter = (queries: readonly string[], sourceTitles: readonly string[]): GroundingData => ({
    searchQueries: [...queries],
    searchEntryPoint: { renderedContent: queryAnchors(queries) },
    groundingChunks: sourceTitles.map((title, index) => ({
        web: { uri: `https://example.test/source-${index + 1}`, title },
    })),
});

/** 131 linked queries: the footer cannot fit one message and folds into the page link */
const bigFooter = (): GroundingData =>
    searchFooter(
        Array.from({ length: 131 }, (_, index) => `事故查询 ${index + 1}`),
        ['来源甲', '来源乙', '来源丙']
    );

/** A footer that fits one message */
const smallFooter = (): GroundingData => searchFooter(['小查询 1', '小查询 2'], ['小来源']);

/** An answer that uses what differs between the two dialects */
const DIALECT_ANSWER = [
    '## 结论\n\n',
    '的**"重点"**后，__下划线__，||剧透||，`a < b` 和 List<String>。\n\n',
    '| 方案 | 价格 |\n|---|---|\n| A | $5 |\n\n公式 $E = mc^2$，第一行\n第二行\n\n```ts\nconst x = a ** b;\n```',
];

/** About 9,000 characters in paragraphs: the stream splits it into continuations */
const longAnswerChunks = (): string[] =>
    Array.from({ length: 9 }, (_, index) => `第 ${index + 1} 段：${'内容很长。'.repeat(190)}\n\n`);

/** Six ~700-character sections: past one message, so the stream activates the CoT link */
const longThinking = (): string =>
    Array.from({ length: 6 }, (_, index) => `**S${index}**\n\n${'推理'.repeat(350)}`).join('\n\n');

// ---------------------------------------------------------------------------
// The call log, normalized (case 1)
// ---------------------------------------------------------------------------

interface CallShape {
    readonly method: string;
    /** Every own key of the payload, undefined values included */
    readonly keys: readonly string[];
    /** The payload as it goes over the wire, with ids replaced by their order of appearance */
    readonly payload: unknown;
}

/** Above this a string is kept as its hash: the long replies would make the fixture huge */
const LONG_STRING = 300;

/**
 * The page tokens in links differ between runs: the signed search page token
 * (/g/), the random thinking token of the fast page (/t/) and of the Mini App
 * route (/think/), and the Mini App direct links (startapp=<kind letter><token>,
 * the kind stays visible).
 *
 * The idle status word rotates on a wall-clock timer (streaming-editor.ts: one
 * of twelve symbol+word pairs, at most one rotation every 3 seconds), so a
 * loaded machine can catch a frame on another rotation than the recorded one —
 * and a long frame's hash would differ with it. The word is sealed here, before
 * the hash, so the guard pins the calls and not the pacing.
 */
const RUN_DEPENDENT_TOKENS: readonly (readonly [RegExp, string])[] = [
    [/\/(g|t|think)\/[\w.~-]+/g, '/$1/<token>'],
    [/startapp=([a-z])[\w-]+/g, 'startapp=$1<token>'],
    [
        /[✽◐◑◒◓●◯◈◇◆▲▼]\s+(?:思考中|处理中|分析中|推演中|整合中|推理中|生成中|组织回复中|推敲中|完善中|润色中|收尾中)…/g,
        '<status>',
    ],
];

const compactString = (value: string): string => {
    const hidden = RUN_DEPENDENT_TOKENS.reduce((text, [pattern, mask]) => text.replace(pattern, mask), value);
    if (hidden.length <= LONG_STRING) return hidden;
    const digest = createHash('sha256').update(hidden).digest('hex').slice(0, 16);
    return `<${hidden.length} chars sha256:${digest} ${hidden.slice(0, 40)}…${hidden.slice(-20)}>`;
};

/**
 * A status-only refresh: when the rotating word changes while nothing else does,
 * the editor re-sends the same content with the new word. After the seal it is
 * the call before it, and under load it may appear (or not) between two frames,
 * so it is dropped and the log does not depend on the wall clock.
 */
const withoutStatusRefreshes = (calls: readonly CallShape[]): CallShape[] =>
    calls.filter((call, index) => index === 0 || json(call) !== json(calls[index - 1]));

/** Ids and signed page tokens differ between runs; everything else is compared as sent */
const normalizeCalls = (calls: readonly TelegramCall[]): CallShape[] => {
    const messageIds = new Map<number, string>();
    const messageToken = (id: number): string => {
        const known = messageIds.get(id);
        if (known !== undefined) return known;
        const token = `<message ${messageIds.size + 1}>`;
        messageIds.set(id, token);
        return token;
    };
    const normalize = (value: unknown, key: string): unknown => {
        if (typeof value === 'number' && key === 'chat_id') return '<chat>';
        if (typeof value === 'number' && key === 'message_id') return messageToken(value);
        if (typeof value === 'string') return compactString(value);
        if (value instanceof InputFile) return '<input file>';
        if (Array.isArray(value)) return value.map((item) => normalize(item, key));
        if (typeof value === 'object' && value !== null) {
            return Object.fromEntries(
                Object.entries(value)
                    .filter(([, field]) => field !== undefined)
                    .map(([field, fieldValue]) => [field, normalize(fieldValue, field)])
            );
        }
        return value;
    };
    return withoutStatusRefreshes(
        calls.map((call) => ({
            method: call.method,
            keys: Object.keys(call.payload),
            payload: normalize(call.payload, ''),
        }))
    );
};

/**
 * The typing indicator re-sends its action every 5 seconds (typing-indicator.ts),
 * so a scenario that runs long on a loaded machine can log one more than the
 * recording did. The recording says how many replies started (one action each),
 * so the extra ones are dropped; their payload is the same as the kept one.
 */
const capChatActions = (calls: readonly CallShape[], expected: readonly unknown[]): CallShape[] => {
    const expectedCount = expected.filter((call) => asRecord(call).method === 'sendChatAction').length;
    let seen = 0;
    return calls.filter((call) => {
        if (call.method !== 'sendChatAction') return true;
        seen += 1;
        return seen <= expectedCount;
    });
};

interface GuardScenario {
    readonly name: string;
    readonly script: (started: StartedReply) => FailingStream;
    /** A user edit while the reply runs: the reply ends with the retry button */
    readonly pendingEdit?: boolean;
    /** 重试 once the reply is done: the new version streams into the same message */
    readonly retry?: FailingStream;
}

/**
 * The replies of the guard, each run through the real stream and final
 * delivery (or the error path) with the switch off. Together they cover:
 * - streaming: thinking then answer, the split into continuations, link mode
 *   (the pending link with its card, the link going out), tool status lines
 *   (the refresh of an empty message, the line under thinking and answer);
 * - the final: inline thinking, a stop, a user edit's button, a link emitted
 *   while streaming, a link the final creates, a stop with the link pending,
 *   a folded search footer, an image after text, an image alone, a retry;
 * - the error display: inline thinking, a pending link.
 * Not covered: the timed status refreshes (spinner, a cleared line's linger;
 * a refresh under content coalesces with the content edit, so only these
 * would show it), an empty reply, errors with a kept checkpoint, 继续,
 * /picbanana and /picgpt, refused or failed Telegram calls, stickers, files,
 * widgets.
 */
const GUARD_SCENARIOS: readonly GuardScenario[] = [
    {
        name: 'thinking, then a dialect-heavy answer',
        pendingEdit: true,
        script: () => ({
            steps: [
                { chunk: thinkingChunk('**计划**\n\n先想一想。') },
                { chunk: thinkingChunk('\n\n再想一想 #1。') },
                ...textSteps(DIALECT_ANSWER),
                {
                    chunk: { type: 'done', agentStats: { toolUsage: [{ name: 'web_search', count: 2 }] } },
                    frame: false,
                },
            ],
        }),
    },
    {
        name: 'a short answer with an image',
        script: () => ({
            steps: [
                ...textSteps(['图来了，', '请看下面。']),
                { chunk: { type: 'image', imageData: PNG_BYTES, imageCaption: '一张图' }, frame: false },
            ],
        }),
    },
    {
        name: 'an error after a partial answer',
        script: () => ({
            steps: [{ chunk: thinkingChunk('想到一半') }, ...textSteps(['答到一半，', '```ts\nconst a'])],
            failure: new Error('got status: 500 Internal Server Error'),
        }),
    },
    {
        name: 'a stop after a partial answer',
        script: (started) => ({
            steps: [
                ...textSteps(['说到一半', '，还没说完']),
                // The stop click lands before this chunk: the stream ends without it
                {
                    chunk: textChunk('不会显示'),
                    frame: false,
                    before: () => started.chatContext.session.streamController.abort(),
                },
            ],
        }),
    },
    {
        name: 'a long answer that splits, with an image',
        pendingEdit: true,
        script: () => ({
            steps: [
                ...textSteps(longAnswerChunks()),
                // The split chunk opened the last continuation without a frame of
                // its own: this chunk shows the text that moved there
                { chunk: { type: 'image', imageData: PNG_BYTES } },
            ],
        }),
    },
    {
        name: 'an answer whose search footer folds',
        script: () => ({
            steps: [
                { chunk: textChunk('搜到了：答案。') },
                { chunk: { type: 'grounding', groundingMetadata: bigFooter() }, frame: false },
            ],
        }),
    },
    {
        name: 'an answer, then its retry',
        script: () => ({ steps: [{ chunk: textChunk('第一版。') }] }),
        retry: { steps: [{ chunk: thinkingChunk('重新想') }, ...textSteps(['第二版，', '更好。'])] },
    },
    {
        name: 'link mode: the link goes out while streaming, the answer follows',
        script: () => ({ steps: [...thinkingSteps(longThinking()), ...textSteps(['答案来了。', '第二句。'])] }),
    },
    {
        name: 'link mode: an error while the link is still pending',
        script: () => ({
            steps: thinkingSteps(longThinking()),
            failure: new Error('got status: 500 Internal Server Error'),
        }),
    },
    {
        name: 'link mode: a stop while the link is still pending',
        script: (started) => ({
            steps: [
                ...thinkingSteps(longThinking()),
                {
                    chunk: thinkingChunk('不会显示'),
                    frame: false,
                    before: () => started.chatContext.session.streamController.abort(),
                },
            ],
        }),
    },
    {
        name: 'the answer first, then a long thinking: the final creates the link',
        script: () => ({ steps: [...textSteps(['答案。']), ...thinkingSteps(longThinking())] }),
    },
    {
        name: 'tool status lines before and while the answer streams',
        script: () => ({
            steps: [
                // The editor's own refresh while the message is empty; later the
                // line rides on the content edits, which its refresh coalesces into
                { chunk: { type: 'status', status: { text: '🔍 正在搜索…', chatAction: 'typing' } } },
                { chunk: thinkingChunk('先查一下资料。') },
                { chunk: { type: 'status', status: { text: '📖 正在读网页…', chatAction: 'typing' } } },
                { chunk: textChunk('先说一句，') },
                // The line lingers after the tool ends: clearing it alone makes no call
                { chunk: { type: 'status' }, frame: false },
                { chunk: textChunk('再说一句。') },
                { chunk: { type: 'status', status: { text: '🖼 正在画图…', chatAction: 'typing' } } },
                { chunk: textChunk('画好了。') },
            ],
        }),
    },
    {
        name: 'an image and no text',
        script: () => ({ steps: [{ chunk: { type: 'image', imageData: PNG_BYTES }, frame: false }] }),
    },
];

/** Run one guard reply with the switch off, as the handlers pass it, and return its call log */
const guardCallsOf = async (scenario: GuardScenario): Promise<CallShape[]> => {
    const started = await startReply({ richReplies: false });
    if (scenario.pendingEdit === true) markPendingEditWhileProcessing(started.chatId, started.userMessageId);
    await runReply(started, scenario.script(started));
    if (scenario.retry !== undefined) await runRetry(started, scenario.retry);
    return normalizeCalls(started.telegram.calls);
};

const results: CaseResult[] = [];

results.push(
    await runCase('case 1: with the switch off every call of a reply is the call the code made before rich delivery', async () => {
        const recorded: Record<string, CallShape[]> = {};
        for (const scenario of GUARD_SCENARIOS) {
            recorded[scenario.name] = await guardCallsOf(scenario);
        }
        if (process.env.RICH_GUARD_RECORD === '1') {
            writeFileSync(GUARD_FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`);
            console.log(`[offline] recorded ${GUARD_SCENARIOS.length} replies into ${GUARD_FIXTURE}`);
            return;
        }
        const expected = asRecord(JSON.parse(readFileSync(GUARD_FIXTURE, 'utf8')));
        for (const scenario of GUARD_SCENARIOS) {
            const actualCalls = recorded[scenario.name] ?? [];
            const stored = expected[scenario.name];
            const expectedCalls: unknown[] = Array.isArray(stored) ? stored : [];
            // The typing indicator re-sends its action every 5 seconds: on a
            // loaded machine one extra can appear. The fixture pins how many
            // replies sent it, not how long the machine took.
            const pacedCalls = capChatActions(actualCalls, expectedCalls);
            const firstDifference = Array.from(
                { length: Math.max(pacedCalls.length, expectedCalls.length) },
                (_, index) => index
            ).find((index) => json(pacedCalls[index]) !== json(expectedCalls[index]));
            expect(
                firstDifference === undefined,
                firstDifference === undefined
                    ? `${scenario.name}: all ${pacedCalls.length} calls as before`
                    : `${scenario.name}: call ${firstDifference} differs\n  expected ${json(
                          expectedCalls[firstDifference]
                      )}\n  actual   ${json(pacedCalls[firstDifference])}`
            );
            expect(
                pacedCalls.every((call) => call.method !== 'sendRichMessage' && !call.keys.includes('rich_message')),
                `${scenario.name}: no rich call at all`
            );
        }
    })
);

results.push(
    await runCase('case 1: a rotated status word and a repeated typing action are no call-log change', async () => {
        // The two wall-clock artifacts a loaded machine can add to a guard run:
        // the idle status word rotates (measured 2026-11-15: a shared-process run
        // flaked at a call carrying "✽ Thinking...") and the typing indicator
        // re-sends its action. Both are sealed out before comparing.
        const frame = (text: string): TelegramCall => ({
            method: 'editMessageText',
            payload: { chat_id: -1, message_id: 2, text },
        });
        const longFrame = (status: string): TelegramCall => frame(`${'内容'.repeat(400)}\n${status}`);
        const recordedStatus = normalizeCalls([frame(`答案。\n${INITIAL_STREAM_STATUS}`), longFrame(INITIAL_STREAM_STATUS)]);
        const rotated = normalizeCalls([frame('答案。\n◈ 组织回复中…'), longFrame('◈ 组织回复中…')]);
        expect(json(recordedStatus) === json(rotated), 'the rotating word is sealed, in a short and a hashed frame');

        // A status-only refresh after the seal is the same call as the one before it
        const refreshed = normalizeCalls([
            frame('答案。\n◐ 处理中…'),
            frame('答案。\n◑ 分析中…'),
        ]);
        expect(refreshed.length === 1, `a status-only refresh is dropped (got ${refreshed.length})`);

        // The typing indicator's extra action is dropped against the recording's count
        const action = (): TelegramCall => ({ method: 'sendChatAction', payload: { chat_id: -1, action: 'typing' } });
        const withRefresh = normalizeCalls([action(), frame('一'), action(), frame('二')]);
        const recordedActions = normalizeCalls([action(), frame('一'), frame('二')]);
        expect(
            json(capChatActions(withRefresh, recordedActions)) === json(recordedActions),
            'the extra typing action is dropped, its payload is the kept one'
        );
    })
);

// ---------------------------------------------------------------------------
// Switch on
// ---------------------------------------------------------------------------

results.push(
    await runCase('case 2: a short reply streams rich frames with the stop button and ends as one rich message', async () => {
        const started = await startReply({ richReplies: true });
        markPendingEditWhileProcessing(started.chatId, started.userMessageId);
        const logs = await runReply(started, {
            steps: [
                { chunk: thinkingChunk('**计划**\n\n先想一想。') },
                { chunk: thinkingChunk('\n\n再想一想。') },
                ...textSteps(DIALECT_ANSWER),
                {
                    chunk: { type: 'done', agentStats: { toolUsage: [{ name: 'web_search', count: 2 }] } },
                    frame: false,
                },
            ],
        });
        const { telegram } = started;
        const edits = editsOf(telegram, started.firstMessageId);
        expect(edits.length >= 6, `the frames and the final went to the reply's message (got ${edits.length})`);
        expect(
            edits.every((call) => richMarkdownOf(call) !== undefined && call.payload.text === undefined),
            'every edit carries rich_message.markdown and no text'
        );
        expect(
            edits.every((call) => call.payload.entities === undefined && call.payload.link_preview_options === undefined),
            'and neither entities nor a link preview'
        );
        const frames = edits.slice(0, -1);
        const final = edits.at(-1);
        expect(
            frames.every((call) => json(labelsOf(call)) === json(['停止'])),
            `the stop button rides on every streaming frame (got ${json(frames.map(labelsOf))})`
        );
        expect(
            RICH_STATUS_LINE.test(richMarkdownOf(frames.at(-1)) ?? ''),
            `the last frame ends with the italic status paragraph (got ${json(richMarkdownOf(frames.at(-1))?.slice(-60))})`
        );
        expect(
            richMarkdownOf(frames[0])?.startsWith('<blockquote>') === true,
            `while the model thinks, the thinking shows as a quote (got ${json(richMarkdownOf(frames[0])?.slice(0, 40))})`
        );

        const finalMarkdown = richMarkdownOf(final) ?? '';
        expect(!RICH_STATUS_LINE.test(finalMarkdown) && !finalMarkdown.includes(INITIAL_STREAM_STATUS), 'the final has no status line');
        expect(finalMarkdown.startsWith('<blockquote expandable>'), `the thinking is an expandable quote (got ${json(finalMarkdown.slice(0, 40))})`);
        for (const piece of ['## 结论', '<b>"重点"</b>', '<u>下划线</u>', '<tg-spoiler>剧透</tg-spoiler>', 'List&lt;String>', '| 方案 | 价格 |', '$E = mc^2$', '```ts']) {
            expect(finalMarkdown.includes(piece), `the final carries ${piece}`);
        }
        expect(finalMarkdown.includes('Tools'), 'and the tool record section');
        expect(final?.payload.reply_markup === undefined, 'the final edit itself carries no buttons');

        const buttons = telegram.callsOf('editMessageReplyMarkup');
        expect(
            buttons.length === 1 &&
                buttons[0]?.payload.message_id === started.firstMessageId &&
                json(labelsOf(buttons[0])) === json(['已编辑，重试', '移除']),
            `the final buttons come through editMessageReplyMarkup (got ${json(buttons.map((call) => call.payload))})`
        );

        const versions = await versionsOf(started);
        expect(versions.length === 1, `one version (got ${versions.length})`);
        expect(versions[0]?.text === DIALECT_ANSWER.join(''), 'the stored text is the raw model text, __下划线__ unchanged');
        expect(versions[0]?.thinkingLinkToken === undefined, 'no thinking link');
        expect(
            deliveredIn(logs).length === 1 &&
                deliveredIn(logs)[0]?.startsWith(
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} chars=${finalMarkdown.length} `
                ) === true &&
                deliveredIn(logs)[0]?.endsWith('link=false searchLink=false') === true,
            `one success line (got ${json(deliveredIn(logs))})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');
    })
);

/**
 * Whether `needle` shows inside a code block of the document, read by the
 * package's CommonMark parser (the referee the delivery itself uses)
 */
const landsInCode = (markdown: string, needle: string): boolean => {
    const rendered = renderMarkdown(markdown);
    const at = rendered.text.lastIndexOf(needle);
    return (
        at === -1 ||
        rendered.entities.some(
            (entity) => (entity.type === 'pre' || entity.type === 'code') && entity.offset <= at && at < entity.offset + entity.length
        )
    );
};

results.push(
    await runCase('case 3: a fence open mid-stream is closed before the status line', async () => {
        const started = await startReply({ richReplies: true });
        await runReply(started, { steps: textSteps(['代码如下：\n\n```ts\nconst a = 1;', '\n```\n\n结束。']) });
        const [openFrame] = editsOf(started.telegram, started.firstMessageId);
        const markdown = richMarkdownOf(openFrame) ?? '';
        expect(
            markdown.includes('```ts\nconst a = 1;\n```\n\n<p><i>') && RICH_STATUS_LINE.test(markdown),
            `the fence closes, then the status paragraph follows (got ${json(markdown)})`
        );
        const final = richMarkdownOf(editsOf(started.telegram, started.firstMessageId).at(-1));
        expect(final === '代码如下：\n\n```ts\nconst a = 1;\n```\n\n结束。', `the final is the whole answer (got ${json(final)})`);
    })
);

results.push(
    await runCase('case 3: a fence open inside a list item keeps the status line and [stopped] outside the code', async () => {
        const started = await startReply({ richReplies: true });
        await runReply(started, {
            steps: [
                ...textSteps(['步骤：\n\n1. 安装：\n   ```bash\n   npm i']),
                {
                    chunk: textChunk('不会显示'),
                    frame: false,
                    before: () => started.chatContext.session.streamController.abort(),
                },
            ],
        });
        const [frame] = editsOf(started.telegram, started.firstMessageId);
        const frameMarkdown = richMarkdownOf(frame) ?? '';
        expect(RICH_STATUS_LINE.test(frameMarkdown), 'the frame ends with the status paragraph');
        expect(!landsInCode(frameMarkdown, '思考中…'), `which no code block swallows (got ${json(frameMarkdown)})`);
        const final = richMarkdownOf(editsOf(started.telegram, started.firstMessageId).at(-1)) ?? '';
        expect(
            final.endsWith(`\n\n<p>${STOPPED_RESPONSE_TEXT}</p>`) && !landsInCode(final, STOPPED_RESPONSE_TEXT),
            `nor the stop marker (got ${json(final)})`
        );
    })
);

results.push(
    await runCase('case 4: a refused second frame demotes the reply: entities from there on, logged once, finalized once', async () => {
        // The fake's refusal reaches the code as a real GrammyError
        const probe = createFakeTelegram({ refuse: () => ({ error_code: 400, description: 'Bad Request: probe' }) });
        const thrown = await probe.api.sendMessage(1, 'x').then(
            () => null,
            (error: unknown) => error
        );
        expect(thrown instanceof GrammyError && thrown.error_code === 400 && thrown.description === 'Bad Request: probe', 'grammY turns ok:false into a GrammyError');

        let richEdits = 0;
        const started = await startReply({
            richReplies: true,
            refuse: (call) => {
                if (call.payload.rich_message === undefined) return null;
                richEdits += 1;
                return richEdits === 2 ? { error_code: 400, description: 'Bad Request: too many rich blocks' } : null;
            },
        });
        const logs = await runReply(started, { steps: textSteps(['第一句。', '第二句。', '第三句。', '第四句。']) });
        const edits = editsOf(started.telegram, started.firstMessageId);
        const refusedAt = edits.findIndex((call, index) => isRichCall(call) && edits.slice(0, index + 1).filter(isRichCall).length === 2);
        expect(refusedAt === 1, `the second edit is the refused rich frame (got ${refusedAt})`);
        const later = edits.slice(refusedAt + 1);
        expect(
            later.length >= 2 && later.every((call) => !isRichCall(call) && typeof call.payload.text === 'string'),
            `every later edit is text with entities (got ${json(later.map((call) => Object.keys(call.payload)))})`
        );
        expect(textOf(later.at(-1)) === '第一句。第二句。第三句。第四句。', `the final is entities (got ${json(textOf(later.at(-1)))})`);
        expect(started.telegram.callsOf('sendRichMessage').length === 0, 'nothing is sent rich');
        const fallbacks = fallbacksIn(logs);
        expect(
            fallbacks.length === 1 &&
                fallbacks[0] ===
                    `[rich] fallback to entities chat=${started.chatId} first=${started.firstMessageId} reason=stream-rejected detail=Bad Request: too many rich blocks`,
            `one fallback line (got ${json(fallbacks)})`
        );
        expect(deliveredIn(logs).length === 0, 'no success line');
        expect((await versionsOf(started)).length === 1, 'finalize ran once');
    })
);

results.push(
    await runCase('case 5: a refused final is laid out again as entities; the image goes out once and carries the buttons', async () => {
        let refuseRich = false;
        const started = await startReply({
            richReplies: true,
            refuse: (call) =>
                refuseRich && call.payload.rich_message !== undefined
                    ? { error_code: 400, description: 'Bad Request: rich message refused' }
                    : null,
        });
        markPendingEditWhileProcessing(started.chatId, started.userMessageId);
        const logs = await runReply(
            started,
            {
                steps: [
                    ...textSteps(['图来了，', '请看下面。']),
                    { chunk: { type: 'image', imageData: PNG_BYTES, imageCaption: '一张图' }, frame: false },
                ],
            },
            {
                beforeFinal: () => {
                    refuseRich = true;
                },
            }
        );
        const { telegram } = started;
        const edits = editsOf(telegram, started.firstMessageId);
        const refusedIndex = edits.findIndex((call) => isRichCall(call) && !RICH_STATUS_LINE.test(richMarkdownOf(call) ?? ''));
        expect(refusedIndex !== -1, 'the final rich edit was tried');
        const relayout = edits.slice(refusedIndex + 1);
        expect(
            relayout.length === 1 && textOf(relayout[0]) === '图来了，请看下面。',
            `the entities re-layout rewrote the message (got ${json(relayout.map((call) => call.payload))})`
        );
        expect(telegram.callsOf('sendPhoto').length === 1, `the image went out once (got ${telegram.callsOf('sendPhoto').length})`);
        const [version, ...more] = await versionsOf(started);
        expect(version !== undefined && more.length === 0, 'one version');
        expect(version?.messageIds.length === 2, `the message and the image (got ${json(version?.messageIds)})`);
        const buttons = telegram.callsOf('editMessageReplyMarkup');
        expect(
            buttons.length === 1 && buttons[0]?.payload.message_id === version?.currentMessageId && version?.currentMessageId !== started.firstMessageId,
            `the buttons land on the image (got ${json(buttons.map((call) => call.payload.message_id))})`
        );
        const fallbacks = fallbacksIn(logs);
        expect(
            fallbacks.length === 1 && fallbacks[0]?.endsWith('reason=final-rejected detail=Bad Request: rich message refused') === true,
            `one fallback line (got ${json(fallbacks)})`
        );
    })
);

results.push(
    await runCase('case 6: an answer past the rich budget demotes; the entities split and the final layout take over', async () => {
        const started = await startReply({ richReplies: true });
        const paragraphs = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 段：${'内容很长。'.repeat(790)}\n\n`);
        const logs = await runReply(started, { steps: textSteps(paragraphs) });
        const { telegram } = started;
        const richCalls = telegram.calls.filter(isRichCall);
        // Counted by content: a spinner refresh under load repeats a frame with another status word
        const frameContents = new Set(richCalls.map((call) => (richMarkdownOf(call) ?? '').replace(RICH_STATUS_LINE, '')));
        expect(frameContents.size === 7, `seven frames fit the budget (got ${frameContents.size})`);
        expect(
            richCalls.every((call) => (richMarkdownOf(call)?.length ?? 0) <= RICH_MAX_SOURCE_LENGTH + 100),
            'none of them over the budget'
        );
        const fallbacks = fallbacksIn(logs);
        const detail = Number(/detail=(\d+)$/.exec(fallbacks[0] ?? '')?.[1]);
        expect(
            fallbacks.length === 1 && fallbacks[0]?.includes('reason=overflow') === true && detail > RICH_MAX_SOURCE_LENGTH,
            `one overflow line with the length (got ${json(fallbacks)})`
        );
        const lastRich = richCalls.at(-1);
        const afterDemotion = lastRich === undefined ? [] : telegram.calls.slice(telegram.calls.indexOf(lastRich) + 1);
        expect(afterDemotion.length > 0 && afterDemotion.every((call) => !isRichCall(call)), 'nothing rich after the demotion');
        expect(telegram.callsOf('sendMessage').some((call) => textOf(call) === CONTINUATION_PLACEHOLDER), 'the stream split into a continuation');
        const [version] = await versionsOf(started);
        expect(version?.text === paragraphs.join(''), 'the stored text is the whole answer');
        expect((version?.messageIds.length ?? 0) >= 8, `the final layout spans the messages it needs (got ${version?.messageIds.length})`);
        const textCalls = afterDemotion.filter((call) => call.method === 'editMessageText' || call.method === 'sendMessage');
        expect(textCalls.every((call) => textOf(call).length <= 4096), 'every message fits Telegram');
        expect(deliveredIn(logs).length === 0, 'no success line');
    })
);

results.push(
    await runCase('case 7: link mode: the link message stays entities with its card, the body continuation goes rich', async () => {
        const started = await startReply({ richReplies: true });
        const logs = await runReply(started, {
            steps: [...thinkingSteps(longThinking()), ...textSteps(['答案来了。', '第二句。'])],
        });
        const { telegram, chatContext } = started;
        const link = chatContext.session.thinkingLink;
        expect(link?.emitted === true, 'the link was emitted');
        const linkEdits = editsOf(telegram, started.firstMessageId);
        const lastLinkEdit = linkEdits.at(-1);
        expect(
            textOf(lastLinkEdit).startsWith(THINKING_LINK_LABEL) &&
                Array.isArray(lastLinkEdit?.payload.entities) &&
                asRecord(lastLinkEdit?.payload.link_preview_options).url === link?.fastPageUrl,
            `the link message is entities with its preview card (got ${json(lastLinkEdit?.payload)})`
        );
        const continuation = telegram.callsOf('sendMessage').find((call) => textOf(call) === CONTINUATION_PLACEHOLDER);
        expect(continuation !== undefined, 'the body opened a continuation');
        const [, bodyMessageId] = chatContext.session.messageIds;
        expect(bodyMessageId !== undefined, 'the body has its own message');
        const bodyEdits = editsOf(telegram, bodyMessageId);
        expect(bodyEdits.length >= 2 && bodyEdits.every(isRichCall), `the body streams and ends rich (got ${bodyEdits.length})`);
        const finalEdit = bodyEdits.at(-1);
        expect(richMarkdownOf(finalEdit) === '答案来了。第二句。', `the final body shows no thinking (got ${json(richMarkdownOf(finalEdit))})`);
        const continuationIndex = continuation === undefined ? -1 : telegram.calls.indexOf(continuation);
        const linkEditIndex = lastLinkEdit === undefined ? -1 : telegram.calls.indexOf(lastLinkEdit);
        expect(
            linkEditIndex !== -1 && continuationIndex > linkEditIndex,
            'the link message takes no edit once the body opened: the final edits only the body'
        );
        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken === link?.token, 'the version stores the link token');
        expect(deliveredIn(logs)[0]?.endsWith('link=true searchLink=false') === true, `the success line names the link (got ${json(deliveredIn(logs))})`);
    })
);

results.push(
    await runCase('case 8: a thinking past 4000 characters at the final leads with a new link message, then the rich body', async () => {
        const started = await startReply({ richReplies: true });
        // The answer starts first: link mode never activates while streaming
        const logs = await runReply(started, { steps: [...textSteps(['答案。']), ...thinkingSteps(longThinking())] });
        const { telegram, chatContext } = started;
        const link = chatContext.session.thinkingLink;
        expect(link !== undefined && link.emitted === false, 'the final created the link');
        const lastFirst = editsOf(telegram, started.firstMessageId).at(-1);
        expect(
            textOf(lastFirst).startsWith(THINKING_LINK_LABEL) && asRecord(lastFirst?.payload.link_preview_options).url === link?.fastPageUrl,
            `the first message became the entities link message (got ${json(lastFirst?.payload)})`
        );
        const sent = telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `the body went out as a new rich message (got ${sent.length})`);
        expect(richMarkdownOf(sent[0]) === '答案。', `without the thinking (got ${json(richMarkdownOf(sent[0]))})`);
        expect(asRecord(sent[0]?.payload.reply_parameters).message_id === started.userMessageId, 'replying to the question');
        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken === link?.token && version?.messageIds.length === 2, 'the version stores the link and both messages');
        expect(deliveredIn(logs)[0]?.includes('link=true') === true, 'the success line names the link');
    })
);

results.push(
    await runCase('case 8: a thinking past the budget with no link to put it behind demotes without rendering it', async () => {
        // The switch read per call: no link can be created, while streaming or at the final
        process.env.THINKING_LINK = '0';
        try {
            const started = await startReply({ richReplies: true });
            // Shaped like a real chain of thought: headings, inline code, nested lists
            const sections = Array.from({ length: 10 }, (_, section) =>
                Array.from(
                    { length: 250 },
                    (_, step) =>
                        `**步骤 ${section}.${step}**\n\n比较 \`value_${step}\` 与 *候选* 的差别：\n\n- 第一点，参见 #${step % 9}\n  - 细节 \`x${step}\`\n- 第二点 **重点**\n\n`
                ).join('')
            );
            const thinkingLength = sections.join('').length;
            let finalStartedAt = 0;
            const logs = await runReply(
                started,
                { steps: [...sections.map((section) => ({ chunk: thinkingChunk(section) })), ...textSteps(['答案。'])] },
                {
                    beforeFinal: () => {
                        finalStartedAt = performance.now();
                    },
                }
            );
            const finalMs = performance.now() - finalStartedAt;
            expect(thinkingLength >= 200_000, `about 200k characters of thinking (got ${thinkingLength})`);
            const fallbacks = fallbacksIn(logs);
            expect(
                fallbacks.length === 1 && fallbacks[0]?.endsWith(`reason=overflow detail=${thinkingLength}`) === true,
                `demoted on the thinking's own length, nothing rendered (got ${json(fallbacks)})`
            );
            const final = editsOf(started.telegram, started.firstMessageId).at(-1);
            expect(
                final !== undefined && !isRichCall(final) && textOf(final).endsWith('答案。'),
                `the entities path delivers the final (got ${json(final?.payload)})`
            );
            // Rendering this thinking as a rich quote took seconds, all of them blocking the bot
            expect(finalMs < 2_000, `the final takes no seconds (got ${Math.round(finalMs)} ms)`);
            expect(deliveredIn(logs).length === 0, 'no success line');
            const [version] = await versionsOf(started);
            expect(version?.text === '答案。' && version.thinkingLinkToken === undefined, 'the version stores the answer, no link');
        } finally {
            delete process.env.THINKING_LINK;
        }
    })
);

results.push(
    await runCase('case 9: a folded search footer trails the rich body as an entities link message; a small one stays inline', async () => {
        const folded = await startReply({ richReplies: true });
        const logs = await runReply(folded, {
            steps: [{ chunk: textChunk('搜到了：答案。') }, { chunk: { type: 'grounding', groundingMetadata: bigFooter() }, frame: false }],
        });
        const body = richMarkdownOf(editsOf(folded.telegram, folded.firstMessageId).at(-1));
        expect(body === '搜到了：答案。', `the body carries no footer (got ${json(body)})`);
        const linkMessage = folded.telegram.callsOf('sendMessage').at(-1);
        expect(
            textOf(linkMessage).startsWith(SEARCH_LINK_LABEL) && typeof asRecord(linkMessage?.payload.link_preview_options).url === 'string',
            `the search link message follows with its card (got ${json(linkMessage?.payload)})`
        );
        const [version] = await versionsOf(folded);
        expect(version?.searchLinkToken !== undefined && version.messageIds.length === 2, 'the version stores the page token and both messages');
        expect(deliveredIn(logs)[0]?.endsWith('link=false searchLink=true') === true, `the success line names the fold (got ${json(deliveredIn(logs))})`);

        const inline = await startReply({ richReplies: true });
        await runReply(inline, {
            steps: [{ chunk: textChunk('搜到了：小答案。') }, { chunk: { type: 'grounding', groundingMetadata: smallFooter() }, frame: false }],
        });
        const inlineBody = richMarkdownOf(editsOf(inline.telegram, inline.firstMessageId).at(-1)) ?? '';
        expect(
            inlineBody.startsWith('搜到了：小答案。\n\n') && inlineBody.includes('<b>GoogleSearch</b>') && inlineBody.includes('<blockquote expandable>'),
            `the small footer rides in the body as HTML (got ${json(inlineBody)})`
        );
        expect(inline.telegram.callsOf('sendMessage').length === 1, 'no message besides the placeholder');
    })
);

results.push(
    await runCase('case 9: a refused search link message leaves the delivered rich body as it is', async () => {
        // The chat stopped taking the bot's messages while the answer streamed:
        // every send after the body fails (a deleted question no longer does,
        // follow-up sends go out standalone then)
        let chatClosed = false;
        const started = await startReply({
            richReplies: true,
            refuse: (call) =>
                chatClosed && call.method === 'sendMessage'
                    ? { error_code: 400, description: 'Bad Request: not enough rights to send text messages to the chat' }
                    : null,
        });
        // Past one entities message: a re-layout would need a second body message
        const paragraphs = Array.from({ length: 3 }, (_, index) => `第 ${index + 1} 段：${'内容很长。'.repeat(300)}`);
        const logs = await runReply(
            started,
            {
                steps: [
                    ...paragraphSteps(paragraphs),
                    { chunk: { type: 'grounding', groundingMetadata: bigFooter() }, frame: false },
                ],
            },
            {
                beforeFinal: () => {
                    chatClosed = true;
                },
            }
        );
        const { telegram } = started;
        const edits = editsOf(telegram, started.firstMessageId);
        const finalEdit = edits.at(-1);
        expect(
            isRichCall(finalEdit ?? { method: '', payload: {} }) && richMarkdownOf(finalEdit) === paragraphs.join('\n\n'),
            `the reply's message ends as the whole rich body (got ${json(finalEdit?.payload)})`
        );
        const linkSends = telegram.callsOf('sendMessage').filter((call) => textOf(call).startsWith(SEARCH_LINK_LABEL));
        expect(linkSends.length === 1, `the search link message was tried once (got ${linkSends.length})`);
        const linkSendIndex = linkSends[0] === undefined ? -1 : telegram.calls.indexOf(linkSends[0]);
        const finalEditIndex = finalEdit === undefined ? -1 : telegram.calls.indexOf(finalEdit);
        expect(
            finalEditIndex !== -1 && finalEditIndex < linkSendIndex,
            'no entities re-layout rewrites the body after the refusal'
        );
        expect(
            telegram.calls.slice(linkSendIndex + 1).every((call) => call.method !== 'editMessageText' && call.method !== 'sendMessage'),
            `nothing is sent or rewritten after it (got ${json(telegram.calls.slice(linkSendIndex + 1).map((call) => call.method))})`
        );
        const [version] = await versionsOf(started);
        expect(
            json(version?.messageIds) === json([started.firstMessageId]) && version?.currentMessageId === started.firstMessageId,
            `the stored messages are the one in the chat (got ${json(version?.messageIds)})`
        );
        expect(version?.text === paragraphs.join('\n\n'), 'the stored text is the whole answer');
        expect(fallbacksIn(logs).length === 0, `no fallback (got ${json(fallbacksIn(logs))})`);
        expect(
            logs.some((line) => line.startsWith('[rich] final layout did not fully deliver')),
            'the missing link message is logged'
        );
        expect(deliveredIn(logs)[0]?.endsWith('link=false searchLink=true') === true, `the success line (got ${json(deliveredIn(logs))})`);
    })
);

results.push(
    await runCase('case 10: a media-only reply makes no rich call at all', async () => {
        const started = await startReply({ richReplies: true });
        await runReply(started, { steps: [{ chunk: { type: 'image', imageData: PNG_BYTES }, frame: false }] });
        const { telegram } = started;
        expect(telegram.calls.every((call) => !isRichCall(call)), `no rich call (got ${json(telegram.calls.map((call) => call.method))})`);
        expect(telegram.callsOf('sendPhoto').length === 1, 'the image went out');
        expect(
            telegram.callsOf('deleteMessage').some((call) => call.payload.message_id === started.firstMessageId),
            'and took the placeholder\'s place'
        );
    })
);

results.push(
    await runCase('case 11: a failure shows the rich error display; a refused one falls back to the entities display', async () => {
        const failure = (): FailingStream => ({
            steps: [{ chunk: thinkingChunk('想到一半') }, ...textSteps(['答到一半，', '还有']) ],
            failure: new Error('got status: 500 Internal Server Error'),
        });
        const started = await startReply({ richReplies: true });
        const logs = await runReply(started, failure());
        const errorEdit = editsOf(started.telegram, started.firstMessageId).at(-1);
        const markdown = richMarkdownOf(errorEdit) ?? '';
        expect(
            markdown ===
                '<blockquote expandable>想到一半</blockquote>\n\n答到一半，还有\n\n<p><i>⚠ AI 服务暂时不可用，请稍后重试</i></p>',
            `thinking quote, partial answer, sanitized error line (got ${json(markdown)})`
        );
        expect(!markdown.includes('Internal Server Error'), 'raw English 500 never leaks to Telegram');
        expect(json(labelsOf(errorEdit)) === json(['重试']), `with the retry button (got ${json(labelsOf(errorEdit))})`);
        expect(fallbacksIn(logs).length === 0, 'no fallback');
        const [version] = await versionsOf(started);
        expect(
            version?.errorMessage === 'got status: 500 Internal Server Error' && version.text === '答到一半，还有',
            'the version stores the partial text and keeps the raw error for troubleshooting'
        );

        const refused = await startReply({
            richReplies: true,
            refuse: (call) => (richMarkdownOf(call)?.includes('⚠') === true ? { error_code: 400, description: 'Bad Request: refused' } : null),
        });
        const refusedLogs = await runReply(refused, failure());
        const entitiesError = editsOf(refused.telegram, refused.firstMessageId).at(-1);
        expect(
            !isRichCall(entitiesError ?? { method: '', payload: {} }) &&
                textOf(entitiesError).includes('⚠ AI 服务暂时不可用，请稍后重试') &&
                !textOf(entitiesError).includes('Internal Server Error') &&
                json(labelsOf(entitiesError)) === json(['重试']),
            `the entities error display follows, with the retry button (got ${json(entitiesError?.payload)})`
        );
        const fallbacks = fallbacksIn(refusedLogs);
        expect(
            fallbacks.length === 1 && fallbacks[0]?.endsWith('reason=error-rejected detail=Bad Request: refused') === true,
            `one fallback line (got ${json(fallbacks)})`
        );
    })
);

/** A user-safe failure with ~600 characters of description: exercises the error line's own budget limit */
const longFailure = (): Error =>
    userFacingError(`服务返回了详细错误说明：${'服务端返回了很长的错误说明。'.repeat(42)}`);

/** The length of the error display with nothing left out */
const uncutErrorDisplayLength = (text: string, thinking: string | undefined, failure: Error): number =>
    buildRichErrorDisplay({
        text,
        thinking,
        errorLines: buildErrorLine(failure.message),
        maxLength: Number.POSITIVE_INFINITY,
    }).length;

/** Where the error line starts in a display */
const ERROR_LINE_START = '\n\n<p><i>⚠ 服务返回了详细错误说明：';

results.push(
    await runCase('case 11: an error display over the budget stays rich: the thinking quote goes first', async () => {
        const started = await startReply({ richReplies: true });
        const thinking = `先想清楚。${'思考'.repeat(1_000)}`;
        // Every frame fits; the error line is what takes the display over
        const paragraphs = Array.from({ length: 7 }, (_, index) => `第 ${index + 1} 段：${'内容很长。'.repeat(793)}`);
        const answer = paragraphs.join('\n\n');
        const failure = longFailure();
        const logs = await runReply(started, { steps: [{ chunk: thinkingChunk(thinking) }, ...paragraphSteps(paragraphs)], failure });
        expect(
            uncutErrorDisplayLength(answer, thinking, failure) > RICH_MAX_SOURCE_LENGTH,
            `with its thinking quote the display is over the budget (got ${uncutErrorDisplayLength(answer, thinking, failure)})`
        );
        const errorEdit = editsOf(started.telegram, started.firstMessageId).at(-1);
        const markdown = richMarkdownOf(errorEdit) ?? '';
        expect(
            errorEdit !== undefined && isRichCall(errorEdit) && markdown.length <= RICH_MAX_SOURCE_LENGTH,
            `the error display is rich and fits (got ${markdown.length} characters)`
        );
        expect(
            markdown.startsWith(`${answer}${ERROR_LINE_START}`) && !markdown.includes('<blockquote'),
            `the whole answer, then the error line, no thinking quote (got ${json(markdown.slice(0, 40))}…${json(markdown.slice(-80))})`
        );
        expect(json(labelsOf(errorEdit)) === json(['重试']), `with the retry button (got ${json(labelsOf(errorEdit))})`);
        expect(fallbacksIn(logs).length === 0, `no fallback (got ${json(fallbacksIn(logs))})`);
        const [version] = await versionsOf(started);
        expect(version?.errorMessage !== undefined && version.text === answer, 'the version stores the whole answer and the error');
    })
);

results.push(
    await runCase('case 11: an answer too long for the error display keeps its head up to a paragraph, then …', async () => {
        const started = await startReply({ richReplies: true });
        const paragraphs = Array.from({ length: 7 }, (_, index) => `第 ${index + 1} 段：${'内容很长。'.repeat(849)}`);
        const answer = paragraphs.join('\n\n');
        const failure = longFailure();
        const logs = await runReply(started, { steps: paragraphSteps(paragraphs), failure });
        expect(
            uncutErrorDisplayLength(answer, undefined, failure) > RICH_MAX_SOURCE_LENGTH,
            `the answer and the error line are over the budget (got ${uncutErrorDisplayLength(answer, undefined, failure)})`
        );
        const errorEdit = editsOf(started.telegram, started.firstMessageId).at(-1);
        const markdown = richMarkdownOf(errorEdit) ?? '';
        expect(
            errorEdit !== undefined && isRichCall(errorEdit) && markdown.length <= RICH_MAX_SOURCE_LENGTH,
            `the error display is rich and fits (got ${markdown.length} characters)`
        );
        expect(
            markdown.startsWith(`${paragraphs.slice(0, 6).join('\n\n')}\n\n<p>…</p>${ERROR_LINE_START}`),
            `six whole paragraphs, the cut mark, then the error line (got ${json(markdown.slice(0, 40))}…${json(markdown.slice(-600, -480))})`
        );
        expect(json(labelsOf(errorEdit)) === json(['重试']), `with the retry button (got ${json(labelsOf(errorEdit))})`);
        expect(fallbacksIn(logs).length === 0, `no fallback (got ${json(fallbacksIn(logs))})`);
        const [version] = await versionsOf(started);
        expect(version?.errorMessage !== undefined && version.text === answer, 'the version stores the whole answer and the error');
    })
);

results.push(
    await runCase('case 11: a long code block is cut for the error display without a construct-aware split', async () => {
        // About 60k characters of code over a budget 2k shorter. The
        // construct-aware raw splitter, quadratic on code blocks and tables,
        // took seconds on this, blocking every chat while it ran.
        const code = Array.from({ length: 1_500 }, (_, index) => `const value${index} = compute(${index}); // 第 ${index} 行`);
        const answer = `完整文件：\n\n\`\`\`ts\n${code.join('\n')}\n\`\`\``;
        const maxLength = answer.length - 2_000;
        const startedAt = performance.now();
        const display = buildRichErrorDisplay({ text: answer, errorLines: buildErrorLine(longFailure().message), maxLength });
        const elapsed = performance.now() - startedAt;
        expect(display.length <= maxLength, `the display fits (got ${display.length} of ${maxLength})`);
        const cutMarkAt = display.indexOf('\n\n<p>…</p>');
        const fences = display.slice(0, cutMarkAt).match(/^```/gm) ?? [];
        expect(
            display.startsWith('完整文件：\n\n```ts\nconst value0 = compute(0);') && cutMarkAt > 0 && fences.length === 2,
            `the head of the code, its fence closed, then the cut mark (got ${json(display.slice(cutMarkAt - 80, cutMarkAt + 20))})`
        );
        expect(display.slice(cutMarkAt).includes(ERROR_LINE_START), 'the error line follows the cut mark');
        expect(elapsed < 1_500, `built quickly (took ${Math.round(elapsed)} ms)`);
    })
);

results.push(
    await runCase('case 11: raw errors and unconfigured platforms never leak English details or env-var names', async () => {
        const rawUnconfigured = new AppError(
            'Platform "openai" is not configured (missing OPENAI_API_KEY): Missing credentials',
            'PLATFORM_UNCONFIGURED'
        );
        const started = await startReply({ richReplies: true });
        await runReply(started, { steps: [], failure: rawUnconfigured });
        const edit = editsOf(started.telegram, started.firstMessageId).at(-1);
        const markdown = richMarkdownOf(edit) ?? '';
        expect(
            markdown.includes('当前模型平台暂未配置，请联系管理员或切换其他模型') &&
                !markdown.includes('OPENAI_API_KEY') &&
                !markdown.includes('Platform'),
            `unconfigured platform error is sanitized in Telegram (got ${json(markdown)})`
        );
        const [version] = await versionsOf(started);
        expect(
            version?.errorMessage === rawUnconfigured.message,
            'stored version keeps the raw error for troubleshooting'
        );

        // Verify direct formatErrorForUser mappings (live errors & `{ message }` replays)
        expect(
            formatErrorForUser(new Error('401 UNAUTHENTICATED: invalid api key sk-secret')) ===
                'AI 服务鉴权异常，请联系管理员',
            '401 auth error is sanitized'
        );
        expect(
            formatErrorForUser({ message: '400 Bad Request: maximum context length exceeded' }) ===
                '对话内容过长，请开启新话题或精简上下文后重试',
            'context length takes precedence over generic 400'
        );
        expect(
            formatErrorForUser({ message: 'got status: 400 Invalid argument' }) ===
                '请求参数异常，请稍后重试或切换模型',
            'generic 400 is sanitized'
        );
        expect(
            formatErrorForUser(new Error('Maximum retries exceeded')) ===
                '多次重试后仍未成功，请稍后重试',
            'max retries is sanitized'
        );
        expect(
            formatErrorForUser(new Error('unexpected internal stack frame at foo.ts:42')) ===
                '生成回复时出错，请稍后重试',
            'unknown error uses safe Chinese fallback instead of raw message'
        );
        expect(
            formatErrorForUser('arbitrary raw string secret=123') === '生成回复时出错，请稍后重试',
            'arbitrary string never passes through'
        );
    })
);

results.push(
    await runCase(
        'case 11: a kept checkpoint adds "已保留前 N 轮" to the rich error display',
        quietCase(async () => {
            const chatId = takeChatId();
            await updateChatSettings({ chatId, patch: { richReplies: true }, actor: OWNER });
            try {
                await bench.failedAfterRound1({ label: 'r1', thinking: ['先查一下'], calls: [webLookup('k-on')] }, { chatId });
                const errorEdit = bench.telegram.callsOf('editMessageText').filter(isRichCall).at(-1);
                const markdown = richMarkdownOf(errorEdit) ?? '';
                expect(
                    markdown.endsWith('<p><i>⚠ Request contains an invalid argument.</i><br><i>已保留前 1 轮</i></p>') ||
                        /<p><i>⚠ [^<]+<\/i><br><i>已保留前 1 轮<\/i><\/p>$/.test(markdown),
                    `the error and the kept rounds close the display (got ${json(markdown.slice(-120))})`
                );
                expect(json(labelsOf(errorEdit)) === json(['继续', '重试']), `with [继续] [重试] (got ${json(labelsOf(errorEdit))})`);
            } finally {
                await updateChatSettings({ chatId, patch: { richReplies: false }, actor: OWNER });
            }
        })
    )
);

results.push(
    await runCase('case 12: a stop puts [stopped] inside the rich body', async () => {
        const started = await startReply({ richReplies: true });
        await runReply(started, {
            steps: [
                ...textSteps(['说到一半', '，还没说完']),
                {
                    chunk: textChunk('不会显示'),
                    frame: false,
                    before: () => started.chatContext.session.streamController.abort(),
                },
            ],
        });
        const final = richMarkdownOf(editsOf(started.telegram, started.firstMessageId).at(-1));
        expect(final === `说到一半，还没说完\n\n<p>${STOPPED_RESPONSE_TEXT}</p>`, `the stop marker is its own paragraph (got ${json(final)})`);
        const [version] = await versionsOf(started);
        expect(version?.wasStoppedByUser === true && version.text === '说到一半，还没说完', 'the version records the stop');
    })
);

results.push(
    await runCase(
        'case 13: 重试 follows the switch as the click finds it; the placeholder is plain text, then rich edits',
        quietCase(async () => {
            const chatId = takeChatId();
            const { telegram, vertex } = bench;
            await updateChatSettings({ chatId, patch: { richReplies: true }, actor: OWNER });
            try {
                vertex.reset([answer('第一版的回答。')]);
                telegram.reset();
                const reply = await bench.ask(chatId, '@AfterSchoolTeatimeBot 说点什么');
                const firstFinal = telegram.calls.filter(isRichCall).at(-1);
                expect(richMarkdownOf(firstFinal)?.endsWith('第一版的回答。') === true, `the chat handler made the reply rich (got ${json(richMarkdownOf(firstFinal))})`);

                await updateChatSettings({ chatId, patch: { richReplies: false }, actor: OWNER });
                vertex.reset([answer('第二版的回答。')]);
                telegram.reset();
                await bench.retryReply(reply);
                expect(telegram.calls.every((call) => !isRichCall(call)), 'switched off: the new version is entities');
                expect(
                    textOf(telegram.callsOf('editMessageText').at(-1)).endsWith('第二版的回答。'),
                    `and ends as text (got ${json(textOf(telegram.callsOf('editMessageText').at(-1)))})`
                );

                await updateChatSettings({ chatId, patch: { richReplies: true }, actor: OWNER });
                vertex.reset([answer('第三版的回答。')]);
                telegram.reset();
                await bench.retryReply(reply);
                const edits = telegram.callsOf('editMessageText');
                expect(
                    textOf(edits[0]) === INITIAL_STREAM_STATUS && !isRichCall(edits[0] ?? { method: '', payload: {} }),
                    `the retry first edits the message back to the plain placeholder (got ${json(edits[0]?.payload)})`
                );
                // The scripted model answers within the update throttle: frames may coalesce into the final
                expect(
                    edits.slice(1).length >= 1 && edits.slice(1).every(isRichCall),
                    `then every edit is rich (got ${json(edits.slice(1).map((call) => Object.keys(call.payload)))})`
                );
                expect(richMarkdownOf(edits.at(-1))?.endsWith('第三版的回答。') === true, 'ending with the new answer');
                expect((await bench.stored(reply)).getVersions().length === 3, 'three versions');
            } finally {
                await updateChatSettings({ chatId, patch: { richReplies: false }, actor: OWNER });
            }
        })
    )
);

results.push(
    await runCase(
        'case 14: 继续 stays ready whatever the switch says, and the resumed version follows it',
        quietCase(async () => {
            const chatId = takeChatId();
            const { telegram, vertex } = bench;
            const reply = await bench.failedAfterRound1({ label: 'r1', thinking: ['先查一下'], calls: [webLookup('k-on')] }, { chatId });
            try {
                for (const richReplies of [true, false, true]) {
                    await updateChatSettings({ chatId, patch: { richReplies }, actor: OWNER });
                    const ctx = contextOf(
                        callbackUpdate({ chatId, messageId: reply.firstMessageId, userId: FULL_USER_ID, data: 'resp:continue' }),
                        telegram
                    );
                    const check = await checks.checkContinue(ctx, await bench.stored(reply), bench.registry);
                    expect(check.kind === 'ready', `switch ${String(richReplies)}: ready (got ${json(check)})`);
                }
                vertex.reset([answer('接着说完。')]);
                telegram.reset();
                await bench.continueReply(reply);
                const final = telegram.calls.filter(isRichCall).at(-1);
                expect(richMarkdownOf(final)?.includes('接着说完。') === true, `the resumed version is rich (got ${json(richMarkdownOf(final))})`);
            } finally {
                await updateChatSettings({ chatId, patch: { richReplies: false }, actor: OWNER });
            }
        })
    )
);

results.push(
    await runCase(
        'the switch flipped while a reply runs does not change its form halfway',
        quietCase(async () => {
            const chatId = takeChatId();
            const { telegram, vertex } = bench;
            await updateChatSettings({ chatId, patch: { richReplies: true }, actor: OWNER });
            try {
                vertex.reset([stalledRound('还在想', '说到一半')]);
                telegram.reset();
                const asked = bench.askInBackground(chatId, '@AfterSchoolTeatimeBot 慢慢说');
                await waitUntil('the answer to stream', () =>
                    botMessageService.listActiveSessions().some((session) => session.chatId === chatId && session.textBuffer === '说到一半')
                );
                await updateChatSettings({ chatId, patch: { richReplies: false }, actor: OWNER });
                await bench.stopReply(await bench.runningReplyOf(chatId));
                await asked.done;
                const final = telegram.callsOf('editMessageText').at(-1);
                expect(
                    richMarkdownOf(final) === `<blockquote expandable>还在想</blockquote>\n\n说到一半\n\n<p>${STOPPED_RESPONSE_TEXT}</p>`,
                    `the reply ends rich as it started (got ${json(final?.payload)})`
                );
            } finally {
                await updateChatSettings({ chatId, patch: { richReplies: false }, actor: OWNER });
            }
        })
    )
);

results.push(
    await runCase('case 15: /picbanana and /picgpt contexts never go rich', async () => {
        for (const commandType of ['picbanana', 'picgpt'] as const) {
            const started = await startReply({ richReplies: true, commandType });
            expect(started.chatContext.delivery === 'entities', `${commandType}: the context is entities`);
            await runReply(started, { steps: textSteps(['只有文字，']) });
            expect(started.telegram.calls.every((call) => !isRichCall(call)), `${commandType}: no rich call`);

            const session = await quietly(() =>
                botMessageService.startRetry(started.chatContext.ctx, started.firstMessageId, { model: MODEL })
            );
            if (session === null) throw new Error('offline: the retry session did not start');
            const retry = trackReply(
                responseHandler.createChatContextForRetry(started.chatContext.ctx, session, commandType, { richReplies: true })
            );
            expect(retry.delivery === 'entities', `${commandType}: its retry context is entities too`);
            await runReply({ ...started, chatContext: retry }, { steps: textSteps(['重试也只有文字，']) });
            expect(started.telegram.calls.every((call) => !isRichCall(call)), `${commandType}: no rich call in the retry`);
        }
    })
);

/** Half of a character outside the BMP, which no valid UTF-8 can carry */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

results.push(
    await runCase('case 16: emoji in the thinking, a status line and the answer stay whole in every rich call', async () => {
        // telegram-md-entities 0.8.0 lost one UTF-16 unit per emoji in toRichHtml
        const started = await startReply({ richReplies: true });
        await runReply(started, {
            steps: [
                { chunk: thinkingChunk('用户说 "今天好开心😄🎉"，我应该回应他的情绪。最后确认一下语气👍') },
                { chunk: { type: 'status', status: { text: '🔍 正在翻聊天记录…', chatAction: 'typing' } } },
                ...textSteps(['好的😄', '，一起开心🎉']),
            ],
        });
        const richTexts = editsOf(started.telegram, started.firstMessageId)
            .filter(isRichCall)
            .map((call) => richMarkdownOf(call) ?? '');
        expect(
            richTexts.length > 0 && richTexts.every((markdown) => !LONE_SURROGATE.test(markdown)),
            `no rich call carries half an emoji (got ${json(richTexts)})`
        );
        expect(
            richTexts.some((markdown) => markdown.includes('<i>🔍 正在翻聊天记录…</i>')),
            `the status line keeps its last character (got ${json(richTexts)})`
        );
        const final = richTexts.at(-1) ?? '';
        expect(
            final.includes('最后确认一下语气👍</blockquote>') && final.endsWith('好的😄，一起开心🎉'),
            `the final keeps the thinking's last characters and the whole answer (got ${json(final)})`
        );
    })
);

/** The link a #N of the reply's context opens, as message-link.ts builds it */
const messageLinkOf = (chatId: number, messageId: number): string =>
    `https://t.me/c/${String(chatId).replace(/^-100/, '')}/${messageId}`;

const anchorOf = (url: string, label: string): string => `<a href="${url}">${label}</a>`;

results.push(
    await runCase('case 17: a #N in the answer is a link in the rich frames and the final; code and unknown numbers stay text', async () => {
        const started = await startReply({ richReplies: true });
        const { chatId, userMessageId } = started;
        const earlierMessageId = takeMessageId();
        setContextNumbering(chatId, userMessageId, new Map([[1, earlierMessageId], [2, userMessageId]]));
        const first = anchorOf(messageLinkOf(chatId, earlierMessageId), '#1');
        const second = anchorOf(messageLinkOf(chatId, userMessageId), '#2');
        await runReply(started, {
            steps: paragraphSteps([
                '见 #1 的说法',
                '- 列表里 #2，代码 `#1` 和 #9 不变',
                '<details><summary>折叠 #1</summary>\n\n里面 **#2**\n\n</details>',
                '<code>#1</code>、[见 #1](https://example.com)、**Alice**#1 都不是',
                // A line that starts with '#' is a heading to Telegram: the
                // link's tag keeps it a paragraph, an unknown number is escaped
                '#2 说得对\n#9 没这条',
            ]),
        });
        const richTexts = editsOf(started.telegram, started.firstMessageId)
            .filter(isRichCall)
            .map((call) => richMarkdownOf(call) ?? '');
        expect(
            richTexts.length > 1 && richTexts.every((markdown) => markdown.includes(`见 ${first} 的说法`)),
            `every rich call links #1 (got ${json(richTexts)})`
        );
        const final = richTexts.at(-1) ?? '';
        for (const piece of [
            `- 列表里 ${second}，代码 \`#1\` 和 #9 不变`,
            `<summary>折叠 ${first}</summary>`,
            `里面 <b>${second}</b>`,
            // Code, a link already, and a reference glued to a word stay text
            '<code>#1</code>、[见 #1](https://example.com)、<b>Alice</b>#1 都不是',
            `\n\n${second} 说得对\\\n\\#9 没这条`,
        ]) {
            expect(final.includes(piece), `the final carries ${json(piece)} (got ${json(final)})`);
        }
        const [version] = await versionsOf(started);
        expect(version?.text.includes('见 #1 的说法') === true, 'the stored text keeps the plain #1');
    })
);

results.push(
    await runCase('case 17: the rich error display links #N, in a cut head as well', async () => {
        const url = 'https://t.me/c/42/7';
        const resolveContextLink = (contextNumber: number): string | undefined => (contextNumber === 1 ? url : undefined);
        const errorLines = buildErrorLine('出错了');
        const whole = buildRichErrorDisplay({ text: '见 #1', errorLines, resolveContextLink, maxLength: RICH_MAX_SOURCE_LENGTH });
        expect(whole.startsWith(`见 ${anchorOf(url, '#1')}`), `the uncut display links #1 (got ${json(whole.slice(0, 80))})`);
        const head = `见 #1 ${'内容。'.repeat(400)}`;
        const answerText = `${head}\n\n${'后文。'.repeat(2000)}`;
        const cut = buildRichErrorDisplay({ text: answerText, errorLines, resolveContextLink, maxLength: 4000 });
        expect(
            cut.length <= 4000 && cut.startsWith(`见 ${anchorOf(url, '#1')}`) && cut.includes('<p>…</p>'),
            `the cut display keeps the link in its head (got ${cut.length} characters, ${json(cut.slice(0, 80))})`
        );
        const unlinked = buildRichErrorDisplay({ text: '见 #1', errorLines, maxLength: RICH_MAX_SOURCE_LENGTH });
        expect(unlinked.startsWith('见 #1'), `without a resolver #1 stays text (got ${json(unlinked.slice(0, 40))})`);
    })
);

results.push(
    await runCase('case 17: the error display cut never leaves part of a #N, and many links do not empty the head', async () => {
        const errorLines = buildErrorLine('出错了');
        const urls: Record<number, string> = { 1: 'https://t.me/c/42/1', 12: 'https://t.me/c/42/12' };
        const resolveContextLink = (contextNumber: number): string | undefined => urls[contextNumber];
        // One long line: the cut falls at a plain position, somewhere around
        // the #12 as the budget moves one character at a time
        const line = `${'字'.repeat(2000)} #12 ${'字'.repeat(1000)}`;
        const linkedToOne: number[] = [];
        let keptReference = false;
        let cutBeforeReference = false;
        for (let maxLength = 2400; maxLength <= 2700; maxLength += 1) {
            const display = buildRichErrorDisplay({ text: line, errorLines, resolveContextLink, maxLength });
            if (display.includes(`${urls[1]}"`)) linkedToOne.push(maxLength);
            if (display.includes(`${urls[12]}"`)) keptReference = true;
            if (!display.includes('#1')) cutBeforeReference = true;
        }
        expect(linkedToOne.length === 0, `no cut leaves #1 of #12 as a link (budgets ${json(linkedToOne)})`);
        expect(
            keptReference && cutBeforeReference,
            `the sweep crosses #12: some budgets keep it whole, some cut before it (kept ${keptReference}, cut before ${cutBeforeReference})`
        );

        // A cut inside code, a link or a formula leaves it open, and the
        // strict form would read what it held as text; a cut right after a
        // '#12' glued to markup ('#12**x**' reads '#12x') leaves it bare.
        // None of these #12 is a link in the whole display, so no cut may
        // make one
        const createdLinks: string[] = [];
        for (const middle of [
            ' [见 #12](https://example.com/x) ',
            ' `#12` ',
            ' $x #12$ ',
            ' [PR](https://example.com/#12) ',
            ' [见 #12](https://x.com/$1) 后 #3 ',
            ' #12**x** ',
            ' #12`x` ',
            ' #12<b>x</b> ',
            ' #12-15 ',
        ]) {
            const text = `${'字'.repeat(2000)}${middle}${'字'.repeat(1000)}`;
            for (let maxLength = 2500; maxLength <= 2600; maxLength += 1) {
                const display = buildRichErrorDisplay({ text, errorLines, resolveContextLink, maxLength });
                if (display.includes(`${urls[12]}"`) || display.includes(`${urls[1]}"`)) {
                    createdLinks.push(`${middle.trim()} at ${maxLength}`);
                }
            }
        }
        expect(createdLinks.length === 0, `no cut links a #12 the whole display shows as text (got ${json(createdLinks.slice(0, 4))})`);

        // A cut never splits a surrogate pair
        const emoji = '😀'.repeat(1500);
        const splitPairs: number[] = [];
        for (let maxLength = 2000; maxLength <= 2100; maxLength += 1) {
            const display = buildRichErrorDisplay({ text: emoji, errorLines, resolveContextLink, maxLength });
            if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(display)) splitPairs.push(maxLength);
        }
        expect(splitPairs.length === 0, `no display holds half an emoji (budgets ${json(splitPairs.slice(0, 4))})`);

        // References bunched at the top of a long line (about 50 rendered
        // characters each): later passes scale by what the last cut took
        // off, not by the head's average, so the cut settles with the head
        const linkOfNumber = (contextNumber: number): string => `https://t.me/c/1234567890/${100_000 + contextNumber}`;
        const references = Array.from({ length: 580 }, (_, index) => `#${(index % 99) + 1}，`).join('');
        const bunched = buildRichErrorDisplay({
            text: `${references}${'字'.repeat(30_000)}`,
            errorLines,
            resolveContextLink: linkOfNumber,
            maxLength: RICH_MAX_SOURCE_LENGTH,
        });
        expect(
            bunched.length <= RICH_MAX_SOURCE_LENGTH && bunched.startsWith(anchorOf(linkOfNumber(1), '#1')),
            `the head of bunched references is kept (got ${bunched.length} characters, ${json(bunched.slice(0, 60))})`
        );
        // The other way round: the first cut takes only plain text off, so
        // the next pass scales by 1 and would cut everything; it keeps half
        const fewerPlain = buildRichErrorDisplay({
            text: `${Array.from({ length: 650 }, (_, index) => `#${(index % 99) + 1}，`).join('')}${'字'.repeat(10_000)}`,
            errorLines,
            resolveContextLink: linkOfNumber,
            maxLength: RICH_MAX_SOURCE_LENGTH,
        });
        expect(
            fewerPlain.length <= RICH_MAX_SOURCE_LENGTH && fewerPlain.length > RICH_MAX_SOURCE_LENGTH / 2,
            `a later pass keeps a head that fits (got ${fewerPlain.length} characters, ${json(fewerPlain.slice(0, 60))})`
        );

        // About 12 rendered characters per source character: the head is
        // scaled down instead of dropped
        const dense = '#1 '.repeat(3000);
        const display = buildRichErrorDisplay({ text: dense, errorLines, resolveContextLink, maxLength: RICH_MAX_SOURCE_LENGTH });
        expect(
            display.length <= RICH_MAX_SOURCE_LENGTH && display.startsWith(anchorOf(urls[1] ?? '', '#1')),
            `a head of linked references is kept (got ${display.length} characters, ${json(display.slice(0, 60))})`
        );
    })
);


// ---------------------------------------------------------------------------
// Inline pictures (v5): parse, L1/L2/L3, uploads and the delivered-block check
// ---------------------------------------------------------------------------

/** PNG magic + a distinguishing byte: both sniff as a picture, no two are identical */
const pictureBytes = (marker: number): Buffer => Buffer.concat([PNG_BYTES, Buffer.from([marker])]);

type RefBytes = { readonly data: Buffer; readonly mimeType: string };

/** Resolve every ref to a distinct picture, except the ones the case wants to fail */
const pictureResolver = (
    options: { readonly missing?: readonly string[]; readonly calls?: string[] } = {}
): ((ref: string) => Promise<RefBytes | null>) => {
    let drawn = 0;
    return async (ref: string) => {
        options.calls?.push(ref);
        if (options.missing?.includes(ref) === true) return null;
        drawn += 1;
        return { data: pictureBytes(drawn), mimeType: 'image/png' };
    };
};

/** Start a reply whose streamed answer is the given text, as the stream would leave it */
const startInlineReply = async (
    text: string,
    options: { readonly refuse?: FakeTelegramOptions['refuse']; readonly richBlocks?: FakeTelegramOptions['richBlocks'] } = {}
): Promise<StartedReply> => {
    const started = await startReply({ richReplies: true, ...options });
    started.chatContext.session.textBuffer = text;
    return started;
};

/** The response a never-streamed reply hands the final delivery */
const EMPTY_RESPONSE: AIResponse = { text: '', thinkingText: '', images: [] };

type RichFinalResult = import('../../src/reply/rich-delivery.js').RichFinalResult;

const deliverInline = async (started: StartedReply, refBytes: (ref: string) => Promise<RefBytes | null>): Promise<RichFinalResult> => {
    await prepareInlineReply(started.chatContext, { resolveRef: refBytes });
    return deliverRichFinal(started.chatContext, {
        response: EMPTY_RESPONSE,
        googleSearch: buildGoogleSearchDocument([]),
        wasStoppedByUser: false,
    });
};

/** The media entries of a rich call: their ids and the upload each carries */
const richMediaOf = (call: TelegramCall | undefined): readonly { readonly id: string; readonly upload: unknown }[] => {
    const media = asRecord(call?.payload.rich_message).media;
    if (!Array.isArray(media)) return [];
    return media.map((item) => {
        const entry = asRecord(item);
        return { id: typeof entry.id === 'string' ? entry.id : '', upload: asRecord(entry.media).media };
    });
};

const MEDIA_BLOCK = /!\[\]\(tg:\/\/photo\?id=([A-Za-z0-9_-]+)(?:\s+"([^"]*)")?\)/g;

/** The media ids a body's markdown references, in order (a repeated reference repeats the id) */
const bodyMediaIdsOf = (markdown: string): string[] =>
    [...markdown.matchAll(MEDIA_BLOCK)].map((matched) => matched[1] ?? '');

const richCallsOf = (started: StartedReply): TelegramCall[] =>
    editsOf(started.telegram, started.firstMessageId).filter(isRichCall);

results.push(
    await runCase('inline: one picture becomes a media block and one upload of the same id', async () => {
        const started = await startInlineReply('第一段。\n\n![图一](g1)\n\n第二段。');
        const result = await deliverInline(started, pictureResolver());
        expect(result.kind === 'delivered', `delivered (got ${json(result)})`);
        const final = richCallsOf(started).at(-1);
        const markdown = richMarkdownOf(final) ?? '';
        expect(
            markdown === '第一段。\n\n![](tg://photo?id=img1 "图一")\n\n第二段。',
            `the block stands where the marker was (got ${json(markdown)})`
        );
        expect(json(bodyMediaIdsOf(markdown)) === json(['img1']), 'the body references the media id');
        const media = richMediaOf(final);
        expect(
            media.length === 1 && media[0]?.id === 'img1' && media[0]?.upload instanceof InputFile,
            `the request uploads exactly that id (got ${json(media.map((item) => item.id))})`
        );
        // What the reply stores and shows elsewhere has no marker left
        expect(
            started.chatContext.session.textBuffer === '第一段。\n\n第二段。',
            `the stored text is the clean one (got ${json(started.chatContext.session.textBuffer)})`
        );
        expect(started.chatContext.inlineDelivery === 'rich', 'the pictures went inline');
        expect(
            started.chatContext.richAnswerMarkdown === markdown,
            `the snapshot is the answer section as delivered (got ${json(started.chatContext.richAnswerMarkdown)})`
        );
        expect(started.chatContext.inlineImages?.length === 1, 'one picture stays on the reply');
    })
);

results.push(
    await runCase('inline: 2 and 5 pictures keep the markdown references and the uploads in one order', async () => {
        for (const count of [2, 5]) {
            const markers = Array.from({ length: count }, (_, index) => `![图 ${index + 1}](g${index + 1})`);
            const started = await startInlineReply(`前言。\n\n${markers.join('\n\n')}\n\n结尾。`);
            const result = await deliverInline(started, pictureResolver());
            expect(result.kind === 'delivered', `${count} pictures: delivered`);
            const final = richCallsOf(started).at(-1);
            const markdown = richMarkdownOf(final) ?? '';
            const ids = Array.from({ length: count }, (_, index) => `img${index + 1}`);
            expect(json(bodyMediaIdsOf(markdown)) === json(ids), `${count} pictures: the body references ${json(ids)}`);
            const media = richMediaOf(final);
            expect(json(media.map((item) => item.id)) === json(ids), `${count} pictures: one upload per id, in order`);
            expect(
                media.every((item) => item.upload instanceof InputFile),
                `${count} pictures: every media entry carries bytes`
            );
            expect(markdown.includes('前言。') && markdown.includes('结尾。'), `${count} pictures: the text around them stays`);
        }
    })
);

results.push(
    await runCase('inline: the same ref twice is one upload and two blocks with the first caption', async () => {
        const calls: string[] = [];
        const started = await startInlineReply('![甲](g1)\n\n中间\n\n![乙](g1)');
        const result = await deliverInline(started, pictureResolver({ calls }));
        expect(result.kind === 'delivered', 'delivered');
        expect(json(calls) === json(['g1']), `the picture is resolved once (got ${json(calls)})`);
        const final = richCallsOf(started).at(-1);
        const markdown = richMarkdownOf(final) ?? '';
        expect(json(bodyMediaIdsOf(markdown)) === json(['img1', 'img1']), `both places reference img1 (got ${json(markdown)})`);
        expect(json(richMediaOf(final).map((item) => item.id)) === json(['img1']), 'one upload');
        expect(markdown.includes('"甲"') && !markdown.includes('"乙"'), 'the first caption is the one the blocks take');
    })
);

results.push(
    await runCase('inline: a caption with quotes, ampersands and brackets never breaks the media block', async () => {
        const started = await startInlineReply('![他说"你好"&<b>](g1)');
        const result = await deliverInline(started, pictureResolver());
        expect(result.kind === 'delivered', 'delivered');
        const markdown = richMarkdownOf(richCallsOf(started).at(-1)) ?? '';
        expect(
            markdown === '![](tg://photo?id=img1 "他说&quot;你好&quot;&amp;&lt;b&gt;")',
            `the title uses HTML entities, never a backslash (got ${json(markdown)})`
        );
        expect(!markdown.includes('\\'), 'no backslash escape reaches the title');
    })
);

results.push(
    await runCase('inline: a pure picture reply is a body with only its media block', async () => {
        const started = await startInlineReply('![只有图](g1)');
        const result = await deliverInline(started, pictureResolver());
        expect(result.kind === 'delivered', `delivered (got ${json(result)})`);
        expect(started.chatContext.session.textBuffer === '', `stored text is empty (got ${json(started.chatContext.session.textBuffer)})`);
        const final = richCallsOf(started).at(-1);
        expect(richMarkdownOf(final) === '![](tg://photo?id=img1 "只有图")', `the body is the block alone (got ${json(richMarkdownOf(final))})`);
        expect(richMediaOf(final).length === 1, 'and it carries its upload');
    })
);

results.push(
    await runCase('inline: an answer too long for any rich body demotes and still hands the pictures on', async () => {
        // Past the rich budget even without the media block: the entities layout takes over
        const started = await startInlineReply(`${'很长的一段。'.repeat(5500)}\n\n![图](g1)`);
        const logs = await withLogs(async () => {
            const result = await deliverInline(started, pictureResolver());
            expect(result.kind === 'not-attempted', `nothing rich was sent (got ${json(result)})`);
            expect(started.chatContext.delivery === 'entities', 'the reply is demoted by the overflow');
            expect(started.chatContext.inlineImages?.length === 1, 'the resolved picture stays for the entities path');
            expect(started.chatContext.session.textBuffer.includes('![') === false, 'the stored text has no marker left');
        });
        expect(richCallsOf(started).length === 0, 'no rich call was made');
        const fallbacks = fallbacksIn(logs);
        expect(
            fallbacks.length === 1 && fallbacks[0]?.includes('reason=overflow') === true,
            `one overflow line (got ${json(fallbacks)})`
        );
    })
);

results.push(
    await runCase('inline: a picture that does not resolve keeps its caption as text and blocks nothing', async () => {
        const started = await startInlineReply('正文在前。\n\n![失败的图](g1)');
        const result = await deliverInline(started, pictureResolver({ missing: ['g1'] }));
        expect(result.kind === 'delivered', 'the reply is delivered without it');
        const final = richCallsOf(started).at(-1);
        const markdown = richMarkdownOf(final) ?? '';
        expect(markdown.includes('正文在前。') && markdown.includes('（图片：失败的图）'), `the caption stays as text (got ${json(markdown)})`);
        expect(bodyMediaIdsOf(markdown).length === 0, 'no media block is left');
        expect(richMediaOf(final).length === 0, 'and nothing is uploaded');
        expect(started.chatContext.inlineDelivery !== 'attachments', 'there is nothing to fall back to');
    })
);

/** Refuse every rich body that carries an upload, the way a bad media payload is refused */
const refuseRichWithMedia = (call: TelegramCall): { readonly error_code: number; readonly description: string } | null =>
    Array.isArray(asRecord(call.payload.rich_message).media)
        ? { error_code: 400, description: 'Bad Request: wrong file identifier/HTTP URL specified' }
        : null;

results.push(
    await runCase('inline: a refused body with pictures is delivered rich without them (L2) and the pictures follow as attachments', async () => {
        const started = await startInlineReply('正文。\n\n![图](g1)', { refuse: refuseRichWithMedia });
        const logs = await withLogs(async () => {
            const result = await deliverInline(started, pictureResolver());
            expect(result.kind === 'delivered', `delivered through L2 (got ${json(result)})`);
            expect(result.fallback?.images.length === 1, 'the picture comes back as an attachment');
            expect(started.chatContext.inlineDelivery === 'attachments', 'the version stores it as an attachment delivery');
            expect(started.chatContext.inlineImages?.length === 0, 'nothing stayed inline');
            const answer = started.chatContext.richAnswerMarkdown ?? '';
            expect(
                answer === '正文。\n\n<p><i>（另有 1 张图未能内嵌发送）</i></p>',
                `the snapshot is the L2 answer with its note (got ${json(answer)})`
            );
        });
        const rich = richCallsOf(started);
        expect(rich.length === 2, `one body with pictures, then one without (got ${rich.length})`);
        const [first, second] = rich;
        expect(richMediaOf(first).length === 1, 'the first attempt uploaded the picture');
        expect(richMediaOf(second).length === 0, 'the second attempt carries no upload');
        expect(richMarkdownOf(second)?.includes('（另有 1 张图未能内嵌发送）') === true, 'and its body says what happened');
        expect(fallbacksIn(logs).length === 0, 'the reply stayed rich: no demotion');
        expect(deliveredIn(logs).length === 1, 'one success line');
    })
);

results.push(
    await runCase('inline: a refused L2 demotes to entities and hands the pictures to the entities path', async () => {
        const started = await startInlineReply('正文。\n\n![图](g1)', {
            refuse: (call) => (call.payload.rich_message === undefined ? null : { error_code: 400, description: 'Bad Request: rich refused' }),
        });
        const logs = await withLogs(async () => {
            const result = await deliverInline(started, pictureResolver());
            expect(result.kind === 'rejected', `rejected (got ${json(result)})`);
            expect(result.fallback?.images.length === 1, 'the pictures go to the entities path');
            expect(started.chatContext.delivery === 'entities', 'the reply is demoted');
            expect(started.chatContext.inlineDelivery === 'dropped', 'no inline delivery is stored');
            expect(started.chatContext.inlineImages?.length === 0, 'and no inline picture is left');
        });
        const rich = richCallsOf(started);
        expect(rich.length === 2, `the body was tried with pictures and without (got ${rich.length})`);
        const fallbacks = fallbacksIn(logs);
        expect(
            fallbacks.length === 1 && fallbacks[0]?.endsWith('reason=final-rejected detail=Bad Request: rich refused') === true,
            `one demotion line (got ${json(fallbacks)})`
        );
        expect(deliveredIn(logs).length === 0, 'no success line');
    })
);

results.push(
    await runCase('inline: a 429 on the body with pictures goes straight to entities, one upload only', async () => {
        const started = await startInlineReply('正文。\n\n![图](g1)', {
            refuse: (call) =>
                Array.isArray(asRecord(call.payload.rich_message).media)
                    ? { error_code: 429, description: 'Too Many Requests: retry after 1' }
                    : null,
        });
        const logs = await withLogs(async () => {
            const result = await deliverInline(started, pictureResolver());
            expect(result.kind === 'rejected', `rejected (got ${json(result)})`);
            expect(result.fallback?.images.length === 1, 'the picture still goes out as an attachment');
        });
        const rich = richCallsOf(started);
        expect(rich.length === 1, `the media body was tried once (got ${rich.length})`);
        expect(richMediaOf(rich[0]).length === 1, 'and it was the one with the upload');
        // The coordinator logged the payload before sending it
        expect(logs.some((line) => line.includes('[rich-inline] media payload') && line.includes('pictures=1')) === true, 'the upload cost is logged');
        const fallbacks = fallbacksIn(logs);
        expect(
            fallbacks.length === 1 && fallbacks[0]?.endsWith('reason=final-rejected detail=not delivered') === true,
            `429 exhaustion demotes without a refusal text (got ${json(fallbacks)})`
        );
    })
);

results.push(
    await runCase('inline: the delivered photo blocks are counted; a mismatch is reported, never hidden', async () => {
        // Telegram answered with a message whose blocks lost the picture
        const started = await startInlineReply('正文。\n\n![图](g1)', { richBlocks: () => [] });
        const logs = await withLogs(async () => {
            const result = await deliverInline(started, pictureResolver());
            expect(result.kind === 'delivered', 'the message is already in the chat: delivery stays');
        });
        expect(
            logs.some((line) => line.includes('[rich-inline] media blocks mismatch') && line.includes('expected=1 delivered=0')),
            `the mismatch is logged (got ${json(logs.filter((line) => line.includes('[rich-inline]')))})`
        );
    })
);

results.push(
    await runCase('inline: a body sent as a new rich message carries its uploads too (long thinking at the final)', async () => {
        // The answer streams first (with the marker), the long thinking only arrives at the final
        const started = await startInlineReply('答案。\n\n![图](g1)');
        const { chatContext } = started;
        chatContext.session.thinkingBuffer = longThinking();
        const result = await deliverInline(started, pictureResolver());
        expect(result.kind === 'delivered', `delivered (got ${json(result)})`);
        const link = chatContext.session.thinkingLink;
        expect(link !== undefined && link.emitted === false, 'the final created the link');
        const sent = started.telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `the body went out as a new rich message (got ${sent.length})`);
        const markdown = richMarkdownOf(sent[0]) ?? '';
        expect(json(bodyMediaIdsOf(markdown)) === json(['img1']), `its body references the media id (got ${json(markdown)})`);
        expect(json(richMediaOf(sent[0]).map((item) => item.id)) === json(['img1']), 'and it uploads it');
        expect(markdown.startsWith('答案。'), 'the body starts with the answer, not the thinking');
    })
);

results.push(
    await runCase('inline: two refused pictures still deliver one L2 body and hand both back as attachments', async () => {
        const started = await startInlineReply('正文。\n\n![图一](g1)\n\n![图二](g2)', { refuse: refuseRichWithMedia });
        const result = await deliverInline(started, pictureResolver());
        expect(result.kind === 'delivered', `delivered through L2 (got ${json(result)})`);
        expect(result.fallback?.images.length === 2, `both pictures come back (got ${result.fallback?.images.length})`);
        const answer = started.chatContext.richAnswerMarkdown ?? '';
        expect(answer.includes('（另有 2 张图未能内嵌发送）'), `the note counts them (got ${json(answer)})`);
        const rich = richCallsOf(started);
        expect(
            rich.length === 2 && richMediaOf(rich[0]).length === 2 && richMediaOf(rich[1]).length === 0,
            'L1 with both uploads, then L2 without'
        );
    })
);

results.push(
    await runCase('inline: a reply without pictures sends the same rich payload as before', async () => {
        const started = await startInlineReply('只有文字，没有图。');
        const result = await deliverInline(started, pictureResolver());
        expect(result.kind === 'delivered', 'delivered');
        expect(result.fallback === undefined, 'nothing to attach');
        const final = richCallsOf(started).at(-1);
        expect(richMarkdownOf(final) === '只有文字，没有图。', 'the body is the answer');
        expect(
            json(Object.keys(asRecord(final?.payload.rich_message))) === json(['markdown']),
            `rich_message has no media key (got ${json(Object.keys(asRecord(final?.payload.rich_message)))})`
        );
        expect(started.chatContext.inlineDelivery === 'rich', 'the reply is a rich delivery for the version');
        expect(started.chatContext.inlineImages?.length === 0, 'without inline pictures');
    })
);

// ---------------------------------------------------------------------------
// Inline pictures end to end: the real stream and the real final delivery
// ---------------------------------------------------------------------------

/** The reply's tool state with one drawn picture, so `g1` resolves without network */
const mediaStateWithOnePicture = (): import('../../src/reply/tools/reply-media-state.js').ReplyMediaState => {
    const state = createReplyMediaState();
    state.generated.set('g1', { id: 'g1', data: PNG_BYTES, mimeType: 'image/png' });
    return state;
};

results.push(
    await runCase('inline e2e: a marker in the stream ends as a media block inside the final rich body', async () => {
        const started = await startReply({ richReplies: true });
        started.chatContext.mediaState = mediaStateWithOnePicture();
        started.chatContext.contextIndex = new Map();
        const logs = await runReply(started, { steps: textSteps(['答案。\n\n![图一](g1)']) });
        const { telegram } = started;
        // The streaming frames hid the marker; the picture only appears when the final is written
        const edits = editsOf(telegram, started.firstMessageId);
        expect(
            edits.slice(0, -1).every((call) => !(richMarkdownOf(call) ?? '').includes('![图一]')),
            'no streaming frame shows the marker'
        );
        const final = edits.at(-1);
        const markdown = richMarkdownOf(final) ?? '';
        expect(
            markdown === '答案。\n\n![](tg://photo?id=img1 "图一")',
            `the final body carries the media block (got ${json(markdown)})`
        );
        expect(json(richMediaOf(final).map((item) => item.id)) === json(['img1']), 'and uploads it with the same edit');
        expect(telegram.callsOf('sendPhoto').length === 0 && telegram.callsOf('sendMediaGroup').length === 0, 'no picture message follows it');
        // The stored version and the next context read the clean text, the snapshot is the body's answer
        const [version] = await versionsOf(started);
        expect(version?.text === '答案。', `the stored text has no marker (got ${json(version?.text)})`);
        expect(version?.richAnswerMarkdown === markdown, 'the version snapshot is the answer section as delivered');
        expect(deliveredIn(logs).length === 1, 'one success line');
    })
);

results.push(
    await runCase('inline e2e: a demoted reply hides the marker and the picture goes out as an attachment (L3)', async () => {
        let richFrames = 0;
        const started = await startReply({
            richReplies: true,
            refuse: (call) => {
                if (call.payload.rich_message === undefined) return null;
                richFrames += 1;
                return richFrames === 2 ? { error_code: 400, description: 'Bad Request: too many rich blocks' } : null;
            },
        });
        started.chatContext.mediaState = mediaStateWithOnePicture();
        started.chatContext.contextIndex = new Map();
        const logs = await runReply(started, {
            steps: textSteps(['第一段。', '第二段。\n\n![图一](g1)', '\n\n第三段。']),
        });
        const { telegram } = started;
        const textsAfterDemotion = telegram.calls
            .slice(telegram.calls.findIndex((call) => call.method === 'editMessageText' && call.payload.rich_message === undefined))
            .map((call) => textOf(call))
            .filter((text) => text !== '');
        expect(
            textsAfterDemotion.every((text) => !text.includes('![图一]')),
            `no entities frame or final shows the marker (got ${json(textsAfterDemotion)})`
        );
        const [version] = await versionsOf(started);
        expect(version?.text === '第一段。第二段。\n\n第三段。', `the stored text is the clean one (got ${json(version?.text)})`);
        expect(telegram.callsOf('sendPhoto').length === 1, `the picture went out once as an attachment (got ${telegram.callsOf('sendPhoto').length})`);
        expect(fallbacksIn(logs).length === 1, 'the demotion is logged');
        expect(deliveredIn(logs).length === 0, 'no rich success line');
    })
);

// ---------------------------------------------------------------------------
// The fold: a body Telegram would collapse ("显示更多") moves the CoT behind a link
// ---------------------------------------------------------------------------

/**
 * The CoT of the fold cases: inline-sized (≤4,000, so the final can show it as
 * the collapsed quote) and long enough, with FOLD_ANSWER, to take the body over
 * the fold budget. It streams after the answer: a CoT this long would activate
 * the streaming link mode first (trigger 3,850 rendered units), and the final
 * would then find the thinking already behind a link.
 */
const FOLD_THINKING = '想'.repeat(3_900);
/** The fold cases' answer: 3,000 units / 9,016 serialized bytes, under both fold limits alone */
const FOLD_ANSWER = '答'.repeat(3_000);
/** FOLD_ANSWER alone, as `rich-body-length.ts` counts it: 3,000 units, 9,000 text bytes + 16 for its block */
const FOLD_ANSWER_UNITS = 3_000;
const FOLD_ANSWER_BYTES = 9_016;
/** FOLD_THINKING + FOLD_ANSWER with the quote: 6,902 units, 20,758 serialized bytes */
const FOLD_BODY_UNITS = 6_902;
const FOLD_BODY_BYTES = 20_758;

/** The `[rich] fold … thinking=link` lines: the body would fold, so the quote moved behind a link */
const foldMovesIn = (lines: readonly string[]): string[] => lines.filter((line) => line.startsWith('[rich] fold chat='));
/** The `[rich] fold predicted but no link` lines: the body would fold, but no link could be created */
const foldWithoutLinkIn = (lines: readonly string[]): string[] =>
    lines.filter((line) => line.startsWith('[rich] fold predicted but no link'));
/** The `[rich] overflow … thinking=link` lines: the with-quote body did not fit the source budget */
const overflowMovesIn = (lines: readonly string[]): string[] => lines.filter((line) => line.startsWith('[rich] overflow'));

/** The link the final created: the reply's first message, entities, with the fast-page card */
const expectFinalThinkingLink = (started: StartedReply, label: string): void => {
    const link = started.chatContext.session.thinkingLink;
    const firstFinal = editsOf(started.telegram, started.firstMessageId).at(-1);
    expect(
        link !== undefined &&
            link.emitted === false &&
            firstFinal !== undefined &&
            !isRichCall(firstFinal) &&
            textOf(firstFinal).startsWith(THINKING_LINK_LABEL),
        `${label}: the final created the link and the first message became it (got ${json(firstFinal?.payload)})`
    );
    expect(
        asRecord(firstFinal?.payload.link_preview_options).url === link?.fastPageUrl,
        `${label}: the link message carries the fast-page card`
    );
};

results.push(
    await runCase('fold: a body Telegram would fold moves the thinking behind a link message', async () => {
        const started = await startReply({ richReplies: true });
        const logs = await runReply(started, {
            steps: [...textSteps([FOLD_ANSWER]), ...thinkingSteps(FOLD_THINKING)],
        });
        const { telegram, chatContext } = started;

        const foldMoves = foldMovesIn(logs);
        expect(
            foldMoves.length === 1 &&
                foldMoves[0] ===
                    `[rich] fold chat=${started.chatId} first=${started.firstMessageId} ` +
                        `units=${FOLD_BODY_UNITS} bytes=${FOLD_BODY_BYTES} thinking=link`,
            `one fold line, measured with the quote (got ${json(foldMoves)})`
        );
        expect(overflowMovesIn(logs).length === 0, 'the body fit the source budget with the quote');

        expectFinalThinkingLink(started, 'fold');
        const sent = telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `one rich body was sent (got ${sent.length})`);
        const body = richMarkdownOf(sent[0]) ?? '';
        expect(body === FOLD_ANSWER, `the body is the answer alone, the quote moved out (got ${json(body.slice(0, 60))})`);
        expect(!body.includes('<blockquote'), 'no quote in the delivered body');

        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                        `chars=${FOLD_ANSWER.length} units=${FOLD_ANSWER_UNITS} bytes=${FOLD_ANSWER_BYTES} ` +
                        'fold=false link=true searchLink=false',
            `one success line: the answer alone, the link (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');

        const versions = await versionsOf(started);
        const [version, ...more] = versions;
        expect(version !== undefined && more.length === 0, 'one version');
        expect(version?.thinkingLinkToken === chatContext.session.thinkingLink?.token, 'the version stores the link token');
        expect(
            version?.richAnswerMarkdown === FOLD_ANSWER && version.richAnswerMarkdown?.includes('<blockquote') !== true,
            `the snapshot is the answer, no quote (got ${json(version?.richAnswerMarkdown?.slice(0, 40))})`
        );
        expect(version?.thinkingText === FOLD_THINKING, 'the thinking is stored for the page and a replay');
        expect(
            version?.messageIds.length === 2 && version.messageIds[1] === chatContext.session.messageIds[1],
            `the link message and the body are the version's messages (got ${json(version?.messageIds)})`
        );
    })
);

results.push(
    await runCase('fold: a body below both fold budgets keeps the thinking quote inline', async () => {
        const started = await startReply({ richReplies: true });
        const thinking = '先想一想。';
        const answer = '这是答案。';
        const logs = await runReply(started, { steps: [...thinkingSteps(thinking), ...textSteps([answer])] });
        const body = richMarkdownOf(editsOf(started.telegram, started.firstMessageId).at(-1)) ?? '';
        expect(
            body === `<blockquote expandable>${thinking}</blockquote>\n\n${answer}`,
            `the final keeps the quote in the body (got ${json(body)})`
        );
        expect(
            foldMovesIn(logs).length === 0 && foldWithoutLinkIn(logs).length === 0 && overflowMovesIn(logs).length === 0,
            'no fold or overflow was even predicted'
        );
        expect(started.telegram.callsOf('sendRichMessage').length === 0, "the body stays in the reply's message");
        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                        'chars=48 units=12 bytes=88 fold=false link=false searchLink=false',
            `one success line without a link (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');
        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken === undefined, 'no thinking link was created');
        expect(version?.thinkingText === thinking, 'the quote stays with the version');
    })
);

results.push(
    await runCase('fold: rule A moves a short thinking quote even when the answer alone still folds', async () => {
        // No minimum CoT: 40 characters of thinking are moved out as well
        const started = await startReply({ richReplies: true });
        const thinking = '想'.repeat(40);
        const answer = '答'.repeat(6_000);
        const logs = await runReply(started, { steps: [...thinkingSteps(thinking), ...textSteps([answer])] });
        const foldMoves = foldMovesIn(logs);
        expect(
            foldMoves.length === 1 &&
                foldMoves[0] ===
                    `[rich] fold chat=${started.chatId} first=${started.firstMessageId} ` +
                        'units=6042 bytes=18178 thinking=link',
            `the short quote still moves (got ${json(foldMoves)})`
        );
        expectFinalThinkingLink(started, 'rule A');
        const sent = started.telegram.callsOf('sendRichMessage');
        expect(sent.length === 1 && richMarkdownOf(sent[0]) === answer, 'the body is the answer alone');
        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                        `chars=${answer.length} units=6000 bytes=18016 fold=true link=true searchLink=false`,
            `the body still folds, and still leads with the link (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');
        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken !== undefined, 'the link is stored even though the body still folds');
    })
);

results.push(
    await runCase('fold: with THINKING_LINK off the quote stays inline and the reply is not demoted', async () => {
        // The switch is read per call; a matching delete in finally, so a failing
        // case cannot leak it to the cases after it
        process.env.THINKING_LINK = '0';
        try {
            const started = await startReply({ richReplies: true });
            const thinking = '想'.repeat(40);
            const answer = '答'.repeat(6_000);
            const logs = await runReply(started, { steps: [...thinkingSteps(thinking), ...textSteps([answer])] });
            const body = richMarkdownOf(editsOf(started.telegram, started.firstMessageId).at(-1)) ?? '';
            expect(
                body === `<blockquote expandable>${thinking}</blockquote>\n\n${answer}`,
                `the quote stays in the body (got ${json(body.slice(0, 60))})`
            );
            const predicted = foldWithoutLinkIn(logs);
            expect(
                predicted.length === 1 &&
                    predicted[0] ===
                        `[rich] fold predicted but no link chat=${started.chatId} first=${started.firstMessageId} ` +
                            'units=6042 bytes=18178',
                `the move is predicted and skipped without a link (got ${json(predicted)})`
            );
            expect(foldMovesIn(logs).length === 0, 'no quote was moved without a link');
            expect(started.telegram.callsOf('sendRichMessage').length === 0, 'the body stays in its own message');
            expect(started.chatContext.session.thinkingLink === undefined, 'no link message was created');
            const delivered = deliveredIn(logs);
            expect(
                delivered.length === 1 &&
                    delivered[0] ===
                        `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                            `chars=${body.length} units=6042 bytes=18178 fold=true link=false searchLink=false`,
                `delivered as it is, without a link (got ${json(delivered)})`
            );
            expect(fallbacksIn(logs).length === 0, 'no demotion');
            const [version] = await versionsOf(started);
            expect(version?.thinkingLinkToken === undefined, 'no link token');
        } finally {
            delete process.env.THINKING_LINK;
        }
    })
);

results.push(
    await runCase('fold: a body over the source budget only with its quote links the thinking instead of demoting', async () => {
        // The final adds the tool records the stream never shows. The last
        // streamed frame (with the quote) is 29,948 source characters and fits;
        // the final body is 30,032 and does not, while the body without the
        // quote (29,934) does.
        const thinking = '想'.repeat(60);
        const answer = '答'.repeat(29_850);
        const answerChunks = Array.from({ length: 5 }, (_, index) => answer.slice(index * 5_970, (index + 1) * 5_970));
        const started = await startReply({ richReplies: true });
        const logs = await runReply(started, {
            steps: [
                { chunk: thinkingChunk(thinking) },
                ...textSteps(answerChunks),
                {
                    chunk: { type: 'done', agentStats: { toolUsage: [{ name: 'web_search', count: 2 }] } },
                    frame: false,
                },
            ],
        });
        const { telegram } = started;
        const overflows = overflowMovesIn(logs);
        expect(
            overflows.length === 1 &&
                overflows[0] ===
                    `[rich] overflow chat=${started.chatId} first=${started.firstMessageId} thinking=link`,
            `one overflow move (got ${json(overflows)})`
        );
        expect(foldMovesIn(logs).length === 0, 'the with-quote body never fit the source budget');
        expectFinalThinkingLink(started, 'overflow');
        const sent = telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `one rich body delivered (got ${sent.length})`);
        const body = richMarkdownOf(sent[0]) ?? '';
        expect(
            body === `${answer}\n\n<p><b>Tools</b></p>\n\n<blockquote expandable>tool usage: web_search x2</blockquote>`,
            `the answer and its tool record, the quote moved out (got ${json(body.slice(0, 40))}…${json(body.slice(-60))})`
        );
        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} chars=${body.length} ` +
                        'units=29883 bytes=89647 fold=true link=true searchLink=false',
            `rich delivered, no demotion (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback: the answer alone fits the budget');
        expect(telegram.callsOf('sendMessage').length === 1, 'the placeholder only: no continuation');
        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken !== undefined, 'the version stores the link token');
        expect(version?.richAnswerMarkdown === answer, `the snapshot is the answer, no quote (got ${json(version?.richAnswerMarkdown?.length)})`);
        expect(version?.thinkingText === thinking, 'the thinking is stored');
        expect(version?.text === answer, 'the stored text is the whole answer');
    })
);

results.push(
    await runCase('fold: a stopped reply moves the quote too, and the [stopped] block stays', async () => {
        const started = await startReply({ richReplies: true });
        const thinking = '想'.repeat(40);
        const answer = '答'.repeat(6_000);
        const logs = await runReply(started, {
            steps: [
                ...thinkingSteps(thinking),
                ...textSteps([answer]),
                {
                    chunk: textChunk('不会显示'),
                    frame: false,
                    before: () => started.chatContext.session.streamController.abort(),
                },
            ],
        });
        const foldMoves = foldMovesIn(logs);
        expect(
            foldMoves.length === 1 &&
                foldMoves[0] ===
                    `[rich] fold chat=${started.chatId} first=${started.firstMessageId} units=6049 bytes=18211 thinking=link`,
            `one fold line with the stopped body's length (got ${json(foldMoves)})`
        );
        expectFinalThinkingLink(started, 'stopped');
        const sent = started.telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `one rich body sent (got ${sent.length})`);
        const body = richMarkdownOf(sent[0]) ?? '';
        expect(
            body === `${answer}\n\n<p>${STOPPED_RESPONSE_TEXT}</p>`,
            `the answer and the stop marker, no quote (got ${json(body.slice(-60))})`
        );
        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} chars=${body.length} ` +
                        'units=6007 bytes=18049 fold=true link=true searchLink=false',
            `delivered rich after the stop (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');
        const [version] = await versionsOf(started);
        expect(version?.wasStoppedByUser === true, 'the stop is stored');
        expect(version?.thinkingLinkToken !== undefined, 'the link is stored');
        expect(version?.richAnswerMarkdown === answer, 'the snapshot is the answer');
    })
);

results.push(
    await runCase('fold: an inline picture rides the same rich body after the quote moves', async () => {
        const thinking = '想'.repeat(3_000);
        const answer = '答'.repeat(4_700);
        const mediaBlock = '![](tg://photo?id=img1 "图一")';
        const started = await startInlineReply(`${answer}\n\n![图一](g1)`);
        started.chatContext.session.thinkingBuffer = thinking;
        let result: RichFinalResult | undefined;
        const logs = await withLogs(async () => {
            result = await deliverInline(started, pictureResolver());
        });
        expect(
            result !== undefined && result.kind === 'delivered' && result.fallback === undefined,
            `delivered, no fallback (got ${json(result)})`
        );
        expect(started.chatContext.inlineDelivery === 'rich', 'the picture went inline');
        expect(started.chatContext.inlineImages?.length === 1, 'one picture stays on the reply');
        const foldMoves = foldMovesIn(logs);
        expect(
            foldMoves.length === 1 &&
                foldMoves[0] ===
                    `[rich] fold chat=${started.chatId} first=${started.firstMessageId} units=7704 bytes=23692 thinking=link`,
            `one fold line, the picture counted too (got ${json(foldMoves)})`
        );
        expectFinalThinkingLink(started, 'inline picture');
        const sent = started.telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `the body went out as a new rich message (got ${sent.length})`);
        const body = richMarkdownOf(sent[0]) ?? '';
        expect(body === `${answer}\n\n${mediaBlock}`, `the answer and its media block, no quote (got ${json(body.slice(-60))})`);
        expect(json(richMediaOf(sent[0]).map((item) => item.id)) === json(['img1']), 'the same call uploads the picture');
        expect(json(bodyMediaIdsOf(body)) === json(['img1']), 'the body references the media id');
        expect(started.telegram.callsOf('sendPhoto').length === 0, 'no picture message follows');
        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} chars=${body.length} ` +
                        'units=4702 bytes=14650 fold=false link=true searchLink=false',
            `delivered rich with the picture (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');
        expect(
            started.chatContext.richAnswerMarkdown === `${answer}\n\n${mediaBlock}` &&
                started.chatContext.richAnswerMarkdown?.includes('<blockquote') !== true,
            `the snapshot is the body's answer section (got ${json(started.chatContext.richAnswerMarkdown?.slice(-40))})`
        );
    })
);

results.push(
    await runCase('fold: a replayed version leads with the thinking link and brings no quote back', async () => {
        const started = await startReply({ richReplies: true });
        await runReply(started, { steps: [...textSteps([FOLD_ANSWER]), ...thinkingSteps(FOLD_THINKING)] });
        const { telegram, chatContext } = started;
        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken !== undefined, 'the version stores the link token');
        const snapshot = version?.richAnswerMarkdown ?? '';
        expect(
            snapshot === FOLD_ANSWER && !snapshot.includes('<blockquote'),
            `the snapshot is the answer, no quote (got ${json(snapshot.slice(0, 40))})`
        );
        const bodyMessageId = version?.messageIds[1];
        expect(
            version?.messageIds.length === 2 && bodyMessageId !== undefined,
            `the link message and the body are stored (got ${json(version?.messageIds)})`
        );

        // Replaying the version must lay out the same two messages, no quote
        telegram.reset();
        const refreshed = await quietly(() =>
            botMessageService.refreshToFinalState(telegram.api, started.chatId, started.firstMessageId)
        );
        expect(refreshed === true, 'the stored layout replays');
        const replayEdits = editsOf(telegram);
        const linkEdit = replayEdits.filter((call) => call.payload.message_id === started.firstMessageId).at(-1);
        expect(
            linkEdit !== undefined && !isRichCall(linkEdit) && textOf(linkEdit).startsWith(THINKING_LINK_LABEL),
            `the first message is the link again (got ${json(linkEdit?.payload)})`
        );
        expect(
            asRecord(linkEdit?.payload.link_preview_options).url === chatContext.session.thinkingLink?.fastPageUrl,
            'with its fast-page card'
        );
        const bodyEdit = replayEdits.filter((call) => call.payload.message_id === bodyMessageId).at(-1);
        expect(
            bodyEdit !== undefined && richMarkdownOf(bodyEdit) === FOLD_ANSWER,
            `the body replays without the quote (got ${json(richMarkdownOf(bodyEdit))})`
        );
        expect(
            replayEdits.filter(isRichCall).every((call) => (richMarkdownOf(call) ?? '').includes('<blockquote') === false),
            'no rich replay call carries a quote'
        );
    })
);

// ---------------------------------------------------------------------------
// Fold follow-ups: a stream-emitted link, the L2 fallback, an inline footer
// ---------------------------------------------------------------------------

results.push(
    await runCase('fold: a stream-emitted thinking link is not duplicated and no fold move is decided', async () => {
        // The CoT streams first and reaches the streaming link trigger, so the
        // link is emitted while the answer starts and the final sees the
        // thinking already behind it (placement 'link'): the fold decision does
        // not run at all, even though the answer alone folds.
        const thinking = longThinking();
        const answer = '答'.repeat(6_000);
        const started = await startReply({ richReplies: true });
        const logs = await runReply(started, { steps: [...thinkingSteps(thinking), ...textSteps([answer])] });
        const { telegram, chatContext } = started;

        const link = chatContext.session.thinkingLink;
        expect(link !== undefined && link.emitted === true, 'the stream emitted the link');
        expect(
            foldMovesIn(logs).length === 0 && foldWithoutLinkIn(logs).length === 0 && overflowMovesIn(logs).length === 0,
            'the final decides no fold move: the quote is already behind the link'
        );

        const firstFinal = editsOf(telegram, started.firstMessageId).at(-1);
        expect(
            firstFinal !== undefined && !isRichCall(firstFinal) && textOf(firstFinal).startsWith(THINKING_LINK_LABEL),
            `the first message is the emitted link (got ${json(firstFinal?.payload)})`
        );
        expect(
            asRecord(firstFinal?.payload.link_preview_options).url === link?.fastPageUrl,
            'with its fast-page card'
        );
        // One link message only: it was edited in place, never sent again
        expect(
            telegram.callsOf('sendMessage').every((call) => textOf(call).startsWith(THINKING_LINK_LABEL) === false),
            `no second link message was sent (got ${json(telegram.callsOf('sendMessage').map(textOf))})`
        );

        const bodyMessageId = chatContext.session.messageIds[1];
        expect(bodyMessageId !== undefined, 'the body has its own continuation');
        const bodyFinal = editsOf(telegram, bodyMessageId).at(-1);
        expect(
            richMarkdownOf(bodyFinal) === answer && richMarkdownOf(bodyFinal)?.includes('<blockquote') === false,
            `the body is the answer alone, no quote (got ${json(richMarkdownOf(bodyFinal)?.slice(0, 60))})`
        );
        expect(telegram.callsOf('sendRichMessage').length === 0, 'the body was not sent as a new message');

        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                        `chars=${answer.length} units=6000 bytes=18016 fold=true link=true searchLink=false`,
            `delivered without a fold move (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');
        // The delivered body still folds: its breakdown is logged for calibration
        expect(
            logs.some((line) => line.startsWith('[rich] length') && line.includes('phase=delivered')),
            'the folded delivered body logs its length breakdown'
        );

        const versions = await versionsOf(started);
        const [version] = versions;
        expect(version?.thinkingLinkToken === link?.token, 'the version stores the emitted link token');
        expect(version?.richAnswerMarkdown === answer, 'the snapshot is the answer');
        expect(version?.thinkingText === thinking, 'the thinking is stored');
        expect(version?.messageIds.length === 2, `the link message and the body (got ${json(version?.messageIds)})`);
    })
);

results.push(
    await runCase('fold: a refused media body falls back to the picture-free rich body, no demotion', async () => {
        // The fold move takes the quote out, then the media-rich body is refused:
        // L2 keeps the reply rich with the picture-free body (still quote-free)
        // and the picture goes out as an attachment.
        const thinking = '想'.repeat(3_000);
        const answer = '答'.repeat(4_700);
        const mediaBlock = '![](tg://photo?id=img1 "图一")';
        const answerPlain = `${answer}\n\n<p><i>（另有 1 张图未能内嵌发送）</i></p>`;
        const started = await startReply({ richReplies: true, refuse: refuseRichWithMedia });
        started.chatContext.mediaState = mediaStateWithOnePicture();
        started.chatContext.contextIndex = new Map();
        const logs = await runReply(started, {
            steps: [...thinkingSteps(thinking), ...textSteps([`${answer}\n\n![图一](g1)`])],
        });
        const { telegram, chatContext } = started;

        const foldMoves = foldMovesIn(logs);
        expect(
            foldMoves.length === 1 &&
                foldMoves[0] ===
                    `[rich] fold chat=${started.chatId} first=${started.firstMessageId} units=7704 bytes=23692 thinking=link`,
            `one fold line, the picture counted (got ${json(foldMoves)})`
        );
        expect(
            logs.some((line) => line.startsWith('[rich] length') && line.includes('phase=with-quote')),
            'the folded forecast logs its length breakdown before the move'
        );
        expectFinalThinkingLink(started, 'L2');

        // L1 carried the upload and was refused; L2 is the same answer without it
        const sent = telegram.callsOf('sendRichMessage');
        expect(
            sent.length === 2 && json(richMediaOf(sent[0]).map((item) => item.id)) === json(['img1']),
            `the media body was tried once (got ${json(sent.map((call) => richMediaOf(call).map((item) => item.id)))})`
        );
        expect(json(richMediaOf(sent[1]).map((item) => item.id)) === json([]), 'the delivered body carries no media');
        const refusedBody = richMarkdownOf(sent[0]) ?? '';
        const body = richMarkdownOf(sent[1]) ?? '';
        expect(
            refusedBody === `${answer}\n\n${mediaBlock}` && refusedBody.includes('<blockquote') === false,
            `the refused body was quote-free and carried the media block (got ${json(refusedBody.slice(-60))})`
        );
        expect(
            body === answerPlain && body.includes(thinking) === false,
            `the delivered body is the answer with its media note, no quote (got ${json(body.slice(-60))})`
        );

        expect(chatContext.delivery === 'rich', 'the reply stays rich');
        expect(fallbacksIn(logs).length === 0, 'no demotion to entities');
        expect(telegram.callsOf('sendPhoto').length === 1, 'the picture went out once as an attachment');
        expect(chatContext.inlineDelivery === 'attachments', 'the version records the attachment delivery');
        expect(chatContext.inlineImages?.length === 0, 'nothing stayed inline');

        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                        `chars=${body.length} units=4715 bytes=14179 fold=false link=true searchLink=false`,
            `one success line: the picture-free body and the link (got ${json(delivered)})`
        );

        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken !== undefined, 'the version stores the link token');
        expect(version?.richAnswerMarkdown === answerPlain, 'the snapshot is the L2 answer with its note');
        expect(version?.delivery === 'rich-text', `the version records the rich-text delivery (got ${json(version?.delivery)})`);
        expect(version?.text === answer, 'the stored text is the clean answer');
    })
);

results.push(
    await runCase('fold: the inline search footer stays in the delivered body after the quote moves', async () => {
        // The footer fits one message, so it rides the body as a block; moving
        // the quote out must not drop it, and the answer alone still folds.
        const thinking = '想'.repeat(40);
        const answer = '答'.repeat(6_000);
        const started = await startReply({ richReplies: true });
        const logs = await runReply(started, {
            steps: [
                ...thinkingSteps(thinking),
                ...textSteps([answer]),
                { chunk: { type: 'grounding', groundingMetadata: smallFooter() }, frame: false },
            ],
        });
        const { telegram } = started;

        const foldMoves = foldMovesIn(logs);
        expect(
            foldMoves.length === 1 &&
                foldMoves[0] ===
                    `[rich] fold chat=${started.chatId} first=${started.firstMessageId} units=6078 bytes=18411 thinking=link`,
            `one fold line with the footer block counted (got ${json(foldMoves)})`
        );
        expectFinalThinkingLink(started, 'footer');
        const sent = telegram.callsOf('sendRichMessage');
        expect(sent.length === 1, `one rich body sent (got ${sent.length})`);
        const body = richMarkdownOf(sent[0]) ?? '';
        expect(
            body.startsWith(`${answer}\n\n`) && body.includes(thinking) === false,
            `the answer comes first, the quote moved out (got ${json(body.slice(0, 60))})`
        );
        expect(
            body.includes('<b>GoogleSearch</b>') && body.includes('小查询 1') && body.includes('小查询 2') && body.includes('小来源'),
            `the inline footer stays in the body (got ${json(body.slice(-200))})`
        );
        expect(body.includes('<blockquote expandable>'), "the footer keeps its own blockquote");
        expect(telegram.callsOf('sendMessage').length === 1, 'the footer was not turned into a link message');

        const delivered = deliveredIn(logs);
        expect(
            delivered.length === 1 &&
                delivered[0] ===
                    `[rich] delivered chat=${started.chatId} first=${started.firstMessageId} ` +
                        `chars=${body.length} units=6036 bytes=18249 fold=true link=true searchLink=false`,
            `delivered with the footer, still folding (got ${json(delivered)})`
        );
        expect(fallbacksIn(logs).length === 0, 'no fallback');

        const [version] = await versionsOf(started);
        expect(version?.thinkingLinkToken !== undefined, 'the version stores the link token');
        expect(version?.richAnswerMarkdown === answer, 'the snapshot is the answer, the footer is rebuilt on replay');
        expect(version?.searchLinkToken === undefined, 'the footer was not folded into a link');
    })
);

endOpenReplies();
await bench.close();
reportResults(results);
