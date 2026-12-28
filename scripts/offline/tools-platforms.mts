/**
 * Offline cases for the client tool loops of the OpenAI, Anthropic and
 * DeepSeek platforms, and the shared loop they run on (no containers, no
 * network).
 *
 * Run: pnpm test:offline (or `npx tsx scripts/offline/tools-platforms.mts` alone)
 *
 * Every platform talks to one local stub that replays scripted SSE rounds and
 * records each request body, so the cases can check both what the loop streams
 * and what it sends back to the provider after a tool round.
 */
import { createServer } from 'node:http';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import type {
    ResponseFunctionToolCall,
    ResponseOutputItem,
} from 'openai/resources/responses/responses';
import type { ModelCapabilities, StreamChunk, UnifiedMessage } from '../../src/ai/types.js';
import type { ToolHandler, ToolResult, TurnTools } from '../../src/ai/tools/index.js';
import type { ToolLoopCheckpoint } from '../../src/ai/tools/tool-loop-checkpoint.js';

interface ScriptedResponse {
    readonly path: string;
    /** HTTP status of the scripted reply; absent = 200 */
    readonly status?: number;
    readonly body: string;
}

interface RecordedRequest {
    readonly path: string;
    readonly body: Record<string, unknown>;
}

/** A stream event as the fixtures write it: typed loosely, the stub only serializes it */
type StreamEventFixture = Readonly<Record<string, unknown>> & { readonly type: string };

const scriptedResponses: ScriptedResponse[] = [];
const recordedRequests: RecordedRequest[] = [];

/** Serve the scripted rounds in order; anything unexpected is a 400 (never retried) */
const stubServer = createServer((request, response) => {
    const bodyParts: Buffer[] = [];
    request.on('data', (part: Buffer) => bodyParts.push(part));
    request.on('end', () => {
        const path = new URL(request.url ?? '/', 'http://stub').pathname;
        const rawBody = Buffer.concat(bodyParts).toString('utf8');
        recordedRequests.push({ path, body: rawBody ? JSON.parse(rawBody) : {} });

        const next = scriptedResponses.shift();
        if (!next || next.path !== path) {
            response.writeHead(400, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: { message: `unexpected request to ${path}` } }));
            return;
        }
        response.writeHead(next.status ?? 200, { 'Content-Type': 'application/json' });
        response.end(next.body);
    });
});
await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
const stubAddress = stubServer.address();
if (stubAddress === null || typeof stubAddress === 'string') {
    throw new Error('the stub server has no TCP address');
}
const stubBaseUrl = `http://127.0.0.1:${stubAddress.port}`;

// The platforms read these in their constructors
process.env.OPENAI_API_URL = `${stubBaseUrl}/v1`;
process.env.OPENAI_API_KEY = 'offline-stub';
process.env.ANTHROPIC_API_URL = stubBaseUrl;
process.env.ANTHROPIC_API_KEY = 'offline-stub';
process.env.DEEPSEEK_API_URL = `${stubBaseUrl}/v1`;
process.env.DEEPSEEK_API_KEY = 'offline-stub';
// The platform factory builds every platform at import: Gemini and Grok point at the stub too
process.env.GEMINI_API_URL = stubBaseUrl;
process.env.GEMINI_API_KEY = 'offline-stub';
process.env.GROK_API_URL = `${stubBaseUrl}/v1`;
process.env.GROK_API_KEY = 'offline-stub';

const { OpenAIPlatform } = await import('../../src/ai/platforms/openai-platform.js');
const { AnthropicPlatform } = await import('../../src/ai/platforms/anthropic-platform.js');
const { DeepSeekPlatform } = await import('../../src/ai/platforms/deepseek-platform.js');
const { createTurnTools, NO_TURN_TOOLS, runToolLoop, createRoundTextSeparator, TOOL_LOOP_DEADLINE_MS } = await import(
    '../../src/ai/tools/index.js'
);
const { buildAiSdkToolRoundMessages } = await import('../../src/ai/platforms/openai/responses-tool-round.js');
const { reconcileFunctionCalls } = await import('../../src/ai/platforms/responses/responses-function-calls.js');
const { createChatToolCallCollector } = await import(
    '../../src/ai/platforms/chat-completions/chat-completions-tool-round.js'
);
const { GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL } = await import('../../src/config/models.js');
const { sendMessage } = await import('../../src/ai/platform-factory.js');

// ---- fake tools ----

const executions: Array<{ name: string; args: Readonly<Record<string, unknown>> }> = [];

/** Set by a deadline case: runs after each tool execution, may move the clock */
let afterToolExecution: (() => void) | null = null;

const WEATHER_SCHEMA = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
};

const weatherTool: ToolHandler = {
    definition: {
        name: 'lookup_weather',
        description: 'Look up the weather of a city',
        inputSchema: WEATHER_SCHEMA,
    },
    execute: async (args) => {
        executions.push({ name: 'lookup_weather', args });
        // The clock may run out here, between two rounds
        afterToolExecution?.();
        return {
            content: `sunny in ${String(args.city)}`,
            isError: false,
            images: [],
            record: null,
            trace: { argument: String(args.city), result: '晴' },
        };
    },
};

const brokenTool: ToolHandler = {
    definition: {
        name: 'broken_tool',
        description: 'Always fails',
        inputSchema: { type: 'object', properties: {} },
    },
    execute: async (args) => {
        executions.push({ name: 'broken_tool', args });
        return { content: 'service unavailable', isError: true, images: [], record: null };
    },
};

const turnTools = createTurnTools([weatherTool, brokenTool]);

// ---- helpers ----

const resetStub = (responses: ScriptedResponse[]): void => {
    scriptedResponses.length = 0;
    scriptedResponses.push(...responses);
    recordedRequests.length = 0;
    executions.length = 0;
};

const drain = async (stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> => {
    const chunks: StreamChunk[] = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return chunks;
};

/** Run `body` with console output captured instead of printed */
const captureConsole = async <T,>(body: () => Promise<T>): Promise<{ result: T; lines: string[] }> => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    const record = (...args: unknown[]): void => {
        lines.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    try {
        return { result: await body(), lines };
    } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;
    }
};

const textOf = (chunks: readonly StreamChunk[], type: 'text' | 'thinking' = 'text'): string =>
    chunks
        .filter((chunk) => chunk.type === type)
        .map((chunk) => chunk.content ?? '')
        .join('');

const userTurn = (text: string): UnifiedMessage[] => [{ role: 'user', content: [{ type: 'text', text }] }];

/** `event:` + `data:` lines (Responses API and Anthropic streams) */
const namedEvent = (event: StreamEventFixture): string =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** chat.completions stream line */
const dataLine = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const chatChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    id: 'offline-chunk',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'offline-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
});

const chatBody = (chunks: readonly unknown[]): string => chunks.map(dataLine).join('') + 'data: [DONE]\n\n';

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The per-call tool-rounds line is injected by the loops; comparisons ignore it */
const withoutRoundsLeft = (text: string): string => text.replace(/\n\n\[工具轮次\][^\n]*(?:\n\[时间\][^\n]*)?/g, '');
const json = (value: unknown): string =>
    JSON.stringify(value, (_key, item: unknown) => (typeof item === 'string' ? withoutRoundsLeft(item) : item));

/** The per-call log a done chunk carries, without its real-clock duration */
const callLogOf = (chunks: readonly StreamChunk[]): unknown[] => {
    const done = chunks.at(-1);
    const records = done?.type === 'done' ? done.agentStats?.toolCalls : undefined;
    return (records ?? []).map(({ name, argument, result, failed }) => ({ name, argument, result, failed }));
};

// ---- Responses API (OpenAI) fixtures ----

const functionCallItem = (
    itemId: string,
    callId: string,
    name: string,
    argumentsJson: string,
    status: 'in_progress' | 'completed'
): ResponseFunctionToolCall => ({
    type: 'function_call',
    id: itemId,
    call_id: callId,
    name,
    arguments: argumentsJson,
    status,
});

const responseObject = (status: string, output: unknown[]) => ({
    id: 'resp_offline',
    object: 'response',
    created_at: 0,
    status,
    model: 'gpt-6-luna',
    output,
    error: null,
});

