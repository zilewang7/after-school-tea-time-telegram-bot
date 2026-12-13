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
import type { ToolLoopCheckpoint } from '../../src/ai/tools/tool-loop-checkpoint.js';
import type { GeminiLoopState } from '../../src/ai/platforms/gemini/gemini-loop-state.js';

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
const { splitInterjectionMediaParts, withoutInterjectionMediaInResponse } = await import(
    '../../src/ai/platforms/gemini/gemini-round-contents.js'
);
const { afterInterjectionMediaRejected, afterInterjectionPartsRejected, hasInterjectionMediaInResponses } =
    await import('../../src/ai/platforms/gemini/gemini-loop-state.js');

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

// --- P2-28 helpers: the user turn after a tool round, as the stub received it ---

const asRecordOf = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const asArrayOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The parts of contents[index] of a recorded request */
const turnPartsOf = (requestIndex: number, contentIndex: number): Record<string, unknown>[] =>
    asArrayOf(asRecordOf(asArrayOf(recorded[requestIndex]?.body.contents)[contentIndex]).parts).map(asRecordOf);

/** The functionResponse of the first part of contents[index] */
const functionResponseOf = (requestIndex: number, contentIndex: number): Record<string, unknown> =>
    asRecordOf(turnPartsOf(requestIndex, contentIndex)[0]?.functionResponse);

const interjectionTextOf = (functionResponse: Record<string, unknown>): string => {
    const text = asRecordOf(functionResponse.response).interjection;
    return typeof text === 'string' ? text : '';
};

const mimeTypesOf = (functionResponse: Record<string, unknown>): string[] =>
    asArrayOf(functionResponse.parts).map((part) => {
        const mime = asRecordOf(asRecordOf(part).inlineData).mimeType ?? asRecordOf(asRecordOf(part).fileData).mimeType;
        return typeof mime === 'string' ? mime : '?';
    });

const callRoundSse = (item: string): string =>
    sse([
        {
            candidates: [
                {
                    content: { role: 'model', parts: [{ functionCall: { name: 'lookup_price', args: { item } } }] },
                    finishReason: 'STOP',
                },
            ],
        },
    ]);

const answerSse = (text: string): string =>
    sse([{ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] }]);

const rejection = (message: string): ScriptedResponse => ({
    pathPrefix: '/v1beta/models/',
    status: 400,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 400, message } }),
});

const TOOL_PNG_BASE64 = Buffer.from('fake-png-bytes').toString('base64');
const INTERJECTED_PNG_BASE64 = Buffer.from('interjected-png').toString('base64');
const VOICE_BASE64 = Buffer.from('fake-ogg-voice').toString('base64');

/** A voice note, a picture and a gs:// video, interjected after round 1 */
const MIXED_MEDIA_INTERJECTION: UnifiedMessage[] = [
    {
        role: 'user',
        content: [
            { type: 'text', text: '[system] 新增插话：\n#2 Carol: (voice, picture, long video)\n<<EOF\n' },
            { type: 'image', imageData: INTERJECTED_PNG_BASE64, mimeType: 'image/png' },
            { type: 'media', mediaData: VOICE_BASE64, mimeType: 'audio/ogg' },
            { type: 'media', fileUri: 'gs://offline-bucket/long.mp4', mimeType: 'video/mp4' },
        ],
    },
];

const SECOND_PICTURE_INTERJECTION: UnifiedMessage[] = [
    {
        role: 'user',
        content: [
            { type: 'text', text: '[system] 新增插话：\n#3 Carol: (another picture)\n<<EOF\n' },
            { type: 'image', imageData: INTERJECTED_PNG_BASE64, mimeType: 'image/png' },
        ],
    },
];

const scriptedInterjections = (
    batches: readonly (readonly UnifiedMessage[])[]
): { readonly hook: InterjectionHook; readonly state: { drained: number; injected: number } } => {
    const state = { drained: 0, injected: 0 };
    const hook: InterjectionHook = {
        drainForNextRound: async () => {
            const batch = batches[state.drained] ?? [];
            state.drained += 1;
            return [...batch];
        },
        markInjected: () => {
            state.injected += 1;
        },
    };
    return { hook, state };
};

