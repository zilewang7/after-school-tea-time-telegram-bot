/**
 * Offline tests for Batch 2A:
 * - Scheduled tasks full CRUD (POST/PATCH/DELETE/GET) + live preview (next 3 runs)
 * - Auth preview path exemption vs write same-origin enforcement + observer write rejection
 * - Chat members endpoint (`chat_members_seen` + search + observer 403)
 * - Group-level `timezone` setting (validation, persistence, inheritance, Prompt Cache byte invariance)
 * - Owner site-wide `GET /api/ops/tasks` (& `/api/ops/scheduled-tasks`) + non-Owner 403
 * - `ChatDetailResponse.activeTasksCount` aggregation
 * - `/api/stats` 30-60s cache hit, TTL expiry, per-chat invalidation on metric insert, and `commandTypes` (incl. `scheduled`)
 * - `conversation-list.ts` batched `TelegramUser` lookup eliminating N+1 queries
 *
 * Run: npx tsx scripts/offline/panel-batch-2a.mts
 */
import { GrammyError } from 'grammy';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { signInitData, type InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForBatch2A_0123456';
const OWNER_ID = 9001;
const ALICE: InitDataUserInput = { id: 9101, first_name: 'Alice', last_name: 'Liddell', username: 'alice_2a' };
const BOB: InitDataUserInput = { id: 9102, first_name: 'Bob', username: 'bob_2a' };
const CHARLIE: InitDataUserInput = { id: 9103, first_name: 'Charlie', username: 'charlie_2a' };
const OWNER: InitDataUserInput = { id: OWNER_ID, first_name: 'Owner', username: 'owner_2a' };

const GROUP_MAIN = -1002200000001;
const GROUP_LOCKED = -1002200000002;
const GROUP_DISABLED = -1002200000003;
const GROUP_CONV = -1002200000004;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.DEFAULT_MODEL = 'gemini-4-argon';
process.env.TZ = 'Asia/Shanghai';
process.env.ALLOWED_CHAT_IDS = [GROUP_MAIN, GROUP_LOCKED, GROUP_DISABLED, GROUP_CONV].join(',');
// Enable scheduler tool on GROUP_MAIN, GROUP_LOCKED, GROUP_CONV; omit GROUP_DISABLED
process.env.TOOL_CHAT_IDS = [GROUP_MAIN, GROUP_LOCKED, GROUP_CONV].join(',');

await setupOfflineDb();

const { createPanelApp } = await import('../../src/panel/app.js');
const { isWriteRequest } = await import('../../src/panel/middleware/auth.js');
const { loadChatSettingsCache, updateChatSettings } = await import('../../src/services/chat-settings-service.js');
const registry = await import('../../src/db/queries/panel-registry.js');
const { ChatMemberSeen } = await import('../../src/db/chatMemberSeenDTO.js');
const { TelegramUser } = await import('../../src/db/telegramUserDTO.js');
const { upsertTelegramUser } = await import('../../src/db/queries/user-queries.js');
const { insertReplyMetric } = await import('../../src/db/queries/reply-metrics.js');
const { clearStatsCache, getStatsCacheStats, resetStatsCacheCounters } = await import('../../src/panel/stats/stats-cache.js');
const { buildConversationListView } = await import('../../src/panel/views/conversation-list.js');
const { BotResponse, ButtonState } = await import('../../src/db/botResponseDTO.js');
const { Message } = await import('../../src/db/messageDTO.js');
const { buildStaticSystemPrompt } = await import('../../src/ai/system-prompt/index.js');
const { buildStaticPromptOptions } = await import('../../src/reply/static-prompt-options.js');
const { resolveToolAvailability } = await import('../../src/reply/tools/tool-availability.js');
const { capabilitiesOf, resolveRuntimeTraits } = await import('../../src/ai/model-traits.js');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type ReplyMetricInput = import('../../src/db/queries/reply-metrics.js').ReplyMetricInput;

let virtualNowMs = Date.parse('2026-12-08T10:00:00.000Z');
const clock = (): number => virtualNowMs;

const grammyError = (code: number, description: string): GrammyError =>
    new GrammyError(`(${code}: ${description})`, { ok: false, error_code: code, description }, 'getChatMember', {});

// Alice & Bob are members of MAIN, LOCKED, DISABLED, CONV; Owner is NOT a member of MAIN (observer there!)
const fakeLookup: MembershipLookup = async (chatId, userId) => {
    if (
        (userId === ALICE.id || userId === BOB.id) &&
        (chatId === GROUP_MAIN || chatId === GROUP_LOCKED || chatId === GROUP_DISABLED || chatId === GROUP_CONV)
    ) {
        return { status: 'member' };
    }
    if (userId === OWNER.id && chatId === GROUP_LOCKED) {
        return { status: 'member' };
    }
    throw grammyError(400, 'Bad Request: user not found');
};

const app = createPanelApp({
    botToken: BOT_TOKEN,
    membershipLookup: fakeLookup,
    staticRoot: '/nonexistent/panel-batch-2a-static',
    startedAt: new Date(virtualNowMs - 60_000),
    version: 'batch2a',
    now: clock,
    rateLimit: { limit: 10_000, windowMs: 60_000 },
});

const quietly = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = () => undefined;
    console.warn = () => undefined;
    console.error = () => undefined;
    try {
        return await fn();
    } finally {
        Object.assign(console, saved);
    }
};

