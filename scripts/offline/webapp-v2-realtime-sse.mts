/**
 * Offline tests for the Mini App v2 RealtimeManager against `GET /api/events`
 * (fetch + ReadableStream through PanelApiClient, virtual clock, fake visibility).
 *
 * Covers envelope dispatch by topic/chatId, Last-Event-ID on reconnect, the 35 s
 * heartbeat watchdog (also bounding a request that never answers), `evicted`,
 * `reconnect`, `server.shutdown`, `sync.required` topic filtering, 503
 * feature_disabled / 429 / 401 / 403 polling fallback without hammering,
 * consecutive failures -> degraded polling + recovery probe, the SSE-backed-topic
 * hybrid (reply keeps polling while studio holds SSE; no SSE for reply-only),
 * event-only subscribers, and an inert idle manager (no listeners, no timers).
 *
 * Run: npx tsx scripts/offline/webapp-v2-realtime-sse.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { PANEL_CONTRACT_VERSION, PANEL_CONTRACT_VERSION_HEADER, type PanelSseEnvelope } from '../../webapp/src-v2/contracts/index.ts';
import { createPanelApiClient } from '../../webapp/src-v2/api/index.ts';
import {
    createRealtimeManager,
    SSE_BACKED_TOPICS,
    type RealtimeManager,
    type RealtimeManagerOptions,
} from '../../webapp/src-v2/realtime/index.ts';

interface ScheduledTimer {
    readonly id: number;
    readonly runAt: number;
    readonly callback: () => void;
    cancelled: boolean;
}

const flushMicrotasks = async (turns = 12): Promise<void> => {
    for (let index = 0; index < turns; index += 1) {
        await Promise.resolve();
    }
};

/** Virtual clock plus fake document visibility / online listeners for the manager env. */
const createFakeEnvironment = (startMs = 100_000) => {
    let nowMs = startMs;
    let nextId = 1;
    let visible = true;
    const timers: ScheduledTimer[] = [];
    const visibilityListeners = new Set<() => void>();
    const onlineListeners = new Set<() => void>();

    const scheduleTimeout = (callback: () => void, delayMs: number): (() => void) => {
        const timer: ScheduledTimer = { id: nextId++, runAt: nowMs + Math.max(0, delayMs), callback, cancelled: false };
        timers.push(timer);
        return () => {
            timer.cancelled = true;
        };
    };

    const advanceBy = async (deltaMs: number): Promise<void> => {
        const targetMs = nowMs + deltaMs;
        while (true) {
            let next: ScheduledTimer | null = null;
            for (const timer of timers) {
                if (timer.cancelled || timer.runAt > targetMs) continue;
                if (next === null || timer.runAt < next.runAt || (timer.runAt === next.runAt && timer.id < next.id)) {
                    next = timer;
                }
            }
            if (next === null) break;
            nowMs = next.runAt;
            next.cancelled = true;
            next.callback();
            await flushMicrotasks();
        }
        nowMs = targetMs;
        await flushMicrotasks();
    };

    const setVisible = (nextVisible: boolean): void => {
        visible = nextVisible;
        for (const listener of Array.from(visibilityListeners)) listener();
    };

    return {
        env: {
            now: () => nowMs,
            isVisible: () => visible,
            subscribeVisibility: (listener: () => void) => {
                visibilityListeners.add(listener);
                return () => visibilityListeners.delete(listener);
            },
            subscribeOnline: (listener: () => void) => {
                onlineListeners.add(listener);
                return () => onlineListeners.delete(listener);
            },
            scheduleTimeout,
            random: () => 0.5,
        },
        now: () => nowMs,
        advanceBy,
        setVisible,
        goOnline: () => {
            for (const listener of Array.from(onlineListeners)) listener();
        },
        pendingTimers: () => timers.filter((timer) => !timer.cancelled).length,
        listenerCount: () => visibilityListeners.size + onlineListeners.size,
    };
};

const jsonResponse = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json',
            [PANEL_CONTRACT_VERSION_HEADER]: String(PANEL_CONTRACT_VERSION),
            ...headers,
        },
    });

