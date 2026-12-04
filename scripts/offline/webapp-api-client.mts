/**
 * Offline unit tests for the Mini App API transport & retry layer:
 * - `webapp/src/api/client.ts` (`createRequester`, `createPublicRequester`, `createTextRequester`)
 * - `webapp/src/api/server-clock.ts` (`recordServerDate`, `serverNowMs`)
 * - `webapp/src/api/failure-messages.ts` (`describeWriteFailure`, `describeReadFailure`,
 *   `describeIssueCreateFailure`, `describeShareFailure`, `describeSpliceFailure`,
 *   `describeExclusionFailure`, `describeExportFailure`, `describeIssueReadFailure`)
 * - `webapp/src/api/get-with-retry.ts` + `webapp/src/api/connectivity.ts`
 *
 * Run: npx tsx scripts/offline/webapp-api-client.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

interface ScheduledTimer {
    readonly id: number;
    readonly delayMs: number;
    readonly callback: () => void;
    cleared: boolean;
}

let nextTimerId = 1;
const scheduledTimers = new Map<number, ScheduledTimer>();

// Minimal window timer stand-in for get-with-retry.ts (uses window.setTimeout / window.clearTimeout)
Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
        setTimeout: (callback: () => void, delayMs = 0): number => {
            const id = nextTimerId++;
            scheduledTimers.set(id, { id, delayMs, callback, cleared: false });
            return id;
        },
        clearTimeout: (id: number): void => {
            const entry = scheduledTimers.get(id);
            if (entry !== undefined) {
                entry.cleared = true;
                scheduledTimers.delete(id);
            }
        },
    },
});

const { createPublicRequester, createRequester, createTextRequester } = await import(
    '../../webapp/src/api/client.ts'
);
const { recordServerDate, serverNowMs } = await import('../../webapp/src/api/server-clock.ts');
const {
    REOPEN_PANEL_MESSAGE,
    describeExclusionFailure,
    describeExportFailure,
    describeIssueCreateFailure,
    describeIssueReadFailure,
    describeReadFailure,
    describeShareFailure,
    describeSpliceFailure,
    describeWriteFailure,
} = await import('../../webapp/src/api/failure-messages.ts');
const { RETRY_DELAY_MS, getWithRetry } = await import('../../webapp/src/api/get-with-retry.ts');
const {
    clearUnreachable,
    getConnectivityBanner,
    markUnreachable,
    subscribeConnectivity,
} = await import('../../webapp/src/api/connectivity.ts');

const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

const withMockFetch = async (
    mock: typeof fetch,
    body: () => Promise<void>
): Promise<void> => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
        await body();
    } finally {
        globalThis.fetch = originalFetch;
    }
};

const withMockNow = async (
    nowFn: () => number,
    body: () => Promise<void>
): Promise<void> => {
    const originalNow = Date.now;
    Date.now = nowFn;
    try {
        await body();
    } finally {
        Date.now = originalNow;
    }
};

const readHeaderRecord = (headers: HeadersInit | undefined): Record<string, string> => {
    if (headers === undefined) return {};
    if (headers instanceof Headers) return Object.fromEntries(headers.entries());
    if (Array.isArray(headers)) return Object.fromEntries(headers);
    return Object.fromEntries(Object.entries(headers));
};

const results: CaseResult[] = [];

results.push(
    await runCase('createRequester / createPublicRequester handle X-Init-Data, JSON body breaks and status classification', async () => {
        const seenRequests: Array<{ url: string; method?: string; headers: Record<string, string>; body?: BodyInit | null; cache?: RequestCache }> = [];

        // 1) Conditional X-Init-Data & Content-Type headers
        await withMockFetch(
            async (input, init) => {
                seenRequests.push({
                    url: String(input),
                    method: init?.method,
                    headers: readHeaderRecord(init?.headers),
                    body: init?.body,
                    cache: init?.cache,
                });
                return new Response(JSON.stringify({ ok: 1 }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            },
            async () => {
                const authed = createRequester('auth_date=1&hash=abc');
                const pub = createPublicRequester();

                const r1 = await authed<{ ok: number }>({ method: 'GET', path: '/api/me' });
                expect(r1.ok && r1.data.ok === 1, 'authed GET parses JSON');
                expect(seenRequests[0]?.headers['X-Init-Data'] === 'auth_date=1&hash=abc', 'authed request carries X-Init-Data');
                expect(seenRequests[0]?.headers['Content-Type'] === undefined, 'bodyless GET omits Content-Type');
                expect(seenRequests[0]?.cache === 'no-store', 'sets cache: no-store');

                const r2 = await pub<{ ok: number }>({ method: 'POST', path: '/api/public', body: { a: 2 } });
                expect(r2.ok, 'public POST succeeds');
                expect(seenRequests[1]?.headers['X-Init-Data'] === undefined, 'public requester omits X-Init-Data');
                expect(seenRequests[1]?.headers['Content-Type'] === 'application/json', 'POST with body sets Content-Type');
                expect(seenRequests[1]?.body === '{"a":2}', 'POST serializes JSON body');
            }
        );

        // 2) fetch rejection and mid-stream truncated JSON body both classify as network
        await withMockFetch(
            async () => {
                throw new TypeError('Failed to fetch');
            },
            async () => {
                const result = await createRequester('tok')({ method: 'POST', path: '/api/write', body: {} });
                expect(!result.ok && result.failure.kind === 'network', 'fetch reject becomes network failure');
            }
        );

        await withMockFetch(
            async () =>
                new Response('{"partial": ', {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                }),
            async () => {
                const result = await createRequester('tok')({ method: 'PATCH', path: '/api/write', body: {} });
                expect(
                    !result.ok && result.failure.kind === 'network',
                    'mid-stream JSON body break classifies as network failure'
                );
            }
        );

        // 3) Unreachable statuses: 502, 503, 520, 521, 522, 523, 530 (HTML proxy vs JSON 503 serverMessage)
        for (const status of [502, 503, 520, 521, 522, 523, 530]) {
            await withMockFetch(
                async () => new Response('<html>Bad Gateway</html>', { status }),
                async () => {
                    const result = await createRequester('tok')({ method: 'GET', path: '/api/me' });
                    expect(
                        !result.ok &&
                            result.failure.kind === 'unreachable' &&
                            result.failure.status === status &&
                            result.failure.serverMessage === null,
                        `HTTP ${status} HTML body becomes unreachable with serverMessage=null`
                    );
                }
            );
        }

        await withMockFetch(
            async () =>
                new Response(JSON.stringify({ error: { code: 'unavailable', message: 'bot 正在重启' } }), {
                    status: 503,
                    headers: { 'Content-Type': 'application/json' },
                }),
            async () => {
                const result = await createRequester('tok')({ method: 'PATCH', path: '/api/settings', body: {} });
                expect(
                    !result.ok &&
                        result.failure.kind === 'unreachable' &&
                        result.failure.status === 503 &&
                        result.failure.serverMessage === 'bot 正在重启',
                    'JSON 503 distinguishes serverMessage from proxy outage'
                );
            }
        );

        // 4) Retry-After valid and invalid parsing + ApiErrorCode parsing
        const retryCases: Array<{ header: string | null; expected: number | null }> = [
            { header: '45', expected: 45 },
            { header: ' 0 ', expected: 0 },
            { header: '9999999', expected: 9999999 },
            { header: '10000000', expected: null }, // > 7 digits
            { header: '-10', expected: null },
            { header: '12.5', expected: null },
            { header: 'Wed, 21 Oct 2026 07:28:00 GMT', expected: null },
            { header: '', expected: null },
            { header: null, expected: null },
        ];
        for (const testCase of retryCases) {
            await withMockFetch(
                async () => {
                    const headers = new Headers({ 'Content-Type': 'application/json' });
                    if (testCase.header !== null) headers.set('Retry-After', testCase.header);
                    return new Response(
                        JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } }),
                        { status: 429, headers }
                    );
                },
                async () => {
                    const result = await createRequester('tok')({ method: 'POST', path: '/api/issues', body: {} });
                    expect(
                        !result.ok &&
                            result.failure.kind === 'http' &&
                            result.failure.status === 429 &&
                            result.failure.retryAfterSeconds === testCase.expected,
                        `Retry-After=${JSON.stringify(testCase.header)} parses as ${String(testCase.expected)}`
                    );
                }
            );
        }

        // Unknown error code and empty message degrade to null
        await withMockFetch(
            async () =>
                new Response(JSON.stringify({ error: { code: 'not_a_real_code', message: '' } }), {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                }),
            async () => {
                const result = await createRequester('tok')({ method: 'POST', path: '/api/x', body: {} });
                expect(
                    !result.ok &&
                        result.failure.kind === 'http' &&
                        result.failure.code === null &&
                        result.failure.message === null,
                    'unknown error code and empty message normalize to null'
                );
            }
        );
    })
);

results.push(
    await runCase('createTextRequester prioritizes filename*=UTF-8, falls back on malformed encoding, and catches stream breaks', async () => {
        // 1) filename*=UTF-8'' wins over plain filename=
        await withMockFetch(
            async () =>
                new Response('# exported', {
                    status: 200,
                    headers: {
                        'Content-Type': 'text/markdown; charset=utf-8',
                        'Content-Disposition': `attachment; filename="fallback.md"; filename*=UTF-8''%E4%BC%9A%E8%AF%9D%201.md`,
                    },
                }),
            async () => {
                const result = await createTextRequester('tok')({ method: 'GET', path: '/api/export' });
                expect(result.ok, 'text export succeeds');
                if (result.ok) {
                    expect(result.text === '# exported', 'returns response text');
                    expect(result.fileName === '会话 1.md', `decodes UTF-8 filename* (got ${JSON.stringify(result.fileName)})`);
                    expect(result.contentType === 'text/markdown; charset=utf-8', 'captures content-type');
                }
            }
        );

        // 2) Malformed percent-encoding in filename*=UTF-8'' falls back to raw encoded string
        await withMockFetch(
            async () =>
                new Response('data', {
                    status: 200,
                    headers: {
                        'Content-Disposition': `attachment; filename*=UTF-8''bad%E0%A4%A.md`,
                    },
                }),
            async () => {
                const result = await createTextRequester('')({ method: 'GET', path: '/api/export' });
                expect(
                    result.ok && result.fileName === 'bad%E0%A4%A.md',
                    `malformed UTF-8 filename* falls back to raw value (got ${result.ok ? JSON.stringify(result.fileName) : 'err'})`
                );
            }
        );

        // 3) Plain quoted filename and absent Content-Disposition
        await withMockFetch(
            async () =>
                new Response('plain', {
                    status: 200,
                    headers: { 'Content-Disposition': 'attachment; filename="chat-42.md"' },
                }),
            async () => {
                const result = await createTextRequester('tok')({ method: 'GET', path: '/api/export' });
                expect(result.ok && result.fileName === 'chat-42.md', 'reads plain filename when filename* absent');
            }
        );

        await withMockFetch(
            async () => new Response('plain', { status: 200 }),
            async () => {
                const result = await createTextRequester('tok')({ method: 'GET', path: '/api/export' });
                expect(result.ok && result.fileName === null, 'absent Content-Disposition yields null fileName');
            }
        );

        // 4) Mid-stream body failure on response.text() classifies as network
        await withMockFetch(
            async () => {
                const brokenStream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.error(new Error('stream aborted mid-download'));
                    },
                });
                return new Response(brokenStream, { status: 200 });
            },
            async () => {
                const result = await createTextRequester('tok')({ method: 'GET', path: '/api/export' });
                expect(!result.ok && result.failure.kind === 'network', 'mid-stream text break classifies as network');
            }
        );
    })
);

results.push(
    await runCase('server-clock tracks Date header offset and guards against invalid Date NaN', async () => {
        const serverTimeMs = Date.parse('2026-12-04T12:00:00.000Z');
        // Device clock is 60s ahead of server
        let deviceNowMs = serverTimeMs + 60_000;

        await withMockNow(
            () => deviceNowMs,
            async () => {
                recordServerDate('Fri, 04 Dec 2026 12:00:00 GMT');
                expect(serverNowMs() === serverTimeMs, 'computes server time when device clock is ahead');

                deviceNowMs += 5_000;
                expect(serverNowMs() === serverTimeMs + 5_000, 'advances with device clock using stored offset');

                // Invalid Date header and null must NOT corrupt skew with NaN
                recordServerDate('not-a-valid-http-date');
                recordServerDate(null);
                expect(Number.isFinite(serverNowMs()), 'invalid Date never yields NaN');
                expect(serverNowMs() === serverTimeMs + 5_000, 'invalid Date leaves prior offset intact');

                // Also verify createRequester calls recordServerDate from response Date header
                await withMockFetch(
                    async () =>
                        new Response(JSON.stringify({ ok: true }), {
                            status: 200,
                            headers: { Date: 'Fri, 04 Dec 2026 12:05:00 GMT' },
                        }),
                    async () => {
                        await createRequester('tok')({ method: 'GET', path: '/api/ping' });
                        expect(
                            serverNowMs() === Date.parse('2026-12-04T12:05:00.000Z'),
                            'createRequester updates server-clock from response Date header'
                        );
                    }
                );
            }
        );
    })
);

results.push(
    await runCase('failure-messages enforces write suggestRefresh boundaries and 429 ceil rounding', async () => {
        // Write suggestRefresh boundaries
        const netWrite = describeWriteFailure({ kind: 'network' });
        expect(netWrite.suggestRefresh === true, 'network write suggests refresh');

        const proxy503 = describeWriteFailure({ kind: 'unreachable', status: 503, serverMessage: null });
        expect(proxy503.suggestRefresh === true, '503 without serverMessage suggests refresh');

        const bot503 = describeWriteFailure({ kind: 'unreachable', status: 503, serverMessage: '面板只读维护中' });
        expect(
            bot503.suggestRefresh === false && bot503.message === '面板只读维护中',
            '503 with serverMessage does NOT suggest refresh and keeps server wording'
        );

        const conflict409 = describeWriteFailure({
            kind: 'http',
            status: 409,
            code: 'conflict',
            message: null,
            retryAfterSeconds: null,
        });
        expect(
            conflict409.suggestRefresh === true && conflict409.message === '设置已被别人修改，请刷新',
            '409 optimistic lock suggests refresh'
        );

        const locked = describeWriteFailure({
            kind: 'http',
            status: 403,
            code: 'locked',
            message: null,
            retryAfterSeconds: null,
        });
        expect(locked.suggestRefresh === true && locked.message === '设置已被机主锁定', 'locked code suggests refresh');

        const timeout504 = describeWriteFailure({
            kind: 'http',
            status: 504,
            code: null,
            message: null,
            retryAfterSeconds: null,
        });
        const timeoutCode = describeWriteFailure({
            kind: 'http',
            status: 500,
            code: 'timeout',
            message: null,
            retryAfterSeconds: null,
        });
        expect(timeout504.suggestRefresh === true && timeoutCode.suggestRefresh === true, '504/timeout suggest refresh');

        const unauth401 = describeWriteFailure({
            kind: 'http',
            status: 401,
            code: 'unauthorized',
            message: null,
            retryAfterSeconds: null,
        });
        expect(
            unauth401.suggestRefresh === false && unauth401.message === REOPEN_PANEL_MESSAGE,
            '401 prompts reopen without refresh'
        );

        const tooLarge413 = describeWriteFailure({
            kind: 'http',
            status: 413,
            code: null,
            message: null,
            retryAfterSeconds: null,
        });
        expect(tooLarge413.suggestRefresh === false, '413 does not suggest refresh');

        const rate429 = describeWriteFailure({
            kind: 'http',
            status: 429,
            code: 'rate_limited',
            message: null,
            retryAfterSeconds: 120,
        });
        expect(rate429.suggestRefresh === false, '429 write does not suggest refresh');

        // describeIssueCreateFailure: 429 ceil & min 1 minute
        const issue429Null = describeIssueCreateFailure({
            kind: 'http',
            status: 429,
            code: 'rate_limited',
            message: null,
            retryAfterSeconds: null,
        });
        expect(issue429Null.message === '提交过于频繁，请稍后再试' && !issue429Null.suggestRefresh, '429 without Retry-After');

        const issue429Zero = describeIssueCreateFailure({
            kind: 'http',
            status: 429,
            code: 'rate_limited',
            message: null,
            retryAfterSeconds: 0,
        });
        expect(issue429Zero.message === '提交过于频繁，请 1 分钟后再试', '429 with 0s clamps to 1 minute');

        const issue429Sixty = describeIssueCreateFailure({
            kind: 'http',
            status: 429,
            code: 'rate_limited',
            message: null,
            retryAfterSeconds: 60,
        });
        expect(issue429Sixty.message === '提交过于频繁，请 1 分钟后再试', '429 with 60s is 1 minute');

        const issue429SixtyOne = describeIssueCreateFailure({
            kind: 'http',
            status: 429,
            code: 'rate_limited',
            message: null,
            retryAfterSeconds: 61,
        });
        expect(issue429SixtyOne.message === '提交过于频繁，请 2 分钟后再试', '429 with 61s ceils to 2 minutes');

        const issueNet = describeIssueCreateFailure({ kind: 'network' });
        expect(
            issueNet.message === '未确认是否已提交，请到 Issue 列表核对' && !issueNet.suggestRefresh,
            'issue create network error points to Issue list'
        );

        // Domain-specific wrappers spot check
        expect(
            describeReadFailure({ kind: 'http', status: 401, code: null, message: null, retryAfterSeconds: null }) ===
                REOPEN_PANEL_MESSAGE,
            'read 401 prompts reopen'
        );
        expect(
            describeShareFailure({ kind: 'http', status: 404, code: null, message: null, retryAfterSeconds: null })
                .suggestRefresh === true,
            'share 404 suggests refresh'
        );
        expect(
            describeIssueReadFailure({ kind: 'http', status: 404, code: null, message: null, retryAfterSeconds: null }) ===
                '找不到这个 issue，或你没有权限查看',
            'issue read 404 uses dedicated message'
        );
        expect(
            describeSpliceFailure({ kind: 'http', status: 404, code: null, message: null, retryAfterSeconds: null })
                .suggestRefresh === true,
            'splice 404 suggests refresh'
        );
        expect(
            describeExclusionFailure({ kind: 'http', status: 400, code: null, message: 'sub-image', retryAfterSeconds: null })
                .message === 'sub-image',
            'exclusion 400 preserves server message'
        );
        expect(
            describeExportFailure({ kind: 'http', status: 413, code: null, message: null, retryAfterSeconds: null }) ===
                '会话太大，导出超过 5 MB',
            'export 413 explains 5 MB cap'
        );
    })
);

results.push(
    await runCase('getWithRetry aborts cleanly during retry wait and connectivity refcounts concurrent GETs', async () => {
        scheduledTimers.clear();
        const notifications: Array<string | null> = [];
        const unsubscribe = subscribeConnectivity(() => {
            notifications.push(getConnectivityBanner());
        });

        try {
            // 1) AbortSignal during retry wait returns null immediately, clears timer, releases token
            const abortController = new AbortController();
            let attempts = 0;
            const abortedPromise = getWithRetry(async () => {
                attempts += 1;
                return { ok: false, failure: { kind: 'network' } };
            }, abortController.signal);

            await flushMicrotasks();
            expect(attempts === 1, 'ran initial attempt');
            expect(getConnectivityBanner() === 'bot 不可达，5 秒后重试', 'offline banner shown during wait');
            expect(scheduledTimers.size === 1, 'one retry timer scheduled');
            const timerEntry = [...scheduledTimers.values()][0];
            expect(timerEntry?.delayMs === RETRY_DELAY_MS, 'timer scheduled for RETRY_DELAY_MS');

            abortController.abort();
            const abortedResult = await abortedPromise;
            expect(abortedResult === null, 'aborted retry returns null immediately');
            expect(scheduledTimers.size === 0, 'abort cleared pending retry timer');
            expect(getConnectivityBanner() === null, 'abort released connectivity token (no stuck banner)');

            // 2) Non-retriable HTTP error returns immediately with no retry and no banner
            const httpErrResult = await getWithRetry(
                async () => ({
                    ok: false,
                    failure: { kind: 'http', status: 403, code: 'forbidden', message: 'nope', retryAfterSeconds: null },
                }),
                new AbortController().signal
            );
            expect(
                httpErrResult !== null && !httpErrResult.ok && httpErrResult.failure.kind === 'http',
                '403 returns immediately without retry'
            );
            expect(scheduledTimers.size === 0 && getConnectivityBanner() === null, '403 schedules no timer or banner');

            // 3) Multi-concurrent GET refcounting: A and B both unreachable; A resolves -> B keeps banner;
            //    B aborts -> banner clears.
            const controllerA = new AbortController();
            const controllerB = new AbortController();
            let attemptsA = 0;
            const promiseA = getWithRetry(async () => {
                attemptsA += 1;
                if (attemptsA === 1) {
                    return { ok: false, failure: { kind: 'unreachable', status: 503, serverMessage: '维护中' } };
                }
                return { ok: true, data: 'recovered-A' };
            }, controllerA.signal);

            const promiseB = getWithRetry(async () => {
                return { ok: false, failure: { kind: 'network' } };
            }, controllerB.signal);

            await flushMicrotasks();
            expect(scheduledTimers.size === 2, 'both concurrent GETs scheduled retry timers');
            expect(getConnectivityBanner() === '维护中，5 秒后重试', 'banner shows first pending GET message');

            // Fire only A's timer so A succeeds while B is still waiting
            const [timerA] = [...scheduledTimers.values()];
            if (timerA !== undefined) {
                scheduledTimers.delete(timerA.id);
                timerA.callback();
            }
            const resultA = await promiseA;
            expect(resultA !== null && resultA.ok && resultA.data === 'recovered-A', 'GET A succeeded on retry');
            expect(
                getConnectivityBanner() === 'bot 不可达，5 秒后重试',
                `banner stays active with GET B message after GET A clears (got ${JSON.stringify(getConnectivityBanner())})`
            );

            // Now abort GET B -> banner clears completely
            controllerB.abort();
            const resultB = await promiseB;
            expect(resultB === null, 'GET B returns null on abort');
            expect(getConnectivityBanner() === null, 'banner clears once last concurrent GET finishes');
            expect(scheduledTimers.size === 0, 'all retry timers cleaned up');

            // Direct connectivity token refcount sanity check (clearUnreachable idempotency)
            const t1 = Symbol('t1');
            const t2 = Symbol('t2');
            markUnreachable(t1, 'msg-1');
            markUnreachable(t2, 'msg-2');
            expect(getConnectivityBanner() === 'msg-1', 'first token message wins');
            clearUnreachable(t1);
            expect(getConnectivityBanner() === 'msg-2', 'falls through to second token');
            const countBeforeNoop = notifications.length;
            clearUnreachable(t1);
            expect(notifications.length === countBeforeNoop, 'clearing unknown token does not re-notify');
            clearUnreachable(t2);
            expect(getConnectivityBanner() === null, 'clearing last token restores null');
        } finally {
            unsubscribe();
        }
    })
);

reportResults(results);
