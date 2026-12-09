/**
 * Offline cases for Phase 3 Slice 3A (SSE Event Bus & Endpoints):
 * - GET /api/events auth, headers, topic filtering, observer studio isolation, ops Owner-only
 * - Handler timeout bypass for SSE paths
 * - 20s `: ping` heartbeat & 25m max lifetime `reconnect` (driven with short test intervals)
 * - `Last-Event-ID` ring-buffer replay (200 items / 2m TTL) & `sync.required` on miss
 * - Per-user 3-connection eviction (`evicted`) & global connection cap (429 + Retry-After)
 * - `PANEL_SSE_ENABLED=0` circuit breaker (503 + web-config `sseEnabled: false`)
 * - Graceful shutdown (`closeAllSseStreams()` broadcasts `server.shutdown` and closes <1s)
 * - Public thinking stream (`GET /api/public/thinking/:token/stream`) snapshot, live chunks, done, offset resume
 *
 * Run: npx tsx scripts/offline/panel-phase3-sse.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { signInitData, type InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForPhase3Sse_0123';
const OWNER: InitDataUserInput = { id: 4242, first_name: 'Owner' };
const MEMBER: InitDataUserInput = { id: 5001, first_name: 'Alice' };

process.env.OWNER_USER_ID = String(OWNER.id);
process.env.BOT_USER_ID = '7777';
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.PANEL_SSE_ENABLED = '1';

const CHAT_MEMBER = -1009901001;
const CHAT_OBSERVER = -1009901002;
process.env.ALLOWED_CHAT_IDS = `${CHAT_MEMBER},${CHAT_OBSERVER}`;

await setupOfflineDb();
const registry = await import('../../src/db/queries/panel-registry.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { createPanelEventBus } = await import('../../src/services/panel-event-bus.js');
const { createThinkingStream } = await import('../../src/services/thinking-stream.js');
const { insertThinkingLink } = await import('../../src/panel/thinking/thinking-store.js');
const { thinkingAttemptKeyOf } = await import('../../src/panel/thinking/thinking-link-service.js');

await registry.upsertChatNow({ id: CHAT_MEMBER, type: 'supergroup', title: 'Member Chat' });
await registry.upsertChatNow({ id: CHAT_OBSERVER, type: 'supergroup', title: 'Observer Chat' });

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;

const membershipLookup: MembershipLookup = async (chatId, userId) => {
    if (chatId === CHAT_MEMBER && (userId === MEMBER.id || userId === OWNER.id)) {
        return { status: 'member' };
    }
    return { status: 'left' };
};

const authHeader = (user: InitDataUserInput, nowMs = Date.now()): Record<string, string> => ({
    'X-Init-Data': signInitData({ botToken: BOT_TOKEN, user, authDate: Math.floor(nowMs / 1000) }),
});

/** Read chunks from a Response SSE body until predicate matches or stream ends. */
const readSseUntil = async (
    response: Response,
    predicate: (accumulated: string) => boolean,
    timeoutMs = 2000
): Promise<string> => {
    const reader = response.body?.getReader();
    if (reader === undefined) return '';
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        const remaining = Math.max(10, deadline - Date.now());
        let timer: NodeJS.Timeout | undefined;
        const step = await Promise.race([
            reader.read().then((res) => ({ kind: 'read' as const, res })),
            new Promise<{ kind: 'timeout' }>((resolve) => {
                timer = setTimeout(() => resolve({ kind: 'timeout' }), remaining);
            }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (step.kind === 'timeout') break;
        if (step.res.done) break;
        text += decoder.decode(step.res.value, { stream: true });
        if (predicate(text)) break;
    }
    await reader.cancel().catch(() => {});
    return text;
};

const results: CaseResult[] = [];

results.push(
    await runCase('GET /api/events rejects unauthenticated requests and validates topics', async () => {
        const bus = createPanelEventBus();
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
        });

        const unauth = await app.request('/api/events');
        expect(unauth.status === 401, `unauthenticated gets 401 (got ${unauth.status})`);

        const badTopic = await app.request('/api/events?topics=bogus', { headers: authHeader(MEMBER) });
        expect(badTopic.status === 400, `unknown topic gets 400 (got ${badTopic.status})`);

        const memberOnlyOps = await app.request('/api/events?topics=ops', { headers: authHeader(MEMBER) });
        expect(memberOnlyOps.status === 400, `non-owner subscribing only to ops gets 400 (got ${memberOnlyOps.status})`);
        bus.reset();
    })
);

