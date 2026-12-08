/**
 * MCP (Model Context Protocol) type definitions
 */
import type { PlatformType } from '../types.js';

export interface McpServerConfig {
    serverUrl: string;
    headers?: Record<string, string>;
    /** Platforms that never get this server's tools (e.g. they bring their own search) */
    excludePlatforms?: PlatformType[];
}

export interface McpTool {
    /** Original MCP tool name */
    name: string;
    description?: string;
    /** JSON Schema for input parameters */
    inputSchema: Record<string, unknown>;
}

/** A connected server and the tools it listed at connect time */
export interface McpServerInfo {
    readonly name: string;
    readonly config: McpServerConfig;
    readonly tools: readonly McpTool[];
}

export interface McpToolResult {
    /** What the model reads back; a placeholder line when the tool returned nothing */
    content: string;
    /** False when the tool returned no content at all, so `content` is only that placeholder */
    hasContent: boolean;
    isError: boolean;
}

export interface McpCallOptions {
    /** Aborts the call (the reply was stopped) */
    readonly signal?: AbortSignal;
    /** Per-call timeout; the SDK default (60s) applies when absent */
    readonly timeoutMs?: number;
}

export type McpServerState = 'connected' | 'connecting' | 'degraded';

export interface McpServerToolSummary {
    readonly name: string;
    readonly description: string | null;
    readonly excludePlatforms: readonly PlatformType[];
}

export interface McpServerStatus {
    readonly name: string;
    readonly state: McpServerState;
    readonly toolCount: number;
    readonly consecutiveFailures: number;
    readonly lastError: string | null;
    /** Epoch ms of the next scheduled recovery retry; 0 when connected */
    readonly nextRetryAt: number;
    /** Platforms excluded from this server's tools */
    readonly excludePlatforms: readonly PlatformType[];
    /** Cached tool summary snapshot for ops diagnostics (never contains server URL/headers) */
    readonly tools: readonly McpServerToolSummary[];
}

export interface ConnectMcpServerOptions {
    /** Aborts the connect + listTools handshake */
    readonly signal?: AbortSignal;
    /** Independent timeout for connect + listTools */
    readonly timeoutMs?: number;
}

export interface McpResilienceConfig {
    readonly baseBackoffMs: number;
    readonly maxBackoffMs: number;
    readonly jitterRatio: number;
    readonly connectTimeoutMs: number;
    readonly random: () => number;
}
