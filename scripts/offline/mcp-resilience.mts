/**
 * Offline cases for MCP client reconnect resilience & /api/status health view
 * (Batch 2 / Sub-design D2).
 *
 * Run: OFFLINE_DEBUG_HANDLES=1 pnpm test:offline mcp-resilience
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    type CaseResult,
} from './harness.mts';
import { startStubServer } from './support/stub-server.mts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const readBody = (request: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    });

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

const waitFor = async (condition: () => boolean, timeoutMs = 3_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (condition()) return true;
        await sleep(15);
    }
    return condition();
};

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

// ---------------------------------------------------------------------------
// Configurable Streamable-HTTP MCP stub (on an OS-assigned port)
// ---------------------------------------------------------------------------

type ConnectMode = 'ok' | 'fail-503' | 'hold';
type CallMode =
    | 'ok'
    | 'tool-error'
    | 'http-400'
    | 'http-401'
    | 'http-403'
    | 'http-404-once'
    | 'http-410-once'
    | 'http-500'
    | 'drop-socket'
    | 'slow';

interface StubController {
    connectMode: ConnectMode;
    callMode: CallMode;
    slowDelayMs: number;
    sessionEpoch: number;
    activeSessionId: string | null;
    initializeCount: number;
    listToolsCount: number;
    toolCallCount: number;
    toolCalls: Array<{ name: string; sessionId: string | undefined; args: unknown }>;
    readonly heldInitializes: Array<() => void>;
    readonly pendingResponses: Set<ServerResponse>;
    reset(): void;
    releaseHeldInitializes(): void;
    abortPendingResponses(): void;
}

const createStubController = (): StubController => {
    const heldInitializes: Array<() => void> = [];
    const pendingResponses = new Set<ServerResponse>();
    const controller: StubController = {
        connectMode: 'ok',
        callMode: 'ok',
        slowDelayMs: 600,
        sessionEpoch: 0,
        activeSessionId: null,
        initializeCount: 0,
        listToolsCount: 0,
        toolCallCount: 0,
        toolCalls: [],
        heldInitializes,
        pendingResponses,
        reset: () => {
            controller.connectMode = 'ok';
            controller.callMode = 'ok';
            controller.slowDelayMs = 600;
            controller.activeSessionId = null;
            controller.initializeCount = 0;
            controller.listToolsCount = 0;
            controller.toolCallCount = 0;
            controller.toolCalls = [];
            controller.releaseHeldInitializes();
            controller.abortPendingResponses();
        },
        releaseHeldInitializes: () => {
            while (heldInitializes.length > 0) {
                const release = heldInitializes.shift();
                release?.();
            }
        },
        abortPendingResponses: () => {
            for (const response of pendingResponses) {
                if (!response.destroyed) {
                    response.destroy();
                }
            }
            pendingResponses.clear();
        },
    };
    return controller;
};

const STUB_TOOLS = [
    {
        name: 'echo_tool',
        description: 'Echoes text back',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
    {
        name: 'slow_tool',
        description: 'Slow tool for timeout testing',
        inputSchema: { type: 'object', properties: {} },
    },
];

const installMcpHandler = (
    stub: Awaited<ReturnType<typeof startStubServer>>,
    state: StubController
): void => {
    stub.handle((request: IncomingMessage, response: ServerResponse) => {
        void (async () => {
            if (request.method === 'DELETE') {
                response.writeHead(200).end();
                return;
            }
            if (request.method !== 'POST') {
                response.writeHead(405).end();
                return;
            }

            const rawBody = await readBody(request);
            if (response.destroyed) return;
            const message = asRecord(JSON.parse(rawBody));
            const method = String(message.method ?? '');
            const params = asRecord(message.params);
            const sessionHeader = request.headers['mcp-session-id'];
            const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;

            // Notifications (no id) accept 202
            if (message.id === undefined) {
                response.writeHead(202).end();
                return;
            }

            if (method === 'initialize') {
                state.initializeCount += 1;
                if (state.connectMode === 'fail-503') {
                    response.writeHead(503, { 'Content-Type': 'text/plain' });
                    response.end('server unavailable');
                    return;
                }
                if (state.connectMode === 'hold') {
                    state.pendingResponses.add(response);
                    response.on('close', () => state.pendingResponses.delete(response));
                    await new Promise<void>((resolve) => {
                        state.heldInitializes.push(resolve);
                        response.once('close', resolve);
                    });
                    state.pendingResponses.delete(response);
                    if (response.destroyed || response.writableEnded) return;
                }
                state.sessionEpoch += 1;
                state.activeSessionId = `session-${state.sessionEpoch}`;
                response.writeHead(200, {
                    'Content-Type': 'application/json',
                    'mcp-session-id': state.activeSessionId,
                });
                response.end(
                    JSON.stringify({
                        jsonrpc: '2.0',
                        id: message.id,
                        result: {
                            protocolVersion: params.protocolVersion,
                            capabilities: { tools: {} },
                            serverInfo: { name: 'stub-mcp', version: '1.0.0' },
                        },
                    })
                );
                return;
            }

            if (method === 'tools/list') {
                state.listToolsCount += 1;
                if (state.connectMode === 'fail-503') {
                    response.writeHead(503, { 'Content-Type': 'text/plain' });
                    response.end('server unavailable');
                    return;
                }
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(
                    JSON.stringify({
                        jsonrpc: '2.0',
                        id: message.id,
                        result: { tools: STUB_TOOLS },
                    })
                );
                return;
            }

            if (method === 'tools/call') {
                const toolName = String(params.name ?? '');
                // Simulate Streamable-HTTP session expiry (404 / 410) BEFORE tool execution
                if (state.callMode === 'http-404-once') {
                    state.callMode = 'ok';
                    response.writeHead(404, { 'Content-Type': 'text/plain' });
                    response.end('session not found');
                    return;
                }
                if (state.callMode === 'http-410-once') {
                    state.callMode = 'ok';
                    response.writeHead(410, { 'Content-Type': 'text/plain' });
                    response.end('session expired');
                    return;
                }
                if (state.activeSessionId !== null && sessionId !== state.activeSessionId) {
                    response.writeHead(404, { 'Content-Type': 'text/plain' });
                    response.end('stale session id');
                    return;
                }
                if (state.callMode === 'http-400') {
                    response.writeHead(400, { 'Content-Type': 'text/plain' });
                    response.end('bad tool request');
                    return;
                }
                if (state.callMode === 'http-401') {
                    response.writeHead(401, { 'Content-Type': 'text/plain' });
                    response.end('unauthorized');
                    return;
                }
                if (state.callMode === 'http-403') {
                    response.writeHead(403, { 'Content-Type': 'text/plain' });
                    response.end('forbidden');
                    return;
                }
                if (state.callMode === 'http-500') {
                    response.writeHead(500, { 'Content-Type': 'text/plain' });
                    response.end('internal server error');
                    return;
                }
                if (state.callMode === 'drop-socket') {
                    request.socket.destroy();
                    return;
                }

                // Tool actually executes here
                state.toolCallCount += 1;
                state.toolCalls.push({ name: toolName, sessionId, args: params.arguments });

                if (state.callMode === 'tool-error') {
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            jsonrpc: '2.0',
                            id: message.id,
                            result: {
                                content: [{ type: 'text', text: 'tool level rejection' }],
                                isError: true,
                            },
                        })
                    );
                    return;
                }

                if (state.callMode === 'slow' || toolName === 'slow_tool') {
                    state.pendingResponses.add(response);
                    const timer = setTimeout(() => {
                        state.pendingResponses.delete(response);
                        if (response.destroyed || response.writableEnded) return;
                        response.writeHead(200, { 'Content-Type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: message.id,
                                result: { content: [{ type: 'text', text: 'slow done' }] },
                            })
                        );
                    }, state.slowDelayMs);
                    timer.unref();
                    response.once('close', () => {
                        clearTimeout(timer);
                        state.pendingResponses.delete(response);
                    });
                    return;
                }

                const argsRecord = asRecord(params.arguments);
                const text = typeof argsRecord.text === 'string' ? argsRecord.text : 'ok';
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(
                    JSON.stringify({
                        jsonrpc: '2.0',
                        id: message.id,
                        result: {
                            content: [{ type: 'text', text: `echo:${text}:${state.activeSessionId ?? ''}` }],
                        },
                    })
                );
                return;
            }

            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(
                JSON.stringify({
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: -32601, message: 'Method not found' },
                })
            );
        })();
    });
};

// ---------------------------------------------------------------------------
// Setup (OS-assigned stub ports before importing src/)
// ---------------------------------------------------------------------------

await setupOfflineDb();

const stubAlpha = await startStubServer();
const stubBeta = await startStubServer();
const alphaState = createStubController();
const betaState = createStubController();
installMcpHandler(stubAlpha, alphaState);
installMcpHandler(stubBeta, betaState);

const mcp = await import('../../src/ai/mcp/index.js');
const { computeBackoffDelayMs } = await import('../../src/ai/mcp/resilience.js');
const { buildProcessStatus } = await import('../../src/panel/views/status-view.js');

const resetCycle = async (
    servers: Record<string, { serverUrl: string }>,
    resilienceOverrides?: Partial<import('../../src/ai/mcp/index.js').McpResilienceConfig>
): Promise<void> => {
    await mcp.shutdownMcp();
    alphaState.reset();
    betaState.reset();
    mcp.configureMcpResilience(
        resilienceOverrides ?? {
            baseBackoffMs: 60,
            maxBackoffMs: 240,
            jitterRatio: 0,
            connectTimeoutMs: 3_000,
        }
    );
    process.env.MCP_SERVERS = JSON.stringify(servers);
};

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const results: CaseResult[] = [];

try {
    results.push(
        await runCase(
            'startup failure retains slot as degraded, enforces cooldown, surfaces in /api/status, and recovers',
            async () => {
                await resetCycle(
                    { alpha: { serverUrl: `${stubAlpha.url}/mcp` }, beta: { serverUrl: `${stubBeta.url}/mcp` } },
                    { baseBackoffMs: 400, maxBackoffMs: 1_200, jitterRatio: 0, connectTimeoutMs: 3_000 }
                );
                alphaState.connectMode = 'fail-503';
                betaState.connectMode = 'ok';

                await captureConsole(() => mcp.initMcpClients());

                // Order preserved in statuses, degraded server retained
                const statuses = mcp.listMcpServerStatuses();
                expect(
                    statuses.map((item) => item.name).join(',') === 'alpha,beta',
                    `slot order preserved (got ${statuses.map((item) => item.name).join(',')})`
                );
                const alphaStatus = statuses[0];
                const betaStatus = statuses[1];
                expect(
                    alphaStatus?.state === 'degraded' &&
                        alphaStatus.toolCount === 0 &&
                        alphaStatus.consecutiveFailures === 1 &&
                        typeof alphaStatus.lastError === 'string' &&
                        alphaStatus.lastError.length > 0 &&
                        alphaStatus.nextRetryAt > Date.now() - 1000,
                    `alpha retained as degraded with nextRetryAt (got ${JSON.stringify(alphaStatus)})`
                );
                expect(
                    betaStatus?.state === 'connected' &&
                        betaStatus.toolCount === 2 &&
                        betaStatus.consecutiveFailures === 0 &&
                        betaStatus.lastError === null &&
                        betaStatus.nextRetryAt === 0,
                    `beta connected cleanly (got ${JSON.stringify(betaStatus)})`
                );

                // Never-connected server excluded from listMcpServers()
                expect(
                    mcp.listMcpServers().map((server) => server.name).join(',') === 'beta',
                    'never-connected server is omitted from listMcpServers()'
                );

                // /api/status surfaces both servers with health metadata
                const processView = buildProcessStatus({ startedAt: new Date(), version: 'test-sha' }, new Date());
                expect(
                    processView.mcpServers.length === 2 &&
                        processView.mcpServers[0]?.name === 'alpha' &&
                        processView.mcpServers[0]?.state === 'degraded' &&
                        processView.mcpServers[0]?.consecutiveFailures === 1 &&
                        typeof processView.mcpServers[0]?.lastError === 'string' &&
                        processView.mcpServers[1]?.name === 'beta' &&
                        processView.mcpServers[1]?.state === 'connected' &&
                        processView.mcpServers[1]?.toolCount === 2,
                    `buildProcessStatus exposes degraded health fields (got ${JSON.stringify(processView.mcpServers)})`
                );

                // Calling during cooldown fast-fails with remaining cooldown seconds
                const cooldownError = await mcp
                    .callMcpTool('alpha', 'echo_tool', { text: 'early' })
                    .then(() => '', (error: Error) => error.message);
                expect(
                    cooldownError.includes('degraded') && /\d+s remaining/.test(cooldownError),
                    `fast-fails during cooldown with remaining seconds (got ${JSON.stringify(cooldownError)})`
                );

                // Bring alpha online: background recoveryTimer brings it up automatically
                alphaState.connectMode = 'ok';
                const recovered = await waitFor(
                    () => mcp.listMcpServerStatuses()[0]?.state === 'connected',
                    2_000
                );
                expect(recovered, 'background recovery brought alpha online');
                expect(
                    mcp.listMcpServers().map((server) => server.name).join(',') === 'alpha,beta',
                    'recovered server re-appears in config order'
                );
                const result = await mcp.callMcpTool('alpha', 'echo_tool', { text: 'back' });
                expect(result.content.startsWith('echo:back:'), `tool works after recovery (got ${result.content})`);
            }
        )
    );

    results.push(
        await runCase(
            'Streamable-HTTP 404/410 session expiry triggers tear-down, single-flight reconnect, and 1x transparent replay',
            async () => {
                await resetCycle({ alpha: { serverUrl: `${stubAlpha.url}/mcp` } });
                await captureConsole(() => mcp.initMcpClients());

                const initialEpoch = alphaState.sessionEpoch;
                const initialInitCount = alphaState.initializeCount;

                // Simulate server restart invalidating the previous MCP session with HTTP 404
                alphaState.callMode = 'http-404-once';
                const { result: replayed404 } = await captureConsole(() =>
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'after-404' })
                );
                expect(
                    !replayed404.isError && replayed404.content === `echo:after-404:session-${initialEpoch + 1}`,
                    `404 reconnected and replayed transparently (got ${replayed404.content})`
                );
                expect(
                    alphaState.initializeCount === initialInitCount + 1 && alphaState.toolCallCount === 1,
                    `exactly 1 reconnect and 1 execution (init=${alphaState.initializeCount}, calls=${alphaState.toolCallCount})`
                );
                expect(
                    mcp.listMcpServerStatuses()[0]?.state === 'connected' &&
                        mcp.listMcpServerStatuses()[0]?.consecutiveFailures === 0,
                    'slot is healthy again after 404 recovery'
                );

                // Also verify HTTP 410 expired session replays once cleanly
                alphaState.callMode = 'http-410-once';
                const { result: replayed410 } = await captureConsole(() =>
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'after-410' })
                );
                expect(
                    !replayed410.isError && replayed410.content === `echo:after-410:session-${initialEpoch + 2}`,
                    `410 reconnected and replayed transparently (got ${replayed410.content})`
                );
                expect(
                    alphaState.initializeCount === initialInitCount + 2 && alphaState.toolCallCount === 2,
                    '410 triggered 1 reconnect and 1 execution'
                );
            }
        )
    );

    results.push(
        await runCase(
            'concurrent calls on degraded server share ONE single-flight reconnect (no reconnect storm)',
            async () => {
                await resetCycle(
                    { alpha: { serverUrl: `${stubAlpha.url}/mcp` } },
                    { baseBackoffMs: 5_000, maxBackoffMs: 60_000, jitterRatio: 0, connectTimeoutMs: 3_000 }
                );
                await captureConsole(() => mcp.initMcpClients());

                // Drop the active connection once so alpha is degraded with immediate on-demand retry eligible
                alphaState.callMode = 'drop-socket';
                await captureConsole(() =>
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'drop' }).catch(() => undefined)
                );
                expect(mcp.listMcpServerStatuses()[0]?.state === 'degraded', 'alpha is degraded after disconnect');

                // Hold initialize so 4 concurrent tool calls overlap on the single-flight reconnect
                alphaState.initializeCount = 0;
                alphaState.listToolsCount = 0;
                alphaState.callMode = 'ok';
                alphaState.connectMode = 'hold';

                const pendingCalls = [
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'c1' }),
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'c2' }),
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'c3' }),
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'c4' }),
                ];

                const arrived = await waitFor(() => alphaState.heldInitializes.length === 1, 1_500);
                expect(arrived, 'the single shared initialize reached the server');
                // Give all 4 callers a tick to join the single-flight promise
                await sleep(30);
                expect(
                    alphaState.initializeCount === 1 && alphaState.heldInitializes.length === 1,
                    `4 concurrent calls produced only 1 initialize (got ${alphaState.initializeCount})`
                );
                expect(
                    mcp.listMcpServerStatuses()[0]?.state === 'connecting',
                    'status reports connecting while single-flight reconnect is in flight'
                );

                // Release the single initialize; all 4 tool calls must succeed
                alphaState.connectMode = 'ok';
                alphaState.releaseHeldInitializes();
                const outputs = await Promise.all(pendingCalls);
                expect(
                    outputs.length === 4 &&
                        outputs.every((output, index) => output.content.startsWith(`echo:c${index + 1}:`)),
                    `all 4 concurrent calls succeeded (${outputs.map((output) => output.content).join(', ')})`
                );
                expect(
                    alphaState.initializeCount === 1 && alphaState.listToolsCount === 1,
                    `only 1 initialize and 1 tools/list across 4 calls (init=${alphaState.initializeCount}, list=${alphaState.listToolsCount})`
                );
            }
        )
    );

    results.push(
        await runCase(
            'post-send timeout does NOT replay (R7), marks degraded, and subsequent call reconnects cleanly',
            async () => {
                await resetCycle(
                    { alpha: { serverUrl: `${stubAlpha.url}/mcp` } },
                    { baseBackoffMs: 5_000, maxBackoffMs: 60_000, jitterRatio: 0, connectTimeoutMs: 3_000 }
                );
                await captureConsole(() => mcp.initMcpClients());

                const initBefore = alphaState.initializeCount;
                alphaState.slowDelayMs = 500;
                const timeoutMessage = await captureConsole(() =>
                    mcp
                        .callMcpTool('alpha', 'slow_tool', {}, { timeoutMs: 100 })
                        .then(() => '', (error: Error) => error.message)
                );
                expect(
                    /time/i.test(timeoutMessage.result),
                    `timed out with timeout error (got ${JSON.stringify(timeoutMessage.result)})`
                );
                expect(
                    alphaState.toolCallCount === 1,
                    `R7: post-send timeout was NEVER replayed (toolCallCount=${alphaState.toolCallCount})`
                );

                const statusAfterTimeout = mcp.listMcpServerStatuses()[0];
                expect(
                    statusAfterTimeout?.state === 'degraded' &&
                        statusAfterTimeout.consecutiveFailures === 1 &&
                        statusAfterTimeout.lastError !== null,
                    `slot marked degraded after timeout (got ${JSON.stringify(statusAfterTimeout)})`
                );

                // Subsequent call refreshes connection immediately on demand and succeeds
                const nextResult = await captureConsole(() =>
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'after-timeout' })
                );
                expect(
                    nextResult.result.content.startsWith('echo:after-timeout:'),
                    `next call reconnected and succeeded (got ${nextResult.result.content})`
                );
                expect(
                    alphaState.initializeCount === initBefore + 1,
                    `fresh session opened for subsequent call (init=${alphaState.initializeCount})`
                );
            }
        )
    );

    results.push(
        await runCase(
            'non-session HTTP 400/401/403, caller abort, and tool isError never trigger reconnect',
            async () => {
                await resetCycle({ alpha: { serverUrl: `${stubAlpha.url}/mcp` } });
                await captureConsole(() => mcp.initMcpClients());

                const initBefore = alphaState.initializeCount;

                // Tool-level isError: true
                alphaState.callMode = 'tool-error';
                const toolErr = await mcp.callMcpTool('alpha', 'echo_tool', { text: 'x' });
                expect(toolErr.isError && toolErr.content === 'tool level rejection', 'isError returned as tool result');

                // Non-session HTTP 400, 401, 403
                for (const mode of ['http-400', 'http-401', 'http-403'] as const) {
                    alphaState.callMode = mode;
                    const threw = await mcp
                        .callMcpTool('alpha', 'echo_tool', { text: mode })
                        .then(() => false, () => true);
                    expect(threw, `${mode} rejected`);
                }

                // Caller abort signal
                alphaState.callMode = 'slow';
                alphaState.slowDelayMs = 800;
                const abortController = new AbortController();
                setTimeout(() => abortController.abort(), 60);
                const aborted = await mcp
                    .callMcpTool('alpha', 'echo_tool', { text: 'aborted' }, { signal: abortController.signal })
                    .then(() => false, () => true);
                expect(aborted, 'caller signal aborted the call');

                // Zero reconnects and slot stayed connected the entire time
                const status = mcp.listMcpServerStatuses()[0];
                expect(
                    alphaState.initializeCount === initBefore &&
                        status?.state === 'connected' &&
                        status.consecutiveFailures === 0,
                    `no reconnect triggered (init=${alphaState.initializeCount} vs ${initBefore}, status=${JSON.stringify(status)})`
                );

                // Subsequent normal call still reuses the exact same session
                alphaState.callMode = 'ok';
                const ok = await mcp.callMcpTool('alpha', 'echo_tool', { text: 'still-healthy' });
                expect(
                    ok.content === `echo:still-healthy:session-${alphaState.sessionEpoch}` &&
                        alphaState.initializeCount === initBefore,
                    'connection remained intact after 4xx/abort/isError'
                );
            }
        )
    );

    results.push(
        await runCase(
            'Prompt Cache stability: <3 consecutive failures keep cached tools; >=3 hide tools until recovered',
            async () => {
                await resetCycle(
                    { alpha: { serverUrl: `${stubAlpha.url}/mcp` } },
                    { baseBackoffMs: 40, maxBackoffMs: 80, jitterRatio: 0, connectTimeoutMs: 3_000 }
                );
                await captureConsole(() => mcp.initMcpClients());
                expect(mcp.listMcpServers()[0]?.tools.length === 2, 'starts with 2 cached tools');

                // Fail connections while inducing disconnects: failure 1 via dropped socket
                alphaState.connectMode = 'fail-503';
                alphaState.callMode = 'drop-socket';
                await captureConsole(() =>
                    mcp.callMcpTool('alpha', 'echo_tool', { text: 'drop' }).catch(() => undefined)
                );

                const after1 = mcp.listMcpServerStatuses()[0];
                expect(
                    after1?.state === 'degraded' && after1.consecutiveFailures === 1,
                    `failure 1 recorded (got ${JSON.stringify(after1)})`
                );
                expect(
                    mcp.listMcpServers().length === 1 && mcp.listMcpServers()[0]?.tools.length === 2,
                    'Prompt Cache kept after 1 failure'
                );

                // Wait for failure 2 via background recovery
                const reached2 = await waitFor(
                    () => (mcp.listMcpServerStatuses()[0]?.consecutiveFailures ?? 0) >= 2,
                    1_000
                );
                expect(reached2, 'reached failure 2');
                if (mcp.listMcpServerStatuses()[0]?.consecutiveFailures === 2) {
                    expect(
                        mcp.listMcpServers().length === 1 && mcp.listMcpServers()[0]?.tools.length === 2,
                        'Prompt Cache still kept at 2 failures (<3)'
                    );
                }

                // Wait for failure 3: tools must now be hidden from listMcpServers()
                const reached3 = await waitFor(
                    () => (mcp.listMcpServerStatuses()[0]?.consecutiveFailures ?? 0) >= 3,
                    1_000
                );
                expect(reached3, 'reached >=3 consecutive failures');
                expect(
                    mcp.listMcpServers().length === 0,
                    `>=3 failures excludes server from listMcpServers() (got ${mcp.listMcpServers().length})`
                );
                expect(
                    mcp.listMcpServerStatuses()[0]?.state === 'degraded',
                    'still visible as degraded in listMcpServerStatuses()'
                );

                // Bring server back online -> recovers and re-exposes tools
                alphaState.connectMode = 'ok';
                alphaState.callMode = 'ok';
                const recovered = await waitFor(
                    () => mcp.listMcpServerStatuses()[0]?.state === 'connected',
                    1_500
                );
                expect(recovered, 'recovered once server returned');
                expect(
                    mcp.listMcpServers().length === 1 &&
                        mcp.listMcpServers()[0]?.tools.length === 2 &&
                        mcp.listMcpServerStatuses()[0]?.consecutiveFailures === 0,
                    'tools re-exposed and failure counter reset after recovery'
                );
            }
        )
    );

    results.push(
        await runCase(
            'exponential backoff follows 5s -> 10s -> 20s -> 40s -> 60s with +/-20% jitter',
            async () => {
                const baseConfig = {
                    baseBackoffMs: 5_000,
                    maxBackoffMs: 60_000,
                    jitterRatio: 0.2,
                    connectTimeoutMs: 10_000,
                };
                const mid = (attempt: number) => computeBackoffDelayMs(attempt, { ...baseConfig, random: () => 0.5 });
                const low = (attempt: number) => computeBackoffDelayMs(attempt, { ...baseConfig, random: () => 0 });
                const high = (attempt: number) => computeBackoffDelayMs(attempt, { ...baseConfig, random: () => 1 });

                expect(
                    [1, 2, 3, 4, 5, 6].map(mid).join(',') === '5000,10000,20000,40000,60000,60000',
                    `midpoint sequence is 5s->10s->20s->40s->60s (got ${[1, 2, 3, 4, 5, 6].map(mid).join(',')})`
                );
                expect(low(1) === 4_000 && high(1) === 6_000, `attempt 1 jitter bounds [4000, 6000] (got [${low(1)}, ${high(1)}])`);
                expect(low(5) === 48_000 && high(5) === 72_000, `cap jitter bounds [48000, 72000] (got [${low(5)}, ${high(5)}])`);
            }
        )
    );

    results.push(
        await runCase(
            'shutdownMcp aborts in-flight reconnects, clears recovery timer, and leaves zero handles',
            async () => {
                await resetCycle(
                    { alpha: { serverUrl: `${stubAlpha.url}/mcp` }, beta: { serverUrl: `${stubBeta.url}/mcp` } },
                    { baseBackoffMs: 10_000, maxBackoffMs: 60_000, jitterRatio: 0, connectTimeoutMs: 10_000 }
                );
                // alpha fails immediately (schedules recoveryTimer); beta hangs in connect
                alphaState.connectMode = 'fail-503';
                betaState.connectMode = 'hold';

                const initPromise = captureConsole(() => mcp.initMcpClients());
                const betaHanging = await waitFor(() => betaState.heldInitializes.length === 1, 1_000);
                expect(betaHanging, 'beta connect is hanging in flight');

                const shutdownStartedAt = Date.now();
                await mcp.shutdownMcp();
                const shutdownElapsedMs = Date.now() - shutdownStartedAt;
                await initPromise;

                expect(
                    shutdownElapsedMs < 500,
                    `shutdownMcp settled quickly within 1s budget (took ${shutdownElapsedMs}ms)`
                );
                expect(
                    mcp.listMcpServers().length === 0 && mcp.listMcpServerStatuses().length === 0,
                    'slots cleared on shutdownMcp()'
                );
            }
        )
    );
} finally {
    await mcp.shutdownMcp();
    mcp.configureMcpResilience();
    alphaState.reset();
    betaState.reset();
    await Promise.all([stubAlpha.close(), stubBeta.close()]);
}

reportResults(results);