results.push(
    await runCase('SSE streams set anti-buffering headers, bypass handler timeout, emit heartbeat and live events with scope isolation', async () => {
        const bus = createPanelEventBus();
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            // Very short handler timeout to prove SSE bypasses it
            handlerTimeoutMs: 30,
            eventBus: bus,
            sseHeartbeatIntervalMs: 25,
            sseMaxLifetimeMs: 60_000,
        });

        const memberCtrl = new AbortController();
        const ownerObsCtrl = new AbortController();

        const memberRes = await app.request(`/api/events?topics=reply,studio,ops&chatId=${CHAT_MEMBER}`, {
            headers: authHeader(MEMBER),
            signal: memberCtrl.signal,
        });
        expect(memberRes.status === 200, `member stream 200 (got ${memberRes.status})`);
        expect(
            (memberRes.headers.get('Content-Type') ?? '').includes('text/event-stream'),
            'Content-Type is text/event-stream'
        );
        expect(memberRes.headers.get('X-Accel-Buffering') === 'no', 'X-Accel-Buffering is no');
        expect(memberRes.headers.get('Cache-Control') === 'no-cache, no-transform', 'Cache-Control prevents transform');

        const ownerObsRes = await app.request(`/api/events?topics=reply,studio,ops&chatId=${CHAT_OBSERVER}`, {
            headers: authHeader(OWNER),
            signal: ownerObsCtrl.signal,
        });
        expect(ownerObsRes.status === 200, `owner observer stream 200 (got ${ownerObsRes.status})`);

        // Wait longer than handlerTimeoutMs (30ms) to confirm timeout bypass + heartbeat
        await new Promise((resolve) => setTimeout(resolve, 60));

        // Emit events across topics
        bus.emit({ topic: 'ops', type: 'ops.status', chatId: null, payload: { kind: 'mcp', summary: 'ok' } });
        bus.emit({ topic: 'studio', type: 'studio.job', chatId: CHAT_MEMBER, payload: { jobId: 'j1', status: 'running' } });
        bus.emit({ topic: 'studio', type: 'studio.job', chatId: CHAT_OBSERVER, payload: { jobId: 'j2', status: 'running' } });
        bus.emit({ topic: 'reply', type: 'reply.lifecycle', chatId: CHAT_OBSERVER, payload: { phase: 'streaming' } });

        const memberText = await readSseUntil(memberRes, (t) => t.includes('studio.job') && (t.match(/: ping /g)?.length ?? 0) >= 2);
        const ownerObsText = await readSseUntil(ownerObsRes, (t) => t.includes('reply.lifecycle'));

        memberCtrl.abort();
        ownerObsCtrl.abort();

        expect(memberText.includes('event: studio.job'), 'member receives studio.job for member chat');
        expect(!memberText.includes('event: ops.status'), 'non-owner never receives ops.status');
        expect((memberText.match(/: ping /g)?.length ?? 0) >= 2, 'heartbeat pings emitted');

        expect(ownerObsText.includes('event: reply.lifecycle'), 'owner observer receives reply.lifecycle');
        expect(!ownerObsText.includes('event: studio.job'), 'observer never receives studio.job');
        expect(ownerObsText.includes('event: ops.status'), 'owner receives ops.status');
        bus.reset();
    })
);

