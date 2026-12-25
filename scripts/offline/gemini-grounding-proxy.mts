/**
 * Offline tests for hub-secondary grounding proxy tools (`google_search`, `url_context`).
 *
 * Run: `pnpm test:offline gemini-grounding-proxy`
 */
import type { GenerateContentConfig, GenerateContentResponse } from '@google/genai';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    createGroundingProxyHandlers,
    GOOGLE_SEARCH_PROXY_TOOL_NAME,
    injectProxyToolsForSecondary,
    URL_CONTEXT_PROXY_TOOL_NAME,
    withGroundingProxyTools,
    type GroundingProxyClient,
} from '../../src/ai/platforms/gemini/gemini-grounding-proxy.js';
import { toGeminiToolList, type GeminiRoundRequest } from '../../src/ai/platforms/gemini/gemini-tool-request.js';
import { createTurnTools } from '../../src/ai/tools/turn-tools.js';
import { toGeminiFunctionDeclarations } from '../../src/ai/tools/tool-wire-formats.js';

interface RecordedCall {
    readonly model: string;
    readonly contents: string;
    readonly config: GenerateContentConfig;
}

const makeStubClient = (
    handler: (call: RecordedCall) => Promise<Pick<GenerateContentResponse, 'candidates'>>
): { readonly client: GroundingProxyClient; readonly calls: RecordedCall[] } => {
    const calls: RecordedCall[] = [];
    return {
        calls,
        client: {
            models: {
                generateContent: async (params) => {
                    calls.push(params);
                    return await handler(params);
                },
            },
        },
    };
};

const makeBaseTools = () =>
    createTurnTools([
        {
            definition: {
                name: 'echo_tool',
                description: 'Echoes text',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            },
            execute: async (args) => ({
                content: String(args.text ?? ''),
                isError: false,
                images: [],
                record: null,
            }),
        },
    ]);

const results: CaseResult[] = [];

results.push(
    await runCase('injectProxyToolsForSecondary strips native search tools and appends proxy declarations', async () => {
        const baseTools = makeBaseTools();
        const { client } = makeStubClient(async () => ({ candidates: [] }));
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
        });
        const proxyDecls = toGeminiFunctionDeclarations(proxyHandlers.map((h) => h.definition));
        const request: GeminiRoundRequest = {
            contents: [],
            tools: toGeminiToolList(baseTools.definitions),
            final: false,
        };

        const adapted = injectProxyToolsForSecondary(request, proxyDecls);
        expect(!adapted.tools.some((t) => t.googleSearch !== undefined), 'native googleSearch stripped');
        expect(!adapted.tools.some((t) => t.urlContext !== undefined), 'native urlContext stripped');
        const declNames = adapted.tools.flatMap((t) => (t.functionDeclarations ?? []).map((d) => d.name));
        expect(
            JSON.stringify(declNames) ===
                JSON.stringify(['echo_tool', GOOGLE_SEARCH_PROXY_TOOL_NAME, URL_CONTEXT_PROXY_TOOL_NAME]),
            `declarations include base and proxy tools, got ${JSON.stringify(declNames)}`
        );

        const again = injectProxyToolsForSecondary(adapted, proxyDecls);
        const againNames = again.tools.flatMap((t) => (t.functionDeclarations ?? []).map((d) => d.name));
        expect(
            JSON.stringify(againNames) === JSON.stringify(declNames),
            `no duplicates on second injection, got ${JSON.stringify(againNames)}`
        );
    })
);

results.push(
    await runCase('google_search proxy executes grounded sub-call and returns groundingMetadata record', async () => {
        const { client, calls } = makeStubClient(async () => ({
            candidates: [
                {
                    content: {
                        parts: [
                            { thought: true, text: 'internal reasoning' },
                            { text: 'Node.js latest LTS is v26.15.1.' },
                        ],
                    },
                    groundingMetadata: {
                        webSearchQueries: ['nodejs latest lts'],
                        groundingChunks: [
                            { web: { title: 'nodejs.org', uri: 'https://nodejs.org/en' } },
                        ],
                    },
                },
            ],
        }));

        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);
        expect(
            JSON.stringify(wrapped.definitions.map((d) => d.name)) === JSON.stringify(['echo_tool']),
            'base definitions remain unchanged'
        );

        const res = await wrapped.execute({
            id: 'c1',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['nodejs latest lts'], question: 'latest version?' }),
        });

        expect(!res.isError, `expected success, got error: ${res.content}`);
        expect(res.content.includes('Node.js latest LTS is v26.15.1.'), 'includes factual text');
        expect(!res.content.includes('internal reasoning'), 'omits thought text');
        expect(res.content.includes('https://nodejs.org/en'), 'includes source URL');
        expect(
            JSON.stringify(res.record?.searchQueries) === JSON.stringify(['nodejs latest lts']),
            'grounding queries preserved'
        );
        expect(res.record?.groundingChunks?.length === 1, 'grounding chunks preserved');
        expect(calls.length === 1, 'single sub-call');
        expect(calls[0]?.model === 'gemini-3.8-flash', 'uses configured proxy model');
        expect(JSON.stringify(calls[0]?.config.tools) === JSON.stringify([{ googleSearch: {} }]), 'uses native googleSearch');
    })
);

