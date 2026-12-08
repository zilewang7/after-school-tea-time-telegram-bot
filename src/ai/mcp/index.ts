/**
 * MCP module - Model Context Protocol client and tool integration
 */

export type {
    ConnectMcpServerOptions,
    McpCallOptions,
    McpResilienceConfig,
    McpServerConfig,
    McpServerInfo,
    McpServerState,
    McpServerStatus,
    McpServerToolSummary,
    McpTool,
    McpToolResult,
} from './types.js';
export type { McpServerConnection } from './client.js';
export {
    initMcpClients,
    connectMcpServer,
    configureMcpResilience,
    listMcpServers,
    listMcpServerStatuses,
    callMcpTool,
    callConnectedMcpTool,
    shutdownMcp,
} from './client.js';
export {
    DEFAULT_MCP_RESILIENCE_CONFIG,
    MCP_BASE_BACKOFF_MS,
    MCP_BACKOFF_JITTER_RATIO,
    MCP_CONNECT_TIMEOUT_MS,
    MCP_MAX_BACKOFF_MS,
    MCP_PROMPT_CACHE_FAILURE_THRESHOLD,
} from './resilience.js';
export { parseMcpServers } from './server-config.js';
export { extractGroundingFromToolResult } from './grounding.js';
