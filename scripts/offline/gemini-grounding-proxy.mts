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
        expect(calls.length === 2, `retried once on 429, got ${calls.length} calls`);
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

reportResults(results);