results.push(
    await runCase('Last-Event-ID replays buffered events and emits sync.required when evicted or expired', async () => {
        let clock = 1_700_000_000_000;
        const bus = createPanelEventBus({ now: () => clock, ringBufferMaxItems: 3, ringBufferTtlMs: 120_000 });
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(clock),
            version: 'test',
            now: () => clock,
            eventBus: bus,
            sseHeartbeatIntervalMs: 60_000,
        });

        const e1 = bus.emit({ topic: 'reply', type: 'reply.lifecycle', chatId: CHAT_MEMBER, payload: { seq: 1 } });
        const e2 = bus.emit({ topic: 'reply', type: 'reply.lifecycle', chatId: CHAT_MEMBER, payload: { seq: 2 } });
        bus.emit({ topic: 'reply', type: 'reply.lifecycle', chatId: CHAT_MEMBER, payload: { seq: 3 } });

        // Replay since e1 -> receives seq 2 and seq 3
        const replayCtrl = new AbortController();
        const replayRes = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: { ...authHeader(MEMBER, clock), 'Last-Event-ID': e1.id },
            signal: replayCtrl.signal,
        });
        const replayText = await readSseUntil(replayRes, (t) => t.includes('"seq":3'));
        replayCtrl.abort();
        expect(replayText.includes('"seq":2') && replayText.includes('"seq":3'), 'replays missed events 2 and 3');
        expect(!replayText.includes('"seq":1'), 'does not re-emit last seen event 1');

        // Push another event to evict e1 from ring buffer of size 3
        bus.emit({ topic: 'reply', type: 'reply.lifecycle', chatId: CHAT_MEMBER, payload: { seq: 4 } });
        const evictedCtrl = new AbortController();
        const evictedRes = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: { ...authHeader(MEMBER, clock), 'Last-Event-ID': e1.id },
            signal: evictedCtrl.signal,
        });
        const evictedText = await readSseUntil(evictedRes, (t) => t.includes('sync.required'));
        evictedCtrl.abort();
        expect(evictedText.includes('event: sync.required'), 'evicted Last-Event-ID emits sync.required');
        expect(evictedText.includes('"reason":"buffer_evicted"'), 'sync.required specifies buffer_evicted');

        // Advance clock past 2m TTL so e2 also expires
        clock += 130_000;
        const expiredCtrl = new AbortController();
        const expiredRes = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: { ...authHeader(MEMBER, clock), 'Last-Event-ID': e2.id },
            signal: expiredCtrl.signal,
        });
        const expiredText = await readSseUntil(expiredRes, (t) => t.includes('sync.required'));
        expiredCtrl.abort();
        expect(expiredText.includes('event: sync.required'), 'expired Last-Event-ID emits sync.required');
        bus.reset();
    })
);

