/**
 * Offline wire-format & Prompt Cache prefix stability tests for mid-reply
 * interjections across all 5 platforms (Gemini + 400 fallback + Checkpoint,
 * Anthropic, OpenAI Responses, DeepSeek Chat Completions, Grok Responses).
 *
 * Run: OFFLINE_DEBUG_HANDLES=1 pnpm test:offline interjection-wire-formats
 */
import { createServer } from 'node:http';
import { GoogleGenAI } from '@google/genai';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import type { InterjectionHook, StreamChunk, UnifiedMessage } from '../../src/ai/types.js';
import type { ToolHandler, TurnTools } from '../../src/ai/tools/index.js';

interface ScriptedResponse {
    readonly pathPrefix: string;
    readonly status?: number;
    readonly contentType?: string;
    readonly body: string;
}

interface RecordedRequest {
    readonly path: string;
    readonly body: Record<string, unknown>;
}

const scripted: ScriptedResponse[] = [];
const recorded: RecordedRequest[] = [];

const stubServer = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
        const path = new URL(request.url ?? '/', 'http://stub').pathname;
        const raw = Buffer.concat(chunks).toString('utf8');
        recorded.push({ path, body: raw ? JSON.parse(raw) : {} });

        const next = scripted.shift();
        if (next === undefined || !path.startsWith(next.pathPrefix)) {
            response.writeHead(400, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: { message: `unexpected request to ${path}` } }));
            return;
        }
        response.writeHead(next.status ?? 200, {
            'Content-Type': next.contentType ?? 'text/event-stream',
        });
        response.end(next.body);
    });
});
await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
const address = stubServer.address();
if (address === null || typeof address === 'string') {
    throw new Error('stub server has no TCP port');
}
const baseUrl = `http://127.0.0.1:${address.port}`;

process.env.OPENAI_API_URL = `${baseUrl}/v1`;
process.env.OPENAI_API_KEY = 'offline-stub';
process.env.ANTHROPIC_API_URL = baseUrl;
process.env.ANTHROPIC_API_KEY = 'offline-stub';
process.env.DEEPSEEK_API_URL = `${baseUrl}/v1`;
process.env.DEEPSEEK_API_KEY = 'offline-stub';
process.env.GEMINI_API_URL = baseUrl;
process.env.GEMINI_API_KEY = 'offline-stub';
process.env.GROK_API_URL = `${baseUrl}/v1`;
process.env.GROK_API_KEY = 'offline-stub';

const { GeminiPlatform } = await import('../../src/ai/platforms/gemini-platform.js');
const { AnthropicPlatform } = await import('../../src/ai/platforms/anthropic-platform.js');
const { OpenAIPlatform } = await import('../../src/ai/platforms/openai-platform.js');
const { DeepSeekPlatform } = await import('../../src/ai/platforms/deepseek-platform.js');
const { buildGrokContinuationMessages } = await import('../../src/ai/platforms/grok/grok-request.js');
const { geminiSnapshotOf, toGeminiCheckpoint } = await import(
    '../../src/ai/platforms/gemini/gemini-checkpoint.js'
);
const { createTurnTools } = await import('../../src/ai/tools/index.js');

const sse = (events: readonly Record<string, unknown>[]): string =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');

const namedSse = (events: ReadonlyArray<{ readonly event: string; readonly data: Record<string, unknown> }>): string =>
    events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

const collectText = async (stream: AsyncIterable<StreamChunk>): Promise<string> => {
    let text = '';
    for await (const chunk of stream) {
        if (chunk.type === 'text' && chunk.content) text += chunk.content;
    }
    return text;
};

const makeLookupTool = (withImage = false): TurnTools => {
    const handler: ToolHandler = {
        definition: {
            name: 'lookup_price',
            description: 'Look up a price',
            inputSchema: {
                type: 'object',
                properties: { item: { type: 'string' } },
                required: ['item'],
            },
        },
        execute: async (args) => ({
            content: `price of ${String(args.item)} is 100 USD`,
            isError: false,
            images: [],
            ...(withImage
                ? {
                      modelImages: [
                          {
                              data: Buffer.from('fake-png-bytes'),
                              mimeType: 'image/png',
                              caption: 'chart.png',
                          },
                      ],
                  }
                : {}),
            record: null,
        }),
    };
    return createTurnTools([handler]);
};

