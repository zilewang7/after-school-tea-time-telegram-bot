/**
 * Grounding proxy tools (`google_search`, `url_context`) for `hub-secondary`
 * lanes whose upstream OpenAI-translated relay strips Gemini's native
 * `{ googleSearch: {} }` and `{ urlContext: {} }` tools.
 *
 * Calls ride ONLY the primary Hub client (never own Vertex fallback) with a
 * fast native-grounding Flash model, so the main model keeps its secondary
 * prompt cache while getting real Google Search / URL Context grounding.
 */
import {
    ThinkingLevel,
    type FunctionDeclaration,
    type GenerateContentConfig,
    type GenerateContentResponse,
    type GoogleGenAI,
    type Tool,
} from '@google/genai';
import type { GroundingData } from '../../types.js';
import type { ToolHandler, ToolResult, TurnTools } from '../../tools/tool-types.js';
import { createTurnTools } from '../../tools/turn-tools.js';
import { extractGroundingMetadata } from './gemini-grounding.js';
import {
    hasFunctionDeclarations,
    httpStatusOf,
    isThinkingLevelError,
    type GeminiRoundRequest,
} from './gemini-tool-request.js';

export const GOOGLE_SEARCH_PROXY_TOOL_NAME = 'google_search';
export const URL_CONTEXT_PROXY_TOOL_NAME = 'url_context';

const MAX_QUERIES = 5;
const MAX_URLS = 5;
const MAX_OUTPUT_CHARS = 12_000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 1000;

export interface GroundingProxyClient {
    readonly models: {
        generateContent(params: {
            readonly model: string;
            readonly contents: string;
            readonly config: GenerateContentConfig;
        }): Promise<Pick<GenerateContentResponse, 'candidates'>>;
    };
}

export interface GroundingProxyOptions {
    readonly client: GroundingProxyClient | GoogleGenAI;
    readonly model: string;
    readonly timeoutMs: number;
    readonly availableToolNames?: ReadonlySet<string>;
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
}

const errorResult = (content: string): ToolResult => ({
    content,
    isError: true,
    images: [],
    record: null,
});

const parseStringList = (value: unknown, limit: number): string[] => {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed ? [trimmed] : [];
    }
    if (!Array.isArray(value)) return [];
    const items: string[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const trimmed = entry.trim();
        if (trimmed && !items.includes(trimmed)) {
            items.push(trimmed);
            if (items.length >= limit) break;
        }
    }
    return items;
};

const isHttpUrl = (value: string): boolean => {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
};

