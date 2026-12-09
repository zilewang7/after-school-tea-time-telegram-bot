/**
 * Offline unit tests for Mini App v2 F0 contracts + F1 data layer
 * (api/, query/, realtime/).
 *
 * Covers:
 * - PanelApiClient auth headers (X-Init-Data never in URL), cookie mode,
 *   error normalization (10 PANEL_ERROR_CODES, detailCode, 409 currentUpdatedAt,
 *   X-Panel-Contract-Version), ETag/If-Match & 304 cache, network/abort handling.
 * - TanStack Query v5 query client defaults, retry policy, ConnectivityStore,
 *   and `scope.id` (`chat-settings:<chatId>`) FIFO serial write queue with
 *   3 rapid concurrent tool toggles + real 409 conflict invalidation & recovery.
 * - RealtimeManager Phase 1-2 `/api/events` 404/501 polling fallback with
 *   happy-dom `document.visibilityState` pause/resume and exponential poll error
 *   backoff, plus Phase 3 SSE frame parser & M1 lifecycle (`reconnect`, `evicted`,
 *   `server.shutdown`, `sync.required`).
 *
 * Run: npx tsx scripts/offline/webapp-v2-query.mts
 */
import { Window } from 'happy-dom';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    PANEL_CONTRACT_VERSION,
    PANEL_CONTRACT_VERSION_HEADER,
    PANEL_ERROR_CODES,
    PANEL_SSE_TOPICS,
    type ChatDetailResponse,
    type ChatSettings,
    type ChatSettingsPatch,
    type ChatSettingsResponse,
    type MeResponse,
    type PanelSseEnvelope,
    type StatusResponse,
    type ToolGroupEntry,
    type ToolOverrides,
} from '../../webapp/src-v2/contracts/index.ts';
import {
    createPanelApiClient,
    formatWeakEtagFromIso,
    isPanelApiError,
    PanelApiError,
    parseEtagTimestampMs,
    type FetchLike,
} from '../../webapp/src-v2/api/index.ts';
import {
    chatSettingsScope,
    createConnectivityStore,
    createPanelQueryClient,
    executeChatSettingsPatch,
    panelQueryKeys,
    shouldRetryPanelQuery,
    toggleToolGroupOverride,
} from '../../webapp/src-v2/query/index.ts';
import {
    createRealtimeManager,
    createSseFrameParser,
    parseSseEnvelope,
    type RealtimeEnvironment,
} from '../../webapp/src-v2/realtime/index.ts';

const jsonResponse = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {}
): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json',
            [PANEL_CONTRACT_VERSION_HEADER]: String(PANEL_CONTRACT_VERSION),
            ...headers,
        },
    });

const headerRecordOf = (headers: HeadersInit | undefined): Record<string, string> => {
    const normalized = new Headers(headers);
    const out: Record<string, string> = {};
    normalized.forEach((value, key) => {
        out[key.toLowerCase()] = value;
    });
    return out;
};

const requestUrlOf = (input: RequestInfo | URL): string => {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.toString();
    return input.url;
};

const buildToolMatrix = (overrides: ToolOverrides | null): ToolGroupEntry[] => {
    const definitions: ReadonlyArray<{ key: ToolGroupEntry['key']; tools: string[]; defaultEnabled: boolean }> = [
        { key: 'history', tools: ['search_history'], defaultEnabled: false },
        { key: 'notepad', tools: ['notepad_read', 'notepad_write'], defaultEnabled: true },
        { key: 'widget', tools: ['render_widget'], defaultEnabled: false },
    ];
    return definitions.map((def) => {
        const override = overrides?.[def.key] ?? null;
        return {
            key: def.key,
            tools: [...def.tools],
            defaultEnabled: def.defaultEnabled,
            override,
            enabled: override ?? def.defaultEnabled,
            reason: null,
            blocked: false,
        };
    });
};

const createSampleChatDetail = (
    chatId: number,
    updatedAt: string,
    overrides: ToolOverrides | null = null,
    paused = false
): ChatDetailResponse => ({
    chat: {
        chatId,
        type: 'supergroup',
        title: `Test Group ${chatId}`,
        username: null,
        access: 'member',
    },
    settings: {
        model: null,
        promptAddendum: null,
        promptTemplateIds: null,
        promptTemplatesAuto: true,
        paused,
        settingsLocked: false,
        toolOverrides: overrides,
        geminiPriority: null,
        thinkingEffort: null,
        richReplies: true,
        notepadReadOnly: false,
        updatedAt,
        updatedBy: 42,
    },
    effectiveModel: 'gemini-3-flash',
    globalDefaultModel: 'gemini-3-flash',
    effectiveGeminiPriority: false,
    globalGeminiPriority: false,
    geminiPriorityCanEnable: true,
    thinkingEffortView: {
        value: null,
        source: 'model-default',
        effectiveDefault: 'medium',
        enabledDefault: true,
        toggle: true,
        options: [
            { value: 'low', label: '低' },
            { value: 'medium', label: '中' },
            { value: 'high', label: '高' },
        ],
        supported: true,
    },
    tools: buildToolMatrix(overrides),
    notepadSummary: {
        count: 0,
        maxEntries: 50,
        pinnedCount: 0,
        toolEnabled: true,
        readOnly: false,
    },
    summary: null,
    recentAudit: [],
});

interface ScheduledTimer {
    readonly id: number;
    readonly runAt: number;
    readonly callback: () => void;
    cancelled: boolean;
}