const INITIAL_MESSAGES: UnifiedMessage[] = [
    { role: 'user', content: [{ type: 'text', text: '#1 Alice: 查一下价格\n<<EOF\n' }] },
];

const INTERJECTION_MESSAGES: UnifiedMessage[] = [
    {
        role: 'user',
        content: [
            {
                type: 'text',
                text: '[system] 新增插话：\n#2 Alice: 顺便换算成人民币\n<<EOF\n',
            },
        ],
    },
];

const makeOneShotInterjectionHook = (): {
    readonly hook: InterjectionHook;
    readonly state: { drained: number; injected: number; closed: number };
} => {
    const state = { drained: 0, injected: 0, closed: 0 };
    const hook: InterjectionHook = {
        drainForNextRound: async () => {
            state.drained += 1;
            return state.drained === 1 ? INTERJECTION_MESSAGES : [];
        },
        markInjected: () => {
            state.injected += 1;
        },
        onLoopEnd: () => {
            state.closed += 1;
        },
    };
    return { hook, state };
};

const resetStub = (): void => {
    scripted.length = 0;
    recorded.length = 0;
};

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'Gemini appends sibling interjection parts on the same user turn, preserves prefix cache, and supports 400 fallback + checkpoint',
        body: async () => {
            resetStub();
            const gemini = new GeminiPlatform({
                client: new GoogleGenAI({
                    apiKey: 'offline-stub',
                    vertexai: false,
                    apiVersion: 'v1beta',
                    httpOptions: { baseUrl },
                }),
                random: () => 0.5,
            });

            // Happy path: Round 1 calls tool -> Round 2 gets sibling interjection part
            scripted.push(
                {
                    pathPrefix: '/v1beta/models/',
                    body: sse([
                        {
                            candidates: [
                                {
                                    content: {
                                        role: 'model',
                                        parts: [{ functionCall: { name: 'lookup_price', args: { item: 'ramen' } } }],
                                    },
                                    finishReason: 'STOP',
                                },
                            ],
                        },
                    ]),
                },
                {
                    pathPrefix: '/v1beta/models/',
                    body: sse([
                        {
                            candidates: [
                                {
                                    content: { role: 'model', parts: [{ text: '约 720 元人民币' }] },
                                    finishReason: 'STOP',
                                },
                            ],
                        },
                    ]),
                }
            );

            const { hook, state } = makeOneShotInterjectionHook();
            const checkpoints: unknown[] = [];
            const stream = await gemini.sendMessage(INITIAL_MESSAGES, {
                model: 'gemini-3-flash-preview',
                systemPrompt: 'static-system-prompt',
                tools: makeLookupTool(),
                maxRetries: 1,
                interjection: hook,
                checkpointSink: (cp) => checkpoints.push(cp),
            });
            const answer = await collectText(stream);
            expect(answer.includes('720'), `expected answer with 720, got ${answer}`);
            expect(state.drained === 1 && state.injected === 1 && state.closed === 1, 'hook lifecycle complete');
            expect(recorded.length === 2, `expected 2 Gemini rounds, got ${recorded.length}`);

            const r1Contents = recorded[0]?.body.contents;
            const r2Contents = recorded[1]?.body.contents;
            expect(Array.isArray(r1Contents) && Array.isArray(r2Contents), 'contents arrays present');
            if (Array.isArray(r1Contents) && Array.isArray(r2Contents)) {
                // Prefix byte-identical for implicit cache
                expect(
                    JSON.stringify(r2Contents[0]) === JSON.stringify(r1Contents[0]),
                    'round 1 prefix stayed byte-identical for prompt cache'
                );
                // Strictly 3 turns: [user(initial), model(fnCall), user(fnResp + sibling text)]
                expect(r2Contents.length === 3, `expected 3 contents (no adjacent user turns), got ${r2Contents.length}`);
                const toolUserTurn = r2Contents[2];
                const parts =
                    typeof toolUserTurn === 'object' && toolUserTurn !== null && 'parts' in toolUserTurn
                        ? toolUserTurn.parts
                        : null;
                expect(Array.isArray(parts) && parts.length === 2, 'same user turn has functionResponse + sibling text');
                const serializedParts = JSON.stringify(parts);
                expect(serializedParts.includes('顺便换算成人民币'), 'sibling part carries interjection text');
                // Never put text inside functionResponse.parts
                const fnPart = Array.isArray(parts) ? parts[0] : null;
                expect(
                    typeof fnPart === 'object' &&
                        fnPart !== null &&
                        'functionResponse' in fnPart &&
                        !JSON.stringify(fnPart).includes('顺便换算成人民币'),
                    'functionResponse.parts untouched in sibling mode'
                );
            }

            // Verify Gemini checkpoint schema accepts rounds WITH interjectionParts AND legacy rounds WITHOUT it
            const cpWithInterjection = toGeminiCheckpoint({
                loop: {
                    roundNumber: 2,
                    request: { contents: [], tools: [], final: false },
                    baseRequest: { contents: [], tools: [], final: false },
                    toolRounds: [
                        {
                            modelParts: [{ functionCall: { name: 'lookup_price', args: { item: 'ramen' } } }],
                            responseParts: [{ functionResponse: { name: 'lookup_price', response: { output: 'ok' } } }],
                            interjectionParts: [{ text: '顺便换算成人民币' }],
                            interjectionFallbackText: '顺便换算成人民币',
                        },
                        {
                            modelParts: [{ text: 'legacy' }],
                            responseParts: [{ functionResponse: { name: 'lookup_price', response: { output: 'ok2' } } }],
                        },
                    ],
                    groundings: [],
                    executedCallCount: 1,
                    toolTimeMs: 10,
                    freeMode: false,
                    freeRounds: 0,
                    handoffRound: false,
                    mayAskAgain: true,
                },
                elapsedMs: 50,
                toolUsage: [],
                toolCalls: [],
                journal: [],
                separator: { textShown: false, separatorPending: false },
                thoughtSummary: { mode: 'passthrough', emitted: false },
            });
            const restored = geminiSnapshotOf(cpWithInterjection);
            expect(
                restored.loop.toolRounds[0]?.interjectionParts?.length === 1,
                'checkpoint preserves interjectionParts'
            );

            // 400 fallback path: gateway rejects sibling part with 400 -> auto-downgrades to functionResponse.response.interjection
            resetStub();
            scripted.push(
                {
                    pathPrefix: '/v1beta/models/',
                    body: sse([
                        {
                            candidates: [
                                {
                                    content: {
                                        role: 'model',
                                        parts: [{ functionCall: { name: 'lookup_price', args: { item: 'tea' } } }],
                                    },
                                    finishReason: 'STOP',
                                },
                            ],
                        },
                    ]),
                },
                {
                    pathPrefix: '/v1beta/models/',
                    status: 400,
                    contentType: 'application/json',
                    body: JSON.stringify({ error: { code: 400, message: 'mixed parts rejected' } }),
                },
                {
                    pathPrefix: '/v1beta/models/',
                    body: sse([
                        {
                            candidates: [
                                {
                                    content: { role: 'model', parts: [{ text: '降级成功：约 720 元' }] },
                                    finishReason: 'STOP',
                                },
                            ],
                        },
                    ]),
                }
            );
            const fallbackHook = makeOneShotInterjectionHook();
            const fallbackStream = await gemini.sendMessage(INITIAL_MESSAGES, {
                model: 'gemini-3-flash-preview',
                systemPrompt: 'static-system-prompt',
                tools: makeLookupTool(),
                maxRetries: 1,
                interjection: fallbackHook.hook,
            });
            const fallbackAnswer = await collectText(fallbackStream);
            expect(fallbackAnswer.includes('降级成功'), `expected 400 fallback answer, got ${fallbackAnswer}`);
            expect(recorded.length === 3, `expected 3 requests (r1, r2-400, r2-fallback), got ${recorded.length}`);
            const r3Contents = recorded[2]?.body.contents;
            expect(Array.isArray(r3Contents) && r3Contents.length === 3, 'downgraded round keeps 3 turns');
            const r3UserParts =
                Array.isArray(r3Contents) &&
                typeof r3Contents[2] === 'object' &&
                r3Contents[2] !== null &&
                'parts' in r3Contents[2]
                    ? r3Contents[2].parts
                    : null;
            expect(Array.isArray(r3UserParts) && r3UserParts.length === 1, 'sibling parts dropped on 400 downgrade');
            expect(
                JSON.stringify(r3UserParts).includes('"interjection":"[system] 新增插话：\\n#2 Alice: 顺便换算成人民币\\n<<EOF"'),
                'plain text carried inside functionResponse.response.interjection'
            );

            // 400 fallback with sticker/image media: media rides in functionResponse.parts alongside existing tool modelImages
            resetStub();
            scripted.push(
                {
                    pathPrefix: '/v1beta/models/',
                    body: sse([
                        {
                            candidates: [
                                {
                                    content: {
                                        role: 'model',
                                        parts: [{ functionCall: { name: 'lookup_price', args: { item: 'cake' } } }],
                                    },
                                    finishReason: 'STOP',
                                },
                            ],
                        },
                    ]),
                },
                {
                    pathPrefix: '/v1beta/models/',
                    status: 400,
                    contentType: 'application/json',
                    body: JSON.stringify({ error: { code: 400, message: 'Requests ending with a model turn are not supported.' } }),
                },
                {
                    pathPrefix: '/v1beta/models/',
                    body: sse([
                        {
                            candidates: [
                                {
                                    content: { role: 'model', parts: [{ text: '看到了贴纸' }] },
                                    finishReason: 'STOP',
                                },
                            ],
                        },
                    ]),
                }
            );
            const stickerBase64 = Buffer.from('fake-webp-sticker').toString('base64');
            let mediaDrained = 0;
            const mediaFallbackHook: InterjectionHook = {
                drainForNextRound: async () => {
                    mediaDrained += 1;
                    return mediaDrained === 1
                        ? [
                              {
                                  role: 'user',
                                  content: [
                                      { type: 'text', text: '[system] 新增插话：\n#2 Bob: (a sticker image)\n<<EOF\n' },
                                      { type: 'image', imageData: stickerBase64, mimeType: 'image/webp' },
                                  ],
                              },
                          ]
                        : [];
                },
            };
            const mediaFallbackStream = await gemini.sendMessage(INITIAL_MESSAGES, {
                model: 'gemini-3-flash-preview',
                systemPrompt: 'static-system-prompt',
                tools: makeLookupTool(true),
                maxRetries: 1,
                interjection: mediaFallbackHook,
            });
            const mediaFallbackAnswer = await collectText(mediaFallbackStream);
            expect(mediaFallbackAnswer.includes('看到了贴纸'), 'media fallback answer received');
            const m3Contents = recorded[2]?.body.contents;
            const m3UserParts =
                Array.isArray(m3Contents) &&
                typeof m3Contents[2] === 'object' &&
                m3Contents[2] !== null &&
                'parts' in m3Contents[2]
                    ? m3Contents[2].parts
                    : null;
            expect(Array.isArray(m3UserParts) && m3UserParts.length === 1, 'media 400 downgrade drops sibling parts');
            const m3FnPart = Array.isArray(m3UserParts) ? m3UserParts[0] : null;
            const m3FnResp =
                typeof m3FnPart === 'object' && m3FnPart !== null && 'functionResponse' in m3FnPart
                    ? m3FnPart.functionResponse
                    : null;
            const m3FnParts =
                typeof m3FnResp === 'object' && m3FnResp !== null && 'parts' in m3FnResp
                    ? m3FnResp.parts
                    : null;
            expect(
                Array.isArray(m3FnParts) && m3FnParts.length === 2,
                `expected 2 inline media parts (tool image + interjected sticker), got ${JSON.stringify(m3FnParts)}`
            );
            const m3Serialized = JSON.stringify(m3FnResp);
            expect(
                m3Serialized.includes('image/png') && m3Serialized.includes('image/webp') && m3Serialized.includes(stickerBase64),
                'both tool image and interjected sticker preserved in functionResponse.parts'
            );
            expect(
                m3Serialized.includes('"interjection":"[system] 新增插话：\\n#2 Bob: (a sticker image)\\n<<EOF"'),
                'interjection text preserved in functionResponse.response.interjection'
            );
        },
    },
    {
        name: 'Anthropic keeps tool_result before interjected user text and preserves prefix cache',
        body: async () => {
            resetStub();
            const anthropic = new AnthropicPlatform();
            scripted.push(
                {
                    pathPrefix: '/v1/messages',
                    body: namedSse([
                        {
                            event: 'message_start',
                            data: {
                                type: 'message_start',
                                message: {
                                    id: 'msg_1',
                                    type: 'message',
                                    role: 'assistant',
                                    content: [],
                                    model: 'claude-sonnet-4-5',
                                    stop_reason: null,
                                    usage: { input_tokens: 10, output_tokens: 1 },
                                },
                            },
                        },
                        {
                            event: 'content_block_start',
                            data: {
                                type: 'content_block_start',
                                index: 0,
                                content_block: {
                                    type: 'tool_use',
                                    id: 'toolu_1',
                                    name: 'lookup_price',
                                    input: {},
                                },
                            },
                        },
                        {
                            event: 'content_block_delta',
                            data: {
                                type: 'content_block_delta',
                                index: 0,
                                delta: { type: 'input_json_delta', partial_json: '{"item":"ramen"}' },
                            },
                        },
                        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                        {
                            event: 'message_delta',
                            data: {
                                type: 'message_delta',
                                delta: { stop_reason: 'tool_use' },
                                usage: { output_tokens: 12 },
                            },
                        },
                        { event: 'message_stop', data: { type: 'message_stop' } },
                    ]),
                },
                {
                    pathPrefix: '/v1/messages',
                    body: namedSse([
                        {
                            event: 'message_start',
                            data: {
                                type: 'message_start',
                                message: {
                                    id: 'msg_2',
                                    type: 'message',
                                    role: 'assistant',
                                    content: [],
                                    model: 'claude-sonnet-4-5',
                                    stop_reason: null,
                                    usage: { input_tokens: 20, output_tokens: 1 },
                                },
                            },
                        },
                        {
                            event: 'content_block_start',
                            data: {
                                type: 'content_block_start',
                                index: 0,
                                content_block: { type: 'text', text: '' },
                            },
                        },
                        {
                            event: 'content_block_delta',
                            data: {
                                type: 'content_block_delta',
                                index: 0,
                                delta: { type: 'text_delta', text: '人民币约 720 元' },
                            },
                        },
                        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                        {
                            event: 'message_delta',
                            data: {
                                type: 'message_delta',
                                delta: { stop_reason: 'end_turn' },
                                usage: { output_tokens: 10 },
                            },
                        },
                        { event: 'message_stop', data: { type: 'message_stop' } },
                    ]),
                }
            );

            const { hook, state } = makeOneShotInterjectionHook();
            const stream = await anthropic.sendMessage(INITIAL_MESSAGES, {
                model: 'claude-sonnet-4-5',
                systemPrompt: 'static-claude-prompt',
                tools: makeLookupTool(),
                maxRetries: 1,
                interjection: hook,
            });
            const answer = await collectText(stream);
            expect(answer.includes('720'), `expected Anthropic answer, got ${answer}`);
            expect(state.injected === 1 && state.closed === 1, 'Anthropic hook injected and closed');

            const r1Msgs = recorded[0]?.body.messages;
            const r2Msgs = recorded[1]?.body.messages;
            expect(Array.isArray(r1Msgs) && Array.isArray(r2Msgs), 'Anthropic messages recorded');
            if (Array.isArray(r1Msgs) && Array.isArray(r2Msgs)) {
                expect(
                    JSON.stringify(r2Msgs[0]) === JSON.stringify(r1Msgs[0]),
                    'Anthropic round 1 message prefix stayed byte-identical'
                );
                const lastUser = r2Msgs.at(-1);
                const content =
                    typeof lastUser === 'object' && lastUser !== null && 'content' in lastUser
                        ? lastUser.content
                        : null;
                expect(Array.isArray(content) && content.length >= 2, 'merged tool_result + interjection blocks');
                if (Array.isArray(content)) {
                    const firstBlock = content[0];
                    const firstType =
                        typeof firstBlock === 'object' && firstBlock !== null && 'type' in firstBlock
                            ? firstBlock.type
                            : '';
                    expect(firstType === 'tool_result', `tool_result must lead, got ${String(firstType)}`);
                    expect(
                        JSON.stringify(content.slice(1)).includes('顺便换算成人民币'),
                        'interjection text follows tool_result'
                    );
                }
            }
        },
    },
    {
        name: 'OpenAI Responses appends interjected user turn after ephone developer tool result',
        body: async () => {
            resetStub();
            const openai = new OpenAIPlatform();
            scripted.push(
                {
                    pathPrefix: '/v1/responses',
                    body: sse([
                        {
                            type: 'response.output_item.done',
                            output_index: 0,
                            item: {
                                id: 'fc_1',
                                type: 'function_call',
                                call_id: 'call_1',
                                name: 'lookup_price',
                                arguments: '{"item":"ramen"}',
                                status: 'completed',
                            },
                        },
                        {
                            type: 'response.completed',
                            response: {
                                id: 'resp_1',
                                status: 'completed',
                                output: [
                                    {
                                        id: 'fc_1',
                                        type: 'function_call',
                                        call_id: 'call_1',
                                        name: 'lookup_price',
                                        arguments: '{"item":"ramen"}',
                                    },
                                ],
                                usage: { input_tokens: 10, output_tokens: 5 },
                            },
                        },
                    ]),
                },
                {
                    pathPrefix: '/v1/responses',
                    body: sse([
                        {
                            type: 'response.output_text.delta',
                            item_id: 'msg_2',
                            output_index: 0,
                            content_index: 0,
                            delta: 'OpenAI 约 720 元',
                        },
                        {
                            type: 'response.completed',
                            response: {
                                id: 'resp_2',
                                status: 'completed',
                                output: [],
                                usage: { input_tokens: 25, output_tokens: 8 },
                            },
                        },
                    ]),
                }
            );

            const { hook, state } = makeOneShotInterjectionHook();
            const stream = await openai.sendMessage(INITIAL_MESSAGES, {
                model: 'gpt-5',
                systemPrompt: 'static-openai-prompt',
                tools: makeLookupTool(),
                maxRetries: 1,
                interjection: hook,
            });
            const answer = await collectText(stream);
            expect(answer.includes('720'), `expected OpenAI answer, got ${answer}`);
            expect(state.injected === 1 && state.closed === 1, 'OpenAI hook injected and closed');

            const r2Input = recorded[1]?.body.input;
            expect(Array.isArray(r2Input), 'OpenAI input array recorded');
            if (Array.isArray(r2Input)) {
                const lastItem = r2Input.at(-1);
                const role =
                    typeof lastItem === 'object' && lastItem !== null && 'role' in lastItem
                        ? lastItem.role
                        : '';
                expect(role === 'user', `expected trailing user item, got ${String(role)}`);
                expect(JSON.stringify(lastItem).includes('顺便换算成人民币'), 'OpenAI trailing user carries interjection');
            }
        },
    },
    {
        name: 'DeepSeek merges tool-result image and interjection into a single user message (no adjacent user turns)',
        body: async () => {
            resetStub();
            const deepseek = new DeepSeekPlatform();
            scripted.push(
                {
                    pathPrefix: '/v1/chat/completions',
                    body: sse([
                        {
                            id: 'chatcmpl-1',
                            object: 'chat.completion.chunk',
                            created: 0,
                            model: 'deepseek-chat',
                            choices: [
                                {
                                    index: 0,
                                    delta: {
                                        role: 'assistant',
                                        tool_calls: [
                                            {
                                                index: 0,
                                                id: 'call_ds_1',
                                                type: 'function',
                                                function: { name: 'lookup_price', arguments: '{"item":"ramen"}' },
                                            },
                                        ],
                                    },
                                    finish_reason: null,
                                },
                            ],
                        },
                        {
                            id: 'chatcmpl-1',
                            object: 'chat.completion.chunk',
                            created: 0,
                            model: 'deepseek-chat',
                            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                        },
                    ]) + 'data: [DONE]\n\n',
                },
                {
                    pathPrefix: '/v1/chat/completions',
                    body: sse([
                        {
                            id: 'chatcmpl-2',
                            object: 'chat.completion.chunk',
                            created: 0,
                            model: 'deepseek-chat',
                            choices: [
                                {
                                    index: 0,
                                    delta: { role: 'assistant', content: 'DeepSeek 约 720 元' },
                                    finish_reason: null,
                                },
                            ],
                        },
                        {
                            id: 'chatcmpl-2',
                            object: 'chat.completion.chunk',
                            created: 0,
                            model: 'deepseek-chat',
                            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                        },
                    ]) + 'data: [DONE]\n\n',
                }
            );

            const { hook, state } = makeOneShotInterjectionHook();
            const stream = await deepseek.sendMessage(INITIAL_MESSAGES, {
                model: 'deepseek-chat',
                systemPrompt: 'static-ds-prompt',
                tools: makeLookupTool(true),
                maxRetries: 1,
                interjection: hook,
            });
            const answer = await collectText(stream);
            expect(answer.includes('720'), `expected DeepSeek answer, got ${answer}`);
            expect(state.injected === 1 && state.closed === 1, 'DeepSeek hook injected and closed');

            const r2Messages = recorded[1]?.body.messages;
            expect(Array.isArray(r2Messages), 'DeepSeek messages recorded');
            if (Array.isArray(r2Messages)) {
                const roles = r2Messages.map((msg) =>
                    typeof msg === 'object' && msg !== null && 'role' in msg ? String(msg.role) : ''
                );
                // Ensure NO two adjacent messages share role === 'user'
                for (let index = 1; index < roles.length; index += 1) {
                    expect(
                        !(roles[index] === 'user' && roles[index - 1] === 'user'),
                        `adjacent user messages forbidden in DeepSeek: ${roles.join(' -> ')}`
                    );
                }
                const lastMsg = r2Messages.at(-1);
                expect(roles.at(-1) === 'user', 'DeepSeek ends with single merged user message');
                expect(JSON.stringify(lastMsg).includes('顺便换算成人民币'), 'merged user message contains interjection');
            }
        },
    },
    {
        name: 'Grok buildGrokContinuationMessages merges tool image and interjection into one trailing user message',
        body: async () => {
            const call = { id: 'call_grok_1', name: 'lookup_price', argumentsJson: '{"item":"ramen"}' };
            const messages = buildGrokContinuationMessages(
                [call],
                [
                    {
                        call,
                        durationMs: 12,
                        result: {
                            content: '100 USD',
                            isError: false,
                            images: [],
                            modelImages: [
                                {
                                    data: Buffer.from('grok-img'),
                                    mimeType: 'image/png',
                                    caption: 'chart.png',
                                },
                            ],
                            record: null,
                        },
                    },
                ],
                true,
                INTERJECTION_MESSAGES
            );

            expect(messages.length === 2, `expected [tool, user], got ${messages.length}`);
            expect(messages[0]?.role === 'tool', 'first message is tool result');
            expect(messages[1]?.role === 'user', 'second message is single merged user message');
            const serialized = JSON.stringify(messages[1]);
            expect(serialized.includes('image/png') && serialized.includes('顺便换算成人民币'), 'contains both tool image and interjection');
        },
    },
];

const results: CaseResult[] = [];
try {
    for (const testCase of cases) {
        results.push(await runCase(testCase.name, testCase.body));
    }
} finally {
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
}

reportResults(results);