const apiCall = async (
    method: string,
    path: string,
    user: InitDataUserInput,
    body?: unknown,
    extraHeaders?: Record<string, string>
): Promise<{ status: number; body: any; headers: Headers }> => {
    const initData = signInitData({
        botToken: BOT_TOKEN,
        user,
        authDate: Math.floor(clock() / 1000),
    });
    const headers: Record<string, string> = {
        'X-Init-Data': initData,
        ...extraHeaders,
    };
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await quietly(async () =>
        await app.request(path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    );
    const text = await response.text();
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        parsed = { raw: text };
    }
    return { status: response.status, body: parsed, headers: response.headers };
};

// Seed registry & users
await registry.upsertChatNow({ id: GROUP_MAIN, type: 'supergroup', title: 'Main 2A', username: 'main2a' });
await registry.upsertChatNow({ id: GROUP_LOCKED, type: 'supergroup', title: 'Locked 2A' });
await registry.upsertChatNow({ id: GROUP_DISABLED, type: 'supergroup', title: 'Disabled 2A' });
await registry.upsertChatNow({ id: GROUP_CONV, type: 'supergroup', title: 'Conv 2A' });
await upsertTelegramUser({ userId: ALICE.id, firstName: 'Alice', lastName: 'Liddell', username: 'alice_2a', isBot: false });
await upsertTelegramUser({ userId: BOB.id, firstName: 'Bob', username: 'bob_2a', isBot: false });
await upsertTelegramUser({ userId: CHARLIE.id, firstName: 'Charlie', username: 'charlie_2a', isBot: false });
await ChatMemberSeen.create({ chatId: GROUP_MAIN, userId: ALICE.id, firstSeenAt: new Date(virtualNowMs - 7200_000), lastSeenAt: new Date(virtualNowMs - 60_000), messageCount: 42 });
await ChatMemberSeen.create({ chatId: GROUP_MAIN, userId: BOB.id, firstSeenAt: new Date(virtualNowMs - 7200_000), lastSeenAt: new Date(virtualNowMs - 120_000), messageCount: 15 });
await ChatMemberSeen.create({ chatId: GROUP_LOCKED, userId: ALICE.id, firstSeenAt: new Date(virtualNowMs - 7200_000), lastSeenAt: new Date(virtualNowMs - 60_000), messageCount: 5 });
await ChatMemberSeen.create({ chatId: GROUP_LOCKED, userId: BOB.id, firstSeenAt: new Date(virtualNowMs - 7200_000), lastSeenAt: new Date(virtualNowMs - 60_000), messageCount: 3 });

await loadChatSettingsCache();

const results: CaseResult[] = [];
const run = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    results.push(await runCase(name, fn));
};