/** One function call streamed the way the Responses API does it */
const streamedFunctionCall = (
    outputIndex: number,
    itemId: string,
    callId: string,
    argumentPieces: string[]
): StreamEventFixture[] => {
    const fullArguments = argumentPieces.join('');
    return [
        {
            type: 'response.output_item.added',
            output_index: outputIndex,
            item: functionCallItem(itemId, callId, 'lookup_weather', '', 'in_progress'),
        },
        ...argumentPieces.map((piece) => ({
            type: 'response.function_call_arguments.delta',
            item_id: itemId,
            output_index: outputIndex,
            delta: piece,
        })),
        {
            type: 'response.function_call_arguments.done',
            item_id: itemId,
            output_index: outputIndex,
            arguments: fullArguments,
        },
        {
            type: 'response.output_item.done',
            output_index: outputIndex,
            item: functionCallItem(itemId, callId, 'lookup_weather', fullArguments, 'completed'),
        },
    ];
};

/** A round that only answers with text */
const responsesAnswerBody = (text: string): string =>
    [
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
        { type: 'response.completed', response: responseObject('completed', []) },
    ]
        .map(namedEvent)
        .join('');

/** The 400 OpenAI answers with when it does not take the requested effort */
const responsesEffortRejectedBody = (): string =>
    JSON.stringify({ error: { message: 'Unsupported value: reasoning.effort', type: 'invalid_request_error' } });

/** A round that calls lookup_weather once */
const responsesToolRoundBody = (round: number): string => {
    const item = functionCallItem(`fc_${round}`, `call_${round}`, 'lookup_weather', `{"city":"C${round}"}`, 'completed');
    return [
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: responseObject('completed', [item]) },
    ]
        .map(namedEvent)
        .join('');
};

// ---- Anthropic Messages fixtures ----

const messageStart: StreamEventFixture = {
    type: 'message_start',
    message: {
        id: 'msg_offline',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
    },
};

const messagesAnswerBody = (text: string): string =>
    [
        messageStart,
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
    ]
        .map(namedEvent)
        .join('');

/** One tool_use turn; `stopReason` other than tool_use cuts the turn short */
const messagesToolRoundBody = (round: number, inputJson = `{"city":"C${round}"}`, stopReason = 'tool_use'): string =>
    [
        messageStart,
        {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: `toolu_${round}`, name: 'lookup_weather', input: {} },
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: inputJson } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
    ]
        .map(namedEvent)
        .join('');

// ---- chat.completions (DeepSeek) fixtures ----

const chatToolRoundBody = (round: number): string =>
    chatBody([
        chatChunk({
            tool_calls: [
                {
                    index: 0,
                    id: `call_${round}`,
                    type: 'function',
                    function: { name: 'lookup_weather', arguments: `{"city":"C${round}"}` },
                },
            ],
        }),
        chatChunk({}, 'tool_calls'),
    ]);

const chatAnswerBody = (text: string): string => chatBody([chatChunk({ content: text }), chatChunk({}, 'stop')]);

// ---- the deadline closes the loop, shared by every platform ----

/** Runs `body` with Date.now under the test's control; `jump` moves it forward */
const withFakeClock = async (body: (jump: (milliseconds: number) => void) => Promise<void>): Promise<void> => {
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    try {
        await body((milliseconds) => {
            offsetMs += milliseconds;
        });
    } finally {
        Date.now = realNow;
        afterToolExecution = null;
    }
};

interface DeadlineFinalSpec {
    readonly label: string;
    readonly path: string;
    /** Tool rounds that run before the clock closes the loop */
    readonly toolRounds: number;
    readonly toolRoundBody: (round: number) => string;
    readonly finalBody: string;
    readonly send: () => Promise<AsyncIterable<StreamChunk>>;
    /** A tool round's request offers the tools */
    readonly offersTools: (body: Record<string, unknown>) => boolean;
    /** The final request takes them away */
    readonly forbidsTools: (body: Record<string, unknown>) => boolean;
}

/**
 * Every tool round runs, then the clock runs out during the last round's call:
 * the next request is the final, tool-less one. No count closes the loop.
 */