interface EventsRequest {
    readonly url: string;
    readonly lastEventId: string | null;
    readonly push: (text: string) => void;
    readonly close: () => void;
}

type EventsResponder = (request: EventsRequest, index: number) => Response | Promise<Response> | 'stream';

/** Fake `/api/events` server: every request gets its own stream unless the responder answers. */
const createEventsServer = (responder: EventsResponder = () => 'stream') => {
    const requests: EventsRequest[] = [];
    const encoder = new TextEncoder();
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        let closed = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controllerRef = controller;
            },
            cancel() {
                closed = true;
            },
        });
        const request: EventsRequest = {
            url,
            lastEventId: headers.get('Last-Event-ID'),
            push: (text) => {
                if (!closed) controllerRef?.enqueue(encoder.encode(text));
            },
            close: () => {
                if (closed) return;
                closed = true;
                controllerRef?.close();
            },
        };
        requests.push(request);
        const answer = await responder(request, requests.length - 1);
        if (answer !== 'stream') return answer;
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    };
    return {
        requests,
        api: createPanelApiClient({ fetchImpl, getInitData: () => 'auth_date=1&hash=abc' }),
        closeAll: () => {
            for (const request of requests) request.close();
        },
    };
};

const envelopeFrame = (id: string, topic: string, type: string, chatId: number | null, payload: unknown): string =>
    `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, topic, type, at: '2026-12-09T10:00:00.000Z', chatId, payload })}\n\n`;

const buildManager = (
    server: ReturnType<typeof createEventsServer>,
    fake: ReturnType<typeof createFakeEnvironment>,
    overrides: Partial<RealtimeManagerOptions> = {}
): RealtimeManager =>
    createRealtimeManager({
        api: server.api,
        unsubscribeDelayMs: 0,
        jitterRatio: 0,
        env: fake.env,
        ...overrides,
    });

const results: CaseResult[] = [];

results.push(
    await runCase('dispatches envelopes by topic/chatId, filters sync.required by topics, reconnects with Last-Event-ID', async () => {
        const fake = createFakeEnvironment();
        const server = createEventsServer();
        const manager = buildManager(server, fake);
        const studioEvents: PanelSseEnvelope[] = [];
        let studioSyncs = 0;
        let replySyncs = 0;
        try {
            expect(
                SSE_BACKED_TOPICS.length === 4 &&
                    SSE_BACKED_TOPICS.includes('reply') &&
                    SSE_BACKED_TOPICS.includes('task') &&
                    SSE_BACKED_TOPICS.includes('studio') &&
                    SSE_BACKED_TOPICS.includes('ops'),
                `all four live topics are SSE-backed by default (got ${JSON.stringify(SSE_BACKED_TOPICS)})`
            );
            const offStudio = manager.subscribe({
                topic: 'studio',
                chatId: -100,
                pollIntervalMs: 4_000,
                onPoll: () => {},
                onEvent: (envelope) => studioEvents.push(envelope),
                onSyncRequired: () => {
                    studioSyncs += 1;
                },
            });
            const offReply = manager.subscribe({
                topic: 'reply',
                chatId: -100,
                pollIntervalMs: 0,
                onPoll: () => {},
                onSyncRequired: () => {
                    replySyncs += 1;
                },
            });
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'connected_sse', `connected (state=${manager.getSnapshot().state})`);
            expect(server.requests.length === 1, 'subscriptions made in one tick share a single request');
            const lastRequest = server.requests.at(-1);
            expect(
                lastRequest?.url === '/api/events?topics=reply%2Cstudio&chatId=-100',
                `topics query lists every subscribed topic with the shared chatId (got ${lastRequest?.url})`
            );
            expect(!(lastRequest?.url ?? '').includes('hash='), 'initData never in the SSE URL');

            lastRequest?.push(': ping 1\n\n');
            lastRequest?.push(envelopeFrame('e-1', 'studio', 'studio.job', -100, { jobId: 'j1', status: 'running' }));
            lastRequest?.push(envelopeFrame('e-2', 'studio', 'studio.job', -999, { jobId: 'j2', status: 'running' }));
            lastRequest?.push(envelopeFrame('e-3', 'task', 'task.changed', -100, { taskId: 1 }));
            lastRequest?.push('event: sync.required\ndata: {"reason":"buffer_evicted","topics":["reply"]}\n\n');
            await flushMicrotasks();
            expect(studioEvents.length === 1 && studioEvents[0]?.id === 'e-1', 'only the matching topic + chatId reaches the subscriber');
            expect(replySyncs === 1 && studioSyncs === 0, 'sync.required only refreshes the named topics');
            expect(manager.getSnapshot().lastEventId === 'e-3', 'tracks the latest event id');

            lastRequest?.push('event: sync.required\ndata: {}\n\n');
            await flushMicrotasks();
            expect(replySyncs === 2 && studioSyncs === 1, 'sync.required without topics refreshes everyone');

            lastRequest?.push('event: reconnect\ndata: {"reason":"max_lifetime"}\n\n');
            await flushMicrotasks();
            expect(server.requests.length === 2, 'reconnect opens a new stream at once');
            expect(server.requests[1]?.lastEventId === 'e-3', `sends Last-Event-ID (got ${server.requests[1]?.lastEventId})`);
            expect(manager.getSnapshot().state === 'connected_sse', 'connected again after reconnect');

            offReply();
            offStudio();
            expect(manager.getSnapshot().state === 'idle', 'idle after the last unsubscribe');
        } finally {
            manager.dispose();
            server.closeAll();
        }
        expect(fake.pendingTimers() === 0, 'no timer left');
    })
);