await run('auth.ts PREVIEW_PATH exempts scheduled-tasks preview from write same-origin guard while keeping CRUD as writes', () => {
    expect(!isWriteRequest('POST', `/api/chats/${GROUP_MAIN}/settings/preview`), 'settings preview is not a write');
    expect(!isWriteRequest('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`), 'scheduled-tasks preview is not a write');
    expect(isWriteRequest('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks`), 'create task IS a write');
    expect(isWriteRequest('PATCH', `/api/chats/${GROUP_MAIN}/scheduled-tasks/1`), 'patch task IS a write');
    expect(isWriteRequest('DELETE', `/api/chats/${GROUP_MAIN}/scheduled-tasks/1`), 'delete task IS a write');
});

await run('group-level timezone persists, rejects invalid IANA names, and preserves Prompt Cache byte invariance', async () => {
    const model = 'gemini-4-argon';
    const caps = capabilitiesOf(resolveRuntimeTraits(model));
    const beforePrompt = buildStaticSystemPrompt(
        model,
        buildStaticPromptOptions(resolveToolAvailability(model, GROUP_MAIN), []),
        caps
    );

    const invalidTz = await apiCall('PATCH', `/api/chats/${GROUP_MAIN}/settings`, ALICE, {
        timezone: 'Mars/Olympus_Mons',
    });
    expect(invalidTz.status === 400 && invalidTz.body?.error?.code === 'invalid', `invalid timezone rejected (got ${invalidTz.status})`);

    const updated = await apiCall('PATCH', `/api/chats/${GROUP_MAIN}/settings`, ALICE, {
        timezone: 'America/New_York',
    });
    expect(updated.status === 200 && updated.body?.settings?.timezone === 'America/New_York', 'timezone saved');

    await loadChatSettingsCache();
    const detail = await apiCall('GET', `/api/chats/${GROUP_MAIN}`, ALICE);
    expect(
        detail.status === 200 &&
            detail.body?.settings?.timezone === 'America/New_York' &&
            detail.body?.chatTimezone === 'America/New_York' &&
            detail.body?.activeTasksCount === 0,
        `detail exposes timezone and activeTasksCount=0 (got ${JSON.stringify({ tz: detail.body?.chatTimezone, active: detail.body?.activeTasksCount })})`
    );

    const afterPrompt = buildStaticSystemPrompt(
        model,
        buildStaticPromptOptions(resolveToolAvailability(model, GROUP_MAIN), []),
        caps
    );
    expect(afterPrompt === beforePrompt, 'buildStaticSystemPrompt() is byte-for-byte identical after timezone change');
});

await run('scheduled tasks preview computes next 3 runs using group timezone and rejects invalid/dense cron', async () => {
    const cronPreview = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, ALICE, {
        cronExpr: '0 9 * * *',
    });
    expect(
        cronPreview.status === 200 &&
            cronPreview.body?.scheduleKind === 'cron' &&
            cronPreview.body?.timezone === 'America/New_York' &&
            Array.isArray(cronPreview.body?.nextRuns) &&
            cronPreview.body.nextRuns.length === 3,
        `cron preview returns 3 runs in group timezone (got ${JSON.stringify(cronPreview.body)})`
    );

    const limitedPreview = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, ALICE, {
        intervalSeconds: 1800,
        maxRuns: 2,
    });
    expect(
        limitedPreview.status === 200 &&
            limitedPreview.body?.scheduleKind === 'interval' &&
            limitedPreview.body?.nextRuns?.length === 2,
        `interval preview honors maxRuns=2 (got ${JSON.stringify(limitedPreview.body)})`
    );

    const oncePreview = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, ALICE, {
        delaySeconds: 600,
    });
    expect(
        oncePreview.status === 200 &&
            oncePreview.body?.scheduleKind === 'once' &&
            oncePreview.body?.nextRuns?.length === 1,
        'once preview returns 1 run'
    );

    // Observer can still read-only preview
    const observerPreview = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, OWNER, {
        cronExpr: '0 10 * * *',
    });
    expect(observerPreview.status === 200, 'observer can run read-only preview');

    const badCron = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, ALICE, {
        cronExpr: 'not a cron',
    });
    expect(badCron.status === 400 && badCron.body?.error?.code === 'invalid', 'bad cron returns 400');

    const denseCron = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, ALICE, {
        cronExpr: '*/5 * * * *',
    });
    expect(denseCron.status === 400 && denseCron.body?.error?.code === 'invalid', 'sub-15m cron rejected');

    const badTz = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks/preview`, ALICE, {
        cronExpr: '0 9 * * *',
        timezone: 'Invalid/Zone',
    });
    expect(badTz.status === 400 && badTz.body?.error?.code === 'invalid', 'invalid preview timezone rejected');
});

let createdTaskId = 0;
let createdTaskUpdatedAt = '';

await run('scheduled tasks CRUD: create, edit with optimistic lock, activeTasksCount, and observer/disabled/locked guards', async () => {
    // Observer (Owner not in GROUP_MAIN) is blocked from creating
    const observerCreate = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks`, OWNER, {
        payloadText: 'observer should not create',
        delaySeconds: 600,
    });
    expect(observerCreate.status === 403 && observerCreate.body?.error?.code === 'forbidden', `observer create rejected (got ${observerCreate.status})`);

    // Disabled chat rejects create with feature_disabled
    const disabledCreate = await apiCall('POST', `/api/chats/${GROUP_DISABLED}/scheduled-tasks`, ALICE, {
        payloadText: 'disabled chat task',
        delaySeconds: 600,
    });
    expect(
        disabledCreate.status === 403 &&
            disabledCreate.body?.error?.code === 'forbidden' &&
            disabledCreate.body?.error?.detailCode === 'feature_disabled',
        `disabled chat returns feature_disabled (got ${JSON.stringify(disabledCreate.body)})`
    );

    // Member creates task inheriting group timezone America/New_York
    const created = await apiCall('POST', `/api/chats/${GROUP_MAIN}/scheduled-tasks`, ALICE, {
        title: '晨会提醒',
        payloadText: '准备开始每日站会',
        mode: 'static',
        cronExpr: '0 9 * * 1-5',
        targetUserIds: [BOB.id],
    });
    expect(
        created.status === 201 &&
            created.body?.task?.timezone === 'America/New_York' &&
            created.body?.task?.scheduleKind === 'cron' &&
            created.body?.task?.canEdit === true &&
            created.body?.task?.canCancel === true &&
            created.body?.task?.targetUsers?.[0]?.username === 'bob_2a',
        `create succeeds with inherited timezone & mention user (got ${JSON.stringify(created.body)})`
    );
    createdTaskId = created.body.task.id;
    createdTaskUpdatedAt = created.body.task.updatedAt;

    // ChatDetailResponse.activeTasksCount reflects the new task
    const detail = await apiCall('GET', `/api/chats/${GROUP_MAIN}`, ALICE);
    expect(detail.body?.activeTasksCount === 1, `activeTasksCount is 1 (got ${detail.body?.activeTasksCount})`);

    // Observer GET list hides member display names and sets canCreate/canEdit false
    const observerList = await apiCall('GET', `/api/chats/${GROUP_MAIN}/scheduled-tasks`, OWNER);
    expect(
        observerList.status === 200 &&
            observerList.body?.canCreate === false &&
            observerList.body?.tasks?.[0]?.canEdit === false &&
            observerList.body?.tasks?.[0]?.creatorName === null &&
            observerList.body?.tasks?.[0]?.targetUsers?.length === 0,
        `observer list redacts member names and blocks edit/create (got ${JSON.stringify(observerList.body)})`
    );

    // Observer PATCH rejected with 403
    const observerPatch = await apiCall('PATCH', `/api/chats/${GROUP_MAIN}/scheduled-tasks/${createdTaskId}`, OWNER, {
        title: 'observer edit',
    });
    expect(observerPatch.status === 403 && observerPatch.body?.error?.code === 'forbidden', 'observer patch rejected');

    // Stale expectedUpdatedAt returns 409 conflict + etag_mismatch + currentUpdatedAt
    const stalePatch = await apiCall('PATCH', `/api/chats/${GROUP_MAIN}/scheduled-tasks/${createdTaskId}`, ALICE, {
        title: 'stale edit',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
    });
    expect(
        stalePatch.status === 409 &&
            stalePatch.body?.error?.code === 'conflict' &&
            stalePatch.body?.error?.detailCode === 'etag_mismatch' &&
            stalePatch.body?.error?.currentUpdatedAt === createdTaskUpdatedAt,
        `stale patch returns 409 etag_mismatch (got ${JSON.stringify(stalePatch.body)})`
    );

    // Valid PATCH with matching expectedUpdatedAt succeeds
    const patched = await apiCall('PATCH', `/api/chats/${GROUP_MAIN}/scheduled-tasks/${createdTaskId}`, ALICE, {
        title: '晨会提醒 v2',
        mode: 'agent',
        intervalSeconds: 3600,
        expectedUpdatedAt: createdTaskUpdatedAt,
    });
    expect(
        patched.status === 200 &&
            patched.body?.task?.title === '晨会提醒 v2' &&
            patched.body?.task?.mode === 'agent' &&
            patched.body?.task?.scheduleKind === 'interval' &&
            patched.body?.task?.intervalSeconds === 3600,
        `patch updates title/mode/schedule (got ${JSON.stringify(patched.body)})`
    );

    // Locked chat: creator can edit own task, other member gets 403 locked on create & edit
    const lockedTask = await apiCall('POST', `/api/chats/${GROUP_LOCKED}/scheduled-tasks`, ALICE, {
        payloadText: 'alice locked task',
        delaySeconds: 900,
    });
    expect(lockedTask.status === 201, 'alice creates before lock');
    await updateChatSettings({
        chatId: GROUP_LOCKED,
        patch: { settingsLocked: true },
        actor: { userId: OWNER.id, isOwner: true },
    });
    const bobCreateLocked = await apiCall('POST', `/api/chats/${GROUP_LOCKED}/scheduled-tasks`, BOB, {
        payloadText: 'bob blocked',
        delaySeconds: 900,
    });
    expect(bobCreateLocked.status === 403 && bobCreateLocked.body?.error?.code === 'locked', 'non-owner create blocked when locked');
    const bobEditLocked = await apiCall('PATCH', `/api/chats/${GROUP_LOCKED}/scheduled-tasks/${lockedTask.body.task.id}`, BOB, {
        title: 'bob edit blocked',
    });
    expect(bobEditLocked.status === 403 && bobEditLocked.body?.error?.code === 'locked', 'non-creator edit blocked when locked');
    const aliceEditOwnLocked = await apiCall('PATCH', `/api/chats/${GROUP_LOCKED}/scheduled-tasks/${lockedTask.body.task.id}`, ALICE, {
        title: 'alice self edit ok',
    });
    expect(aliceEditOwnLocked.status === 200 && aliceEditOwnLocked.body?.task?.title === 'alice self edit ok', 'creator can edit own task when locked');
});