results.push(
    await runCase('per-user 3-conn eviction emits evicted, global cap returns 429, max lifetime emits reconnect, shutdown closes <1s', async () => {
        const bus = createPanelEventBus({ maxConnectionsPerUser: 3, maxGlobalAuthConnections: 4 });
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
            sseHeartbeatIntervalMs: 60_000,
            sseMaxLifetimeMs: 60_000,
        });

        const c1 = new AbortController();
        const c2 = new AbortController();
        const c3 = new AbortController();
        const c4 = new AbortController();

        const r1 = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: authHeader(MEMBER),
            signal: c1.signal,
        });
        const r2 = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: authHeader(MEMBER),
            signal: c2.signal,
        });
        const r3 = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: authHeader(MEMBER),
            signal: c3.signal,
        });
        expect(bus.stats().authConnections === 3, '3 connections registered for MEMBER');

        // 4th connection for MEMBER evicts r1
        const r4 = await app.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: authHeader(MEMBER),
            signal: c4.signal,
        });
        expect(r4.status === 200, '4th connection succeeds after evicting oldest');
        expect(bus.stats().authConnections === 3, 'MEMBER still holds 3 connections');

        const r1Text = await readSseUntil(r1, (t) => t.includes('event: evicted'));
        expect(r1Text.includes('event: evicted'), 'oldest connection received evicted event');
        expect(r1Text.includes('"reason":"connection_limit_exceeded"'), 'evicted carries reason');

        // Fill global cap (4) with OWNER, then next OWNER hits 429
        const o1 = new AbortController();
        const ro1 = await app.request(`/api/events?topics=ops`, { headers: authHeader(OWNER), signal: o1.signal });
        expect(ro1.status === 200, '4th global connection accepted');

        const ro2 = await app.request(`/api/events?topics=ops`, { headers: authHeader(OWNER) });
        expect(ro2.status === 429, `5th global connection rejected with 429 (got ${ro2.status})`);
        expect(ro2.headers.get('Retry-After') === '5', '429 sets Retry-After: 5');
        const ro2Body = JSON.parse(await ro2.text());
        expect(ro2Body.error.detailCode === 'sse_limit_reached', '429 carries detailCode sse_limit_reached');

        // Graceful shutdown closes all remaining streams rapidly with server.shutdown
        const shutdownStart = Date.now();
        const closedCount = bus.closeAllConnections(3000);
        const r2Text = await readSseUntil(r2, (t) => t.includes('event: server.shutdown'));
        const shutdownMs = Date.now() - shutdownStart;
        expect(closedCount === 4, `shutdown closed all 4 streams (got ${closedCount})`);
        expect(r2Text.includes('event: server.shutdown') && r2Text.includes('"retryAfterMs":3000'), 'server.shutdown broadcast');
        expect(shutdownMs < 1000, `shutdown completed in <1s (took ${shutdownMs}ms)`);
        expect(bus.stats().authConnections === 0, 'zero active auth connections after shutdown');

        c1.abort();
        c2.abort();
        c3.abort();
        c4.abort();
        o1.abort();
        await r3.body?.cancel().catch(() => {});
        await r4.body?.cancel().catch(() => {});
        await ro1.body?.cancel().catch(() => {});

        // Short max lifetime emits reconnect and closes cleanly
        const shortApp = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
            sseHeartbeatIntervalMs: 60_000,
            sseMaxLifetimeMs: 40,
        });
        const lifeRes = await shortApp.request(`/api/events?topics=reply&chatId=${CHAT_MEMBER}`, {
            headers: authHeader(MEMBER),
        });
        const lifeText = await readSseUntil(lifeRes, (t) => t.includes('event: reconnect'));
        expect(lifeText.includes('event: reconnect') && lifeText.includes('"reason":"max_lifetime"'), 'max lifetime emits reconnect');
        bus.reset();
    })
);

results.push(
    await runCase('PANEL_SSE_ENABLED=0 circuit breaker returns 503 and exposes sseEnabled=false in web-config', async () => {
        const previous = process.env.PANEL_SSE_ENABLED;
        process.env.PANEL_SSE_ENABLED = '0';
        try {
            const bus = createPanelEventBus();
            const app = createPanelApp({
                botToken: BOT_TOKEN,
                membershipLookup,
                staticRoot: '/nonexistent-static',
                startedAt: new Date(),
                version: 'test',
                eventBus: bus,
            });

            const cfgRes = await app.request('/api/public/web-config');
            const cfg = JSON.parse(await cfgRes.text());
            expect(cfg.sseEnabled === false, 'web-config reports sseEnabled: false when breaker is off');
            expect(cfg.startWebDeepLink === 'https://t.me/k_on_test_bot?start=web', 'web-config includes startWebDeepLink');

            const sseRes = await app.request('/api/events', { headers: authHeader(MEMBER) });
            expect(sseRes.status === 503, `circuit breaker returns 503 (got ${sseRes.status})`);
            const body = JSON.parse(await sseRes.text());
            expect(body.error.detailCode === 'feature_disabled', 'circuit breaker detailCode is feature_disabled');
        } finally {
            if (previous === undefined) delete process.env.PANEL_SSE_ENABLED;
            else process.env.PANEL_SSE_ENABLED = previous;
        }
    })
);