results.push(
    await runCase('35 s heartbeat watchdog: pings keep the stream, silence or a hanging request reconnects with backoff', async () => {
        const fake = createFakeEnvironment();
        let hangSecondRequest = true;
        const server = createEventsServer((_request, index) =>
            index === 1 && hangSecondRequest ? new Promise<Response>(() => {}) : 'stream'
        );
        const manager = buildManager(server, fake);
        try {
            const off = manager.subscribe({ topic: 'studio', pollIntervalMs: 4_000, onPoll: () => {} });
            await flushMicrotasks();
            const first = server.requests[0];
            first?.push(envelopeFrame('s-1', 'studio', 'studio.job', -1, {}));
            await flushMicrotasks();
            await fake.advanceBy(20_000);
            first?.push(': ping\n\n');
            await flushMicrotasks();
            await fake.advanceBy(34_000);
            expect(manager.getSnapshot().state === 'connected_sse', 'a ping 20 s in keeps the stream past 35 s from connect');
            expect(server.requests.length === 1, 'no reconnect while pings arrive');

            await fake.advanceBy(1_000);
            expect(
                manager.getSnapshot().state === 'reconnecting' && manager.getSnapshot().consecutiveFailures === 1,
                `35 s of silence counts one failure (state=${manager.getSnapshot().state})`
            );
            await fake.advanceBy(1_000);
            expect(server.requests.length === 2, 'reconnects after 1 s backoff');
            expect(server.requests[1]?.lastEventId === 's-1', 'reconnect resumes from the last event id');
            expect(manager.getSnapshot().state === 'connecting', 'second request still pending');

            hangSecondRequest = false;
            await fake.advanceBy(35_000);
            expect(manager.getSnapshot().consecutiveFailures === 2, 'the watchdog also aborts a request that never answers');
            await fake.advanceBy(2_000);
            expect(server.requests.length === 3 && manager.getSnapshot().state === 'connected_sse', 'second backoff (2 s) reconnects');
            expect(manager.getSnapshot().consecutiveFailures === 0, 'a successful connect resets the failure count');
            off();
        } finally {
            manager.dispose();
            server.closeAll();
        }
        expect(fake.pendingTimers() === 0, 'no timer left');
    })
);