await run('GET /api/chats/:chatId/members returns seen members for members and 403 for observers/strangers', async () => {
    const memberRes = await apiCall('GET', `/api/chats/${GROUP_MAIN}/members`, ALICE);
    expect(
        memberRes.status === 200 &&
            memberRes.body?.members?.length === 2 &&
            memberRes.body.members[0]?.userId === ALICE.id &&
            memberRes.body.members[1]?.username === 'bob_2a',
        `members ordered by lastSeenAt DESC (got ${JSON.stringify(memberRes.body)})`
    );

    const filtered = await apiCall('GET', `/api/chats/${GROUP_MAIN}/members?q=bob`, ALICE);
    expect(
        filtered.status === 200 &&
            filtered.body?.members?.length === 1 &&
            filtered.body.members[0]?.userId === BOB.id,
        'q filter narrows members'
    );

    const observerRes = await apiCall('GET', `/api/chats/${GROUP_MAIN}/members`, OWNER);
    expect(observerRes.status === 403 && observerRes.body?.error?.code === 'forbidden', 'observer cannot read chat members');

    const strangerRes = await apiCall('GET', `/api/chats/${GROUP_MAIN}/members`, CHARLIE);
    expect(strangerRes.status === 403 && strangerRes.body?.error?.code === 'forbidden', 'stranger cannot read chat members');
});