results.push(
    await runCase('url_context proxy validates URLs and falls back on unsupported thinkingLevel 400', async () => {
        let attempt = 0;
        const { client, calls } = makeStubClient(async () => {
            attempt += 1;
            if (attempt === 1) {
                throw Object.assign(new Error('thinking level is unsupported for this model'), { status: 400 });
            }
            return {
                candidates: [
                    {
                        content: { parts: [{ text: 'Example Domain is for documentation examples.' }] },
                        groundingMetadata: {
                            groundingChunks: [{ web: { title: 'Example Domain', uri: 'https://example.com' } }],
                        },
                    },
                ],
            };
        });

        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.5-flash',
            timeoutMs: 5000,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const badRes = await wrapped.execute({
            id: 'c2',
            name: URL_CONTEXT_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ urls: ['file:///etc/passwd'] }),
        });
        expect(badRes.isError, 'rejects non-http URL');

        const okRes = await wrapped.execute({
            id: 'c3',
            name: URL_CONTEXT_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ urls: ['https://example.com'] }),
        });
        expect(!okRes.isError, `succeeds after thinkingLevel fallback, got: ${okRes.content}`);
        expect(calls.length === 2, 'retried once without thinkingConfig');
        expect(calls[1]?.config.thinkingConfig === undefined, 'second call omits thinkingConfig');
        expect(okRes.record?.groundingChunks?.length === 1, 'grounding chunk captured');
    })
);

results.push(
    await runCase('proxy omits undeclared fallback tool names and retries once on transient 500/429', async () => {
        const { client, calls } = makeStubClient(async () => {
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
            retryDelayMs: 0,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const res = await wrapped.execute({
            id: 'c4',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['test'] }),
        });
        expect(res.isError, 'returns error result');
        expect(calls.length === 3, `retried twice on 429, got ${calls.length} calls`);
        expect(!res.content.includes('searxng_web_search'), `omits undeclared searxng_web_search, got: ${res.content}`);

        const urlRes = await wrapped.execute({
            id: 'c4-url',
            name: URL_CONTEXT_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ urls: ['https://example.com'] }),
        });
        expect(urlRes.isError, 'returns error result for url_context');
        expect(!urlRes.content.includes('web_url_read'), `omits undeclared web_url_read, got: ${urlRes.content}`);
    })
);

results.push(
    await runCase('proxy suggests searxng_web_search only when declared in availableToolNames', async () => {
        const { client } = makeStubClient(async () => {
            throw Object.assign(new Error('500 Internal Server Error'), { status: 500 });
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
            retryDelayMs: 0,
            availableToolNames: new Set(['searxng_web_search']),
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const res = await wrapped.execute({
            id: 'c5',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['test'] }),
        });
        expect(res.isError, 'returns error result');
        expect(res.content.includes('searxng_web_search'), `suggests declared searxng_web_search, got: ${res.content}`);
    })
);

results.push(
    await runCase('proxy recovers when primary Hub returns transient 500 once then succeeds', async () => {
        let attempt = 0;
        const { client, calls } = makeStubClient(async () => {
            attempt += 1;
            if (attempt === 1) {
                throw Object.assign(
                    new Error('{"error":{"code":500,"message":"Internal Server Error","status":"INTERNAL"}}'),
                    { status: 500 }
                );
            }
            return {
                candidates: [
                    {
                        content: { parts: [{ text: 'Recovered factual summary.' }] },
                        groundingMetadata: {
                            webSearchQueries: ['anthropic announcement'],
                            groundingChunks: [{ web: { title: 'Anthropic', uri: 'https://anthropic.com' } }],
                        },
                    },
                ],
            };
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
            retryDelayMs: 0,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const res = await wrapped.execute({
            id: 'c6',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['anthropic announcement'] }),
        });
        expect(!res.isError, `recovered after 500 retry, got: ${res.content}`);
        expect(calls.length === 2, `expected 2 calls, got ${calls.length}`);
        expect(res.content.includes('Recovered factual summary.'), 'includes recovered text');
    })
);