results.push(
    await runCase('evicted -> passive polling without fighting; server.shutdown waits retryAfterMs; online re-probe only when degraded', async () => {
        const fake = createFakeEnvironment();
        const server = createEventsServer();
        const manager = buildManager(server, fake, { minResumeGapMs: 1_500 });
        let polls = 0;
        try {
            const off = manager.subscribe({
                topic: 'studio',
                pollIntervalMs: 3_000,
                onPoll: () => {
                    polls += 1;
                },
            });
            await flushMicrotasks();
            server.requests[0]?.push('event: server.shutdown\ndata: {"retryAfterMs":4000}\n\n');
            await flushMicrotasks();
            expect(
                manager.getSnapshot().state === 'reconnecting' && manager.getSnapshot().consecutiveFailures === 0,
                'server.shutdown is not counted as a failure'
            );
            await fake.advanceBy(3_999);
            expect(server.requests.length === 1, 'waits the full retryAfterMs');
            await fake.advanceBy(1);
            expect(server.requests.length === 2 && manager.getSnapshot().state === 'connected_sse', 'reconnects after retryAfterMs');
            expect(polls === 0, 'an SSE-backed subscriber does not poll while connected');

            server.requests[1]?.push('event: evicted\ndata: {"reason":"connection_limit_exceeded"}\n\n');
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'evicted_passive', 'evicted -> evicted_passive');
            await fake.advanceBy(9_000);
            expect(polls === 3, `polls every 3 s while evicted (polls=${polls})`);
            fake.goOnline();
            await fake.advanceBy(60_000);
            expect(server.requests.length === 2, 'an evicted tab never reopens SSE while it stays visible');

            fake.setVisible(false);
            fake.setVisible(true);
            await fake.advanceBy(1_500);
            expect(server.requests.length === 3 && manager.getSnapshot().state === 'connected_sse', 'regaining visibility re-evaluates SSE');
            off();
        } finally {
            manager.dispose();
            server.closeAll();
        }
        expect(fake.pendingTimers() === 0, 'no timer left');
    })
);

results.push(
    await runCase('503 feature_disabled, 429, 401, 403 fall back to polling at once and only probe again slowly', async () => {
        const scenarios: ReadonlyArray<{ readonly label: string; readonly response: () => Response }> = [
            {
                label: '503 feature_disabled',
                response: () =>
                    jsonResponse({ error: { code: 'internal', message: '实时事件流暂不可用', detailCode: 'feature_disabled' } }, 503),
            },
            {
                label: '429 sse_limit_reached',
                response: () =>
                    jsonResponse(
                        { error: { code: 'rate_limited', message: 'limit', detailCode: 'sse_limit_reached' } },
                        429,
                        { 'Retry-After': '5' }
                    ),
            },
            { label: '401', response: () => jsonResponse({ error: { code: 'unauthorized', message: 'no' } }, 401) },
            { label: '403', response: () => jsonResponse({ error: { code: 'forbidden', message: 'no' } }, 403) },
        ];
        for (const scenario of scenarios) {
            const fake = createFakeEnvironment();
            let refuse = true;
            const server = createEventsServer(() => (refuse ? scenario.response() : 'stream'));
            const manager = buildManager(server, fake, { sseRecoveryProbeMs: 300_000 });
            let polls = 0;
            try {
                const off = manager.subscribe({
                    topic: 'studio',
                    pollIntervalMs: 5_000,
                    immediatePoll: true,
                    onPoll: () => {
                        polls += 1;
                    },
                });
                await flushMicrotasks();
                const snapshot = manager.getSnapshot();
                expect(
                    snapshot.state === 'degraded_polling' && snapshot.sseAvailable,
                    `${scenario.label}: degraded polling at once, SSE still considered available (state=${snapshot.state})`
                );
                expect(polls === 1, `${scenario.label}: immediate poll on fallback`);
                await fake.advanceBy(299_000);
                expect(server.requests.length === 1, `${scenario.label}: no SSE request for ~5 min (got ${server.requests.length})`);
                expect(polls === 60, `${scenario.label}: kept polling every 5 s (polls=${polls})`);
                refuse = false;
                await fake.advanceBy(1_000);
                expect(
                    server.requests.length === 2 && manager.getSnapshot().state === 'connected_sse',
                    `${scenario.label}: slow recovery probe reconnects`
                );
                const pollsAtReconnect = polls;
                await fake.advanceBy(20_000);
                expect(polls === pollsAtReconnect, `${scenario.label}: polling stops once SSE is back`);
                off();
            } finally {
                manager.dispose();
                server.closeAll();
            }
            expect(fake.pendingTimers() === 0, `${scenario.label}: no timer left`);
        }

        // A bare 503 (proxy while the bot restarts) is transient: backoff reconnect, not polling
        const fake = createFakeEnvironment();
        const server = createEventsServer((_request, index) =>
            index === 0 ? new Response('Service Unavailable', { status: 503 }) : 'stream'
        );
        const manager = buildManager(server, fake);
        try {
            const off = manager.subscribe({ topic: 'studio', pollIntervalMs: 5_000, onPoll: () => {} });
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'reconnecting', 'bare 503 -> reconnecting with backoff');
            await fake.advanceBy(1_000);
            expect(manager.getSnapshot().state === 'connected_sse', 'reconnected after 1 s');
            off();
        } finally {
            manager.dispose();
            server.closeAll();
        }
    })
);

