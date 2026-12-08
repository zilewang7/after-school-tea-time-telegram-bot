/**
 * MCP Client - manages per-server connection slots, passive disconnect
 * detection, single-flight on-demand reconnects, exponential backoff,
 * background recovery, and tool execution.
 */
import { match, P } from 'ts-pattern';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseMcpServers } from './server-config.js';
import {
    awaitWithSignalAndTimeout,
    classifyMcpCallError,
    computeBackoffDelayMs,
    DEFAULT_MCP_RESILIENCE_CONFIG,
    describeMcpError,
    MCP_PROMPT_CACHE_FAILURE_THRESHOLD,
    shouldDegradeOnTransportError,
} from './resilience.js';
import type {
    ConnectMcpServerOptions,
    McpCallOptions,
    McpResilienceConfig,
    McpServerConfig,
    McpServerInfo,
    McpServerState,
    McpServerStatus,
    McpTool,
    McpToolResult,
} from './types.js';

type McpClient = InstanceType<typeof Client>;

/** A connected server: what it offers plus the client that reaches it */
export interface McpServerConnection extends McpServerInfo {
    readonly client: McpClient;
}

interface ConnectedMcpHandle extends McpServerConnection {
    readonly transport: StreamableHTTPClientTransport;
}

interface McpServerSlot {
    readonly name: string;
    readonly config: McpServerConfig;
    state: McpServerState;
    client: McpClient | null;
    transport: StreamableHTTPClientTransport | null;
    /** Last known tool snapshot; retained during brief disconnects for prompt cache stability */
    tools: readonly McpTool[];
    consecutiveFailures: number;
    /** Scheduled background recovery timestamp (epoch ms); 0 when connected */
    nextRetryAt: number;
    /** On-demand call cooldown after a failed connect/reconnect attempt; 0 when ready */
    cooldownUntil: number;
    lastError: string | null;
    lastConnectedAt: string | null;
    lastDisconnectedAt: string | null;
    /** Single-flight guard so concurrent tool calls share one reconnect */
    reconnectPromise: Promise<boolean> | null;
    reconnectToken: symbol | null;
}

let slots: McpServerSlot[] = [];
let initialized = false;
let initializing = false;
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
let lifecycleGeneration = 0;
let shutdownController = new AbortController();
let resilienceConfig: McpResilienceConfig = DEFAULT_MCP_RESILIENCE_CONFIG;

/**
 * Override backoff/connect-timeout parameters (primarily for fast offline tests).
 * Calling with no arguments restores the production defaults.
 */
export const configureMcpResilience = (overrides?: Partial<McpResilienceConfig>): void => {
    resilienceConfig =
        overrides === undefined
            ? DEFAULT_MCP_RESILIENCE_CONFIG
            : { ...DEFAULT_MCP_RESILIENCE_CONFIG, ...overrides };
};

const closeClientAndTransport = async (
    client: McpClient | null,
    transport: StreamableHTTPClientTransport | null
): Promise<void> => {
    // Detach callbacks first so intentional closes never trigger passive disconnect handling
    if (client !== null) {
        client.onclose = undefined;
        client.onerror = undefined;
    }
    if (transport !== null) {
        transport.onclose = undefined;
        transport.onerror = undefined;
    }
    if (client !== null) {
        await client.close().catch(() => undefined);
    } else if (transport !== null) {
        await transport.close().catch(() => undefined);
    }
};

const connectMcpServerInternal = async (
    name: string,
    config: McpServerConfig,
    options: ConnectMcpServerOptions = {}
): Promise<ConnectedMcpHandle> => {
    if (options.signal?.aborted === true) {
        throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Aborted');
    }

    const client = new Client({ name: `k-on-bot-${name}`, version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(
        new URL(config.serverUrl),
        config.headers ? { requestInit: { headers: config.headers } } : {}
    );

    const connectController = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onParentAbort = (): void => {
        connectController.abort(options.signal?.reason);
    };

    if (options.signal !== undefined) {
        options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
            timedOut = true;
            connectController.abort(
                new Error(`MCP server "${name}" connect timed out after ${options.timeoutMs}ms`)
            );
        }, options.timeoutMs);
        timer.unref();
    }

    try {
        const requestOptions = {
            signal: connectController.signal,
            ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
        };
        await awaitWithSignalAndTimeout(
            client.connect(transport, requestOptions),
            connectController.signal,
            undefined,
            `MCP server "${name}" connect`
        );
        const toolsResponse = await awaitWithSignalAndTimeout(
            client.listTools(undefined, requestOptions),
            connectController.signal,
            undefined,
            `MCP server "${name}" listTools`
        );
        const tools: McpTool[] = toolsResponse.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
        }));
        console.log(
            `[mcp] Server "${name}" connected: ${tools.length} tool(s) [${tools.map((tool) => tool.name).join(', ')}]`
        );
        return { name, config, client, transport, tools };
    } catch (error) {
        await closeClientAndTransport(client, transport);
        if (timedOut) {
            throw new Error(`MCP server "${name}" connect timed out after ${options.timeoutMs}ms`);
        }
        throw error;
    } finally {
        if (timer !== null) {
            clearTimeout(timer);
        }
        if (options.signal !== undefined) {
            options.signal.removeEventListener('abort', onParentAbort);
        }
    }
};