/** Deterministic virtual timer & clock controller for RealtimeManager tests. */
const createVirtualClock = (startMs = 10_000) => {
    let nowMs = startMs;
    let nextId = 1;
    const timers: ScheduledTimer[] = [];

    const scheduleTimeout = (callback: () => void, delayMs: number): (() => void) => {
        const timer: ScheduledTimer = {
            id: nextId++,
            runAt: nowMs + Math.max(0, delayMs),
            callback,
            cancelled: false,
        };
        timers.push(timer);
        return () => {
            timer.cancelled = true;
        };
    };

    const advanceBy = async (deltaMs: number): Promise<void> => {
        const targetMs = nowMs + deltaMs;
        while (true) {
            let nextTimer: ScheduledTimer | null = null;
            for (const timer of timers) {
                if (timer.cancelled || timer.runAt > targetMs) continue;
                if (nextTimer === null || timer.runAt < nextTimer.runAt || (timer.runAt === nextTimer.runAt && timer.id < nextTimer.id)) {
                    nextTimer = timer;
                }
            }
            if (nextTimer === null) break;
            nowMs = nextTimer.runAt;
            nextTimer.cancelled = true;
            nextTimer.callback();
            await Promise.resolve();
            await Promise.resolve();
        }
        nowMs = targetMs;
    };

    const pendingCount = (): number => timers.filter((timer) => !timer.cancelled).length;

    return {
        now: () => nowMs,
        scheduleTimeout,
        advanceBy,
        pendingCount,
    };
};

const flushMicrotasks = async (turns = 6): Promise<void> => {
    for (let index = 0; index < turns; index += 1) {
        await Promise.resolve();
    }
};

const withHappyDomGlobals = async (
    run: (ctx: {
        win: Window;
        setVisibilityState: (state: 'visible' | 'hidden') => void;
    }) => Promise<void>
): Promise<void> => {
    const win = new Window({ url: 'https://miniapp.example.test/' });
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    let currentVisibility: 'visible' | 'hidden' = 'visible';

    Object.defineProperty(win.document, 'visibilityState', {
        configurable: true,
        get: () => currentVisibility,
    });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document });

    const setVisibilityState = (state: 'visible' | 'hidden'): void => {
        currentVisibility = state;
        win.document.dispatchEvent(new win.Event('visibilitychange'));
    };

    try {
        await run({ win, setVisibilityState });
    } finally {
        if (previousWindow === undefined) {
            Reflect.deleteProperty(globalThis, 'window');
        } else {
            Object.defineProperty(globalThis, 'window', previousWindow);
        }
        if (previousDocument === undefined) {
            Reflect.deleteProperty(globalThis, 'document');
        } else {
            Object.defineProperty(globalThis, 'document', previousDocument);
        }
        win.close();
    }
};

const createSseStreamController = () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            streamController = controller;
        },
    });
    const push = (text: string): void => {
        streamController?.enqueue(encoder.encode(text));
    };
    const close = (): void => {
        try {
            streamController?.close();
        } catch {
            // Stream may already be cancelled/closed
        }
    };
    return { stream, push, close };
};

const results: CaseResult[] = [];