results.push(
    await runCase('consecutive failures degrade to polling with a recovery probe; 404 is permanent', async () => {
        const fake = createFakeEnvironment();
        let failing = true;
        const server = createEventsServer(() => {
            if (failing) throw new TypeError('network down');
            return 'stream';
        });
        const manager = buildManager(server, fake, { sseDegradeThreshold: 3, sseRecoveryProbeMs: 120_000 });
        let polls = 0;
        try {
            const off = manager.subscribe({
                topic: 'studio',
                pollIntervalMs: 10_000,
                onPoll: () => {
                    polls += 1;
                },
            });
            await flushMicrotasks();
            expect(manager.getSnapshot().consecutiveFailures === 1, 'first network failure counted');
            await fake.advanceBy(1_000);
            await fake.advanceBy(2_000);
            expect(
                manager.getSnapshot().state === 'degraded_polling' && manager.getSnapshot().consecutiveFailures === 3,
                `3 consecutive failures -> degraded_polling (state=${manager.getSnapshot().state})`
            );
            expect(server.requests.length === 3, 'three attempts (0 s, +1 s, +2 s)');
            await fake.advanceBy(110_000);
            expect(polls === 11, `polls while degraded (polls=${polls})`);
            failing = false;
            await fake.advanceBy(10_000);
            expect(server.requests.length === 4 && manager.getSnapshot().state === 'connected_sse', 'recovery probe reconnects');
            off();
        } finally {
            manager.dispose();
            server.closeAll();
        }
        expect(fake.pendingTimers() === 0, 'no timer left');

        const fake404 = createFakeEnvironment();
        const server404 = createEventsServer(() => jsonResponse({ error: { code: 'not_found', message: 'nope' } }, 404));
        const manager404 = buildManager(server404, fake404);
        try {
            const off = manager404.subscribe({ topic: 'studio', pollIntervalMs: 5_000, onPoll: () => {} });
            await flushMicrotasks();
            expect(!manager404.getSnapshot().sseAvailable, '404 marks SSE unavailable');
            fake404.goOnline();
            await fake404.advanceBy(600_000);
            expect(server404.requests.length === 1, 'never probes again after 404');
            off();
        } finally {
            manager404.dispose();
        }
        expect(fake404.pendingTimers() === 0, 'no timer left after 404');
    })
);