/**
 * Connect to one server and list its tools. Throws when the server cannot be
 * reached; also used by tools that manage their own connection.
 */
export const connectMcpServer = async (
    name: string,
    config: McpServerConfig,
    options?: ConnectMcpServerOptions
): Promise<McpServerConnection> => {
    const connected = await connectMcpServerInternal(name, config, options);
    return {
        name: connected.name,
        config: connected.config,
        client: connected.client,
        tools: connected.tools,
    };
};

const clearRecoveryTimer = (): void => {
    if (recoveryTimer !== null) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
    }
};

const scheduleRecoveryTimer = (): void => {
    clearRecoveryTimer();
    if (initializing || shutdownController.signal.aborted) return;

    let earliestRetryAt = Number.POSITIVE_INFINITY;
    for (const slot of slots) {
        if (slot.state === 'degraded' && slot.reconnectPromise === null && slot.nextRetryAt > 0) {
            if (slot.nextRetryAt < earliestRetryAt) {
                earliestRetryAt = slot.nextRetryAt;
            }
        }
    }

    if (!Number.isFinite(earliestRetryAt)) return;

    const delayMs = Math.max(0, earliestRetryAt - Date.now());
    const generation = lifecycleGeneration;
    recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        if (generation !== lifecycleGeneration || shutdownController.signal.aborted) return;
        void runBackgroundRecovery(generation);
    }, delayMs);
    recoveryTimer.unref();
};

const runBackgroundRecovery = async (generation: number): Promise<void> => {
    if (generation !== lifecycleGeneration || shutdownController.signal.aborted) return;
    const now = Date.now();
    const dueSlots = slots.filter(
        (slot) =>
            slot.state === 'degraded' &&
            slot.reconnectPromise === null &&
            slot.nextRetryAt > 0 &&
            slot.nextRetryAt <= now
    );
    if (dueSlots.length === 0) {
        scheduleRecoveryTimer();
        return;
    }
    await Promise.allSettled(
        dueSlots.map((slot) => ensureSlotConnected(slot, { ignoreCooldown: true }))
    );
    if (generation === lifecycleGeneration && !shutdownController.signal.aborted) {
        scheduleRecoveryTimer();
    }
};

const detachSlotClientIfCurrent = (
    slot: McpServerSlot,
    targetClient: McpClient,
    reason: string,
    generation: number
): void => {
    // Check instance identity and lifecycle generation so stale closed clients never clobber new ones
    if (generation !== lifecycleGeneration) return;
    if (slot.client !== targetClient) return;

    const previousTransport = slot.transport;
    slot.client = null;
    slot.transport = null;
    slot.state = 'degraded';
    slot.consecutiveFailures = Math.max(1, slot.consecutiveFailures);
    slot.lastError = reason;
    slot.lastDisconnectedAt = new Date().toISOString();
    // No reconnect attempt has failed yet, so allow immediate on-demand reconnect on the next call
    slot.cooldownUntil = 0;
    slot.nextRetryAt = Date.now() + computeBackoffDelayMs(slot.consecutiveFailures, resilienceConfig);

    console.warn(`[mcp] Server "${slot.name}" degraded: ${reason}`);
    void closeClientAndTransport(targetClient, previousTransport);
    scheduleRecoveryTimer();
};

