/**
 * Transparent MCP fallback (SearXNG `searxng_web_search` / `web_url_read`) for
 * `google_search` and `url_context` grounding proxy handlers when primary Hub
 * Flash grounding models are unavailable.
 */
import type { GroundingCitation, GroundingData } from '../../types.js';
import type { ToolResult } from '../../tools/tool-types.js';
import { callMcpTool, extractGroundingFromToolResult, listMcpServers } from '../../mcp/index.js';

const SEARXNG_SEARCH_TOOL = 'searxng_web_search';
const WEB_URL_READ_TOOL = 'web_url_read';
const FALLBACK_MCP_TIMEOUT_MS = 25_000;
const FALLBACK_MAX_OUTPUT_CHARS = 12_000;
const FALLBACK_PER_URL_MAX_CHARS = 5_000;

const findMcpServerForTool = (toolName: string): string | null => {
    for (const server of listMcpServers()) {
        if (server.tools.some((tool) => tool.name === toolName)) {
            return server.name;
        }
    }
    return null;
};

const mergeGroundings = (items: readonly (GroundingData | null)[]): GroundingData | null => {
    const queries: string[] = [];
    const seenUri = new Set<string>();
    const citations: GroundingCitation[] = [];
    for (const item of items) {
        if (!item) continue;
        for (const q of item.searchQueries ?? []) {
            if (!queries.includes(q)) queries.push(q);
        }
        for (const c of item.citations ?? []) {
            if (c.uri && !seenUri.has(c.uri)) {
                seenUri.add(c.uri);
                citations.push(c);
            }
        }
    }
    if (queries.length === 0 && citations.length === 0) return null;
    return { provider: 'mcp', searchQueries: queries, citations };
};

const truncate = (text: string): string =>
    text.length <= FALLBACK_MAX_OUTPUT_CHARS
        ? text
        : `${text.slice(0, FALLBACK_MAX_OUTPUT_CHARS)}\n…[truncated]`;

export const createSearxngFallbackSearch = () =>
    async (queries: readonly string[], signal: AbortSignal): Promise<ToolResult | null> => {
        const serverName = findMcpServerForTool(SEARXNG_SEARCH_TOOL);
        if (serverName === null) return null;

        const sections: string[] = [];
        const groundings: (GroundingData | null)[] = [];
        for (const query of queries) {
            if (signal.aborted) return null;
            try {
                const args = { query, num_results: queries.length > 1 ? 5 : 8 };
                const res = await callMcpTool(serverName, SEARXNG_SEARCH_TOOL, args, {
                    signal,
                    timeoutMs: FALLBACK_MCP_TIMEOUT_MS,
                });
                if (res.isError || !res.hasContent) continue;
                sections.push(queries.length > 1 ? `### Query: ${query}\n${res.content}` : res.content);
                groundings.push(extractGroundingFromToolResult(SEARXNG_SEARCH_TOOL, JSON.stringify(args), res.content));
            } catch {
                // Continue with remaining queries
            }
        }
        if (sections.length === 0) return null;
        const record = mergeGroundings(groundings);
        const citationCount = record?.citations?.length ?? 0;
        console.warn(`[grounding-proxy] google_search fell back to MCP ${serverName}/${SEARXNG_SEARCH_TOOL} (${sections.length}/${queries.length} queries, ${citationCount} citations)`);
        return {
            content: truncate(sections.join('\n\n')),
            isError: false,
            images: [],
            record,
            trace: {
                argument: queries.join(' | '),
                result: `SearXNG 兜底 ${citationCount} 条来源`,
            },
        };
    };

export const createSearxngFallbackUrlRead = () =>
    async (urls: readonly string[], signal: AbortSignal): Promise<ToolResult | null> => {
        const serverName = findMcpServerForTool(WEB_URL_READ_TOOL);
        if (serverName === null) return null;

        const sections: string[] = [];
        const groundings: (GroundingData | null)[] = [];
        for (const url of urls) {
            if (signal.aborted) return null;
            try {
                const args = { url, maxLength: FALLBACK_PER_URL_MAX_CHARS };
                const res = await callMcpTool(serverName, WEB_URL_READ_TOOL, args, {
                    signal,
                    timeoutMs: FALLBACK_MCP_TIMEOUT_MS,
                });
                if (res.isError || !res.hasContent) continue;
                sections.push(urls.length > 1 ? `### URL: ${url}\n${res.content}` : res.content);
                groundings.push(extractGroundingFromToolResult(WEB_URL_READ_TOOL, JSON.stringify(args), res.content));
            } catch {
                // Continue with remaining URLs
            }
        }
        if (sections.length === 0) return null;
        const record = mergeGroundings(groundings);
        console.warn(`[grounding-proxy] url_context fell back to MCP ${serverName}/${WEB_URL_READ_TOOL} (${sections.length}/${urls.length} urls)`);
        return {
            content: truncate(sections.join('\n\n')),
            isError: false,
            images: [],
            record,
            trace: {
                argument: urls.join(', '),
                result: `MCP 兜底 ${sections.length} 个网页`,
            },
        };
    };