results.push(
    await runCase('GET /api/public/thinking/:token/stream streams snapshot, live chunks, done, and supports offset resume', async () => {
        const bus = createPanelEventBus();
        const stream = createThinkingStream();
        const row = await insertThinkingLink(
            {
                chatId: CHAT_MEMBER,
                firstMessageId: 9001,
                versionId: 1,
                model: 'gemini-4-argon',
            },
            new Date().toISOString()
        );
        const token = row.token;

        const attemptKey = thinkingAttemptKeyOf(row);
        stream.append(attemptKey, 'Step 1. ');

        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            thinkingEnabled: true,
            eventBus: bus,
            thinkingStream: stream,
            sseHeartbeatIntervalMs: 60_000,
        });

        // Unknown token -> 404
        const missing = await app.request('/api/public/thinking/UnknownToken_0123456789/stream');
        expect(missing.status === 404, 'unknown thinking token gets 404');

        // Connect live stream starting from offset 0
        const res = await app.request(`/api/public/thinking/${token}/stream`);
        expect(res.status === 200, `thinking stream returns 200 (got ${res.status})`);
        expect((res.headers.get('Content-Type') ?? '').includes('text/event-stream'), 'thinking stream is SSE');

        // Append chunk & finish asynchronously
        setTimeout(() => {
            stream.append(attemptKey, 'Step 2.');
            stream.finish(attemptKey);
        }, 20);

        const sseText = await readSseUntil(res, (t) => t.includes('event: thinking.done'));
        expect(sseText.includes('event: thinking.snapshot') && sseText.includes('Step 1. '), 'snapshot carries initial text');
        expect(sseText.includes('event: thinking.chunk') && sseText.includes('Step 2.'), 'live chunk delivered');
        expect(sseText.includes('event: thinking.done'), 'done event delivered and closed');

        // Reconnecting after done with Last-Event-ID resumes from offset and closes immediately
        const resumed = await app.request(`/api/public/thinking/${token}/stream`, {
            headers: { 'Last-Event-ID': '8' },
        });
        const resumedText = await readSseUntil(resumed, (t) => t.includes('event: thinking.done'));
        expect(resumedText.includes('"offset":8') && resumedText.includes('"text":"Step 2."'), 'offset resume sends only remaining tail');
        expect(resumedText.includes('event: thinking.done'), 'already-done thinking stream terminates immediately');
        bus.reset();
    })
);