await run('GET /api/ops/tasks (and alias /api/ops/scheduled-tasks) is Owner-only and filters/paginates across chats', async () => {
    const memberDenied1 = await apiCall('GET', '/api/ops/tasks', ALICE);
    const memberDenied2 = await apiCall('GET', '/api/ops/scheduled-tasks', ALICE);
    expect(memberDenied1.status === 403 && memberDenied2.status === 403, 'non-Owner gets 403 on both ops task paths');

    const opsAll = await apiCall('GET', '/api/ops/tasks?status=active', OWNER);
    expect(
        opsAll.status === 200 &&
            opsAll.body?.globalActiveCount === 2 &&
            opsAll.body?.tasks?.length === 2 &&
            opsAll.body.tasks.some((t: any) => t.chatId === GROUP_MAIN && t.chatTitle === 'Main 2A') &&
            opsAll.body.tasks.some((t: any) => t.chatId === GROUP_LOCKED && t.chatTitle === 'Locked 2A'),
        `owner gets cross-chat overview (got ${JSON.stringify(opsAll.body)})`
    );

    const byMode = await apiCall('GET', '/api/ops/scheduled-tasks?status=active&mode=agent', OWNER);
    expect(
        byMode.status === 200 &&
            byMode.body?.tasks?.length === 1 &&
            byMode.body.tasks[0]?.id === createdTaskId,
        'alias endpoint filters by mode=agent'
    );

    const page1 = await apiCall('GET', '/api/ops/tasks?status=active&limit=1', OWNER);
    expect(page1.status === 200 && page1.body?.tasks?.length === 1 && typeof page1.body?.nextBeforeId === 'number', 'cursor page 1 returns nextBeforeId');
    const page2 = await apiCall('GET', `/api/ops/tasks?status=active&limit=1&beforeId=${page1.body.nextBeforeId}`, OWNER);
    expect(
        page2.status === 200 &&
            page2.body?.tasks?.length === 1 &&
            page2.body.tasks[0]?.id !== page1.body.tasks[0]?.id &&
            page2.body.nextBeforeId === null,
        'cursor page 2 returns remaining task and null cursor'
    );

    // Cancelling task drops activeTasksCount back to 0
    const cancelled = await apiCall('DELETE', `/api/chats/${GROUP_MAIN}/scheduled-tasks/${createdTaskId}`, ALICE);
    expect(cancelled.status === 200 && cancelled.body?.cancelled === true, 'task cancelled');
    const afterDetail = await apiCall('GET', `/api/chats/${GROUP_MAIN}`, ALICE);
    expect(afterDetail.body?.activeTasksCount === 0, 'activeTasksCount decremented to 0');
});