const attachSlotHandlers = (
    slot: McpServerSlot,
    client: McpClient,
    transport: StreamableHTTPClientTransport,
    generation: number
): void => {
    const origClientOnClose = client.onclose;
    client.onclose = () => {
        origClientOnClose?.();
        detachSlotClientIfCurrent(slot, client, 'connection closed', generation);
    };

    const origTransportOnClose = transport.onclose;
    transport.onclose = () => {
        origTransportOnClose?.();
        detachSlotClientIfCurrent(slot, client, 'transport closed', generation);
    };

    const origTransportOnError = transport.onerror;
    transport.onerror = (error: Error) => {
        origTransportOnError?.(error);
        if (!shouldDegradeOnTransportError(error)) return;
        detachSlotClientIfCurrent(slot, client, describeMcpError(error), generation);
    };
};

const ensureSlotConnected = (
    slot: McpServerSlot,
    options: { readonly ignoreCooldown?: boolean } = {}
): Promise<boolean> => {
    if (slot.state === 'connected' && slot.client !== null) {
        return Promise.resolve(true);
    }
    if (slot.reconnectPromise !== null) {
        return slot.reconnectPromise;
    }
    if (shutdownController.signal.aborted) {
        return Promise.resolve(false);
    }
    if (options.ignoreCooldown !== true && Date.now() < slot.cooldownUntil) {
        return Promise.resolve(false);
    }

    const generation = lifecycleGeneration;
    const shutdownSignal = shutdownController.signal;
    const reconnectToken = Symbol('mcp-reconnect');
    slot.state = 'connecting';
    slot.reconnectToken = reconnectToken;

    const promise = (async (): Promise<boolean> => {
        try {
            const connected = await connectMcpServerInternal(slot.name, slot.config, {
                signal: shutdownSignal,
                timeoutMs: resilienceConfig.connectTimeoutMs,
            });
            if (generation !== lifecycleGeneration || shutdownSignal.aborted) {
                await closeClientAndTransport(connected.client, connected.transport);
                return false;
            }
            if (slot.client !== null || slot.transport !== null) {
                await closeClientAndTransport(slot.client, slot.transport);
            }
            slot.client = connected.client;
            slot.transport = connected.transport;
            slot.tools = connected.tools;
            slot.state = 'connected';
            slot.consecutiveFailures = 0;
            slot.nextRetryAt = 0;
            slot.cooldownUntil = 0;
            slot.lastError = null;
            slot.lastConnectedAt = new Date().toISOString();
            attachSlotHandlers(slot, connected.client, connected.transport, generation);
            return true;
        } catch (error) {
            if (generation !== lifecycleGeneration || shutdownSignal.aborted) {
                return false;
            }
            slot.consecutiveFailures += 1;
            const reason = describeMcpError(error);
            slot.lastError = reason;
            slot.lastDisconnectedAt = new Date().toISOString();
            slot.state = 'degraded';
            const delayMs = computeBackoffDelayMs(slot.consecutiveFailures, resilienceConfig);
            const retryAt = Date.now() + delayMs;
            slot.nextRetryAt = retryAt;
            slot.cooldownUntil = retryAt;
            console.error(
                `[mcp] Failed to connect to "${slot.name}" (attempt ${slot.consecutiveFailures}, next retry in ${Math.max(1, Math.round(delayMs / 1000))}s):`,
                reason
            );
            return false;
        } finally {
            if (slot.reconnectToken === reconnectToken) {
                slot.reconnectPromise = null;
                slot.reconnectToken = null;
            }
            if (generation === lifecycleGeneration && !shutdownSignal.aborted) {
                scheduleRecoveryTimer();
            }
        }
    })();

    slot.reconnectPromise = promise;
    return promise;
};

/**
 * Parse MCP_SERVERS environment variable and initialize per-server slots.
 * Servers that fail to connect at startup are retained in degraded state so
 * background recovery or on-demand calls can bring them online later.
 */