results.push(
    await runCase('hybrid: explicit sseBackedTopics subset keeps unbacked topics polling while studio holds SSE', async () => {
        const fake = createFakeEnvironment();
        const server = createEventsServer();
        const manager = buildManager(server, fake, { unsubscribeDelayMs: 1_000, sseBackedTopics: ['studio'] });
        const replyPollTimes: number[] = [];
        const replyEvents: PanelSseEnvelope[] = [];
        let studioPolls = 0;
        try {
            expect(!manager.isSseBackedTopic('reply') && manager.isSseBackedTopic('studio'), 'topic classification');
            const offReply = manager.subscribe({
                topic: 'reply',
                chatId: -100,
                pollIntervalMs: 3_000,
                immediatePoll: true,
                onPoll: () => {
                    replyPollTimes.push(fake.now());
                },
                onEvent: (envelope) => replyEvents.push(envelope),
            });
            await flushMicrotasks();
            expect(server.requests.length === 0, 'no /api/events request with only a reply subscriber');
            expect(manager.getSnapshot().state === 'polling' && manager.getSnapshot().mode === 'polling', 'state polling');
            expect(replyPollTimes.length === 1, 'immediate reply poll');
            await fake.advanceBy(6_000);
            expect(replyPollTimes.length === 3, `reply polls every 3 s (got ${replyPollTimes.length})`);

            const offStudio = manager.subscribe({
                topic: 'studio',
                chatId: -100,
                pollIntervalMs: 3_000,
                onPoll: () => {
                    studioPolls += 1;
                },
            });
            await flushMicrotasks();
            expect(server.requests.length === 1 && manager.getSnapshot().state === 'connected_sse', 'studio opens SSE');
            await fake.advanceBy(9_000);
            expect(replyPollTimes.length === 6, `reply keeps polling while SSE is connected (got ${replyPollTimes.length})`);
            expect(studioPolls === 0, 'studio does not poll while connected');

            server.requests[0]?.push(envelopeFrame('r-1', 'reply', 'reply.lifecycle', -100, { firstMessageId: 5, phase: 'done' }));
            await flushMicrotasks();
            expect(replyEvents.length === 1, 'reply subscriber still reacts to reply events if the backend sends them');

            offStudio();
            await fake.advanceBy(999);
            expect(manager.getSnapshot().state === 'connected_sse', 'keeps the stream during the unsubscribe grace delay');
            await fake.advanceBy(1);
            expect(manager.getSnapshot().state === 'polling', 'closes SSE once only poll-only subscribers remain');
            await fake.advanceBy(3_000);
            expect(replyPollTimes.length === 7, `reply polling uninterrupted (got ${replyPollTimes.length})`);
            expect(server.requests.length === 1, 'no new SSE request');

            fake.setVisible(false);
            const pollsWhenHidden = replyPollTimes.length;
            await fake.advanceBy(30_000);
            expect(replyPollTimes.length === pollsWhenHidden && manager.getSnapshot().state === 'paused_hidden', 'hidden pauses polling');
            fake.setVisible(true);
            await flushMicrotasks();
            expect(replyPollTimes.length === pollsWhenHidden + 1 && manager.getSnapshot().state === 'polling', 'visible resumes with a refresh');
            offReply();
            expect(manager.getSnapshot().state === 'idle', 'idle');
        } finally {
            manager.dispose();
            server.closeAll();
        }
        expect(fake.pendingTimers() === 0, 'no timer left');
    })
);