await run('/api/stats caches per (chatId, range), invalidates per chat on metric write, and returns commandTypes incl. scheduled', async () => {
    clearStatsCache();
    resetStatsCacheCounters();

    const makeMetric = (overrides: Partial<ReplyMetricInput>): ReplyMetricInput => {
        const startedAt = new Date(virtualNowMs - 10 * 60_000);
        const msgId = takeMessageId();
        return {
            chatId: GROUP_MAIN,
            userMessageId: msgId - 1,
            firstMessageId: msgId,
            versionId: 1,
            triggerUserId: ALICE.id,
            model: 'gemini-4-argon',
            platform: 'gemini',
            route: null,
            commandType: 'chat',
            isRetry: false,
            startedAt,
            requestStartedAt: new Date(startedAt.getTime() + 200),
            firstChunkAt: new Date(startedAt.getTime() + 1200),
            finishedAt: new Date(startedAt.getTime() + 3200),
            outcome: 'ok',
            errorKind: null,
            errorSummary: null,
            rounds: 1,
            toolCalls: 0,
            toolFailures: 0,
            toolUsage: [],
            promptTokens: 1000,
            cachedTokens: 200,
            cacheWriteTokens: null,
            outputTokens: 100,
            thoughtsTokens: 0,
            imageOutputTokens: null,
            contextMessages: 3,
            contextImages: 0,
            textChars: 300,
            thinkingChars: 0,
            hasImage: false,
            imageCount: 0,
            hasSticker: false,
            hasFile: false,
            roundRetries: null,
            tierRequested: null,
            priorityRounds: null,
            priorityPromptTokens: null,
            priorityCachedTokens: null,
            priorityOutputTokens: null,
            resumedRounds: null,
            checkpointRounds: null,
            ...overrides,
        };
    };

    await insertReplyMetric(makeMetric({ chatId: GROUP_MAIN, commandType: 'chat' }));
    await insertReplyMetric(makeMetric({ chatId: GROUP_MAIN, commandType: 'scheduled', outcome: 'ok' }));
    await insertReplyMetric(makeMetric({ chatId: GROUP_MAIN, commandType: 'scheduled', outcome: 'error', errorKind: 'timeout' }));
    await insertReplyMetric(makeMetric({ chatId: GROUP_LOCKED, commandType: 'chat' }));

    // 1. First read: miss, populates cache and includes commandTypes with 'scheduled'
    const first = await apiCall('GET', `/api/stats?chatId=${GROUP_MAIN}&range=7d`, ALICE);
    expect(first.status === 200, 'first stats read 200');
    const scheduledRow = first.body?.commandTypes?.find((row: any) => row.commandType === 'scheduled');
    const chatRow = first.body?.commandTypes?.find((row: any) => row.commandType === 'chat');
    expect(
        scheduledRow?.replies === 2 &&
            scheduledRow?.errorReplies === 1 &&
            scheduledRow?.errorRate === 0.5 &&
            chatRow?.replies === 1,
        `commandTypes breaks down scheduled and chat accurately (got ${JSON.stringify(first.body?.commandTypes)})`
    );
    expect(getStatsCacheStats().misses === 1 && getStatsCacheStats().hits === 0, '1 miss, 0 hits');

    // Also warm GROUP_LOCKED and global cache
    await apiCall('GET', `/api/stats?chatId=${GROUP_LOCKED}&range=7d`, ALICE);
    await apiCall('GET', '/api/stats?range=7d', OWNER);
    expect(getStatsCacheStats().misses === 3 && getStatsCacheStats().hits === 0, '3 misses after warming 3 keys');

    // 2. Second read within TTL hits cache
    const second = await apiCall('GET', `/api/stats?chatId=${GROUP_MAIN}&range=7d`, ALICE);
    expect(second.status === 200 && getStatsCacheStats().hits === 1 && getStatsCacheStats().misses === 3, 'cache hit within TTL');

    // 3. Writing a new metric to GROUP_MAIN invalidates GROUP_MAIN and global, NOT GROUP_LOCKED
    await insertReplyMetric(makeMetric({ chatId: GROUP_MAIN, commandType: 'scheduled' }));
    const lockedAfterMainWrite = await apiCall('GET', `/api/stats?chatId=${GROUP_LOCKED}&range=7d`, ALICE);
    expect(lockedAfterMainWrite.status === 200 && getStatsCacheStats().hits === 2, 'unrelated chat stays cached');

    const mainAfterWrite = await apiCall('GET', `/api/stats?chatId=${GROUP_MAIN}&range=7d`, ALICE);
    expect(
        mainAfterWrite.status === 200 &&
            mainAfterWrite.body?.kpis?.replies === 4 &&
            getStatsCacheStats().misses === 4,
        `main chat cache invalidated on write (replies=${mainAfterWrite.body?.kpis?.replies}, misses=${getStatsCacheStats().misses})`
    );

    const globalAfterWrite = await apiCall('GET', '/api/stats?range=7d', OWNER);
    expect(
        globalAfterWrite.status === 200 &&
            globalAfterWrite.body?.kpis?.replies === 5 &&
            getStatsCacheStats().misses === 5,
        'global cache invalidated on chat metric write'
    );

    // 4. Advancing clock past 45s TTL for 7d expires cache
    virtualNowMs += 50_000;
    const afterTtl = await apiCall('GET', `/api/stats?chatId=${GROUP_MAIN}&range=7d`, ALICE);
    expect(afterTtl.status === 200 && getStatsCacheStats().misses === 6, 'cache entry expires after TTL');
});