export async function initMcpClients(): Promise<void> {
    if (initialized) return;

    const serversJson = process.env.MCP_SERVERS;
    if (!serversJson) {
        console.log('[mcp] No MCP_SERVERS configured');
        initialized = true;
        return;
    }

    const entries = parseMcpServers(serversJson);
    if (entries.length === 0) {
        initialized = true;
        return;
    }

    if (shutdownController.signal.aborted) {
        shutdownController = new AbortController();
    }
    const generation = lifecycleGeneration;

    console.log(
        `[mcp] Initializing ${entries.length} MCP server(s): ${entries.map((entry) => entry.name).join(', ')}`
    );

    slots = entries.map((entry) => ({
        name: entry.name,
        config: entry.config,
        state: 'connecting',
        client: null,
        transport: null,
        tools: [],
        consecutiveFailures: 0,
        nextRetryAt: 0,
        cooldownUntil: 0,
        lastError: null,
        lastConnectedAt: null,
        lastDisconnectedAt: null,
        reconnectPromise: null,
        reconnectToken: null,
    }));
    initialized = true;
    initializing = true;

    try {
        await Promise.allSettled(
            slots.map((slot) => ensureSlotConnected(slot, { ignoreCooldown: true }))
        );
    } finally {
        if (generation === lifecycleGeneration) {
            initializing = false;
        }
    }

    if (generation !== lifecycleGeneration) return;

    scheduleRecoveryTimer();
    const connectedSlots = slots.filter((slot) => slot.state === 'connected');
    const totalTools = connectedSlots.reduce((sum, slot) => sum + slot.tools.length, 0);
    console.log(
        `[mcp] ${connectedSlots.length}/${slots.length} servers connected, ${totalTools} tools available`
    );
}

/**
 * Servers whose tools are currently exposed to models, in MCP_SERVERS order.
 * For Prompt Cache stability, a previously connected server keeps exposing its
 * cached tools while consecutiveFailures < 3, and is excluded once >= 3 or if
 * it has never connected.
 */
export const listMcpServers = (): McpServerInfo[] =>
    slots
        .filter(
            (slot) =>
                slot.state === 'connected' ||
                (slot.tools.length > 0 && slot.consecutiveFailures < MCP_PROMPT_CACHE_FAILURE_THRESHOLD)
        )
        .map(({ name, config, tools }) => ({ name, config, tools }));

/** Health status of every configured MCP server, in MCP_SERVERS order */
export const listMcpServerStatuses = (): McpServerStatus[] =>
    slots.map((slot) => {
        const excludePlatforms = [...(slot.config.excludePlatforms ?? [])];
        return {
            name: slot.name,
            state: slot.state,
            toolCount: slot.tools.length,
            consecutiveFailures: slot.consecutiveFailures,
            lastError: slot.lastError,
            nextRetryAt: slot.nextRetryAt,
            excludePlatforms,
            tools: slot.tools.map((tool) => ({
                name: tool.name,
                description: typeof tool.description === 'string' && tool.description.trim() !== ''
                    ? tool.description.trim()
                    : null,
                excludePlatforms,
            })),
        };
    });

/** One content block as text: non-text blocks leave a placeholder line instead of vanishing */
const renderContentBlock = (block: unknown): string =>
    match(block)
        .with({ type: 'text', text: P.string }, ({ text }) => text)
        .with({ type: 'resource_link', uri: P.string }, ({ uri }) => `[resource link: ${uri}]`)
        .with(
            { type: P.string, mimeType: P.string },
            ({ type, mimeType }) => `[${type} content omitted (${mimeType})]`
        )
        .with({ type: P.string }, ({ type }) => `[${type} content omitted]`)
        .otherwise(() => '[unrecognized content omitted]');

/** Stands in for a tool result without any content */
const NO_CONTENT_PLACEHOLDER = 'Tool returned no content.';

/** A tool result's content blocks as text; empty when there are none */
const renderMcpToolContent = (content: unknown): string => {
    const blocks: unknown[] = Array.isArray(content) ? content : [];
    return blocks.map(renderContentBlock).join('\n');
};

/**
 * Call a tool through a client the caller holds (see connectMcpServer).
 * Transport failures, timeouts and aborts throw; a tool-level failure comes
 * back with isError.
 */
export const callConnectedMcpTool = async (
    client: McpClient,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    options: McpCallOptions = {}
): Promise<McpToolResult> => {
    const result = await client.callTool({ name: toolName, arguments: { ...args } }, undefined, {
        signal: options.signal,
        timeout: options.timeoutMs,
    });
    const text = renderMcpToolContent(result.content);
    const hasContent = text.trim() !== '';
    return {
        content: hasContent ? text : NO_CONTENT_PLACEHOLDER,
        hasContent,
        isError: result.isError === true,
    };
};

/**
 * Call a tool, by its original MCP name, on one of the configured servers.
 * Handles on-demand single-flight reconnects and safe 1x replay on pre-execution
 * failures (such as Streamable-HTTP 404/410 expired sessions).
 */
