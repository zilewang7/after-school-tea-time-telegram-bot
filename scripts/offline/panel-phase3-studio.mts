/**
 * Offline cases for Phase 3 Slice 3B (Studio Backend & Migration v52):
 * - GET .../studio/meta (member allowed, observer 403, 5s health cache, workflows + limits)
 * - POST .../studio/generate (202 async for /pic 10-param & /vid 13-param, referenceMessages only,
 *   Owner-only guard for cloud engines, chat image override guard, concurrency & rate limits)
 * - Async job lifecycle -> MediaBlobStore persistence -> GET .../jobs/:jobId & GET .../gallery
 * - POST .../jobs/:jobId/cancel (creator/Owner allowed, other member 403, SSE cancelled)
 * - 30-day retention purge (`purgeExpiredStudioGenerations`)
 *
 * Run: npx tsx scripts/offline/panel-phase3-studio.mts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { signInitData, type InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForPhase3Studio_0123';
const OWNER: InitDataUserInput = { id: 4242, first_name: 'Owner' };
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };
const BOB: InitDataUserInput = { id: 5002, first_name: 'Bob' };

const blobDir = mkdtempSync(join(tmpdir(), 'konbot-studio-blobs-'));
process.on('exit', () => {
    try {
        rmSync(blobDir, { recursive: true, force: true });
    } catch {
        // Best effort temp dir cleanup
    }
});

process.env.OWNER_USER_ID = String(OWNER.id);
process.env.BOT_USER_ID = '7777';
process.env.MEDIA_BLOB_DIR = blobDir;
process.env.MEDIA_EXTERNAL_WRITE = 'true';

const CHAT_ID = -1009902001;
const OBSERVER_CHAT_ID = -1009902002;
process.env.ALLOWED_CHAT_IDS = `${CHAT_ID},${OBSERVER_CHAT_ID}`;

await setupOfflineDb();
const { Message } = await import('../../src/db/messageDTO.js');
const registry = await import('../../src/db/queries/panel-registry.js');
const { upsertTelegramUser } = await import('../../src/db/queries/user-queries.js');
const { loadChatSettingsCache, updateChatSettings } = await import('../../src/services/chat-settings-service.js');
const { createPanelEventBus } = await import('../../src/services/panel-event-bus.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const {
    insertStudioGeneration,
    purgeExpiredStudioGenerations,
} = await import('../../src/db/queries/studio-generations.js');

await loadChatSettingsCache();
await registry.upsertChatNow({ id: CHAT_ID, type: 'supergroup', title: 'Studio Chat' });
await registry.upsertChatNow({ id: OBSERVER_CHAT_ID, type: 'supergroup', title: 'Observer Studio Chat' });
await upsertTelegramUser({ userId: ALICE.id, firstName: 'Alice', isBot: false });
await upsertTelegramUser({ userId: BOB.id, firstName: 'Bob', isBot: false });

// Seed one chat message with an inline PNG so referenceMessages can reference it
const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);
const REF_MSG_ID = 101;
await Message.create({
    chatId: CHAT_ID,
    messageId: REF_MSG_ID,
    userId: ALICE.id,
    date: new Date(),
    userName: 'Alice',
    text: 'reference photo',
    file: TINY_PNG,
    fileMime: 'image/png',
    fromBotSelf: false,
});

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type StudioComfyClient = import('../../src/panel/routes/studio.js').StudioComfyClient;
type ComfyWorkflow = import('../../src/services/comfy-forward-service.js').ComfyWorkflow;

const membershipLookup: MembershipLookup = async (chatId, userId) => {
    if (chatId === CHAT_ID && (userId === ALICE.id || userId === BOB.id || userId === OWNER.id)) {
        return { status: 'member' };
    }
    return { status: 'left' };
};

const FAKE_WORKFLOWS: ComfyWorkflow[] = [
    {
        id: 'z-image-turbo',
        name: 'Z-Image Turbo',
        kind: 'text-to-image',
        input_image_required: false,
        accepted_inputs: [],
        default_options: { steps: 8 },
    },
    {
        id: 'flux2-edit',
        name: 'FLUX.2 Edit',
        kind: 'image-edit',
        input_image_required: true,
        accepted_inputs: ['input_image'],
        default_options: { steps: 20 },
    },
    {
        id: 'minimax-h3-turbo',
        name: 'MiniMax H3 Turbo',
        kind: 'text-to-video',
        input_image_required: false,
        accepted_inputs: ['input_image'],
        default_options: { steps: 6, lora_strength: 1 },
    },
];

const req = async (
    app: ReturnType<typeof createPanelApp>,
    user: InitDataUserInput,
    method: string,
    path: string,
    body?: unknown,
    nowMs = Date.now()
): Promise<{ status: number; body: any }> => {
    const headers = new Headers({
        'X-Init-Data': signInitData({ botToken: BOT_TOKEN, user, authDate: Math.floor(nowMs / 1000) }),
    });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const res = await app.request(path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: JSON.parse(await res.text()) };
};

const results: CaseResult[] = [];

results.push(
    await runCase('GET studio/meta enforces member-only access and debounces ComfyUI health checks for 5s', async () => {
        let clock = 1_700_100_000_000;
        let healthCalls = 0;
        const fakeComfy: StudioComfyClient = {
            isConfigured: () => true,
            checkHealth: async () => {
                healthCalls += 1;
                return { ok: true, queue: { running: 1, pending: 2 } };
            },
            listWorkflows: async () => FAKE_WORKFLOWS,
            submitGeneration: async () => 'remote-1',
            fetchGeneration: async () => ({ id: 'remote-1', status: 'succeeded', images: [], videos: [] }),
            downloadResult: async () => TINY_PNG,
        };
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(clock),
            version: 'test',
            now: () => clock,
            studioComfy: fakeComfy,
        });

        // Observer denied
        const obsRes = await req(app, OWNER, 'GET', `/api/chats/${OBSERVER_CHAT_ID}/studio/meta`, undefined, clock);
        expect(obsRes.status === 403, `observer denied studio/meta (got ${obsRes.status})`);

        const m1 = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/meta`, undefined, clock);
        expect(m1.status === 200, 'member gets 200 studio/meta');
        expect(m1.body.configured === true && m1.body.health.ok === true, 'health reports ok');
        expect(m1.body.health.queue.running === 1 && m1.body.health.queue.pending === 2, 'queue counts returned');
        expect(m1.body.workflows.length === 3, 'all 3 workflows returned');
        expect(m1.body.limits.vidSizeGrid === 32, 'limits returned');

        // Second call within 5s reuses cached health
        clock += 2_000;
        await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/meta`, undefined, clock);
        expect(healthCalls === 1, `health check debounced within 5s (calls=${healthCalls})`);

        // Call after 5s refreshes health
        clock += 4_000;
        await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/meta`, undefined, clock);
        expect(healthCalls === 2, `health check refreshed after 5s (calls=${healthCalls})`);
    })
);

results.push(
    await runCase('POST studio/generate enforces Owner-only cloud engines, referenceMessages-only, parameter bounds, and chat image switch', async () => {
        const fakeComfy: StudioComfyClient = {
            isConfigured: () => true,
            checkHealth: async () => ({ ok: true }),
            listWorkflows: async () => FAKE_WORKFLOWS,
            submitGeneration: async () => 'remote-unused',
            fetchGeneration: async () => ({ id: 'remote-unused', status: 'succeeded', images: [], videos: [] }),
            downloadResult: async () => TINY_PNG,
        };
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            studioComfy: fakeComfy,
        });

        // Member cannot use paid cloud engines
        const cloudDenied = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'image',
            engine: 'picbanana',
            workflowId: 'z-image-turbo',
            prompt: 'a cat',
        });
        expect(cloudDenied.status === 403, `member blocked from paid cloud engine (got ${cloudDenied.status})`);

        // Reject arbitrary raw upload fields (referenceMessages only)
        const rawUploadRejected = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'image',
            workflowId: 'flux2-edit',
            prompt: 'edit this',
            inputImageBase64: TINY_PNG.toString('base64'),
        });
        expect(rawUploadRejected.status === 400, `raw base64 upload rejected 400 (got ${rawUploadRejected.status})`);

        // Reject invalid /vid grid (not multiple of 32)
        const badVidGrid = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'video',
            workflowId: 'minimax-h3-turbo',
            prompt: 'ocean waves',
            options: { width: 500, height: 500 },
        });
        expect(badVidGrid.status === 400, `video width/height not multiple of 32 rejected 400 (got ${badVidGrid.status})`);

        // Reject /vid turbo steps outside 4-8
        const badVidSteps = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'video',
            workflowId: 'minimax-h3-turbo',
            prompt: 'ocean waves',
            options: { steps: 20, durationSeconds: 5 },
        });
        expect(badVidSteps.status === 400, `turbo video steps=20 rejected 400 (got ${badVidSteps.status})`);

        // Chat image override disabled blocks regular member
        await updateChatSettings({
            chatId: CHAT_ID,
            patch: { toolOverrides: { image: false } },
            actor: { userId: OWNER.id, isOwner: true },
        });
        const toolOffRes = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'image',
            workflowId: 'z-image-turbo',
            prompt: 'a sunset',
        });
        expect(toolOffRes.status === 403 && toolOffRes.body.error.detailCode === 'feature_disabled', 'disabled image tool blocks member');
        await updateChatSettings({
            chatId: CHAT_ID,
            patch: { toolOverrides: null },
            actor: { userId: OWNER.id, isOwner: true },
        });
    })
);

results.push(
    await runCase('POST studio/generate executes async job, stores media in MediaBlobStore, emits SSE, and serves gallery & /m/:token', async () => {
        const bus = createPanelEventBus();
        const events: Array<{ type: string; status: string }> = [];
        const unsub = bus.subscribe((env) => {
            if (env.topic === 'studio' && typeof env.payload === 'object' && env.payload !== null && 'status' in env.payload) {
                events.push({ type: env.type, status: String(env.payload.status) });
            }
        });

        let submittedInputImage: string | undefined;
        let pollCount = 0;
        const fakeComfy: StudioComfyClient = {
            isConfigured: () => true,
            checkHealth: async () => ({ ok: true }),
            listWorkflows: async () => FAKE_WORKFLOWS,
            submitGeneration: async (request) => {
                submittedInputImage = request.input_image?.data;
                return 'remote-edit-1';
            },
            fetchGeneration: async () => {
                pollCount += 1;
                if (pollCount === 1) {
                    return { id: 'remote-edit-1', status: 'running', images: [], videos: [] };
                }
                return {
                    id: 'remote-edit-1',
                    status: 'succeeded',
                    images: [{ index: 0, filename: 'out.png', url: '/img/0' }],
                    videos: [],
                };
            },
            downloadResult: async () => TINY_PNG,
        };

        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
            studioComfy: fakeComfy,
            studioPollIntervalMs: 10,
        });

        const createRes = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'image',
            workflowId: 'flux2-edit',
            prompt: 'add warm lighting',
            options: { seed: 42, steps: 20, cfg: 7, batchSize: 1, megapixels: 1, aspectMode: 'input' },
            referenceMessages: [{ slot: 'input_image', messageId: REF_MSG_ID }],
        });
        expect(createRes.status === 202, `async generate returns 202 (got ${createRes.status})`);
        const jobId: string = createRes.body.job.jobId;
        expect(createRes.body.job.status === 'queued', 'initial status is queued');
        expect(createRes.body.job.options.seed === 42, 'seed preserved in stored options');

        // Wait for background job to finish
        let finalJob: any = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            const poll = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}`);
            if (poll.body.job.status === 'succeeded') {
                finalJob = poll.body.job;
                break;
            }
        }
        unsub();

        expect(finalJob !== null, 'background job reached succeeded');
        expect(submittedInputImage === TINY_PNG.toString('base64'), 'referenceMessage image forwarded to ComfyUI');
        expect(finalJob.media.length === 1 && finalJob.media[0].url.startsWith('/m/'), 'signed /m/ URL generated');
        expect(finalJob.mediaExpired === false, 'media is available');

        // Signed /m/ URL serves exact PNG bytes from MediaBlobStore
        const mediaRes = await app.request(finalJob.media[0].url);
        expect(mediaRes.status === 200, `signed studio media serves 200 (got ${mediaRes.status})`);
        const mediaBytes = Buffer.from(await mediaRes.arrayBuffer());
        expect(mediaBytes.equals(TINY_PNG), 'served bytes match generated PNG');

        // Gallery lists the completed generation
        const galleryRes = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/gallery?kind=image&mineOnly=1`);
        expect(galleryRes.status === 200, 'gallery returns 200');
        expect(galleryRes.body.items.some((item: any) => item.jobId === jobId), 'gallery contains new job');

        // SSE emitted queued -> running -> succeeded
        const statuses = events.map((e) => e.status);
        expect(
            statuses.includes('queued') && statuses.includes('running') && statuses.includes('succeeded'),
            `SSE emitted lifecycle statuses (got ${JSON.stringify(statuses)})`
        );
        bus.reset();
    })
);

results.push(
    await runCase('POST studio/jobs/:jobId/cancel enforces creator/Owner permission, aborts polling, and retention purges >30d rows', async () => {
        const bus = createPanelEventBus();
        const fakeComfy: StudioComfyClient = {
            isConfigured: () => true,
            checkHealth: async () => ({ ok: true }),
            listWorkflows: async () => FAKE_WORKFLOWS,
            submitGeneration: async () => 'remote-slow',
            fetchGeneration: async () => ({ id: 'remote-slow', status: 'running', images: [], videos: [] }),
            downloadResult: async () => TINY_PNG,
        };
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
            studioComfy: fakeComfy,
            studioPollIntervalMs: 50,
        });

        const created = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'image',
            workflowId: 'z-image-turbo',
            prompt: 'slow scene',
        });
        expect(created.status === 202, 'slow job queued');
        const jobId: string = created.body.job.jobId;

        // Second concurrent job for Alice rejected 409
        const dup = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
            kind: 'image',
            workflowId: 'z-image-turbo',
            prompt: 'second concurrent',
        });
        expect(dup.status === 409, `concurrent job for non-owner rejected 409 (got ${dup.status})`);

        // Bob cannot cancel Alice's job
        const bobCancel = await req(app, BOB, 'POST', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}/cancel`);
        expect(bobCancel.status === 403, `other member cannot cancel job (got ${bobCancel.status})`);

        // Alice cancels her own job
        const aliceCancel = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}/cancel`);
        expect(aliceCancel.status === 200 && aliceCancel.body.cancelled === true, 'creator cancelled active job');
        expect(aliceCancel.body.job.status === 'cancelled', 'status updated to cancelled');

        // Re-cancelling is idempotent
        const again = await req(app, OWNER, 'POST', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}/cancel`);
        expect(again.status === 200 && again.body.cancelled === false, 're-cancel returns cancelled=false');

        // 30-day retention purge deletes only rows older than 30d
        const nowMs = Date.now();
        await insertStudioGeneration({
            jobId: 'studio_expired_old_row',
            chatId: CHAT_ID,
            creatorUserId: ALICE.id,
            kind: 'image',
            engine: 'comfy',
            workflowId: 'z-image-turbo',
            workflowName: 'Z-Image Turbo',
            prompt: 'old',
            optionsJson: '{}',
            spoiler: true,
            status: 'succeeded',
            createdAt: new Date(nowMs - 31 * 24 * 60 * 60 * 1000).toISOString(),
        });
        const purged = await purgeExpiredStudioGenerations(nowMs);
        expect(purged === 1, `purged 1 expired (>30d) row (got ${purged})`);
        bus.reset();
    })
);

results.push(
    await runCase('Studio persists replaceNegative & referenceMessages and exposes real progress & queuePosition on jobs & SSE', async () => {
        const bus = createPanelEventBus();
        const studioEvents: Array<{
            status: string;
            progress?: number | null;
            stage?: string | null;
            queuePosition?: number | null;
        }> = [];
        const unsub = bus.subscribe((env) => {
            if (env.topic === 'studio' && typeof env.payload === 'object' && env.payload !== null) {
                const rawStatus = Reflect.get(env.payload, 'status');
                const rawProgress = Reflect.get(env.payload, 'progress');
                const rawStage = Reflect.get(env.payload, 'stage');
                const rawQueuePos = Reflect.get(env.payload, 'queuePosition');
                studioEvents.push({
                    status: typeof rawStatus === 'string' ? rawStatus : '',
                    progress: typeof rawProgress === 'number' || rawProgress === null ? rawProgress : undefined,
                    stage: typeof rawStage === 'string' || rawStage === null ? rawStage : undefined,
                    queuePosition: typeof rawQueuePos === 'number' || rawQueuePos === null ? rawQueuePos : undefined,
                });
            }
        });

        let pollStep = 0;
        const pollGate: { release: (() => void) | null } = { release: null };
        const waitForStep = (): Promise<void> =>
            new Promise((resolve) => {
                pollGate.release = resolve;
            });
        const releaseNextStep = (): void => {
            const fn = pollGate.release;
            pollGate.release = null;
            fn?.();
        };
        const fakeComfy: StudioComfyClient = {
            isConfigured: () => true,
            checkHealth: async () => ({ ok: true, queue: { running: 1, pending: 1 } }),
            listWorkflows: async () => FAKE_WORKFLOWS,
            submitGeneration: async () => 'remote-progress-1',
            fetchGeneration: async () => {
                pollStep += 1;
                if (pollStep === 1) {
                    return { id: 'remote-progress-1', status: 'queued', queuePosition: 2, stage: 'waiting_gpu', images: [], videos: [] };
                }
                if (pollStep === 2) {
                    await waitForStep();
                    return { id: 'remote-progress-1', status: 'running', progress: 45, stage: 'sampling', images: [], videos: [] };
                }
                if (pollStep === 3) {
                    await waitForStep();
                    return {
                        id: 'remote-progress-1',
                        status: 'succeeded',
                        images: [{ index: 0, filename: 'prog.png', url: '/img/0' }],
                        videos: [],
                    };
                }
                return { id: 'remote-progress-1', status: 'running', progress: 45, stage: 'sampling', images: [], videos: [] };
            },
            downloadResult: async () => TINY_PNG,
        };

        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
            studioComfy: fakeComfy,
            studioPollIntervalMs: 5,
        });

        try {
            const createRes = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
                kind: 'image',
                workflowId: 'flux2-edit',
                prompt: 'sunset portrait',
                negativePrompt: 'blurry, lowres',
                negativePromptOverride: true,
                referenceMessages: [{ slot: 'input_image', messageId: REF_MSG_ID, mediaIndex: 0 }],
            });
            expect(createRes.status === 202, 'progress job returns 202');
            const jobId: string = createRes.body.job.jobId;
            expect(
                createRes.body.job.negativePromptOverride === true &&
                    createRes.body.job.replaceNegative === true &&
                    createRes.body.job.referenceMessages?.length === 1 &&
                    createRes.body.job.referenceMessages[0].messageId === REF_MSG_ID,
                '202 job view exposes negativePromptOverride/replaceNegative and referenceMessages'
            );

            // Wait until poll 1 (queued with queuePosition=2) settles
            for (let i = 0; i < 30 && pollGate.release === null; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            const queuedView = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}`);
            expect(
                queuedView.body.job.status === 'queued' && queuedView.body.job.queuePosition === 2,
                `queued job exposes queuePosition=2 (got ${JSON.stringify(queuedView.body.job)})`
            );

            // Release poll 2 -> running at 45% sampling
            releaseNextStep();
            for (let i = 0; i < 30 && pollGate.release === null; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            const runningView = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}`);
            expect(
                runningView.body.job.status === 'running' &&
                    runningView.body.job.progress === 45 &&
                    runningView.body.job.stage === 'sampling' &&
                    runningView.body.job.queuePosition === null,
                `running job exposes progress=45 & stage=sampling (got ${JSON.stringify(runningView.body.job)})`
            );

            // Release poll 3 -> succeeded
            releaseNextStep();
            let doneJob: any = null;
            for (let i = 0; i < 40; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10));
                const check = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/jobs/${jobId}`);
                if (check.body.job.status === 'succeeded') {
                    doneJob = check.body.job;
                    break;
                }
            }
            expect(doneJob !== null && doneJob.progress === 100, 'completed job reports progress=100');

            // Verify gallery persists and returns replaceNegative + referenceMessages
            const galleryRes = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/gallery?kind=image&mineOnly=1`);
            const item = galleryRes.body.items.find((entry: any) => entry.jobId === jobId);
            expect(
                item !== undefined &&
                    item.negativePromptOverride === true &&
                    item.replaceNegative === true &&
                    Array.isArray(item.referenceMessages) &&
                    item.referenceMessages.length === 1 &&
                    item.referenceMessages[0].slot === 'input_image' &&
                    item.referenceMessages[0].messageId === REF_MSG_ID,
                `gallery preserves replaceNegative & referenceMessages (got ${JSON.stringify(item)})`
            );

            // SSE emitted queuePosition and progress updates
            expect(
                studioEvents.some((e) => e.status === 'queued' && e.queuePosition === 2),
                `SSE emitted queued queuePosition=2 (got ${JSON.stringify(studioEvents)})`
            );
            expect(
                studioEvents.some((e) => e.status === 'running' && e.progress === 45 && e.stage === 'sampling'),
                `SSE emitted running progress=45 stage=sampling (got ${JSON.stringify(studioEvents)})`
            );
            expect(
                studioEvents.some((e) => e.status === 'succeeded' && e.progress === 100),
                'SSE emitted succeeded progress=100'
            );
        } finally {
            unsub();
            bus.reset();
        }
    })
);

results.push(
    await runCase('Owner-only paid cloud engines: meta availability, 403 non-owner, 503 unconfigured, 202 async dispatch', async () => {
        const bus = createPanelEventBus();
        const cloudCalls: Array<{ engine: string; prompt: string; refCount: number }> = [];
        type StudioCloudClient = import('../../src/panel/routes/studio.js').StudioCloudClient;
        const fakeCloud: StudioCloudClient = {
            availability: () => [
                { engine: 'picbanana', label: '/picbanana (Gemini)', configured: true, supportsReferences: true, maxReferences: 9 },
                { engine: 'picgpt', label: '/picgpt (OpenAI)', configured: false, supportsReferences: true, maxReferences: 9 },
                { engine: 'picgrok', label: '/picgrok (xAI)', configured: true, supportsReferences: false, maxReferences: 0 },
            ],
            isConfigured: (engine) => engine === 'picbanana' || engine === 'picgrok',
            generate: async (input) => {
                cloudCalls.push({ engine: input.engine, prompt: input.prompt, refCount: input.references.length });
                return { bytes: TINY_PNG, mimeType: 'image/png', fileName: `${input.engine}.png` };
            },
        };
        const unconfiguredComfy: StudioComfyClient = {
            isConfigured: () => false,
            checkHealth: async () => ({ ok: false, reason: '未配置' }),
            listWorkflows: async () => [],
            submitGeneration: async () => {
                throw new Error('comfy should not be called for cloud engines');
            },
            fetchGeneration: async () => {
                throw new Error('comfy should not be called');
            },
            downloadResult: async () => TINY_PNG,
        };

        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            eventBus: bus,
            studioComfy: unconfiguredComfy,
            studioCloud: fakeCloud,
        });

        try {
            // Meta exposes cloudEngines to Owner, omits for Member
            const ownerMeta = await req(app, OWNER, 'GET', `/api/chats/${CHAT_ID}/studio/meta`);
            expect(
                ownerMeta.status === 200 &&
                    Array.isArray(ownerMeta.body.cloudEngines) &&
                    ownerMeta.body.cloudEngines.length === 3 &&
                    ownerMeta.body.cloudEngines.find((e: any) => e.engine === 'picbanana')?.configured === true &&
                    ownerMeta.body.cloudEngines.find((e: any) => e.engine === 'picgpt')?.configured === false,
                `Owner meta exposes cloudEngines readiness (got ${JSON.stringify(ownerMeta.body.cloudEngines)})`
            );
            const memberMeta = await req(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/studio/meta`);
            expect(memberMeta.status === 200 && memberMeta.body.cloudEngines === undefined, 'Member meta omits cloudEngines');

            // Member still gets 403 for configured cloud engine
            const memberCloud = await req(app, ALICE, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
                kind: 'image',
                engine: 'picbanana',
                prompt: 'cloud cat',
            });
            expect(memberCloud.status === 403, `member gets 403 on cloud engine (got ${memberCloud.status})`);

            // Owner gets 503 only when provider is unconfigured
            const unconfCloud = await req(app, OWNER, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
                kind: 'image',
                engine: 'picgpt',
                prompt: 'unconfigured gpt',
            });
            expect(unconfCloud.status === 503, `unconfigured cloud engine gets 503 (got ${unconfCloud.status})`);

            // picgrok rejects referenceMessages with 400
            const grokWithRef = await req(app, OWNER, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
                kind: 'image',
                engine: 'picgrok',
                prompt: 'grok portrait',
                referenceMessages: [{ slot: 'reference_images', messageId: REF_MSG_ID }],
            });
            expect(grokWithRef.status === 400, `picgrok rejects referenceMessages with 400 (got ${grokWithRef.status})`);

            // Owner dispatches picbanana with reference image even when ComfyUI is unconfigured
            const bananaRes = await req(app, OWNER, 'POST', `/api/chats/${CHAT_ID}/studio/generate`, {
                kind: 'image',
                engine: 'picbanana',
                prompt: 'watercolor studio cat',
                referenceMessages: [{ slot: 'reference_images', messageId: REF_MSG_ID }],
            });
            expect(bananaRes.status === 202, `Owner picbanana returns 202 (got ${bananaRes.status})`);
            const cloudJobId: string = bananaRes.body.job.jobId;
            expect(bananaRes.body.job.engine === 'picbanana', 'job records picbanana engine');

            let finishedCloud: any = null;
            for (let i = 0; i < 40; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10));
                const check = await req(app, OWNER, 'GET', `/api/chats/${CHAT_ID}/studio/jobs/${cloudJobId}`);
                if (check.body.job.status === 'succeeded') {
                    finishedCloud = check.body.job;
                    break;
                }
            }
            expect(finishedCloud !== null, 'cloud job reached succeeded');
            expect(finishedCloud.media.length === 1 && finishedCloud.media[0].url.startsWith('/m/'), 'cloud image persisted to MediaBlobStore');
            expect(
                cloudCalls.length === 1 && cloudCalls[0]?.engine === 'picbanana' && cloudCalls[0]?.refCount === 1,
                `cloud client invoked with reference buffer (got ${JSON.stringify(cloudCalls)})`
            );
        } finally {
            bus.reset();
        }
    })
);

reportResults(results);