await run('conversation-list.ts batches findTelegramUsersByIds (1 query per page, 0 for observer) instead of N+1', async () => {
    const userIds = [9501, 9502, 9503, 9504, 9505];
    for (const [idx, uid] of userIds.entries()) {
        await upsertTelegramUser({
            userId: uid,
            firstName: `Member${idx + 1}`,
            username: `member_${idx + 1}`,
            isBot: false,
        });
        const rootMsgId = takeMessageId();
        const botMsgId = takeMessageId();
        const at = new Date(virtualNowMs - (idx + 1) * 60_000);
        await Message.create({
            chatId: GROUP_CONV,
            messageId: rootMsgId,
            fromBotSelf: false,
            userId: uid,
            date: at,
            userName: `Member${idx + 1}`,
            text: `Conversation ${idx + 1} question`,
            quoteText: null,
            file: null,
            fileMime: null,
            fileUniqueId: null,
            replyToId: null,
            chatCommand: null,
            modelParts: null,
            mediaHint: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
        });
        await Message.create({
            chatId: GROUP_CONV,
            messageId: botMsgId,
            fromBotSelf: true,
            userId: 7777,
            date: new Date(at.getTime() + 1000),
            userName: 'Bot',
            text: `Answer ${idx + 1}`,
            quoteText: null,
            file: null,
            fileMime: null,
            fileUniqueId: null,
            replyToId: rootMsgId,
            chatCommand: null,
            modelParts: null,
            mediaHint: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
        });
        await BotResponse.create({
            chatId: GROUP_CONV,
            messageId: botMsgId,
            userMessageId: rootMsgId,
            currentVersionIndex: 0,
            versions: JSON.stringify([
                {
                    id: 1,
                    text: `Answer ${idx + 1}`,
                    model: 'gemini-4-argon',
                    createdAt: new Date(at.getTime() + 1000).toISOString(),
                },
            ]),
            buttonState: ButtonState.NONE,
            metadata: JSON.stringify({ model: 'gemini-4-argon' }),
            createdAt: new Date(at.getTime() + 1000),
            updatedAt: new Date(at.getTime() + 1000),
        });
    }

    const originalFindAll = TelegramUser.findAll;
    let userLookupCalls = 0;
    const countedFindAll = (...args: Parameters<typeof TelegramUser.findAll>) => {
        userLookupCalls += 1;
        return Reflect.apply(originalFindAll, TelegramUser, args);
    };
    Object.defineProperty(TelegramUser, 'findAll', {
        value: countedFindAll,
        configurable: true,
        writable: true,
    });

    try {
        const memberView = await buildConversationListView({
            chatId: GROUP_CONV,
            access: 'member',
            limit: 10,
            before: null,
            now: new Date(virtualNowMs),
        });
        expect(memberView.conversations.length === 5, `5 conversations loaded (got ${memberView.conversations.length})`);
        expect(userLookupCalls === 1, `member list batches TelegramUser.findAll into 1 query (got ${userLookupCalls})`);
        expect(
            memberView.conversations.every(
                (item) => item.root.kind === 'user' && item.root.redacted === false && item.root.author.username !== null
            ),
            'all 5 member roots have hydrated usernames'
        );

        userLookupCalls = 0;
        const observerView = await buildConversationListView({
            chatId: GROUP_CONV,
            access: 'observer',
            limit: 10,
            before: null,
            now: new Date(virtualNowMs),
        });
        expect(observerView.conversations.length === 5, 'observer sees 5 conversation stubs');
        expect(userLookupCalls === 0, `observer performs 0 TelegramUser lookups (got ${userLookupCalls})`);
        expect(
            observerView.conversations.every((item) => item.root.kind === 'user' && item.root.redacted === true),
            'all 5 observer user roots are redacted'
        );
    } finally {
        Object.defineProperty(TelegramUser, 'findAll', {
            value: originalFindAll,
            configurable: true,
            writable: true,
        });
    }
});

reportResults(results);