export const callMcpTool = async (
    serverName: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    options: McpCallOptions = {}
): Promise<McpToolResult> => {
    const slot = slots.find((candidate) => candidate.name === serverName);
    if (!slot) {
        throw new Error(`MCP server "${serverName}" is not connected`);
    }

    const generation = lifecycleGeneration;
    const isCallerAborted = (): boolean => options.signal?.aborted === true;
    const startedAt = Date.now();
    const remainingTimeoutMs = (): number | undefined => {
        if (options.timeoutMs === undefined) return undefined;
        return options.timeoutMs - (Date.now() - startedAt);
    };

    const ensureReadyClient = async (ignoreCooldown: boolean): Promise<McpClient> => {
        if (slot.state === 'connected' && slot.client !== null) {
            return slot.client;
        }
        const now = Date.now();
        if (!ignoreCooldown && slot.reconnectPromise === null && now < slot.cooldownUntil) {
            const remainingSeconds = Math.max(1, Math.ceil((slot.cooldownUntil - now) / 1000));
            const detail = slot.lastError ? ` (${slot.lastError})` : '';
            throw new Error(
                `MCP server "${serverName}" is degraded; retry cooldown ${remainingSeconds}s remaining${detail}`
            );
        }
        const connected = await awaitWithSignalAndTimeout(
            ensureSlotConnected(slot, { ignoreCooldown }),
            options.signal,
            remainingTimeoutMs(),
            `MCP server "${serverName}" reconnect`
        );
        if (!connected || slot.client === null) {
            const detail = slot.lastError ? `: ${slot.lastError}` : '';
            throw new Error(`MCP server "${serverName}" is unavailable${detail}`);
        }
        return slot.client;
    };

    const client = await ensureReadyClient(false);

    try {
        const budgetMs = remainingTimeoutMs();
        if (budgetMs !== undefined && budgetMs <= 0) {
            throw new Error(`MCP tool "${toolName}" on "${serverName}" timed out`);
        }
        return await callConnectedMcpTool(client, toolName, args, {
            signal: options.signal,
            timeoutMs: budgetMs,
        });
    } catch (error) {
        const disposition = classifyMcpCallError(error, isCallerAborted());
        if (disposition === 'none') {
            throw error;
        }

        const reason = describeMcpError(error);
        detachSlotClientIfCurrent(slot, client, reason, generation);

        if (disposition === 'reconnect-no-replay') {
            throw error;
        }

        // Pre-execution failure or expired session (404/410): reconnect once and replay at most once
        if (isCallerAborted()) {
            throw error;
        }
        const budgetBeforeReconnect = remainingTimeoutMs();
        if (budgetBeforeReconnect !== undefined && budgetBeforeReconnect <= 0) {
            throw error;
        }

        console.log(
            `[mcp] Reconnecting "${serverName}" after pre-execution failure (${reason}) and replaying "${toolName}" once`
        );
        let freshClient: McpClient;
        try {
            freshClient = await ensureReadyClient(true);
        } catch {
            throw error;
        }

        const budgetForReplay = remainingTimeoutMs();
        if (isCallerAborted() || (budgetForReplay !== undefined && budgetForReplay <= 0)) {
            throw error;
        }

        try {
            return await callConnectedMcpTool(freshClient, toolName, args, {
                signal: options.signal,
                timeoutMs: budgetForReplay,
            });
        } catch (replayError) {
            const replayDisposition = classifyMcpCallError(replayError, isCallerAborted());
            if (replayDisposition !== 'none') {
                detachSlotClientIfCurrent(slot, freshClient, describeMcpError(replayError), generation);
            }
            throw replayError;
        }
    }
};

/**
 * Shutdown all MCP connections, cancel background recovery, and abort in-flight reconnects.
 */
export async function shutdownMcp(): Promise<void> {
    lifecycleGeneration += 1;
    clearRecoveryTimer();
    shutdownController.abort(new Error('MCP shutdown'));

    const snapshot = slots;
    slots = [];
    initialized = false;
    initializing = false;

    const closeTasks: Promise<unknown>[] = [];
    for (const slot of snapshot) {
        const activeClient = slot.client;
        const activeTransport = slot.transport;
        slot.client = null;
        slot.transport = null;
        if (activeClient !== null || activeTransport !== null) {
            closeTasks.push(closeClientAndTransport(activeClient, activeTransport));
        }
        if (slot.reconnectPromise !== null) {
            closeTasks.push(slot.reconnectPromise);
        }
    }

    await Promise.allSettled(closeTasks);
}