results.push(
    await runCase('Real backend publishers emit reply, task, and ops SSE events into panelEventBus', async () => {
        const { panelEventBus } = await import('../../src/services/panel-event-bus.js');
        const { pushRecentReplyError } = await import('../../src/services/recent-reply-errors.js');
        const { recordCleanupRun } = await import('../../src/services/cleanup-status.js');
        const { createScheduledTask, updateScheduledTask, cancelScheduledTask } = await import(
            '../../src/services/scheduler-service.js'
        );
        const { startScheduler, runSchedulerTickOnce, stopScheduler } = await import(
            '../../src/services/scheduler-engine.js'
        );

        panelEventBus.reset();
        const captured: Array<{ topic: string; type: string; chatId: number | null; payload: object }> = [];
        const unsub = panelEventBus.subscribe((env) => {
            captured.push({
                topic: env.topic,
                type: env.type,
                chatId: env.chatId,
                payload: typeof env.payload === 'object' && env.payload !== null ? env.payload : {},
            });
        });

        try {
            // 1. Reply error publisher
            pushRecentReplyError({
                at: new Date(),
                chatId: CHAT_MEMBER,
                model: 'gemini-4-neon',
                errorKind: 'network',
                errorSummary: 'upstream reset',
                firstMessageId: 8801,
            });
            expect(
                captured.some(
                    (e) =>
                        e.topic === 'reply' &&
                        e.type === 'reply.error' &&
                        e.chatId === CHAT_MEMBER &&
                        Reflect.get(e.payload, 'firstMessageId') === 8801
                ),
                'pushRecentReplyError emits reply.error scoped to chatId'
            );

            // 2. Task lifecycle: create -> update -> cancel, plus scheduler fire
            const baseNow = new Date('2026-12-09T12:00:00.000Z');
            const created = await createScheduledTask({
                chatId: CHAT_MEMBER,
                creatorUserId: MEMBER.id,
                delaySeconds: 120,
                payloadText: 'remind me',
                now: baseNow,
            });
            expect(created.ok, 'scheduled task created');
            if (created.ok) {
                const taskId = created.value.task.id;
                const updated = await updateScheduledTask({
                    chatId: CHAT_MEMBER,
                    taskId,
                    payloadText: 'remind me updated',
                    now: baseNow,
                });
                expect(updated.ok, 'scheduled task updated');
                const cancelled = await cancelScheduledTask(CHAT_MEMBER, taskId, { now: baseNow });
                expect(cancelled.ok && cancelled.value.cancelled, 'scheduled task cancelled');
                const taskActions = captured
                    .filter(
                        (e) =>
                            e.topic === 'task' &&
                            e.type === 'task.changed' &&
                            Reflect.get(e.payload, 'taskId') === taskId
                    )
                    .map((e) => Reflect.get(e.payload, 'action'));
                expect(
                    taskActions.includes('created') &&
                        taskActions.includes('updated') &&
                        taskActions.includes('cancelled'),
                    `task.changed emitted created/updated/cancelled (got ${JSON.stringify(taskActions)})`
                );
            }

            // Scheduler engine fire emits task.changed (running -> completed)
            let tickClock = baseNow.getTime();
            const dueTask = await createScheduledTask({
                chatId: CHAT_MEMBER,
                creatorUserId: MEMBER.id,
                delaySeconds: 60,
                payloadText: 'fire me',
                now: new Date(tickClock),
            });
            expect(dueTask.ok, 'due task created');
            if (dueTask.ok) {
                tickClock += 65_000;
                await startScheduler({
                    now: () => tickClock,
                    perChatJitterMs: 0,
                    executor: async () => ({ kind: 'sent', sentMessageId: 9001 }),
                });
                await runSchedulerTickOnce({ waitForCompletion: true });
                await stopScheduler();
                const fireStatuses = captured
                    .filter(
                        (e) =>
                            e.topic === 'task' &&
                            e.type === 'task.changed' &&
                            Reflect.get(e.payload, 'taskId') === dueTask.value.task.id &&
                            Reflect.get(e.payload, 'action') === 'fired'
                    )
                    .map((e) => Reflect.get(e.payload, 'status'));
                expect(
                    fireStatuses.includes('running') && fireStatuses.includes('completed'),
                    `scheduler emits fired running -> completed (got ${JSON.stringify(fireStatuses)})`
                );
            }

            // 3. Ops lifecycle: cleanup run + emergency stop route + global settings route
            recordCleanupRun('cleaned 3 rows', 12);
            expect(
                captured.some(
                    (e) =>
                        e.topic === 'ops' &&
                        e.type === 'ops.status' &&
                        Reflect.get(e.payload, 'kind') === 'cleanup'
                ),
                'recordCleanupRun emits ops.status cleanup'
            );

            const opsApp = createPanelApp({
                botToken: BOT_TOKEN,
                membershipLookup,
                staticRoot: '/nonexistent-static',
                startedAt: new Date(),
                version: 'test',
                eventBus: panelEventBus,
                opsDeps: { stopReply: async () => true },
            });
            const stopRes = await opsApp.request(`/api/ops/active-replies/${CHAT_MEMBER}/8801/stop`, {
                method: 'POST',
                headers: authHeader(OWNER),
            });
            expect(stopRes.status === 200, `emergency stop returns 200 (got ${stopRes.status})`);
            expect(
                captured.some(
                    (e) =>
                        e.topic === 'ops' &&
                        e.type === 'ops.status' &&
                        Reflect.get(e.payload, 'kind') === 'emergency_stop'
                ),
                'emergency stop emits ops.status emergency_stop'
            );
        } finally {
            unsub();
            panelEventBus.reset();
        }
    })
);

reportResults(results);