const expectDeadlineFinal = async (spec: DeadlineFinalSpec): Promise<void> => {
    await withFakeClock(async (jump) => {
        resetStub([
            ...Array.from({ length: spec.toolRounds }, (_, round) => ({ path: spec.path, body: spec.toolRoundBody(round) })),
            { path: spec.path, body: spec.finalBody },
        ]);
        let callsLeft = spec.toolRounds;
        afterToolExecution = () => {
            callsLeft -= 1;
            if (callsLeft === 0) jump(TOOL_LOOP_DEADLINE_MS + 1_000);
        };

        const { result: chunks, lines } = await captureConsole(async () => drain(await spec.send()));

        expect(executions.length === spec.toolRounds, `${spec.label}: ${spec.toolRounds} tool rounds run (got ${executions.length})`);
        expect(
            recordedRequests.length === spec.toolRounds + 1,
            `${spec.label}: one final request follows (got ${recordedRequests.length})`
        );
        expect(
            recordedRequests.slice(0, -1).every((request) => spec.offersTools(request.body)),
            `${spec.label}: every tool round offers the tools`
        );
        const finalRequest = recordedRequests.at(-1)?.body ?? {};
        expect(
            spec.forbidsTools(finalRequest),
            `${spec.label}: the final request takes the tools away (got ${json(Object.keys(finalRequest))})`
        );
        expect(
            lines.some((line) => line.includes(`Tool budget (${Math.round(TOOL_LOOP_DEADLINE_MS / 1000)}s of tool time) used up`)),
            `${spec.label}: the reason is logged (got ${json(lines)})`
        );
        const finalRequestJson = JSON.stringify(finalRequest);
        expect(
            finalRequestJson.includes(`本次回复已调用工具 ${spec.toolRounds} 次`) &&
                finalRequestJson.includes('不能再调用工具'),
            `${spec.label}: the last tool result says how many calls it made and that the next step is the answer`
        );
        const done = chunks.at(-1);
        expect(
            textOf(chunks) === 'Enough lookups.' &&
                done?.type === 'done' &&
                json(done.agentStats?.toolUsage) === json([{ name: 'lookup_weather', count: spec.toolRounds }]),
            `${spec.label}: the final answer streams and the tally covers every round (got ${json(done)})`
        );
    });
};

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'openai keys parallel function calls by output_index and runs each once',
        body: async () => {
            const parisCall = functionCallItem('fc_1', 'call_paris', 'lookup_weather', '{"city":"Paris"}', 'completed');
            const tokyoCall = functionCallItem('fc_2', 'call_tokyo', 'lookup_weather', '{"city":"Tokyo"}', 'completed');
            const reasoningItem = { type: 'reasoning', id: 'rs_1', summary: [] };
            const toolRound: StreamEventFixture[] = [
                { type: 'response.created', response: responseObject('in_progress', []) },
                { type: 'response.output_item.added', output_index: 0, item: reasoningItem },
                {
                    type: 'response.reasoning_summary_text.delta',
                    item_id: 'rs_1',
                    output_index: 0,
                    summary_index: 0,
                    delta: 'Two cities, two lookups.',
                },
                { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
                ...streamedFunctionCall(1, 'fc_1', 'call_paris', ['{"city":', '"Paris"}']),
                ...streamedFunctionCall(2, 'fc_2', 'call_tokyo', ['{"city":', '"Tokyo"}']),
                {
                    type: 'response.completed',
                    response: responseObject('completed', [reasoningItem, parisCall, tokyoCall]),
                },
            ];
            resetStub([
                { path: '/v1/responses', body: toolRound.map(namedEvent).join('') },
                { path: '/v1/responses', body: responsesAnswerBody('Both are sunny.') },
            ]);

            const platform = new OpenAIPlatform();
            const { result: chunks } = await captureConsole(async () =>
                drain(
                    await platform.sendMessage(userTurn('Weather in Paris and Tokyo?'), {
                        model: 'gpt-6-luna',
                        systemPrompt: 'offline persona',
                        timeout: 20000,
                        tools: turnTools,
                    })
                )
            );

            expect(
                json(executions) ===
                    json([
                        { name: 'lookup_weather', args: { city: 'Paris' } },
                        { name: 'lookup_weather', args: { city: 'Tokyo' } },
                    ]),
                `each parallel call runs exactly once with its own arguments (got ${json(executions)})`
            );
            expect(textOf(chunks) === 'Both are sunny.', `the answer streams through (got ${json(textOf(chunks))})`);

            const firstRequest = recordedRequests[0]?.body ?? {};
            const declaredTools = asArray(firstRequest.tools).map(asRecord);
            expect(
                json(declaredTools.map((tool) => [tool.type, tool.name, tool.strict])) ===
                    json([['function', 'lookup_weather', false], ['function', 'broken_tool', false]]),
                `tools go out as Responses function tools with strict:false (got ${json(declaredTools)})`
            );
            expect(
                !('$schema' in asRecord(declaredTools[0]?.parameters)),
                'the $schema key is stripped from the parameters'
            );
            expect(!('reasoning' in firstRequest), 'tool rounds carry no reasoning params');

            const continuation = asArray(recordedRequests[1]?.body.input).map(asRecord).slice(-4);
            expect(
                json(
                    continuation.map((item) =>
                        item.type === 'function_call'
                            ? [item.type, item.call_id, item.name, item.arguments]
                            : [item.type, item.call_id, item.output]
                    )
                ) ===
                    json([
                        ['function_call', 'call_paris', 'lookup_weather', '{"city":"Paris"}'],
                        ['function_call', 'call_tokyo', 'lookup_weather', '{"city":"Tokyo"}'],
                        ['function_call_output', 'call_paris', 'sunny in Paris'],
                        ['function_call_output', 'call_tokyo', 'sunny in Tokyo'],
                    ]),
                `the round goes back as function_call / function_call_output items (got ${json(continuation)})`
            );

            const statuses = chunks.filter((chunk) => chunk.type === 'status');
            expect(
                statuses.length === 3 && statuses[2]?.status === undefined,
                `a status per call, then one clear (got ${json(statuses)})`
            );
            const done = chunks.at(-1);
            expect(
                done?.type === 'done' &&
                    json(done.agentStats?.toolUsage) === json([{ name: 'lookup_weather', count: 2 }]) &&
                    asRecord(done.rawResponse).id === 'resp_offline',
                `done carries the tally and the answering response (got ${json(done)})`
            );
            expect(
                json(callLogOf(chunks)) ===
                    json([
                        { name: 'lookup_weather', argument: 'Paris', result: '晴' },
                        { name: 'lookup_weather', argument: 'Tokyo', result: '晴' },
                    ]),
                `done carries the per-call log in the stream's call order (got ${json(callLogOf(chunks))})`
            );
        },
    },
    {
        name: 'openai takes the completed response as the final word on its calls',
        body: async () => {
            const callA = functionCallItem('fc_a', 'call_a', 'lookup_weather', '{"city":"A"}', 'completed');
            const callB = functionCallItem('fc_b', 'call_b', 'lookup_weather', '{"city":"B"}', 'completed');
            const reasoning: ResponseOutputItem = { type: 'reasoning', id: 'rs', summary: [] };
            const callIdsOf = (calls: ReadonlyArray<{ item: { call_id: string } }>): string =>
                json(calls.map((indexedCall) => indexedCall.item.call_id));

            const { result: outcomes, lines } = await captureConsole(async () => ({
                clean: reconcileFunctionCalls(new Map([[1, callA], [2, callB]]), [reasoning, callA, callB], '[openai]'),
                // A relay that reports every item at output_index 0 overwrites call A in the stream map
                collided: reconcileFunctionCalls(new Map([[0, callB]]), [callA, callB], '[openai]'),
                streamOnly: reconcileFunctionCalls(new Map([[1, callA], [2, callB]]), undefined, '[openai]'),
                emptyCompleted: reconcileFunctionCalls(new Map([[1, callA]]), [], '[openai]'),
                // The two sides disagree on the call_id: still one call
                streamWithoutId: reconcileFunctionCalls(new Map([[1, { ...callA, call_id: '' }]]), [reasoning, callA], '[openai]'),
                relayMintedId: reconcileFunctionCalls(new Map([[0, { ...callA, call_id: 'call_relay' }]]), [callA], '[openai]'),
            }));
            expect(callIdsOf(outcomes.clean) === json(['call_a', 'call_b']), `matching sources give each call once (got ${callIdsOf(outcomes.clean)})`);
            expect(callIdsOf(outcomes.collided) === json(['call_a', 'call_b']), `the completed output restores a lost call (got ${callIdsOf(outcomes.collided)})`);
            expect(callIdsOf(outcomes.streamOnly) === json(['call_a', 'call_b']), 'without a completed response the stream is used');
            expect(callIdsOf(outcomes.emptyCompleted) === json(['call_a']), 'an empty completed output never drops a streamed call');
            expect(
                callIdsOf(outcomes.streamWithoutId) === json(['call_a']),
                `a call streamed without call_id is listed once (got ${callIdsOf(outcomes.streamWithoutId)})`
            );
            expect(
                callIdsOf(outcomes.relayMintedId) === json(['call_a']),
                `so is one whose call_id differs on the two sides (got ${callIdsOf(outcomes.relayMintedId)})`
            );
            expect(
                lines.filter((line) => line.startsWith('[openai]') && line.includes('differ from the closing response')).length === 1 &&
                    lines.every((line) => !line.includes('"city"')),
                `only the real mismatch is logged, without arguments (got ${json(lines)})`
            );

            const messages = buildAiSdkToolRoundMessages('Let me check.', [
                {
                    call: { id: 'call_x', name: 'broken_tool', argumentsJson: '{}' },
                    result: { content: 'service unavailable', isError: true, images: [], record: null } satisfies ToolResult,
                    durationMs: 12,
                },
            ]);
            expect(
                json(messages) ===
                    json([
                        {
                            role: 'assistant',
                            content: [
                                { type: 'text', text: 'Let me check.' },
                                { type: 'tool-call', toolCallId: 'call_x', toolName: 'broken_tool', input: {} },
                            ],
                        },
                        {
                            role: 'tool',
                            content: [
                                {
                                    type: 'tool-result',
                                    toolCallId: 'call_x',
                                    toolName: 'broken_tool',
                                    output: { type: 'text', value: 'Error: service unavailable' },
                                },
                            ],
                        },
                    ]),
                `the round text is kept and errors are prefixed (got ${json(messages)})`
            );
        },
    },
    {
        name: 'openai runs a call once when the stream lacks its call_id',
        body: async () => {
            const streamed = functionCallItem('fc_lima', '', 'lookup_weather', '{"city":"Lima"}', 'completed');
            const completed = functionCallItem('fc_lima', 'call_lima', 'lookup_weather', '{"city":"Lima"}', 'completed');
            const toolRound: StreamEventFixture[] = [
                { type: 'response.output_item.done', output_index: 1, item: streamed },
                {
                    type: 'response.completed',
                    response: responseObject('completed', [{ type: 'reasoning', id: 'rs_1', summary: [] }, completed]),
                },
            ];
            resetStub([
                { path: '/v1/responses', body: toolRound.map(namedEvent).join('') },
                { path: '/v1/responses', body: responsesAnswerBody('Lima is sunny.') },
            ]);

            const { result: chunks } = await captureConsole(async () =>
                drain(
                    await new OpenAIPlatform().sendMessage(userTurn('Weather in Lima?'), {
                        model: 'gpt-6-luna',
                        timeout: 20000,
                        tools: turnTools,
                    })
                )
            );
            expect(
                json(executions) === json([{ name: 'lookup_weather', args: { city: 'Lima' } }]),
                `the call runs exactly once (got ${json(executions)})`
            );
            expect(textOf(chunks) === 'Lima is sunny.', 'and the answer follows');
        },
    },
    {
        name: 'anthropic maps is_error from the result and replays redacted thinking',
        body: async () => {
            const toolRound: StreamEventFixture[] = [
                messageStart,
                { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Weather first.' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-offline' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'opaque-blob' } },
                { type: 'content_block_stop', index: 1 },
                { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Checking now.' } },
                { type: 'content_block_stop', index: 2 },
                {
                    type: 'content_block_start',
                    index: 3,
                    content_block: { type: 'tool_use', id: 'toolu_weather', name: 'lookup_weather', input: {} },
                },
                { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"city": "Pa' } },
                { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: 'ris"}' } },
                { type: 'content_block_stop', index: 3 },
                {
                    type: 'content_block_start',
                    index: 4,
                    content_block: { type: 'tool_use', id: 'toolu_broken', name: 'broken_tool', input: {} },
                },
                { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '{}' } },
                { type: 'content_block_stop', index: 4 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } },
                { type: 'message_stop' },
            ];
            resetStub([
                { path: '/v1/messages', body: toolRound.map(namedEvent).join('') },
                { path: '/v1/messages', body: messagesAnswerBody('Paris is sunny.') },
            ]);

            const platform = new AnthropicPlatform();
            const { result: chunks } = await captureConsole(async () =>
                drain(
                    await platform.sendMessage(userTurn('Weather in Paris?'), {
                        model: 'claude-sonnet-5',
                        timeout: 20000,
                        tools: turnTools,
                    })
                )
            );

            expect(
                json(executions) ===
                    json([
                        { name: 'lookup_weather', args: { city: 'Paris' } },
                        { name: 'broken_tool', args: {} },
                    ]),
                `both calls run once, in order (got ${json(executions)})`
            );
            expect(
                textOf(chunks) === 'Checking now.\n\nParis is sunny.',
                `the text of the two rounds is shown a blank line apart (got ${json(textOf(chunks))})`
            );

            const declaredTool = asRecord(asArray(recordedRequests[0]?.body.tools)[0]);
            const inputSchema = asRecord(declaredTool.input_schema);
            expect(
                inputSchema.type === 'object' && !('$schema' in inputSchema),
                `input_schema is an object schema without $schema (got ${json(inputSchema)})`
            );

            const replayed = asArray(recordedRequests[1]?.body.messages).map(asRecord).slice(-2);
            const assistantBlocks = asArray(replayed[0]?.content).map(asRecord);
            expect(
                replayed[0]?.role === 'assistant' &&
                    json(assistantBlocks.map((block) => block.type)) ===
                        json(['thinking', 'redacted_thinking', 'text', 'tool_use', 'tool_use']),
                `the assistant turn is replayed block for block (got ${json(assistantBlocks)})`
            );
            expect(
                assistantBlocks[0]?.signature === 'sig-offline' && assistantBlocks[1]?.data === 'opaque-blob',
                'thinking keeps its signature and redacted_thinking its data'
            );
            expect(assistantBlocks[2]?.text === 'Checking now.', 'the replayed text stays verbatim');
            expect(
                json(assistantBlocks[3]?.input) === json({ city: 'Paris' }),
                `the tool_use input is the parsed streamed JSON (got ${json(assistantBlocks[3])})`
            );

            const toolResults = asArray(replayed[1]?.content).map(asRecord);
            expect(
                replayed[1]?.role === 'user' &&
                    json(toolResults.map((block) => [block.type, block.tool_use_id, Boolean(block.is_error), block.content])) ===
                        json([
                            ['tool_result', 'toolu_weather', false, 'sunny in Paris'],
                            ['tool_result', 'toolu_broken', true, 'Error: service unavailable'],
                        ]),
                `is_error comes from each result (got ${json(toolResults)})`
            );
            expect(
                json(callLogOf(chunks)) ===
                    json([
                        { name: 'lookup_weather', argument: 'Paris', result: '晴' },
                        { name: 'broken_tool', result: 'service unavailable', failed: true },
                    ]),
                `done carries both calls, the failed one marked (got ${json(callLogOf(chunks))})`
            );
        },
    },
    {
        name: 'anthropic replays broken tool input as {} and never logs it',
        body: async () => {
            resetStub([
                { path: '/v1/messages', body: messagesToolRoundBody(0, '{"city": "secret-cit') },
                { path: '/v1/messages', body: messagesAnswerBody('Sorry, that failed.') },
            ]);
            const { result: chunks, lines } = await captureConsole(async () =>
                drain(
                    await new AnthropicPlatform().sendMessage(userTurn('Weather?'), {
                        model: 'claude-sonnet-5',
                        timeout: 20000,
                        tools: turnTools,
                    })
                )
            );

            expect(executions.length === 0, 'the broken call never reaches the tool');
            const replayed = asArray(recordedRequests[1]?.body.messages).map(asRecord).slice(-2);
            const toolUse = asRecord(asArray(replayed[0]?.content)[0]);
            expect(toolUse.type === 'tool_use' && json(toolUse.input) === '{}', `the replayed tool_use carries {} (got ${json(toolUse)})`);
            const toolResult = asRecord(asArray(replayed[1]?.content)[0]);
            expect(
                toolResult.is_error === true &&
                    String(toolResult.content).startsWith('Error: Invalid arguments for lookup_weather'),
                `the model reads an error result (got ${json(toolResult)})`
            );
            expect(lines.every((line) => !line.includes('secret-cit')), 'no log line quotes the input');
            expect(
                lines.some((line) => line.includes('Invalid tool input JSON for lookup_weather')),
                'the bad input is reported by its length only'
            );
            expect(textOf(chunks) === 'Sorry, that failed.', 'the turn still ends with an answer');
        },
    },
    {
        name: 'anthropic only runs tools for a turn that stopped for tool_use',
        body: async () => {
            resetStub([{ path: '/v1/messages', body: messagesToolRoundBody(0, '{"city":"Cut"}', 'max_tokens') }]);
            const { result: chunks } = await captureConsole(async () =>
                drain(
                    await new AnthropicPlatform().sendMessage(userTurn('Weather?'), {
                        model: 'claude-sonnet-5',
                        timeout: 20000,
                        tools: turnTools,
                    })
                )
            );
            expect(
                executions.length === 0 && recordedRequests.length === 1 && chunks.at(-1)?.type === 'done',
                `a max_tokens cut is the answer, its half tool_use never runs (got ${json({ executions, requests: recordedRequests.length })})`
            );
        },
    },
    {
        name: 'deepseek sends reasoning_content back with the tool calls',
        body: async () => {
            const toolRound = [
                chatChunk({ role: 'assistant', content: null, reasoning_content: 'Need the ' }),
                chatChunk({ reasoning_content: 'weather.' }),
                chatChunk({ content: 'Checking.' }),
                chatChunk({
                    tool_calls: [
                        { index: 0, id: 'call_oslo', type: 'function', function: { name: 'lookup_weather', arguments: '' } },
                    ],
                }),
                chatChunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
                chatChunk({ tool_calls: [{ index: 0, function: { arguments: '"Oslo"}' } }] }),
                chatChunk({}, 'tool_calls'),
            ];
            const answerRound = [
                chatChunk({ reasoning_content: 'Got it.' }),
                chatChunk({ content: 'Oslo is sunny.' }),
                chatChunk({}, 'stop'),
            ];
            resetStub([
                { path: '/v1/chat/completions', body: chatBody(toolRound) },
                { path: '/v1/chat/completions', body: chatBody(answerRound) },
            ]);

            const platform = new DeepSeekPlatform();
            const { result: chunks } = await captureConsole(async () =>
                drain(
                    await platform.sendMessage(userTurn('Weather in Oslo?'), {
                        model: 'deepseek-flash',
                        timeout: 20000,
                        tools: turnTools,
                    })
                )
            );

            expect(
                json(executions) === json([{ name: 'lookup_weather', args: { city: 'Oslo' } }]),
                `the streamed call runs once (got ${json(executions)})`
            );
            expect(
                textOf(chunks) === 'Checking.\n\nOslo is sunny.',
                `text streams through, a blank line between rounds (got ${json(textOf(chunks))})`
            );
            expect(
                textOf(chunks, 'thinking') === 'Need the weather.Got it.',
                `thinking streams through untouched (got ${json(textOf(chunks, 'thinking'))})`
            );

            const declaredTool = asRecord(asArray(recordedRequests[0]?.body.tools)[0]);
            expect(
                declaredTool.type === 'function' &&
                    !('$schema' in asRecord(asRecord(declaredTool.function).parameters)),
                `tools go out as chat.completions function tools without $schema (got ${json(declaredTool)})`
            );

            const continuation = asArray(recordedRequests[1]?.body.messages).map(asRecord).slice(-2);
            expect(
                continuation[0]?.role === 'assistant' &&
                    continuation[0]?.reasoning_content === 'Need the weather.' &&
                    continuation[0]?.content === 'Checking.' &&
                    json(continuation[0]?.tool_calls) ===
                        json([{ id: 'call_oslo', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Oslo"}' } }]),
                `the assistant message carries reasoning_content and the call, text verbatim (got ${json(continuation[0])})`
            );
            expect(
                json(continuation[1]) === json({ role: 'tool', tool_call_id: 'call_oslo', content: 'sunny in Oslo' }),
                `the tool message answers the same call id (got ${json(continuation[1])})`
            );
            expect(
                json(callLogOf(chunks)) ===
                    json([{ name: 'lookup_weather', argument: 'Oslo', result: '晴' }]),
                `done carries the streamed call (got ${json(callLogOf(chunks))})`
            );
        },
    },
    {
        name: 'without turn tools every platform keeps its plain request',
        body: async () => {
            const plainChatBody = chatAnswerBody('Hello.');
            resetStub([
                { path: '/v1/responses', body: responsesAnswerBody('Hello.') },
                { path: '/v1/messages', body: messagesAnswerBody('Hello.') },
                { path: '/v1/chat/completions', body: plainChatBody },
                { path: '/v1/chat/completions', body: plainChatBody },
            ]);

            const { result: replies } = await captureConsole(async () => [
                await drain(
                    await new OpenAIPlatform().sendMessage(userTurn('Hi'), {
                        model: 'gpt-6-luna',
                        systemPrompt: 'offline persona',
                        timeout: 20000,
                    })
                ),
                await drain(
                    await new AnthropicPlatform().sendMessage(userTurn('Hi'), {
                        model: 'claude-sonnet-5',
                        timeout: 20000,
                        tools: NO_TURN_TOOLS,
                    })
                ),
                await drain(
                    await new DeepSeekPlatform().sendMessage(userTurn('Hi'), { model: 'deepseek-flash', timeout: 20000 })
                ),
                await drain(
                    await new DeepSeekPlatform().sendMessage(userTurn('Hi'), {
                        model: 'deepseek-flash',
                        timeout: 20000,
                        tools: NO_TURN_TOOLS,
                    })
                ),
            ]);

            expect(
                replies.every((chunks) => textOf(chunks) === 'Hello.' && chunks.at(-1)?.type === 'done'),
                `every plain reply streams through (got ${json(replies.map((chunks) => textOf(chunks)))})`
            );
            expect(
                recordedRequests.length === 4 && recordedRequests.every((request) => !('tools' in request.body)),
                `no tools are declared when the turn offers none (got ${json(recordedRequests.map((request) => Object.keys(request.body)))})`
            );
            expect(
                json(recordedRequests[0]?.body.reasoning) === json({ effort: 'xhigh', summary: 'detailed' }),
                `the plain OpenAI request keeps its reasoning params (got ${json(recordedRequests[0]?.body.reasoning)})`
            );
            expect(executions.length === 0, 'no tool runs');
            expect(
                replies.every((chunks) => {
                    const done = chunks.at(-1);
                    return done?.type === 'done' && done.agentStats === undefined;
                }),
                `a reply without tools keeps its done shape: no agentStats (got ${json(replies.map((chunks) => chunks.at(-1)?.type))})`
            );
        },
    },
    {
        name: 'openai takes the tools away once the deadline has passed',
        body: () =>
            expectDeadlineFinal({
                label: 'openai',
                path: '/v1/responses',
                toolRounds: 2,
                toolRoundBody: responsesToolRoundBody,
                finalBody: responsesAnswerBody('Enough lookups.'),
                send: () =>
                    new OpenAIPlatform().sendMessage(userTurn('Keep looking'), {
                        model: 'gpt-6-luna',
                        timeout: 20000,
                        tools: turnTools,
                    }),
                offersTools: (body) => asArray(body.tools).length === 2,
                forbidsTools: (body) => {
                    const lastInput = asRecord(asArray(body.input).at(-1));
                    const contentText =
                        typeof lastInput.content === 'string'
                            ? lastInput.content
                            : String(asRecord(asArray(lastInput.content)[0]).text ?? '');
                    return (
                        !('tools' in body) &&
                        lastInput.role === 'user' &&
                        contentText.startsWith('Tool call budget is exhausted')
                    );
                },
            }),
    },
    {
        name: 'anthropic takes the tools away once the deadline has passed',
        body: () =>
            expectDeadlineFinal({
                label: 'anthropic',
                path: '/v1/messages',
                toolRounds: 2,
                toolRoundBody: (round) => messagesToolRoundBody(round),
                finalBody: messagesAnswerBody('Enough lookups.'),
                send: () =>
                    new AnthropicPlatform().sendMessage(userTurn('Keep looking'), {
                        model: 'claude-sonnet-5',
                        timeout: 20000,
                        tools: turnTools,
                    }),
                offersTools: (body) => asArray(body.tools).length === 2 && !('tool_choice' in body),
                forbidsTools: (body) => json(body.tool_choice) === json({ type: 'none' }) && asArray(body.tools).length === 2,
            }),
    },
    {
        name: 'deepseek takes the tools away once the deadline has passed',
        body: () =>
            expectDeadlineFinal({
                label: 'deepseek',
                path: '/v1/chat/completions',
                toolRounds: 2,
                toolRoundBody: chatToolRoundBody,
                finalBody: chatAnswerBody('Enough lookups.'),
                send: () =>
                    new DeepSeekPlatform().sendMessage(userTurn('Keep looking'), {
                        model: 'deepseek-flash',
                        timeout: 20000,
                        tools: turnTools,
                    }),
                offersTools: (body) => asArray(body.tools).length === 2 && !('tool_choice' in body),
                forbidsTools: (body) => body.tool_choice === 'none',
            }),
    },
    {
        name: 'a stop during a tool call runs nothing further and sends no more requests',
        body: async () => {
            const stopController = new AbortController();
            const stoppingTool: ToolHandler = {
                definition: { name: 'slow_tool', description: 'Pressing stop happens here', inputSchema: { type: 'object' } },
                execute: async (args) => {
                    executions.push({ name: 'slow_tool', args });
                    stopController.abort();
                    return { content: 'done', isError: false, images: [], record: null };
                },
            };
            const stoppingTools = createTurnTools([stoppingTool, weatherTool]);
            const toolRound = [
                chatChunk({
                    tool_calls: [
                        { index: 0, id: 'call_slow', type: 'function', function: { name: 'slow_tool', arguments: '{}' } },
                        { index: 1, id: 'call_next', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"X"}' } },
                    ],
                }),
                chatChunk({}, 'tool_calls'),
            ];
            resetStub([{ path: '/v1/chat/completions', body: chatBody(toolRound) }]);

            const { result: chunks } = await captureConsole(async () =>
                drain(
                    await new DeepSeekPlatform().sendMessage(userTurn('Go'), {
                        model: 'deepseek-flash',
                        timeout: 20000,
                        signal: stopController.signal,
                        tools: stoppingTools,
                    })
                )
            );

            expect(
                json(executions.map((execution) => execution.name)) === json(['slow_tool']),
                `the call after the stop never runs (got ${json(executions)})`
            );
            expect(recordedRequests.length === 1, `no request follows the stop (got ${recordedRequests.length})`);
            expect(chunks.at(-1)?.type === 'done', 'the stream still ends with done');
        },
    },
    {
        name: 'the shared tool loop charges tool time, not the reply wall clock',
        body: async () => {
            // A slow round (the 80ms sleep) is not charged; only the tool call's
            // own time is. The fake clock jumps inside the tool handler.
            await withFakeClock(async (jump) => {
                resetStub([]);
                afterToolExecution = () => jump(TOOL_LOOP_DEADLINE_MS + 1_000);
                const finalFlags: boolean[] = [];
                const { result: chunks, lines } = await captureConsole(async () =>
                    drain(
                        runToolLoop({
                            tools: turnTools,
                            logPrefix: '[offline]',
                            sendRound: async (roundIndex, final) => {
                                finalFlags.push(final);
                                if (final) return { chunks: [{ type: 'text', content: 'Out of time.' }], toolCalls: [] };
                                // A slow provider round: must not eat the budget
                                await new Promise((resolve) => setTimeout(resolve, 80));
                                return {
                                    chunks: [{ type: 'text', content: 'Let me check.' }],
                                    toolCalls: [{ id: `call_${roundIndex}`, name: 'lookup_weather', argumentsJson: '{"city":"Oslo"}' }],
                                };
                            },
                            appendRound: () => undefined,
                        })
                    )
                );
                expect(json(finalFlags) === json([false, true]), `after the tool budget is gone the next round is final (got ${json(finalFlags)})`);
                expect(executions.length === 1, 'the call made before the budget was gone still runs');
                expect(
                    textOf(chunks) === 'Let me check.\n\nOut of time.',
                    `the rounds show a blank line apart (got ${json(textOf(chunks))})`
                );
                expect(
                    lines.some((line) => line.includes(`Tool budget (${Math.round(TOOL_LOOP_DEADLINE_MS / 1000)}s of tool time) used up`)),
                    `the reason is logged (got ${json(lines)})`
                );
                const done = chunks.at(-1);
                expect(
                    done?.type === 'done' && json(done.agentStats?.toolUsage) === json([{ name: 'lookup_weather', count: 1 }]),
                    `one done with the tally (got ${json(done)})`
                );
            });
        },
    },
    {
        name: 'after the tool budget: the no-cost tools still run, a charged one does not',
        body: async () => {
            await withFakeClock(async (jump) => {
                resetStub([]);
                let weatherRuns = 0;
                afterToolExecution = () => {
                    weatherRuns += 1;
                    // Round 1's lookup uses up the whole tool budget
                    if (weatherRuns === 1) jump(TOOL_LOOP_DEADLINE_MS + 1_000);
                };
                const freeExecutions: string[] = [];
                const freeTool = (name: string): ToolHandler => ({
                    definition: { name, description: name, inputSchema: { type: 'object', properties: {} } },
                    execute: async () => {
                        freeExecutions.push(name);
                        return { content: `${name} done`, isError: false, images: [], record: null };
                    },
                });
                const toolsWithFree = createTurnTools([
                    weatherTool,
                    freeTool('harness_issue'),
                    freeTool('load_skill'),
                    freeTool('send_file'),
                    freeTool('workspace'),
                ]);
                let round = 0;
                const finalFlags: boolean[] = [];
                const appendedResults: string[][] = [];
                const { result: chunks, lines } = await captureConsole(async () =>
                    drain(
                        runToolLoop({
                            tools: toolsWithFree,
                            logPrefix: '[offline]',
                            sendRound: async (_roundIndex, final) => {
                                round += 1;
                                finalFlags.push(final);
                                if (round === 1) {
                                    return {
                                        chunks: [{ type: 'text', content: 'Looking.' }],
                                        toolCalls: [{ id: 'c1', name: 'lookup_weather', argumentsJson: '{"city":"Oslo"}' }],
                                    };
                                }
                                if (round === 2) {
                                    return {
                                        chunks: [],
                                        toolCalls: [
                                            { id: 'c2', name: 'harness_issue', argumentsJson: '{"action":"list"}' },
                                            { id: 'c3', name: 'load_skill', argumentsJson: '{"names":["widget-a2ui"]}' },
                                            { id: 'c4', name: 'send_file', argumentsJson: '{}' },
                                            { id: 'c5', name: 'workspace', argumentsJson: '{"action":"write"}' },
                                            { id: 'c6', name: 'workspace', argumentsJson: '{"action":"preview"}' },
                                            // No longer offered: must be answered, never run
                                            { id: 'c7', name: 'lookup_weather', argumentsJson: '{"city":"Rome"}' },
                                        ],
                                    };
                                }
                                return { chunks: [{ type: 'text', content: 'Done.' }], toolCalls: [] };
                            },
                            appendRound: (_round, executedCalls) => {
                                appendedResults.push(executedCalls.map((executed) => executed.result.content));
                            },
                        })
                    )
                );
                expect(
                    json(freeExecutions) ===
                        json(['harness_issue', 'load_skill', 'send_file', 'workspace', 'workspace']),
                    `the issue, skill, product and workspace tools all ran after the budget (got ${json(freeExecutions)})`
                );
                expect(executions.length === 1, `the charged tool did not run again (got ${json(executions)})`);
                const freeResults = appendedResults[1] ?? [];
                expect(
                    freeResults.length === 6 &&
                        freeResults[5]?.startsWith('工具 lookup_weather 未执行：本次回复的工具时间已用完') === true &&
                        freeResults[5]?.includes('Unknown tool') === false,
                    `the charged call is refused as out of time, not unknown (got ${json(freeResults)})`
                );
                expect(
                    freeResults.every((content) =>
                        content.includes('（harness_issue / load_skill / send_file / workspace）')
                    ),
                    `the no-cost notice lists exactly the declared no-cost tools (got ${json(freeResults)})`
                );
                expect(
                    freeResults.every((content) => content.includes('只能再调用不产生开销的工具')),
                    'every no-cost round result carries the no-cost notice'
                );
                expect(
                    lines.some((line) => line.includes('no-cost tools only from here')),
                    `the no-cost mode is logged (got ${json(lines)})`
                );
                expect(
                    json(finalFlags) === json([false, false, false]) && textOf(chunks) === 'Looking.\n\nDone.',
                    `the free rounds keep the tools on and the answer streams (got ${json({ finalFlags, text: textOf(chunks) })})`
                );
            });
        },
    },
    {
        name: 'five no-cost rounds are allowed after the budget, then the final answer',
        body: async () => {
            await withFakeClock(async (jump) => {
                resetStub([]);
                let chargedRuns = 0;
                afterToolExecution = () => {
                    chargedRuns += 1;
                    // Round 1's lookup uses up the whole tool budget
                    if (chargedRuns === 1) jump(TOOL_LOOP_DEADLINE_MS + 1_000);
                };
                const freeExecutions: string[] = [];
                const draftTool: ToolHandler = {
                    definition: {
                        name: 'workspace',
                        description: 'writes the draft',
                        inputSchema: { type: 'object', properties: {} },
                    },
                    execute: async () => {
                        freeExecutions.push('workspace');
                        return { content: 'draft written', isError: false, images: [], record: null };
                    },
                };
                const toolsWithFree = createTurnTools([weatherTool, draftTool]);
                let round = 0;
                const finalFlags: boolean[] = [];
                const { result: chunks } = await captureConsole(async () =>
                    drain(
                        runToolLoop({
                            tools: toolsWithFree,
                            logPrefix: '[offline]',
                            sendRound: async (_roundIndex, final) => {
                                round += 1;
                                finalFlags.push(final);
                                if (final) {
                                    return { chunks: [{ type: 'text', content: 'Delivered.' }], toolCalls: [] };
                                }
                                if (round === 1) {
                                    return {
                                        chunks: [],
                                        toolCalls: [{ id: 'c1', name: 'lookup_weather', argumentsJson: '{"city":"Oslo"}' }],
                                    };
                                }
                                return {
                                    chunks: [],
                                    toolCalls: [{ id: `w${round}`, name: 'workspace', argumentsJson: '{"action":"write"}' }],
                                };
                            },
                            appendRound: () => undefined,
                        })
                    )
                );
                expect(freeExecutions.length === 5, `five no-cost rounds run (got ${freeExecutions.length})`);
                expect(
                    json(finalFlags) === json([false, false, false, false, false, false, true]),
                    `only the round after the five no-cost rounds is final (got ${json(finalFlags)})`
                );
                expect(textOf(chunks) === 'Delivered.', `the final answer streams (got ${json(textOf(chunks))})`);
            });
        },
    },
    {
        name: 'consecutive rounds show their text a blank line apart',
        body: async () => {
            const separator = createRoundTextSeparator();
            const show = (chunk: StreamChunk): string => separator.apply(chunk).content ?? '';

            separator.startRound();
            const first = [show({ type: 'thinking', content: 'hmm' }), show({ type: 'text', content: '  ' }), show({ type: 'text', content: 'A' })];
            separator.startRound();
            const second = [show({ type: 'thinking', content: 'more' }), show({ type: 'text', content: 'B' }), show({ type: 'text', content: 'C' })];
            // A round that shows no text, then one that does
            separator.startRound();
            separator.startRound();
            const fourth = [show({ type: 'text', content: 'D' })];

            expect(json(first) === json(['hmm', '  ', 'A']), `nothing changes before any text was shown (got ${json(first)})`);
            expect(
                json(second) === json(['more', '\n\nB', 'C']),
                `only the first visible text of a later round gets the blank line (got ${json(second)})`
            );
            expect(json(fourth) === json(['\n\nD']), `a round without text adds no second one (got ${json(fourth)})`);
        },
    },
    {
        name: 'chat.completions tool calls without an id get a stable synthesized one',
        body: async () => {
            const collector = createChatToolCallCollector();
            collector.add([{ index: 1, function: { name: 'lookup_weather', arguments: '{"city":"B"}' } }]);
            collector.add([{ index: 0, function: { name: 'lookup_weather', arguments: '{"city":' } }]);
            collector.add([{ index: 0, function: { arguments: '"A"}' } }]);
            collector.add([{ index: 2, function: { arguments: '{}' } }]);
            const calls = collector.toolCalls(3);
            expect(
                json(calls) ===
                    json([
                        { id: 'call_3_0', name: 'lookup_weather', argumentsJson: '{"city":"A"}' },
                        { id: 'call_3_1', name: 'lookup_weather', argumentsJson: '{"city":"B"}' },
                    ]),
                `calls come back in index order, nameless fragments dropped (got ${json(calls)})`
            );
        },
    },
    {
        name: 'client tools are offered to chat models, never to image models',
        body: async () => {
            const { result: platforms } = await captureConsole(async () => ({
                openai: new OpenAIPlatform(),
                anthropic: new AnthropicPlatform(),
                deepseek: new DeepSeekPlatform(),
            }));
            expect(platforms.openai.getModelCapabilities('gpt-6-luna').supportsClientTools === true, 'gpt-6-luna gets client tools');
            expect(
                platforms.openai.getModelCapabilities(OPENAI_IMAGE_MODEL).supportsClientTools === false,
                `${OPENAI_IMAGE_MODEL} does not`
            );
            expect(platforms.openai.getModelCapabilities('dall-e-3').supportsClientTools === false, 'dall-e-3 does not');
            expect(
                platforms.anthropic.getModelCapabilities('claude-sonnet-5').supportsClientTools === true,
                'claude gets client tools'
            );
            expect(
                platforms.deepseek.getModelCapabilities('deepseek-flash').supportsClientTools === true,
                'deepseek gets client tools'
            );
        },
    },
    {
        name: 'an image model refuses a chat request (system prompt or tools) before sending; the image shape still draws',
        body: async () => {
            const refusalOf = async (run: () => Promise<AsyncIterable<StreamChunk>>): Promise<string> => {
                try {
                    await drain(await run());
                    return 'none';
                } catch (error) {
                    return error instanceof Error ? error.message : String(error);
                }
            };
            const chatShapes: Array<[string, () => Promise<AsyncIterable<StreamChunk>>]> = [
                [`${GEMINI_IMAGE_MODEL} with a system prompt`, () => sendMessage(userTurn('画只猫'), { model: GEMINI_IMAGE_MODEL, systemPrompt: 'persona' })],
                [`${GEMINI_IMAGE_MODEL} with tools`, () => sendMessage(userTurn('画只猫'), { model: GEMINI_IMAGE_MODEL, tools: turnTools })],
                [`${OPENAI_IMAGE_MODEL} with a system prompt`, () => sendMessage(userTurn('画只猫'), { model: OPENAI_IMAGE_MODEL, systemPrompt: 'persona' })],
                // An empty prompt is still a chat reply's shape
                [`${OPENAI_IMAGE_MODEL} with an empty system prompt`, () => sendMessage(userTurn('画只猫'), { model: OPENAI_IMAGE_MODEL, systemPrompt: '' })],
                // dall-e ids carry no `image`: the factory's predicate knows them too
                ['dall-e-3 with a system prompt', () => sendMessage(userTurn('画只猫'), { model: 'dall-e-3', systemPrompt: 'persona' })],
                [
                    `${OPENAI_IMAGE_MODEL} straight on the platform`,
                    () => new OpenAIPlatform().sendMessage(userTurn('画只猫'), { model: OPENAI_IMAGE_MODEL, tools: turnTools }),
                ],
            ];
            for (const [label, run] of chatShapes) {
                resetStub([]);
                const message = await refusalOf(run);
                expect(
                    message.includes('is an image model') && message.includes('never a chat reply'),
                    `${label}: refused (got ${message})`
                );
                expect(recordedRequests.length === 0, `${label}: nothing sent (got ${recordedRequests.length} request(s))`);
            }

            // /picgpt and generate_image: no system prompt, no tools; only the prompt text goes out
            const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
            resetStub([{ path: '/v1/images/generations', body: JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }) }]);
            const { result: chunks } = await captureConsole(async () =>
                drain(await sendMessage(userTurn('a cat on a piano'), { model: OPENAI_IMAGE_MODEL, maxRetries: 1 }))
            );
            const image = chunks.find((chunk) => chunk.type === 'image');
            expect(
                image?.imageData !== undefined && image.imageData.equals(png) && chunks.at(-1)?.type === 'done',
                `the image comes back (got ${json(chunks.map((chunk) => chunk.type))})`
            );
            const request = recordedRequests[0];
            expect(
                recordedRequests.length === 1 &&
                    request?.path === '/v1/images/generations' &&
                    request.body.model === OPENAI_IMAGE_MODEL &&
                    request.body.prompt === 'a cat on a piano',
                `one images.generate request with the prompt alone (got ${json(recordedRequests)})`
            );
        },
    },
    {
        name: 'the shared retry still times out an attempt that ignores its signal',
        body: async () => {
            const { BasePlatform } = await import('../../src/ai/platforms/base-platform.js');
            class SignalIgnoringPlatform extends BasePlatform {
                readonly type = 'gemini' as const;
                sendMessage(): Promise<AsyncIterable<StreamChunk>> {
                    return Promise.reject(new Error('not used'));
                }
                getModelCapabilities(): ModelCapabilities {
                    return {
                        supportsImageInput: false,
                        supportsImageOutput: false,
                        supportsSystemPrompt: false,
                        requiresMessageMerge: false,
                        supportsThinking: false,
                        supportsMediaInput: false,
                    };
                }
                startNeverAnswering(): Promise<string> {
                    return this.sendWithRetry(() => new Promise<string>(() => undefined), {
                        timeout: 40,
                        maxRetries: 1,
                    });
                }
            }

            const startedAt = Date.now();
            const failure = await new SignalIgnoringPlatform()
                .startNeverAnswering()
                .then(() => null, (error: Error) => error);
            expect(failure?.message === 'Timeout', `it timed out (got ${failure?.message})`);
            expect(Date.now() - startedAt < 2000, 'without waiting for the request itself');
        },
    },
    {
        name: 'a resume the platform cannot honour is refused before any request: another platform, Gemini without its tool loop',
        body: async () => {
            const loopRequest = { contents: [], tools: [], final: false };
            // A well-formed Gemini checkpoint, so only the platform or the missing tool loop can refuse it
            const checkpoint: ToolLoopCheckpoint = {
                platform: 'gemini',
                completedRounds: 1,
                toolUsage: [],
                journal: [{ type: 'text', content: 'kept round' }],
                state: {
                    kind: 'gemini-tool-loop',
                    elapsedMs: 0,
                    separator: { textShown: true, separatorPending: false },
                    thoughtSummary: { mode: 'passthrough', emitted: false },
                    loop: {
                        roundNumber: 2,
                        request: loopRequest,
                        baseRequest: loopRequest,
                        toolRounds: [],
                        groundings: [],
                        executedCallCount: 0,
                        toolTimeMs: 0,
                        freeMode: false,
                        freeRounds: 0,
                        handoffRound: false,
                        mayAskAgain: true,
                    },
                },
            };
            const attempts: Array<[string, string]> = [
                ['gpt-5.4', 'Cannot resume a gemini checkpoint on the openai platform'],
                ['claude-sonnet-5', 'Cannot resume a gemini checkpoint on the anthropic platform'],
                ['deepseek-reasoning', 'Cannot resume a gemini checkpoint on the deepseek platform'],
                ['grok-4.20-0309-reasoning', 'Cannot resume a gemini checkpoint on the grok platform'],
                // No tools: the plain single request cannot go on from a tool loop
                ['gemini-3.8-flash', 'runs no client tools for this request'],
                [GEMINI_IMAGE_MODEL, 'runs no client tools for this request'],
            ];
            for (const [model, message] of attempts) {
                resetStub([]);
                let error: unknown = null;
                let chunks = 0;
                try {
                    const stream = await sendMessage([], { model, resumeFrom: checkpoint });
                    for await (const _chunk of stream) chunks += 1;
                } catch (caught) {
                    error = caught;
                }
                expect(
                    error instanceof Error && error.message.includes(message),
                    `${model}: refused (got ${error instanceof Error ? error.message : String(error)})`
                );
                expect(chunks === 0 && recordedRequests.length === 0, `${model}: nothing yielded, nothing sent (got ${recordedRequests.length} request(s))`);
            }

            // A resume carries the reply's system prompt and tools: the image
            // model guard leaves it to the platform's own refusal
            resetStub([]);
            let resumeError: unknown = null;
            try {
                await drain(await sendMessage([], { model: GEMINI_IMAGE_MODEL, systemPrompt: 'persona', tools: turnTools, resumeFrom: checkpoint }));
            } catch (caught) {
                resumeError = caught;
            }
            expect(
                resumeError instanceof Error && resumeError.message.includes('runs no client tools for this request'),
                `an image model resume meets the resume refusal (got ${resumeError instanceof Error ? resumeError.message : String(resumeError)})`
            );
            expect(recordedRequests.length === 0, 'and sends nothing');
        },
    },
    {
        name: 'openai tool rounds carry the thinking summary in the default mode',
        body: async () => {
            resetStub([
                { path: '/v1/responses', body: responsesToolRoundBody(1) },
                { path: '/v1/responses', body: responsesAnswerBody('Both sunny.') },
            ]);
            const platform = new OpenAIPlatform();
            await captureConsole(async () =>
                drain(
                    await platform.sendMessage(userTurn('Weather?'), {
                        model: 'gpt-6-luna',
                        systemPrompt: 'offline persona',
                        timeout: 20000,
                        tools: turnTools,
                        thinkingEffort: { mode: 'default', value: null },
                    })
                )
            );

            expect(recordedRequests.length === 2, `one tool round then the answer (got ${recordedRequests.length})`);
            const reasoning = recordedRequests.map((request) => asRecord(request.body.reasoning));
            expect(
                reasoning.every((entry) => json(entry) === json({ summary: 'detailed' })),
                `every round carries the summary alone (got ${json(reasoning)})`
            );
        },
    },
    {
        name: 'openai tool rounds share one effort downgrade with the whole reply',
        body: async () => {
            resetStub([
                { path: '/v1/responses', status: 400, body: responsesEffortRejectedBody() },
                { path: '/v1/responses', body: responsesToolRoundBody(1) },
                { path: '/v1/responses', body: responsesAnswerBody('Both sunny.') },
            ]);
            const platform = new OpenAIPlatform();
            const { result: chunks, lines } = await captureConsole(async () =>
                drain(
                    await platform.sendMessage(userTurn('Weather?'), {
                        model: 'gpt-6-luna',
                        systemPrompt: 'offline persona',
                        timeout: 20000,
                        tools: turnTools,
                        thinkingEffort: { mode: 'explicit', value: 'xhigh' },
                    })
                )
            );

            expect(recordedRequests.length === 3, `rejected round, tool round, answer (got ${recordedRequests.length})`);
            const efforts = recordedRequests.map((request) => asRecord(request.body.reasoning).effort);
            expect(
                json(efforts) === json(['xhigh', 'high', 'high']),
                `only the rejected attempt kept the explicit effort (got ${json(efforts)})`
            );
            expect(textOf(chunks) === 'Both sunny.', `the reply answers after the downgrade (got ${json(textOf(chunks))})`);
            expect(
                lines.some((line) => line.includes('rejected thinking effort xhigh; retrying with high')),
                `the downgrade is logged (got ${json(lines)})`
            );
        },
    },
    {
        name: 'openai, anthropic, and deepseek live-stream thinking and text before tool execution finishes',
        body: async () => {
            interface LivePlatformCase {
                readonly label: string;
                readonly path: string;
                readonly round1Body: string;
                readonly round2Body: string;
                readonly send: (tools: TurnTools) => Promise<AsyncIterable<StreamChunk>>;
            }

            const openAiRound1 = [
                {
                    type: 'response.output_item.added',
                    output_index: 0,
                    item: { type: 'reasoning', id: 'rs_live', summary: [], status: 'in_progress' },
                },
                {
                    type: 'response.reasoning_summary_text.delta',
                    item_id: 'rs_live',
                    output_index: 0,
                    summary_index: 0,
                    delta: 'Planning lookup.',
                },
                {
                    type: 'response.output_text.delta',
                    item_id: 'msg_live',
                    output_index: 1,
                    content_index: 0,
                    delta: 'Checking now.',
                },
                ...streamedFunctionCall(2, 'fc_live', 'call_live', ['{"city":"Paris"}']),
                {
                    type: 'response.completed',
                    response: responseObject('completed', [
                        functionCallItem('fc_live', 'call_live', 'lookup_weather', '{"city":"Paris"}', 'completed'),
                    ]),
                },
            ]
                .map(namedEvent)
                .join('');

            const anthropicRound1 = [
                messageStart,
                { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Planning lookup.' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-live' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking now.' } },
                { type: 'content_block_stop', index: 1 },
                {
                    type: 'content_block_start',
                    index: 2,
                    content_block: { type: 'tool_use', id: 'toolu_live', name: 'lookup_weather', input: {} },
                },
                { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' } },
                { type: 'content_block_stop', index: 2 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 10 } },
                { type: 'message_stop' },
            ]
                .map(namedEvent)
                .join('');

            const deepSeekRound1 = chatBody([
                chatChunk({ reasoning_content: 'Planning lookup.' }),
                chatChunk({ content: 'Checking now.' }),
                chatChunk({
                    tool_calls: [
                        {
                            index: 0,
                            id: 'call_live',
                            type: 'function',
                            function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' },
                        },
                    ],
                }),
                chatChunk({}, 'tool_calls'),
            ]);

            const liveCases: readonly LivePlatformCase[] = [
                {
                    label: 'openai',
                    path: '/v1/responses',
                    round1Body: openAiRound1,
                    round2Body: responsesAnswerBody('Sunny in Paris.'),
                    send: (tools) =>
                        new OpenAIPlatform().sendMessage(userTurn('Weather in Paris?'), {
                            model: 'gpt-6-luna',
                            timeout: 20000,
                            tools,
                        }),
                },
                {
                    label: 'anthropic',
                    path: '/v1/messages',
                    round1Body: anthropicRound1,
                    round2Body: messagesAnswerBody('Sunny in Paris.'),
                    send: (tools) =>
                        new AnthropicPlatform().sendMessage(userTurn('Weather in Paris?'), {
                            model: 'claude-sonnet-5',
                            timeout: 20000,
                            tools,
                        }),
                },
                {
                    label: 'deepseek',
                    path: '/v1/chat/completions',
                    round1Body: deepSeekRound1,
                    round2Body: chatAnswerBody('Sunny in Paris.'),
                    send: (tools) =>
                        new DeepSeekPlatform().sendMessage(userTurn('Weather in Paris?'), {
                            model: 'deepseek-flash',
                            timeout: 20000,
                            tools,
                        }),
                },
            ];

            for (const liveCase of liveCases) {
                resetStub([
                    { path: liveCase.path, body: liveCase.round1Body },
                    { path: liveCase.path, body: liveCase.round2Body },
                ]);

                const timeline: string[] = [];
                let sawThinkingBeforeTool = false;
                let sawTextBeforeTool = false;
                let releaseTool: (() => void) | null = null;
                const toolGate = new Promise<void>((resolve) => {
                    releaseTool = resolve;
                });

                const maybeReleaseGate = (): void => {
                    if (sawThinkingBeforeTool && sawTextBeforeTool) {
                        releaseTool?.();
                    }
                };

                const gatedTools = createTurnTools([
                    {
                        definition: weatherTool.definition,
                        execute: async (args) => {
                            timeline.push('tool:start');
                            const timeoutHandle = setTimeout(() => releaseTool?.(), 2000);
                            await toolGate;
                            clearTimeout(timeoutHandle);
                            timeline.push('tool:end');
                            return {
                                content: `sunny in ${String(args.city)}`,
                                isError: false,
                                images: [],
                                record: null,
                                trace: { argument: String(args.city), result: '晴' },
                            };
                        },
                    },
                ]);

                const { result: chunks } = await captureConsole(async () => {
                    const stream = await liveCase.send(gatedTools);
                    const collected: StreamChunk[] = [];
                    for await (const chunk of stream) {
                        collected.push(chunk);
                        if (chunk.type === 'thinking' && chunk.content) {
                            timeline.push(`thinking:${chunk.content}`);
                            if (!timeline.includes('tool:start')) {
                                sawThinkingBeforeTool = true;
                                maybeReleaseGate();
                            }
                        } else if (chunk.type === 'text' && chunk.content) {
                            timeline.push(`text:${chunk.content}`);
                            if (!timeline.includes('tool:start')) {
                                sawTextBeforeTool = true;
                                maybeReleaseGate();
                            }
                        }
                    }
                    return collected;
                });

                const thinkingIndex = timeline.indexOf('thinking:Planning lookup.');
                const prefaceIndex = timeline.indexOf('text:Checking now.');
                const toolStartIndex = timeline.indexOf('tool:start');
                const toolEndIndex = timeline.indexOf('tool:end');
                const answerIndex = timeline.findIndex((entry) => entry.startsWith('text:') && entry.includes('Sunny in Paris.'));

                expect(
                    sawThinkingBeforeTool && sawTextBeforeTool,
                    `${liveCase.label}: thinking and text arrived before tool execution started (timeline: ${json(timeline)})`
                );
                expect(
                    thinkingIndex >= 0 &&
                        prefaceIndex > thinkingIndex &&
                        toolStartIndex > prefaceIndex &&
                        toolEndIndex > toolStartIndex &&
                        answerIndex > toolEndIndex,
                    `${liveCase.label}: live stream order is thinking -> preface -> tool -> answer (timeline: ${json(timeline)})`
                );
                expect(
                    textOf(chunks) === 'Checking now.\n\nSunny in Paris.',
                    `${liveCase.label}: round text separator joins preface and final answer (got ${json(textOf(chunks))})`
                );
            }
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
stubServer.closeAllConnections();
stubServer.close();
reportResults(results);