const extractResponseText = (response: Pick<GenerateContentResponse, 'candidates'>): string => {
    const parts = response.candidates?.[0]?.content?.parts ?? [];
    const text = parts
        .filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text ?? '')
        .join('')
        .trim();
    if (text.length <= MAX_OUTPUT_CHARS) return text;
    return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]`;
};

const formatSourceLines = (grounding: GroundingData | null): string => {
    const chunks = grounding?.groundingChunks ?? [];
    const lines: string[] = [];
    for (const chunk of chunks) {
        const uri = chunk.web?.uri ?? chunk.retrievedContext?.uri;
        if (!uri) continue;
        const title = (chunk.web?.title ?? chunk.retrievedContext?.title ?? uri).trim();
        lines.push(`[${lines.length + 1}] ${title} — ${uri}`);
    }
    return lines.length > 0 ? `\n\nSources:\n${lines.join('\n')}` : '';
};

const describeProxyError = (error: unknown): string => {
    if (error instanceof Error) return error.message.slice(0, 180);
    return String(error).slice(0, 180);
};

const isAbortOrTimeoutError = (error: unknown): boolean =>
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError' || error.message === 'Aborted');

const isRetryableProxyError = (error: unknown, signal: AbortSignal): boolean => {
    if (signal.aborted || isAbortOrTimeoutError(error)) return false;
    const status = httpStatusOf(error);
    if (status === undefined) return true;
    return status === 408 || status === 429 || status >= 500;
};

const sleepWithSignal = (ms: number, signal: AbortSignal): Promise<void> => {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason ?? new Error('Aborted'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
};

const fallbackHint = (
    availableToolNames: ReadonlySet<string> | undefined,
    fallbackTool: string,
    neutralGuidance: string
): string => (availableToolNames?.has(fallbackTool) ? `Fall back to ${fallbackTool}.` : neutralGuidance);

const invokeGroundedOnce = async (
    options: GroundingProxyOptions,
    baseConfig: GenerateContentConfig,
    prompt: string
): Promise<Pick<GenerateContentResponse, 'candidates'>> => {
    try {
        return await options.client.models.generateContent({
            model: options.model,
            contents: prompt,
            config: {
                ...baseConfig,
                thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            },
        });
    } catch (error) {
        if (!isThinkingLevelError(error)) throw error;
        return await options.client.models.generateContent({
            model: options.model,
            contents: prompt,
            config: baseConfig,
        });
    }
};

const runGroundedSubCall = async (
    options: GroundingProxyOptions,
    tools: Tool[],
    prompt: string,
    signal: AbortSignal
): Promise<Pick<GenerateContentResponse, 'candidates'>> => {
    const callSignal = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
    const baseConfig: GenerateContentConfig = {
        tools,
        abortSignal: callSignal,
    };
    const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await invokeGroundedOnce(options, baseConfig, prompt);
        } catch (error) {
            if (attempt >= maxRetries || !isRetryableProxyError(error, callSignal)) throw error;
            await sleepWithSignal(retryDelayMs, callSignal);
        }
    }
};

const buildSearchPrompt = (queries: readonly string[], question: string | undefined): string => {
    const lines = [
        'Use Google Search to answer thoroughly and accurately with concrete facts, versions, dates, and numbers.',
        `Search queries: ${queries.map((q) => `"${q}"`).join(', ')}`,
    ];
    if (question) lines.push(`Focus question: ${question}`);
    lines.push('Return concise, well-structured factual findings based strictly on search results.');
    return lines.join('\n');
};

const buildUrlPrompt = (urls: readonly string[], question: string | undefined): string => {
    const lines = [
        'Read the following URL(s) using URL Context and extract their key factual content accurately.',
        ...urls.map((url) => `- ${url}`),
    ];
    if (question) lines.push(`Focus question: ${question}`);
    lines.push('Return accurate, concise details directly from the page content.');
    return lines.join('\n');
};

export const createGroundingProxyHandlers = (options: GroundingProxyOptions): readonly ToolHandler[] => {
    const googleSearchHandler: ToolHandler = {
        definition: {
            name: GOOGLE_SEARCH_PROXY_TOOL_NAME,
            description:
                'Search the live web using Google Search grounding. Prefer this for up-to-date facts, releases, docs, or news. Pass 1 to 5 focused queries and an optional question.',
            inputSchema: {
                type: 'object',
                properties: {
                    queries: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '1 to 5 focused search queries.',
                    },
                    question: {
                        type: 'string',
                        description: 'Optional specific question or details to extract from search results.',
                    },
                },
                required: ['queries'],
            },
        },
        statusText: (args) => {
            const queries = parseStringList(args.queries, MAX_QUERIES);
            const first = queries[0];
            if (!first) return '🔍 正在通过 Google Search 检索…';
            const snippet = first.length > 28 ? `${first.slice(0, 28)}…` : first;
            return `🔍 正在 Google 检索「${snippet}」…`;
        },
        execute: async (args, signal): Promise<ToolResult> => {
            const queries = parseStringList(args.queries, MAX_QUERIES);
            if (queries.length === 0) {
                return errorResult('Invalid arguments for google_search: provide at least one non-empty query in queries.');
            }
            const question = typeof args.question === 'string' && args.question.trim() ? args.question.trim() : undefined;
            try {
                const response = await runGroundedSubCall(
                    options,
                    [{ googleSearch: {} }],
                    buildSearchPrompt(queries, question),
                    signal
                );
                const text = extractResponseText(response);
                const grounding = extractGroundingMetadata(response);
                const chunkCount = grounding?.groundingChunks?.length ?? 0;
                if (!text && chunkCount === 0) {
                    return errorResult(
                        `google_search proxy returned empty results. ${fallbackHint(options.availableToolNames, 'searxng_web_search', 'Try broader queries or answer from verified context.')}`
                    );
                }
                const body = text || 'Search completed with sources listed below.';
                return {
                    content: `${body}${formatSourceLines(grounding)}`,
                    isError: false,
                    images: [],
                    record: grounding,
                    trace: {
                        argument: queries.join(' | '),
                        result: `${chunkCount} 条来源`,
                    },
                };
            } catch (error) {
                return errorResult(
                    `google_search proxy unavailable (${describeProxyError(error)}). ${fallbackHint(options.availableToolNames, 'searxng_web_search', 'Retry once with simpler queries or answer from verified context.')}`
                );
            }
        },
    };

    const urlContextHandler: ToolHandler = {
        definition: {
            name: URL_CONTEXT_PROXY_TOOL_NAME,
            description:
                'Fetch and read web page content using Google URL Context grounding. Pass 1 to 5 http/https URLs and an optional focus question.',
            inputSchema: {
                type: 'object',
                properties: {
                    urls: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '1 to 5 http/https URLs to read.',
                    },
                    question: {
                        type: 'string',
                        description: 'Optional focus question describing what to extract from the page(s).',
                    },
                },
                required: ['urls'],
            },
        },
        statusText: '🌐 正在通过 URL Context 读取网页…',
        execute: async (args, signal): Promise<ToolResult> => {
            const urls = parseStringList(args.urls, MAX_URLS).filter(isHttpUrl);
            if (urls.length === 0) {
                return errorResult('Invalid arguments for url_context: provide at least one valid http/https URL in urls.');
            }
            const question = typeof args.question === 'string' && args.question.trim() ? args.question.trim() : undefined;
            try {
                const response = await runGroundedSubCall(
                    options,
                    [{ urlContext: {} }],
                    buildUrlPrompt(urls, question),
                    signal
                );
                const text = extractResponseText(response);
                const grounding = extractGroundingMetadata(response);
                const chunkCount = grounding?.groundingChunks?.length ?? 0;
                if (!text && chunkCount === 0) {
                    return errorResult(`url_context proxy returned empty content. ${fallbackHint(options.availableToolNames, 'web_url_read', 'Answer from verified context or ask the user for the relevant excerpt.')}`);
                }
                const body = text || 'URL fetched with sources listed below.';
                return {
                    content: `${body}${formatSourceLines(grounding)}`,
                    isError: false,
                    images: [],
                    record: grounding,
                    trace: {
                        argument: urls.join(', '),
                        result: `${chunkCount > 0 ? chunkCount : urls.length} 个网页`,
                    },
                };
            } catch (error) {
                return errorResult(
                    `url_context proxy unavailable (${describeProxyError(error)}). ${fallbackHint(options.availableToolNames, 'web_url_read', 'Answer from verified context or ask the user for the relevant excerpt.')}`
                );
            }
        },
    };

    return [googleSearchHandler, urlContextHandler];
};

/**
 * Wraps `base` so calls to the grounding proxy tools can execute when the
 * secondary lane offers them, without adding them to `base.definitions` (so
 * primary Hub, Vertex fallback, and free-round filters stay untouched).
 */
export const withGroundingProxyTools = (
    base: TurnTools,
    proxyHandlers: readonly ToolHandler[]
): TurnTools => {
    const baseNames = new Set(base.definitions.map((definition) => definition.name));
    const activeHandlers = proxyHandlers.filter((handler) => !baseNames.has(handler.definition.name));
    if (activeHandlers.length === 0) return base;

    const proxyTools = createTurnTools(activeHandlers);
    const proxyNames = new Set(proxyTools.definitions.map((definition) => definition.name));
    return {
        definitions: base.definitions,
        execute: (call, signal) =>
            proxyNames.has(call.name) ? proxyTools.execute(call, signal) : base.execute(call, signal),
        statusOf: (name, argumentsJson) =>
            proxyNames.has(name) ? proxyTools.statusOf(name, argumentsJson) : base.statusOf(name, argumentsJson),
    };
};

/**
 * Adapts a round's tool list for `hub-secondary`: strips native `googleSearch`
 * and `urlContext` entries (which OpenAI-translated relays ignore or reject)
 * and appends the proxy `FunctionDeclaration`s to `functionDeclarations`.
 */
export const injectProxyToolsForSecondary = (
    request: GeminiRoundRequest,
    proxyDeclarations: readonly FunctionDeclaration[]
): GeminiRoundRequest => {
    if (proxyDeclarations.length === 0 || !hasFunctionDeclarations(request.tools)) return request;

    const existingNames = new Set<string>();
    for (const tool of request.tools) {
        for (const decl of tool.functionDeclarations ?? []) {
            if (decl.name) existingNames.add(decl.name);
        }
    }
    const missing = proxyDeclarations.filter((decl) => decl.name !== undefined && !existingNames.has(decl.name));
    if (missing.length === 0) return request;

    let appended = false;
    const tools: Tool[] = [];
    for (const tool of request.tools) {
        if (tool.googleSearch !== undefined || tool.urlContext !== undefined) continue;
        if (tool.functionDeclarations !== undefined && !appended) {
            appended = true;
            tools.push({
                ...tool,
                functionDeclarations: [...tool.functionDeclarations, ...missing],
            });
            continue;
        }
        tools.push(tool);
    }
    return { ...request, tools };
};