const loopOf = (checkpoint: unknown): GeminiLoopState | null => {
    if (typeof checkpoint !== 'object' || checkpoint === null) return null;
    const candidate: Partial<ToolLoopCheckpoint> = checkpoint;
    if (candidate.platform !== 'gemini' || candidate.state === undefined) return null;
    return geminiSnapshotOf({
        platform: candidate.platform,
        completedRounds: candidate.completedRounds ?? 0,
        toolUsage: candidate.toolUsage ?? [],
        journal: candidate.journal ?? [],
        state: candidate.state,
    }).loop;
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
        name: 'P2-28: the 400 downgrade keeps png/jpeg/webp/pdf/text media and turns the rest into placeholders',
        body: async () => {
            const { media, omittedNote } = splitInterjectionMediaParts([
                { text: 'header text is not media' },
                { inlineData: { mimeType: 'image/png', data: 'cG5n' } },
                { inlineData: { mimeType: 'IMAGE/JPEG; quality=90', data: 'anBn' } },
                { inlineData: { mimeType: 'image/webp', data: 'd2VicA==' } },
                { inlineData: { mimeType: 'application/pdf', data: 'cGRm' } },
                { inlineData: { mimeType: 'text/plain', data: 'dHh0' } },
                { inlineData: { mimeType: 'audio/ogg', data: 'b2dn' } },
                { inlineData: { mimeType: 'video/mp4', data: 'bXA0' }, videoMetadata: { fps: 5 } },
                { inlineData: { mimeType: 'image/gif', data: 'Z2lm' } },
                { inlineData: { data: 'bm9uZQ==' } },
                { fileData: { mimeType: 'video/mp4', fileUri: 'gs://offline-bucket/long.mp4' } },
                { fileData: { mimeType: 'image/png', fileUri: 'gs://offline-bucket/big.png' } },
            ]);
            expect(
                JSON.stringify(media.map((part) => part.inlineData?.mimeType)) ===
                    JSON.stringify(['image/png', 'IMAGE/JPEG; quality=90', 'image/webp', 'application/pdf', 'text/plain']),
                `the documented MIME types ride along, in order (got ${JSON.stringify(media)})`
            );
            expect(media.every((part) => part.fileData === undefined), 'no gs:// reference ever rides in functionResponse.parts');
            const lines = omittedNote.split('\n');
            expect(lines.length === 6, `one placeholder per media part left out (got ${JSON.stringify(lines)})`);
            expect(
                lines[0]?.includes('(audio/ogg)') === true &&
                    lines[1]?.includes('(video/mp4)') === true &&
                    lines[2]?.includes('(image/gif)') === true &&
                    lines[3]?.includes('(unknown type)') === true &&
                    lines[4]?.includes('(video/mp4, file reference)') === true &&
                    lines[5]?.includes('(image/png, file reference)') === true,
                `each placeholder names the media (got ${omittedNote})`
            );
            expect(!omittedNote.includes('header text'), 'text parts are not media');
            const none = splitInterjectionMediaParts(undefined);
            expect(none.media.length === 0 && none.omittedNote === '', 'no parts, nothing to split');
        },
    },
    {
        name: 'P2-28: stripping keeps the tool results\' own media and every round\'s request facts',
        body: async () => {
            const toolPng = { inlineData: { mimeType: 'image/png', data: TOOL_PNG_BASE64 } };
            const interjectedPng = { inlineData: { mimeType: 'image/png', data: INTERJECTED_PNG_BASE64 } };
            const roundWith = (label: string, siblings: boolean) => ({
                modelParts: [{ functionCall: { name: 'lookup_price', args: { item: label } } }],
                responseParts: [
                    { functionResponse: { name: 'lookup_price', response: { output: `ok ${label}` }, parts: [toolPng] } },
                ],
                ...(siblings
                    ? {
                          interjectionParts: [
                              { text: `[system] 新增插话 ${label}` },
                              interjectedPng,
                              { inlineData: { mimeType: 'audio/ogg', data: VOICE_BASE64 } },
                          ],
                          interjectionFallbackText: `[system] 新增插话 ${label}`,
                      }
                    : {}),
            });
            const handoffTools = [{ functionDeclarations: [{ name: 'leave_handoff' }] }];
            const base: GeminiLoopState = {
                roundNumber: 3,
                request: { contents: [], tools: handoffTools, final: false },
                baseRequest: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [], final: false },
                toolRounds: [roundWith('a', true)],
                groundings: [],
                executedCallCount: 1,
                toolTimeMs: 0,
                freeMode: false,
                freeRounds: 0,
                handoffRound: true,
                mayAskAgain: true,
            };
            const downgraded = afterInterjectionPartsRejected(base);
            const downgradedRound = downgraded.toolRounds[0];
            expect(
                downgradedRound?.interjectionParts === undefined && downgradedRound?.interjectionMediaInResponse === 1,
                `the downgrade drops the siblings and counts the attached picture (got ${JSON.stringify(downgradedRound)})`
            );
            const downgradedResponse = downgradedRound?.responseParts[0]?.functionResponse;
            expect(
                downgradedResponse?.parts?.length === 2 &&
                    String(downgradedResponse.response?.interjection).includes('(audio/ogg)'),
                'tool picture + interjected picture ride along, the voice note is a placeholder'
            );

            // A second round downgraded inline too, then the strip
            const secondDowngraded = afterInterjectionPartsRejected({ ...base, toolRounds: [roundWith('b', true)] });
            const twoRounds: GeminiLoopState = {
                ...downgraded,
                toolRounds: [...downgraded.toolRounds, ...secondDowngraded.toolRounds],
            };
            expect(hasInterjectionMediaInResponses(twoRounds), 'both rounds carry interjected media');
            const stripped = afterInterjectionMediaRejected(twoRounds);
            expect(!hasInterjectionMediaInResponses(stripped), 'no round carries interjected media afterwards');
            for (const [index, round] of stripped.toolRounds.entries()) {
                const response = round.responseParts[0]?.functionResponse;
                expect(
                    response?.parts?.length === 1 && response.parts[0]?.inlineData?.data === TOOL_PNG_BASE64,
                    `round ${index + 1} keeps only the tool's own picture (got ${JSON.stringify(response?.parts)})`
                );
                const text = String(response?.response?.interjection);
                expect(
                    text.includes('新增插话') && text.includes('(audio/ogg)') && text.includes('interjected media removed (image/png)'),
                    `round ${index + 1} names what was removed (got ${text})`
                );
            }
            expect(
                stripped.request.final === false &&
                    JSON.stringify(stripped.request.tools) === JSON.stringify(handoffTools) &&
                    stripped.roundNumber === 3 &&
                    stripped.handoffRound,
                'the request keeps its final flag and its (hand-off) tools'
            );
            expect(
                !JSON.stringify(stripped.request.contents).includes(INTERJECTED_PNG_BASE64),
                'the rebuilt request no longer carries the interjected picture'
            );
            expect(afterInterjectionMediaRejected(base) === base, 'a state without such media is returned as it is');
            const plainRound = roundWith('c', false);
            expect(withoutInterjectionMediaInResponse(plainRound) === plainRound, 'a round without such media is returned as it is');
        },
    },
    {
        name: 'P2-28: 400 on siblings, 400 on the downgrade, then the media is stripped once and the reply goes on',
        body: async () => {
            resetStub();
            const gemini = new GeminiPlatform({
                client: new GoogleGenAI({ apiKey: 'offline-stub', vertexai: false, apiVersion: 'v1beta', httpOptions: { baseUrl } }),
                random: () => 0.5,
            });
            scripted.push(
                { pathPrefix: '/v1beta/models/', body: callRoundSse('cake') },
                rejection('sibling parts rejected'),
                rejection('function response parts rejected'),
                // The stripped round calls again; a second picture is interjected after it
                { pathPrefix: '/v1beta/models/', body: callRoundSse('tea') },
                { pathPrefix: '/v1beta/models/', body: answerSse('都看到了') }
            );
            const { hook, state } = scriptedInterjections([MIXED_MEDIA_INTERJECTION, SECOND_PICTURE_INTERJECTION]);
            const checkpoints: unknown[] = [];
            const originalWarn = console.warn;
            const warnings: string[] = [];
            console.warn = (...args: unknown[]) => {
                warnings.push(args.map(String).join(' '));
            };
            let answer = '';
            try {
                const stream = await gemini.sendMessage(INITIAL_MESSAGES, {
                    model: 'gemini-3-flash-preview',
                    systemPrompt: 'static-system-prompt',
                    tools: makeLookupTool(true),
                    maxRetries: 1,
                    interjection: hook,
                    checkpointSink: (checkpoint) => checkpoints.push(checkpoint),
                });
                answer = await collectText(stream);
            } finally {
                console.warn = originalWarn;
            }
            expect(answer.includes('都看到了'), `the reply answers (got ${answer})`);
            expect(recorded.length === 5, `r1, r2 siblings, r2 downgraded, r2 stripped, r3 (got ${recorded.length})`);
            expect(state.injected === 2, `both interjections were injected (got ${state.injected})`);
            expect(
                warnings.some((line) => line.includes('sibling interjection parts rejected')) &&
                    warnings.some((line) => line.includes('interjected media inside functionResponse rejected')),
                `both downgrades are logged (got ${JSON.stringify(warnings)})`
            );

            // Request 3 (index 2): the first downgrade
            const downgraded = functionResponseOf(2, 2);
            expect(turnPartsOf(2, 2).length === 1, 'the downgrade drops the sibling parts');
            expect(
                JSON.stringify(mimeTypesOf(downgraded)) === JSON.stringify(['image/png', 'image/png']),
                `the tool picture and the interjected picture ride along, no voice, no gs:// (got ${JSON.stringify(mimeTypesOf(downgraded))})`
            );
            const downgradedText = interjectionTextOf(downgraded);
            expect(
                downgradedText.includes('#2 Carol') &&
                    downgradedText.includes('interjected media not attached (audio/ogg)') &&
                    downgradedText.includes('(video/mp4, file reference)'),
                `the text names the media left out (got ${downgradedText})`
            );

            // Request 4 (index 3): the strip keeps only the tool's own picture
            const stripped = functionResponseOf(3, 2);
            expect(
                JSON.stringify(mimeTypesOf(stripped)) === JSON.stringify(['image/png']) &&
                    JSON.stringify(stripped).includes(TOOL_PNG_BASE64) &&
                    !JSON.stringify(stripped).includes(INTERJECTED_PNG_BASE64),
                `only the tool picture is left (got ${JSON.stringify(stripped)})`
            );
            expect(
                interjectionTextOf(stripped).includes('interjected media removed (image/png)') &&
                    interjectionTextOf(stripped).includes('#2 Carol'),
                `the strip is named in the text (got ${interjectionTextOf(stripped)})`
            );

            // Request 5 (index 4): the later round's interjected picture rides as text only
            const laterRound = functionResponseOf(4, 4);
            expect(
                JSON.stringify(mimeTypesOf(laterRound)) === JSON.stringify(['image/png']) &&
                    !JSON.stringify(recorded[4]?.body.contents).includes(INTERJECTED_PNG_BASE64),
                `after the strip no interjected media is sent again (got ${JSON.stringify(laterRound)})`
            );
            expect(
                interjectionTextOf(laterRound).includes('#3 Carol') &&
                    interjectionTextOf(laterRound).includes('interjected media removed (image/png)'),
                `the later round names its removed picture (got ${interjectionTextOf(laterRound)})`
            );

            // Checkpoints: one per downgrade, and the last one holds nothing that was rejected
            const loops = checkpoints.map(loopOf);
            const afterDowngrade = loops.find(
                (loop) => loop !== null && loop.roundNumber === 2 && loop.toolRounds[0]?.interjectionMediaInResponse === 1
            );
            expect(afterDowngrade !== undefined, 'the downgraded state was handed over as a checkpoint');
            const afterStrip = loops.find(
                (loop) =>
                    loop !== null &&
                    loop.roundNumber === 2 &&
                    loop.toolRounds[0]?.interjectionParts === undefined &&
                    loop.toolRounds[0]?.interjectionMediaInResponse === undefined &&
                    String(loop.toolRounds[0]?.responseParts[0]?.functionResponse?.response?.interjection).includes('removed')
            );
            expect(afterStrip !== undefined, 'the stripped state was handed over as a checkpoint');
            const last = loops.at(-1);
            const lastJson = JSON.stringify(last);
            expect(
                last !== null &&
                    last !== undefined &&
                    last.toolRounds.every((round) => round.interjectionParts === undefined && round.interjectionMediaInResponse === undefined) &&
                    !lastJson.includes('audio/ogg"') &&
                    !lastJson.includes(VOICE_BASE64) &&
                    !lastJson.includes(INTERJECTED_PNG_BASE64),
                `the last checkpoint carries no sibling parts, no voice and no interjected picture (got ${lastJson.slice(0, 400)})`
            );
        },
    },
    {
        name: 'P2-28: a third 400 after the strip fails the reply instead of looping',
        body: async () => {
            resetStub();
            const gemini = new GeminiPlatform({
                client: new GoogleGenAI({ apiKey: 'offline-stub', vertexai: false, apiVersion: 'v1beta', httpOptions: { baseUrl } }),
                random: () => 0.5,
            });
            scripted.push(
                { pathPrefix: '/v1beta/models/', body: callRoundSse('cake') },
                rejection('sibling parts rejected'),
                rejection('function response parts rejected'),
                rejection('still rejected')
            );
            const { hook } = scriptedInterjections([MIXED_MEDIA_INTERJECTION]);
            const originalWarn = console.warn;
            console.warn = () => undefined;
            let failure: unknown = null;
            try {
                const stream = await gemini.sendMessage(INITIAL_MESSAGES, {
                    model: 'gemini-3-flash-preview',
                    systemPrompt: 'static-system-prompt',
                    tools: makeLookupTool(true),
                    maxRetries: 1,
                    interjection: hook,
                });
                await collectText(stream);
            } catch (error) {
                failure = error;
            } finally {
                console.warn = originalWarn;
            }
            expect(failure !== null, 'the reply fails');
            expect(recorded.length === 4, `r1 and three attempts of r2, no fourth (got ${recorded.length})`);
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