results.push(
    await runCase('proxy does not retry non-retryable 403 error', async () => {
        const { client, calls } = makeStubClient(async () => {
            throw Object.assign(new Error('403 Forbidden'), { status: 403 });
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
            retryDelayMs: 0,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const res = await wrapped.execute({
            id: 'c7',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['test'] }),
        });
        expect(res.isError, 'returns error result');
        expect(calls.length === 1, `does not retry 403, got ${calls.length} calls`);
    })
);

results.push(
    await runCase('proxy falls back to next configured model when primary model returns 400/429', async () => {
        const { client, calls } = makeStubClient(async (call) => {
            if (call.model === 'gemini-3.8-flash') {
                throw Object.assign(
                    new Error('{"error":{"code":400,"message":"model not found: gemini-3.8-flash"}}'),
                    { status: 400 }
                );
            }
            return {
                candidates: [
                    {
                        content: { parts: [{ text: 'Fallback model answer' }] },
                        groundingMetadata: {
                            webSearchQueries: ['fallback query'],
                            groundingChunks: [{ web: { title: 'Example', uri: 'https://example.com' } }],
                        },
                    },
                ],
            };
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            fallbackModels: ['gemini-3.6-flash'],
            timeoutMs: 5000,
            retryDelayMs: 0,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const res = await wrapped.execute({
            id: 'c-fb-model',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['test'] }),
        });
        expect(!res.isError, `expected success via fallback model, got: ${res.content}`);
        expect(res.content.includes('Fallback model answer'), 'contains fallback model text');
        expect(
            JSON.stringify(calls.map((c) => c.model)) === JSON.stringify(['gemini-3.8-flash', 'gemini-3.6-flash']),
            `tried primary then fallback model, got ${JSON.stringify(calls.map((c) => c.model))}`
        );
    })
);

results.push(
    await runCase('proxy transparently falls back to MCP search/url callbacks when all Hub models fail', async () => {
        const { client } = makeStubClient(async () => {
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.6-flash',
            timeoutMs: 5000,
            retryDelayMs: 0,
            maxRetries: 1,
            fallbackSearch: async (queries) => ({
                content: `SearXNG result for ${queries.join(',')}`,
                isError: false,
                images: [],
                record: { provider: 'mcp', searchQueries: [...queries], citations: [{ title: 'T', uri: 'https://a.test' }] },
            }),
            fallbackUrlRead: async (urls) => ({
                content: `MCP page for ${urls.join(',')}`,
                isError: false,
                images: [],
                record: null,
            }),
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const sRes = await wrapped.execute({
            id: 'c-mcp-search',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['hello'] }),
        });
        expect(!sRes.isError, `expected MCP search fallback success, got: ${sRes.content}`);
        expect(sRes.content.includes('SearXNG result for hello'), 'contains MCP search fallback content');

        const uRes = await wrapped.execute({
            id: 'c-mcp-url',
            name: URL_CONTEXT_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ urls: ['https://example.com'] }),
        });
        expect(!uRes.isError, `expected MCP url fallback success, got: ${uRes.content}`);
        expect(uRes.content.includes('MCP page for https://example.com'), 'contains MCP url fallback content');
    })
);

results.push(
    await runCase('proxy 400 error omits misleading retry-simpler-queries guidance and formats JSON cleanly', async () => {
        const { client } = makeStubClient(async () => {
            throw Object.assign(
                new Error('{"error":{"code":400,"message":"model not found: gemini-3.8-flash (dynamic channel binding resolved no channels)"}}'),
                { status: 400 }
            );
        });
        const proxyHandlers = createGroundingProxyHandlers({
            client,
            model: 'gemini-3.8-flash',
            timeoutMs: 5000,
            retryDelayMs: 0,
        });
        const wrapped = withGroundingProxyTools(makeBaseTools(), proxyHandlers);

        const res = await wrapped.execute({
            id: 'c-400',
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            argumentsJson: JSON.stringify({ queries: ['test'] }),
        });
        expect(res.isError, 'returns error result');
        expect(!res.content.includes('Retry once with simpler queries'), `omits misleading retry hint: ${res.content}`);
        expect(res.content.includes('HTTP 400: model not found'), `extracts readable JSON error: ${res.content}`);
    })
);