results.push(
    await runCase('PanelApiClient: sends X-Init-Data only in headers, supports browser Cookie mode, and strips auth on public routes', async () => {
        const captured: Array<{ url: string; init: RequestInit | undefined; headers: Record<string, string> }> = [];
        const initDataSecret = 'query_id=AAH123&auth_date=1733650000&hash=deadbeef';

        const sampleMe: MeResponse = {
            user: { id: 7, firstName: 'Alice', lastName: null, username: 'alice' },
            isOwner: true,
            authenticatedBy: 'telegram',
            globalDefaultModel: 'gemini-3-flash',
            models: ['gemini-3-flash'],
            chats: [
                {
                    chatId: -1001,
                    type: 'supergroup',
                    title: 'Alpha',
                    username: null,
                    access: 'member',
                    model: null,
                    modelSource: 'global',
                    paused: false,
                    settingsLocked: false,
                    openIssues: 1,
                    lastActivityAt: '2026-12-08T10:00:00.000Z',
                },
            ],
            startTarget: null,
        };

        const sampleStatus: StatusResponse = {
            serverTime: '2026-12-08T10:00:00.000Z',
            process: null,
            active: [],
            recentErrors: [],
            resumableReplies: 2,
        };

        const fetchImpl: FetchLike = async (input, init) => {
            const url = requestUrlOf(input);
            const headers = headerRecordOf(init?.headers);
            captured.push({ url, init, headers });
            if (url.endsWith('/api/me')) return jsonResponse(sampleMe);
            if (url.endsWith('/api/status')) return jsonResponse(sampleStatus);
            if (url.endsWith('/api/public/web-config')) {
                return jsonResponse({ webLoginEnabled: true, botUsername: 'kon_bot', miniAppUrl: null });
            }
            if (url.includes('/api/events')) {
                return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            return jsonResponse({ ok: true });
        };

        // 1) Telegram mode with initData provider
        const tgClient = createPanelApiClient({
            getInitData: () => initDataSecret,
            fetchImpl,
        });

        const chats = await tgClient.listChats();
        expect(chats.length === 1 && chats[0]?.chatId === -1001, 'listChats unwraps chats from GET /api/me');
        const meReq = captured[0];
        expect(meReq !== undefined, 'captured GET /api/me');
        expect(meReq?.headers['x-init-data'] === initDataSecret, 'X-Init-Data header sent in Telegram mode');
        expect(!meReq?.url.includes('initData') && !meReq?.url.includes('deadbeef'), 'initData never appears in URL');
        expect(meReq?.init?.credentials === 'same-origin', 'credentials: same-origin always set');

        // 2) Public endpoint never sends X-Init-Data
        await tgClient.getWebConfig();
        const webConfigReq = captured[1];
        expect(webConfigReq?.headers['x-init-data'] === undefined, 'public route omits X-Init-Data header');

        // 3) SSE stream carries X-Init-Data and Last-Event-ID strictly in headers
        await tgClient.openEventStream('/api/events?topics=reply', { lastEventId: 'evt-42' });
        const sseReq = captured[2];
        expect(sseReq?.headers['x-init-data'] === initDataSecret, 'SSE stream sends X-Init-Data via header');
        expect(sseReq?.headers['last-event-id'] === 'evt-42', 'SSE stream sends Last-Event-ID header');
        expect(sseReq?.headers['accept'] === 'text/event-stream', 'SSE stream sets text/event-stream Accept header');
        expect(!sseReq?.url.includes('deadbeef') && !sseReq?.url.includes('initData'), 'SSE URL never leaks initData');

        // 4) Browser Cookie mode (getInitData returns null)
        const browserClient = createPanelApiClient({
            getInitData: () => null,
            fetchImpl,
        });
        const status = await browserClient.getStatus();
        expect(status.resumableReplies === 2, 'getStatus decodes resumableReplies');
        const statusReq = captured[3];
        expect(statusReq?.headers['x-init-data'] === undefined, 'browser mode omits X-Init-Data header');
        expect(statusReq?.init?.credentials === 'same-origin', 'browser mode sends same-origin cookies');
    })
);

results.push(
    await runCase('PanelApiClient: normalizes all 10 PanelErrorCodes, detailCode, 409 currentUpdatedAt, contract version, ETag 304, network & abort', async () => {
        // 1) All 10 canonical PANEL_ERROR_CODES + detailCode + currentUpdatedAt + Retry-After
        const observedVersions: number[] = [];
        for (const code of PANEL_ERROR_CODES) {
            const client = createPanelApiClient({
                onContractVersion: (version) => observedVersions.push(version),
                fetchImpl: async () =>
                    jsonResponse(
                        {
                            error: {
                                code,
                                message: `msg:${code}`,
                                detailCode: code === 'conflict' ? 'etag_mismatch' : 'quota_exceeded',
                                currentUpdatedAt: code === 'conflict' ? '2026-12-08T10:15:00.000Z' : undefined,
                            },
                        },
                        code === 'conflict' ? 409 : code === 'rate_limited' ? 429 : 400,
                        {
                            ...(code === 'rate_limited' ? { 'Retry-After': '45' } : {}),
                            [PANEL_CONTRACT_VERSION_HEADER]: '2',
                        }
                    ),
            });

            let caught: unknown = null;
            try {
                await client.getMe();
            } catch (error) {
                caught = error;
            }
            expect(isPanelApiError(caught), `throws PanelApiError for ${code}`);
            if (isPanelApiError(caught)) {
                expect(caught.code === code, `preserves code=${code}`);
                expect(caught.serverMessage === `msg:${code}`, `preserves serverMessage for ${code}`);
                expect(caught.contractVersion === 2, `preserves X-Panel-Contract-Version for ${code}`);
                if (code === 'conflict') {
                    expect(caught.status === 409 && caught.isConflict(), '409 flagged as conflict');
                    expect(caught.detailCode === 'etag_mismatch' && caught.knownDetailCode === 'etag_mismatch', 'preserves detailCode=etag_mismatch');
                    expect(caught.currentUpdatedAt === '2026-12-08T10:15:00.000Z', 'preserves 409 currentUpdatedAt');
                }
                if (code === 'rate_limited') {
                    expect(caught.retryAfterSeconds === 45, 'parses Retry-After header seconds');
                }
            }
        }
        expect(observedVersions.length === PANEL_ERROR_CODES.length, 'onContractVersion fires for every response');

        // 2) Contract version mismatch detection
        const mismatchClient = createPanelApiClient({
            fetchImpl: async () =>
                jsonResponse(
                    { ok: true, startedAt: '2026-12-08T00:00:00Z', version: 'abc', priceTableVersion: '1', catalogVersion: '1', settingsLoaded: true, resumableReplies: 0 },
                    200,
                    { [PANEL_CONTRACT_VERSION_HEADER]: String(PANEL_CONTRACT_VERSION + 1) }
                ),
        });
        await mismatchClient.getHealth();
        expect(mismatchClient.getLastContractVersion() === PANEL_CONTRACT_VERSION + 1, 'tracks latest server contract version');
        expect(mismatchClient.isContractVersionMismatch() === true, 'flags contract version mismatch');

        // 3) Unreachable 503 vs network TypeError vs AbortSignal
        const unreachableClient = createPanelApiClient({
            fetchImpl: async () => new Response('Bad Gateway', { status: 502 }),
        });
        let unreachableErr: unknown = null;
        try {
            await unreachableClient.getMe();
        } catch (error) {
            unreachableErr = error;
        }
        expect(
            isPanelApiError(unreachableErr) && unreachableErr.kind === 'unreachable' && unreachableErr.isRetryableRead(),
            '502 classified as retryable unreachable error'
        );

        const networkClient = createPanelApiClient({
            fetchImpl: async () => {
                throw new TypeError('Failed to fetch');
            },
        });
        let networkErr: unknown = null;
        try {
            await networkClient.getMe();
        } catch (error) {
            networkErr = error;
        }
        expect(
            isPanelApiError(networkErr) && networkErr.kind === 'network' && networkErr.isRetryableRead(),
            'fetch rejection classified as network error'
        );

        const abortController = new AbortController();
        abortController.abort();
        let abortErr: unknown = null;
        try {
            await networkClient.getMe(abortController.signal);
        } catch (error) {
            abortErr = error;
        }
        expect(
            isPanelApiError(abortErr) && abortErr.kind === 'aborted' && !abortErr.isRetryableRead(),
            'pre-aborted signal classified as non-retryable aborted error'
        );

        // 4) ETag helpers & conditional GET 304 cache
        const iso = '2026-12-08T10:00:00.000Z';
        const etag = formatWeakEtagFromIso(iso);
        expect(etag === `W/"${Date.parse(iso)}"`, `formatWeakEtagFromIso matches backend format (got ${etag})`);
        expect(parseEtagTimestampMs(etag) === Date.parse(iso), 'parseEtagTimestampMs round-trips epoch ms');

        let catalogCalls = 0;
        let seenIfNoneMatch: string | undefined;
        const etagClient = createPanelApiClient({
            fetchImpl: async (_input, init) => {
                catalogCalls += 1;
                const headers = headerRecordOf(init?.headers);
                seenIfNoneMatch = headers['if-none-match'];
                if (catalogCalls === 1) {
                    return jsonResponse(
                        {
                            catalogVersion: 'v1',
                            reconciliation: { catalogVersion: 'v1', rows: [], totalDiffs: 0 },
                            models: [],
                        },
                        200,
                        { ETag: 'W/"cat-1"' }
                    );
                }
                return new Response(null, { status: 304, headers: { ETag: 'W/"cat-1"' } });
            },
        });
        const firstCatalog = await etagClient.getModelCatalog(false);
        const secondCatalog = await etagClient.getModelCatalog(false);
        expect(seenIfNoneMatch === 'W/"cat-1"', 'second conditional GET sends If-None-Match');
        expect(
            firstCatalog.catalogVersion === 'v1' && secondCatalog.catalogVersion === 'v1',
            '304 transparently serves cached payload'
        );

        // 5) Issue list query serialization includes q & severity
        let seenIssueUrl = '';
        const issueClient = createPanelApiClient({
            fetchImpl: async (input) => {
                seenIssueUrl = requestUrlOf(input);
                return jsonResponse({
                    issues: [],
                    matched: 0,
                    nextOffset: null,
                    stats: { total: 0, byStatus: { open: 0, triaged: 0, fixed: 0, wontfix: 0, duplicate: 0 } },
                });
            },
        });
        await issueClient.getIssues({ status: 'open', severity: 'high', q: '  etag race  ', offset: 20 });
        expect(
            seenIssueUrl.includes('status=open') &&
                seenIssueUrl.includes('severity=high') &&
                seenIssueUrl.includes('q=etag+race') &&
                seenIssueUrl.includes('offset=20'),
            `getIssues serializes q, severity, status, offset (got ${seenIssueUrl})`
        );
    })
);

results.push(
    await runCase('createPanelQueryClient: never retries 401/403/404/409, retries unreachable/network, and drives ConnectivityStore', async () => {
        const makeHttpError = (status: number): PanelApiError =>
            new PanelApiError({
                kind: 'http',
                status,
                code: status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'rate_limited',
                detailCode: null,
                knownDetailCode: null,
                serverMessage: null,
                currentUpdatedAt: null,
                retryAfterSeconds: null,
                contractVersion: 2,
            });

        for (const nonRetryStatus of [400, 401, 403, 404, 409, 413, 429]) {
            expect(
                shouldRetryPanelQuery(0, makeHttpError(nonRetryStatus)) === false,
                `never retries HTTP ${nonRetryStatus}`
            );
        }

        const unreachableErr = new PanelApiError({
            kind: 'unreachable',
            status: 503,
            code: null,
            detailCode: null,
            knownDetailCode: null,
            serverMessage: null,
            currentUpdatedAt: null,
            retryAfterSeconds: null,
            contractVersion: null,
        });
        expect(shouldRetryPanelQuery(0, unreachableErr, 3) === true, 'retries unreachable on attempt 0');
        expect(shouldRetryPanelQuery(2, unreachableErr, 3) === true, 'retries unreachable on attempt 2');
        expect(shouldRetryPanelQuery(3, unreachableErr, 3) === false, 'stops retrying after maxRetries');

        const connectivityStore = createConnectivityStore();
        const queryClient = createPanelQueryClient({
            connectivityStore,
            maxRetries: 0,
            retryBaseMs: 1,
            retryMaxMs: 1,
        });

        try {
            expect(connectivityStore.getSnapshot().isUnreachable === false, 'starts reachable');
            expect(chatSettingsScope(-10077).id === 'chat-settings:-10077', 'chatSettingsScope builds exact scope id');

            let failFirst = true;
            const fetchStatus = async (): Promise<string> => {
                if (failFirst) {
                    failFirst = false;
                    throw unreachableErr;
                }
                return 'healthy';
            };

            let threw = false;
            try {
                await queryClient.fetchQuery({ queryKey: panelQueryKeys.status(), queryFn: fetchStatus });
            } catch {
                threw = true;
            }
            expect(threw, 'unreachable query rejects when maxRetries=0');
            expect(
                connectivityStore.getSnapshot().isUnreachable === true &&
                    connectivityStore.getSnapshot().bannerMessage !== null,
                'ConnectivityStore enters unreachable state on 503 failure'
            );

            const recovered = await queryClient.fetchQuery({ queryKey: panelQueryKeys.status(), queryFn: fetchStatus });
            expect(recovered === 'healthy', 'subsequent query succeeds');
            expect(connectivityStore.getSnapshot().isUnreachable === false, 'ConnectivityStore clears after recovery');
        } finally {
            queryClient.clear();
        }
    })
);

results.push(
    await runCase('TanStack Query v5 scope.id (chat-settings:<chatId>): 3 rapid concurrent tool toggles serialize FIFO with zero 409s', async () => {
        const chatId = -10042;
        const timestamps = [
            '2026-12-08T10:00:00.000Z',
            '2026-12-08T10:00:01.000Z',
            '2026-12-08T10:00:02.000Z',
            '2026-12-08T10:00:03.000Z',
        ] as const;

        let serverDetail = createSampleChatDetail(chatId, timestamps[0], null);
        let serverRevision = 0;
        let currentInFlight = 0;
        let maxInFlight = 0;
        const receivedOrder: Array<{ expectedUpdatedAt: string | undefined; ifMatch: string | undefined; toolOverrides: ToolOverrides | null | undefined }> = [];
        // Intentionally decreasing latency (35ms -> 15ms -> 5ms) so unserialized requests would collide/reorder!
        const latencies = [35, 15, 5];

        const fetchImpl: FetchLike = async (input, init) => {
            const url = requestUrlOf(input);
            const headers = headerRecordOf(init?.headers);
            if (init?.method === 'PATCH' && url === `/api/chats/${chatId}/settings`) {
                currentInFlight += 1;
                maxInFlight = Math.max(maxInFlight, currentInFlight);
                const callIndex = receivedOrder.length;
                const body: ChatSettingsPatch = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
                receivedOrder.push({
                    expectedUpdatedAt: body.expectedUpdatedAt,
                    ifMatch: headers['if-match'],
                    toolOverrides: body.toolOverrides,
                });

                await new Promise((resolve) => setTimeout(resolve, latencies[callIndex] ?? 5));
                currentInFlight -= 1;

                const expectedEtag = formatWeakEtagFromIso(serverDetail.settings.updatedAt);
                if (body.expectedUpdatedAt !== serverDetail.settings.updatedAt || headers['if-match'] !== expectedEtag) {
                    return jsonResponse(
                        {
                            error: {
                                code: 'conflict',
                                detailCode: 'etag_mismatch',
                                currentUpdatedAt: serverDetail.settings.updatedAt,
                                message: '设置已被他人修改，请刷新后重试',
                            },
                        },
                        409
                    );
                }

                serverRevision += 1;
                const nextUpdatedAt = timestamps[serverRevision] ?? `2026-12-08T10:00:0${serverRevision}.000Z`;
                const nextOverrides = body.toolOverrides === undefined ? serverDetail.settings.toolOverrides : body.toolOverrides;
                const nextSettings: ChatSettings = {
                    ...serverDetail.settings,
                    toolOverrides: nextOverrides,
                    updatedAt: nextUpdatedAt,
                };
                const nextTools = buildToolMatrix(nextOverrides);
                serverDetail = {
                    ...serverDetail,
                    settings: nextSettings,
                    effectiveModel: `gemini-3-flash-r${serverRevision}`,
                    tools: nextTools,
                };
                const responseBody: ChatSettingsResponse = {
                    settings: nextSettings,
                    effectiveModel: serverDetail.effectiveModel,
                    tools: nextTools,
                    thinkingEffortView: serverDetail.thinkingEffortView,
                };
                return jsonResponse(responseBody, 200, {
                    ETag: formatWeakEtagFromIso(nextUpdatedAt) ?? '',
                });
            }
            return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
        };

        const api = createPanelApiClient({ fetchImpl });
        const queryClient = createPanelQueryClient();
        queryClient.setQueryData(panelQueryKeys.chatDetail(chatId), serverDetail);

        try {
            const baseParams = { queryClient, api, chatId };
            const historyMeta = { key: 'history' as const, defaultEnabled: false };
            const notepadMeta = { key: 'notepad' as const, defaultEnabled: true };
            const widgetMeta = { key: 'widget' as const, defaultEnabled: false };

            // Fire 3 rapid concurrent tool toggles simultaneously (no await between clicks!)
            const p1 = executeChatSettingsPatch(baseParams, (current) => ({
                toolOverrides: toggleToolGroupOverride(current?.settings.toolOverrides ?? null, historyMeta, true),
            }));
            const p2 = executeChatSettingsPatch(baseParams, (current) => ({
                toolOverrides: toggleToolGroupOverride(current?.settings.toolOverrides ?? null, notepadMeta, false),
            }));
            const p3 = executeChatSettingsPatch(baseParams, (current) => ({
                toolOverrides: toggleToolGroupOverride(current?.settings.toolOverrides ?? null, widgetMeta, true),
            }));

            const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

            expect(maxInFlight === 1, `mutations strictly serialized with maxInFlight=1 (got ${maxInFlight})`);
            expect(receivedOrder.length === 3, 'all 3 PATCH requests reached server');
            expect(
                receivedOrder[0]?.expectedUpdatedAt === timestamps[0] &&
                    receivedOrder[1]?.expectedUpdatedAt === timestamps[1] &&
                    receivedOrder[2]?.expectedUpdatedAt === timestamps[2],
                `each queued turn automatically carried previous server updatedAt (got ${receivedOrder.map((r) => r.expectedUpdatedAt).join(' -> ')})`
            );
            expect(
                JSON.stringify(receivedOrder[0]?.toolOverrides) === JSON.stringify({ history: true }) &&
                    JSON.stringify(receivedOrder[1]?.toolOverrides) === JSON.stringify({ history: true, notepad: false }) &&
                    JSON.stringify(receivedOrder[2]?.toolOverrides) === JSON.stringify({ history: true, widget: true, notepad: false }),
                `cumulative toolOverrides preserved in strict FIFO order (got ${JSON.stringify(receivedOrder.map((r) => r.toolOverrides))})`
            );
            expect(
                r1.settings.updatedAt === timestamps[1] &&
                    r2.settings.updatedAt === timestamps[2] &&
                    r3.settings.updatedAt === timestamps[3],
                'all 3 mutations succeeded with zero 409 conflicts'
            );

            const finalCache = queryClient.getQueryData<ChatDetailResponse>(panelQueryKeys.chatDetail(chatId));
            expect(finalCache?.settings.updatedAt === timestamps[3], 'cache updatedAt matches final server revision');
            expect(finalCache?.effectiveModel === 'gemini-3-flash-r3', 'cache effectiveModel synced from PATCH response');
            expect(
                finalCache?.tools.find((t) => t.key === 'history')?.enabled === true &&
                    finalCache?.tools.find((t) => t.key === 'notepad')?.enabled === false &&
                    finalCache?.tools.find((t) => t.key === 'widget')?.enabled === true,
                'cache tool matrix reflects all 3 applied toggles'
            );
        } finally {
            queryClient.clear();
        }
    })
);

results.push(
    await runCase('Real 409 conflict: rolls back optimistic state, surfaces detailCode=etag_mismatch + currentUpdatedAt, and invalidates cache', async () => {
        const chatId = -10099;
        const staleUpdatedAt = '2026-12-08T10:00:00.000Z';
        const externalUpdatedAt = '2026-12-08T10:05:00.000Z';

        const initialClientDetail = createSampleChatDetail(chatId, staleUpdatedAt, null, false);
        const latestServerDetail = createSampleChatDetail(chatId, externalUpdatedAt, { history: true }, true);

        let detailGetCount = 0;
        const fetchImpl: FetchLike = async (input, init) => {
            const url = requestUrlOf(input);
            if (init?.method === 'GET' && url === `/api/chats/${chatId}`) {
                detailGetCount += 1;
                return jsonResponse(latestServerDetail);
            }
            if (init?.method === 'PATCH' && url === `/api/chats/${chatId}/settings`) {
                return jsonResponse(
                    {
                        error: {
                            code: 'conflict',
                            detailCode: 'etag_mismatch',
                            currentUpdatedAt: externalUpdatedAt,
                            message: '设置已被他人修改，请刷新后重试',
                        },
                    },
                    409
                );
            }
            return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
        };

        const api = createPanelApiClient({ fetchImpl });
        const queryClient = createPanelQueryClient({ maxRetries: 0 });
        const detailKey = panelQueryKeys.chatDetail(chatId);

        queryClient.setQueryData(detailKey, initialClientDetail);

        const conflicts: PanelApiError[] = [];
        try {
            let caught: unknown = null;
            try {
                await executeChatSettingsPatch(
                    {
                        queryClient,
                        api,
                        chatId,
                        callbacks: {
                            onConflict: (err) => conflicts.push(err),
                        },
                    },
                    { paused: true }
                );
            } catch (error) {
                caught = error;
            }

            expect(isPanelApiError(caught), 'throws PanelApiError on 409');
            if (isPanelApiError(caught)) {
                expect(caught.status === 409 && caught.code === 'conflict', 'error has status=409 and code=conflict');
                expect(caught.detailCode === 'etag_mismatch' && caught.knownDetailCode === 'etag_mismatch', 'error carries detailCode=etag_mismatch');
                expect(caught.currentUpdatedAt === externalUpdatedAt, 'error carries server currentUpdatedAt');
            }
            expect(conflicts.length === 1 && conflicts[0]?.detailCode === 'etag_mismatch', 'onConflict callback invoked with conflict error');

            // Verify rollback happened (optimistic paused=true rolled back to false) AND query was marked invalidated
            const state = queryClient.getQueryState<ChatDetailResponse>(detailKey);
            expect(state?.isInvalidated === true, 'chatDetail query marked invalidated for recovery');
            expect(
                state?.data?.settings.paused === false && state?.data?.settings.updatedAt === staleUpdatedAt,
                'optimistic edit rolled back cleanly before refetch completes'
            );

            // Executing the invalidated query recovers authoritative server state
            const recovered = await queryClient.fetchQuery({
                queryKey: detailKey,
                queryFn: ({ signal }) => api.getChatDetail(chatId, signal),
            });
            expect(detailGetCount === 1, 'GET /api/chats/:chatId executed to recover latest server state');
            expect(
                recovered.settings.updatedAt === externalUpdatedAt && recovered.settings.paused === true,
                'cache hydrated with external member update after 409 recovery'
            );
        } finally {
            queryClient.clear();
        }
    })
);

results.push(
    await runCase('RealtimeManager (happy-dom): /api/events 404/501 falls back to polling, pauses on visibility=hidden, resumes on visible, and backs off on errors', async () => {
        await withHappyDomGlobals(async ({ setVisibilityState }) => {
            const clock = createVirtualClock(10_000);
            let sseProbeCount = 0;

            const api404 = createPanelApiClient({
                fetchImpl: async (input) => {
                    const url = requestUrlOf(input);
                    if (url.startsWith('/api/events')) {
                        sseProbeCount += 1;
                        return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
                    }
                    return jsonResponse({ ok: true });
                },
            });

            const env: Partial<RealtimeEnvironment> = {
                now: clock.now,
                scheduleTimeout: clock.scheduleTimeout,
                random: () => 0.5,
            };

            // Every topic SSE-backed: exercises the transport state machine (hybrid lanes have their own file)
            const manager = createRealtimeManager({
                api: api404,
                sseBackedTopics: PANEL_SSE_TOPICS,
                minResumeGapMs: 1_500,
                unsubscribeDelayMs: 0,
                jitterRatio: 0,
                env,
            });

            const pollTimes: number[] = [];
            let shouldFailNextPolls = 0;

            try {
                const unsubscribe = manager.subscribe({
                    topic: 'reply',
                    chatId: -1001,
                    pollIntervalMs: 2_500,
                    maxPollIntervalMs: 10_000,
                    immediatePoll: false,
                    onPoll: async () => {
                        pollTimes.push(clock.now());
                        if (shouldFailNextPolls > 0) {
                            shouldFailNextPolls -= 1;
                            throw new Error('transient poll error');
                        }
                    },
                });

                await flushMicrotasks();
                expect(sseProbeCount === 1, 'probed /api/events once');
                expect(
                    manager.getSnapshot().state === 'degraded_polling' &&
                        manager.getSnapshot().mode === 'polling' &&
                        manager.getSnapshot().sseAvailable === false,
                    `404 degrades cleanly to polling (state=${manager.getSnapshot().state})`
                );

                // 1) Normal poll fires at +2500ms
                await clock.advanceBy(2_500);
                expect(pollTimes.length === 1 && pollTimes[0] === 12_500, `first poll ran at 12500ms (got ${pollTimes.join(',')})`);

                // 2) Trigger 2 consecutive transient poll errors -> exponential backoff (5000ms -> 10000ms)
                shouldFailNextPolls = 2;
                await clock.advanceBy(2_500); // runs at 15_000 -> fails #1 -> next in 2500 * 2^1 = 5000ms (at 20_000)
                expect(pollTimes.length === 2 && pollTimes[1] === 15_000, 'error poll #1 ran at 15000ms');

                await clock.advanceBy(4_999);
                expect(pollTimes.length === 2, 'backed off: did not poll before +5000ms');

                await clock.advanceBy(1); // runs at 20_000 -> fails #2 -> next in 2500 * 2^2 = 10000ms (at 30_000)
                expect(pollTimes.length === 3 && pollTimes[2] === 20_000, 'error poll #2 ran at 20000ms (+5000ms backoff)');

                await clock.advanceBy(9_999);
                expect(pollTimes.length === 3, 'backed off: did not poll before +10000ms');

                await clock.advanceBy(1); // runs at 30_000 -> succeeds -> resets backoff to 2500ms!
                expect(pollTimes.length === 4 && pollTimes[3] === 30_000, 'recovery poll ran at 30000ms (+10000ms backoff)');

                await clock.advanceBy(2_500); // runs at 32_500 -> confirms backoff reset!
                expect(pollTimes.length === 5 && pollTimes[4] === 32_500, 'backoff reset to 2500ms after success');

                // 3) Hide tab -> pauses immediately with zero polls while hidden
                setVisibilityState('hidden');
                expect(manager.getSnapshot().state === 'paused_hidden', 'transitions to paused_hidden when hidden');
                await clock.advanceBy(60_000);
                expect(pollTimes.length === 5, 'zero polls executed while document.visibilityState === hidden');

                // 4) Show tab -> resumes and immediately refreshes (elapsed 60s >= 1500ms)
                setVisibilityState('visible');
                await flushMicrotasks();
                expect(manager.getSnapshot().state === 'degraded_polling', 'resumes degraded_polling on visible');
                expect(pollTimes.length === 6 && pollTimes[5] === 92_500, 'immediate refresh runs on visibility=visible');

                // 5) Rapid hide/show within minResumeGapMs (1500ms) is debounced
                setVisibilityState('hidden');
                await clock.advanceBy(500);
                setVisibilityState('visible');
                await flushMicrotasks();
                expect(pollTimes.length === 6, 'rapid visible resume debounced within minResumeGapMs');
                await clock.advanceBy(1_000);
                expect(pollTimes.length === 7 && pollTimes[6] === 94_000, 'debounced resume fires once minResumeGapMs elapses');

                unsubscribe();
                expect(manager.getSnapshot().state === 'idle', 'returns to idle when last subscriber unsubscribes');
                expect(sseProbeCount === 1, 'never re-probes /api/events after 404');
            } finally {
                manager.dispose();
            }

            // Also confirm 501 Not Implemented falls back identically
            const api501 = createPanelApiClient({
                fetchImpl: async () => new Response('Not Implemented', { status: 501 }),
            });
            const manager501 = createRealtimeManager({
                api: api501,
                sseBackedTopics: PANEL_SSE_TOPICS,
                unsubscribeDelayMs: 0,
                env,
            });
            try {
                const unsub = manager501.subscribe({
                    topic: 'ops',
                    pollIntervalMs: 5_000,
                    onPoll: () => {},
                });
                await flushMicrotasks();
                expect(
                    manager501.getSnapshot().state === 'degraded_polling' && manager501.getSnapshot().sseAvailable === false,
                    '501 falls back cleanly to degraded_polling'
                );
                unsub();
            } finally {
                manager501.dispose();
            }
            expect(clock.pendingCount() === 0, 'all virtual timers cleaned up on dispose');
        });
    })
);

results.push(
    await runCase('SSE parser & RealtimeManager M1 lifecycle: parses chunked frames, handles reconnect/evicted/server.shutdown/sync.required', async () => {
        // 1) Pure incremental SSE parser tests
        const parser = createSseFrameParser();
        const framesA = parser.push(': ping 1733650000\r\nid: evt-1\r\nevent: reply.lifecycle\r\ndata: {"id":"evt-1",');
        expect(framesA.length === 1 && framesA[0]?.kind === 'comment', 'emits comment heartbeat immediately');
        const framesB = parser.push('"topic":"reply","type":"reply.lifecycle","at":"2026-12-08T10:00:00Z","chatId":-1001,"payload":{"status":"done"}}\r\n\r\n');
        expect(framesB.length === 1 && framesB[0]?.kind === 'event', 'reconstructs event split across chunks');
        const parsedEnv = framesB[0]?.kind === 'event' ? parseSseEnvelope(framesB[0]) : null;
        expect(
            parsedEnv !== null &&
                parsedEnv.id === 'evt-1' &&
                parsedEnv.topic === 'reply' &&
                parsedEnv.chatId === -1001,
            'parseSseEnvelope validates PanelSseEnvelope cleanly'
        );

        // 2) Live SSE lifecycle state machine (M1)
        await withHappyDomGlobals(async ({ setVisibilityState }) => {
            const clock = createVirtualClock(20_000);
            const streams: Array<ReturnType<typeof createSseStreamController>> = [];
            const seenLastEventIds: Array<string | undefined> = [];

            const api = createPanelApiClient({
                getInitData: () => 'auth_date=1&hash=abc',
                fetchImpl: async (input, init) => {
                    const url = requestUrlOf(input);
                    expect(!url.includes('hash=abc'), 'SSE URL never carries initData');
                    const headers = headerRecordOf(init?.headers);
                    seenLastEventIds.push(headers['last-event-id']);
                    const ctrl = createSseStreamController();
                    streams.push(ctrl);
                    return new Response(ctrl.stream, {
                        status: 200,
                        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
                    });
                },
            });

            const manager = createRealtimeManager({
                api,
                sseBackedTopics: PANEL_SSE_TOPICS,
                unsubscribeDelayMs: 0,
                minResumeGapMs: 1_500,
                heartbeatTimeoutMs: 35_000,
                jitterRatio: 0,
                env: {
                    now: clock.now,
                    scheduleTimeout: clock.scheduleTimeout,
                    random: () => 0.5,
                },
            });

            const receivedEvents: PanelSseEnvelope[] = [];
            let syncCount = 0;
            let pollCount = 0;

            try {
                const unsub = manager.subscribe({
                    topic: 'reply',
                    chatId: -1001,
                    pollIntervalMs: 2_000,
                    onEvent: (ev) => receivedEvents.push(ev),
                    onSyncRequired: () => {
                        syncCount += 1;
                    },
                    onPoll: () => {
                        pollCount += 1;
                    },
                });

                await flushMicrotasks();
                expect(manager.getSnapshot().state === 'connected_sse', 'connects to SSE stream');
                expect(streams.length === 1, 'opened first SSE stream');

                // Deliver comment ping + matching event + non-matching chatId event + sync.required
                streams[0]?.push(': ping 20000\n\n');
                streams[0]?.push(
                    'id: 10\nevent: reply.lifecycle\ndata: {"id":"10","topic":"reply","type":"reply.lifecycle","at":"2026-12-08T10:00:00Z","chatId":-1001,"payload":{"firstMessageId":55}}\n\n'
                );
                streams[0]?.push(
                    'id: 11\nevent: reply.lifecycle\ndata: {"id":"11","topic":"reply","type":"reply.lifecycle","at":"2026-12-08T10:00:01Z","chatId":-9999,"payload":{"firstMessageId":99}}\n\n'
                );
                streams[0]?.push('event: sync.required\ndata: {}\n\n');
                await flushMicrotasks();

                expect(receivedEvents.length === 1 && receivedEvents[0]?.id === '10', 'filters SSE events by chatId');
                expect(syncCount === 1, 'dispatches sync.required to subscriber');
                expect(manager.getSnapshot().lastEventId === '11', 'tracks latest event id');

                // `event: reconnect` -> immediate zero-backoff reconnect carrying Last-Event-ID
                streams[0]?.push('event: reconnect\ndata: {}\n\n');
                await flushMicrotasks(10);
                expect(streams.length === 2, 'reconnect opens second SSE stream immediately without backoff');
                expect(seenLastEventIds[1] === '11', `reconnect sends Last-Event-ID=11 (got ${seenLastEventIds[1]})`);

                // `event: server.shutdown` -> waits retryAfterMs without incrementing consecutiveFailures
                streams[1]?.push('event: server.shutdown\ndata: {"retryAfterMs":3000}\n\n');
                await flushMicrotasks(10);
                expect(
                    manager.getSnapshot().state === 'reconnecting' && manager.getSnapshot().consecutiveFailures === 0,
                    'server.shutdown enters reconnecting with 0 error count'
                );
                await clock.advanceBy(2_999);
                expect(streams.length === 2, 'waits full retryAfterMs before reconnecting');
                await clock.advanceBy(1);
                await flushMicrotasks(10);
                expect(streams.length === 3 && manager.getSnapshot().state === 'connected_sse', 'reconnects after server.shutdown retryAfterMs');

                // `event: evicted` -> transitions to evicted_passive (passive polling, NO aggressive SSE reconnect!)
                streams[2]?.push('event: evicted\ndata: {}\n\n');
                await flushMicrotasks(10);
                expect(
                    manager.getSnapshot().state === 'evicted_passive' && manager.getSnapshot().mode === 'polling',
                    'evicted transitions to evicted_passive polling mode'
                );
                await clock.advanceBy(10_000);
                expect(streams.length === 3, 'evicted tab never fights for SSE while active');
                expect(pollCount >= 4, `evicted tab falls back to passive polling (polls=${pollCount})`);

                // Only when tab regains visibility after hiding does it gently re-evaluate SSE
                setVisibilityState('hidden');
                setVisibilityState('visible');
                await clock.advanceBy(1_500);
                await flushMicrotasks(10);
                expect(streams.length === 4 && manager.getSnapshot().state === 'connected_sse', 're-evaluates SSE after visibility return');

                unsub();
                for (const ctrl of streams) ctrl.close();
            } finally {
                manager.dispose();
            }
            expect(clock.pendingCount() === 0, 'all SSE virtual timers cleaned up on dispose');
        });
    })
);

reportResults(results);