results.push(
    await runCase('default SSE_BACKED_TOPICS pauses polling for reply/task/ops while connected and falls back on 503 or eviction', async () => {
        const fake = createFakeEnvironment();
        let rejectWith503 = false;
        const server = createEventsServer(() =>
            rejectWith503
                ? jsonResponse(
                      { error: { code: 'internal', detailCode: 'feature_disabled', message: 'disabled' } },
                      503
                  )
                : 'stream'
        );
        const manager = buildManager(server, fake);
        let replyPolls = 0;
        let taskPolls = 0;
        let opsPolls = 0;
        const received: PanelSseEnvelope[] = [];
        try {
            const offReply = manager.subscribe({
                topic: 'reply',
                chatId: -100,
                pollIntervalMs: 3_000,
                onPoll: () => {
                    replyPolls += 1;
                },
                onEvent: (env) => received.push(env),
            });
            const offTask = manager.subscribe({
                topic: 'task',
                chatId: -100,
                pollIntervalMs: 3_000,
                onPoll: () => {
                    taskPolls += 1;
                },
                onEvent: (env) => received.push(env),
            });
            const offOps = manager.subscribe({
                topic: 'ops',
                pollIntervalMs: 3_000,
                onPoll: () => {
                    opsPolls += 1;
                },
                onEvent: (env) => received.push(env),
            });
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'connected_sse', 'all topics share one connected SSE stream');

            // Advance 12s with heartbeats: zero redundant polls while SSE is healthy
            server.requests[0]?.push(': ping 1\n\n');
            await fake.advanceBy(12_000);
            expect(
                replyPolls === 0 && taskPolls === 0 && opsPolls === 0,
                `no polling while SSE is connected (got reply=${replyPolls}, task=${taskPolls}, ops=${opsPolls})`
            );

            // Real events arrive immediately
            server.requests[0]?.push(envelopeFrame('r-1', 'reply', 'reply.lifecycle', -100, { phase: 'streaming' }));
            server.requests[0]?.push(envelopeFrame('t-1', 'task', 'task.changed', -100, { taskId: 7, action: 'created' }));
            server.requests[0]?.push(envelopeFrame('o-1', 'ops', 'ops.status', null, { kind: 'active_replies', summary: 'active=1' }));
            await flushMicrotasks();
            expect(received.length === 3, `all 3 topics dispatched over SSE (got ${received.length})`);

            // Eviction seamlessly falls back to polling
            server.requests[0]?.push('event: evicted\ndata: {"reason":"connection_limit_exceeded"}\n\n');
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'evicted_passive', 'evicted transitions to evicted_passive');
            await fake.advanceBy(3_000);
            expect(
                replyPolls >= 1 && taskPolls >= 1 && opsPolls >= 1,
                `eviction falls back to polling (reply=${replyPolls}, task=${taskPolls}, ops=${opsPolls})`
            );

            offReply();
            offTask();
            offOps();
            expect(manager.getSnapshot().state === 'idle', 'returns to idle');

            // PANEL_SSE_ENABLED=0 (503 feature_disabled) degrades to polling immediately
            rejectWith503 = true;
            const pollsBefore503 = opsPolls;
            const offOps503 = manager.subscribe({
                topic: 'ops',
                pollIntervalMs: 3_000,
                onPoll: () => {
                    opsPolls += 1;
                },
            });
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'degraded_polling', '503 feature_disabled degrades to polling');
            await fake.advanceBy(3_000);
            expect(opsPolls > pollsBefore503, 'polling runs after 503 feature_disabled');
            offOps503();
        } finally {
            manager.dispose();
            server.closeAll();
        }
        expect(fake.pendingTimers() === 0, 'no timer left');
    })
);

results.push(
    await runCase('idle manager is inert; event-only subscribers never poll; closeIfIdle skips the grace delay', async () => {
        const fake = createFakeEnvironment();
        const server = createEventsServer();
        const manager = buildManager(server, fake, { unsubscribeDelayMs: 1_000, sseBackedTopics: ['studio'] });
        try {
            expect(fake.listenerCount() === 0 && fake.pendingTimers() === 0, 'a new manager registers nothing');
            let eventOnlyPolls = 0;
            const offEventOnly = manager.subscribe({
                topic: 'ops',
                pollIntervalMs: 0,
                onPoll: () => {
                    eventOnlyPolls += 1;
                },
            });
            expect(fake.listenerCount() === 2, 'visibility + online listeners attach with the first subscriber');
            await fake.advanceBy(60_000);
            expect(eventOnlyPolls === 0 && fake.pendingTimers() === 0, 'event-only subscriber schedules no polls');
            offEventOnly();
            expect(fake.listenerCount() === 0 && fake.pendingTimers() === 0, 'listeners detach when idle');

            const offStudio = manager.subscribe({ topic: 'studio', pollIntervalMs: 5_000, onPoll: () => {} });
            await flushMicrotasks();
            expect(manager.getSnapshot().state === 'connected_sse', 'connected');
            offStudio();
            expect(fake.pendingTimers() > 0, 'grace delay pending after the last unsubscribe');
            manager.closeIfIdle();
            expect(manager.getSnapshot().state === 'idle', 'closeIfIdle closes at once');
            expect(fake.listenerCount() === 0 && fake.pendingTimers() === 0, 'nothing left behind');
        } finally {
            manager.dispose();
            server.closeAll();
        }
    })
);

reportResults(results);