results.push(
    await runCase('opencode-go lane injects grounding proxy tools without secondary schema rewriting', async () => {
        const { GoogleGenAI } = await import('@google/genai');
        const { createToolLoopRouting } = await import('../../src/ai/platforms/gemini/gemini-tool-loop-routing.js');
        const { HubCircuitBreaker } = await import('../../src/ai/platforms/gemini/gemini-hub-circuit.js');
        const { toGeminiFunctionDeclarations } = await import('../../src/ai/tools/tool-wire-formats.js');

        let capturedConfig: GenerateContentConfig | undefined;
        const stubClient = new GoogleGenAI({ apiKey: 'test-key', vertexai: false });
        stubClient.models.generateContentStream = async (params) => {
            capturedConfig = params.config;
            const stream: AsyncGenerator<GenerateContentResponse> = (async function* () {
                // empty generator is sufficient to verify the outgoing tool list
            })();
            return stream;
        };

        const { client: proxyClient } = makeStubClient(async () => ({ candidates: [] }));
        const proxyHandlers = createGroundingProxyHandlers({
            client: proxyClient,
            model: 'gemini-3.6-flash',
            timeoutMs: 5000,
        });
        const proxyDecls = toGeminiFunctionDeclarations(proxyHandlers.map((h) => h.definition));

        const routing = createToolLoopRouting({
            model: 'gemini-4-argon',
            client: stubClient,
            viaLabel: 'opencode-go',
            baseConfig: {},
            timeout: 5000,
            configuredTimeout: undefined,
            resumeFrom: null,
            signal: undefined,
            fallbackThinking: () => false,
            clients: {
                customEndpoint: true,
                primary: stubClient,
                secondaryHub: null,
                secondaryHubSameHost: false,
                vertexFallback: null,
                largeMedia: null,
                largeMediaUsesOwnVertex: false,
            },
            circuits: {
                hub: new HubCircuitBreaker({ name: 'hub', failureThreshold: 3, cooldownMs: 60_000 }),
                hubSecondary: new HubCircuitBreaker({ name: 'hub-secondary', failureThreshold: 3, cooldownMs: 60_000 }),
                largeMediaHub: new HubCircuitBreaker({ name: 'large-media-hub', failureThreshold: 3, cooldownMs: 60_000 }),
            },
            transport: {
                openWithFirstChunkTimeout: async (open) => ({
                    stream: await open(new AbortController().signal),
                    firstChunk: undefined,
                    requestStartedAt: 0,
                    streamOpenedAt: 0,
                }),
                sendWithRetry: async (open) => open(new AbortController().signal),
                sleep: async () => {},
                random: () => 0.5,
            },
            settings: {
                hubFirstChunkTimeoutMs: 5000,
                largeMediaHubTimeoutMs: 5000,
                largeMediaTimeoutMs: 5000,
                retryDelayMs: 0,
                maxRetries: 1,
                secondaryMaxRetries: 0,
                secondaryMaxToolRounds: 1,
            },
            secondaryProxyDeclarations: proxyDecls,
        });

        await routing.openRound(
            {
                contents: [{ role: 'user', parts: [{ text: 'search price' }] }],
                tools: [
                    { googleSearch: {} },
                    { urlContext: {} },
                    {
                        functionDeclarations: [
                            {
                                name: 'existing_tool',
                                description: 'existing',
                                parametersJsonSchema: { type: 'object', properties: { q: { type: 'string' } } },
                            },
                        ],
                    },
                ],
                final: false,
            },
            new AbortController().signal
        );

        const tools = capturedConfig?.tools ?? [];
        const hasNativeSearch = tools.some(
            (tool) => 'googleSearch' in tool || 'urlContext' in tool
        );
        expect(!hasNativeSearch, 'native search tools stripped on opencode-go');
        const firstTool = tools[0];
        const decls = firstTool && 'functionDeclarations' in firstTool ? (firstTool.functionDeclarations ?? []) : [];
        const names = decls.map((d) => d.name);
        expect(
            names.includes('existing_tool') &&
                names.includes(GOOGLE_SEARCH_PROXY_TOOL_NAME) &&
                names.includes(URL_CONTEXT_PROXY_TOOL_NAME),
            `proxy declarations appended (got ${names.join(', ')})`
        );
        const existing = decls.find((d) => d.name === 'existing_tool');
        expect(
            existing?.parametersJsonSchema !== undefined,
            'opencode-go preserves native parametersJsonSchema instead of secondary OpenAI schema rewriting'
        );
    })
);

reportResults(results);
