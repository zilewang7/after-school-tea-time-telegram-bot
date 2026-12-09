/**
 * Offline DOM tests for the Mini App visual workshop (`/c/:chatId/studio`, Track 1):
 * - meta + ComfyUI health pill, Owner-only cloud engine banner (member) vs disabled cloud chips (Owner)
 * - exact /pic and /vid `StudioGenerateRequest` bodies (options + referenceMessages), validation
 * - 202 → polling refresh (RealtimeManager without SSE) → succeeded with spoiler-blurred media
 * - SSE `studio.job` events drive the refresh through `useLiveResource.onEvent`
 * - recovered running job + cancel with host confirm
 * - gallery filters, `beforeId` pagination, 复用全部参数 / 同 Seed 微调 / 用作参考图 refilling the form
 * - observer read-only notice with zero studio calls, image switch off, ComfyUI not configured
 * - 409 / 429 (Retry-After) / 503 / 403 error messages
 *
 * Run: pnpm test:offline webapp-studio
 */
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
    Window,
    type Element as HappyElement,
    type HTMLDivElement as HappyDivElement,
    type HTMLInputElement as HappyInputElement,
    type HTMLTextAreaElement as HappyTextAreaElement,
} from 'happy-dom';
import { extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ReactRuntime {
    createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
    act: (callback: () => void | Promise<void>) => Promise<void>;
}

interface ReactRootHandle {
    render: (element: unknown) => void;
    unmount: () => void;
}

interface ReactDomClientRuntime {
    createRoot: (container: HappyDivElement) => ReactRootHandle;
}

interface AppExports {
    readonly PanelApp: unknown;
    readonly createPanelMemoryRouter: (
        initialEntries: readonly string[],
        options?: { readonly navMode?: 'five-tab-hub' | 'four-tab'; readonly isOwner?: boolean }
    ) => unknown;
}

interface ToastLike {
    readonly message: string;
    readonly tone?: string;
}

interface HostBridgeLike {
    readonly ui: Record<string, unknown>;
}

interface HostExports {
    readonly createBrowserHostBridge: (options?: { readonly window?: unknown; readonly document?: unknown }) => HostBridgeLike;
}

type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface ApiExports {
    readonly createPanelApiClient: (options: { readonly fetchImpl: FetchImpl }) => unknown;
}

interface QueryExports {
    readonly createPanelQueryClient: (options?: { readonly maxRetries?: number }) => { readonly clear: () => void };
}

interface RealtimeSnapshotLike {
    readonly state: string;
    readonly mode: string;
    readonly activeSubscriberCount: number;
}

interface RealtimeManagerLike {
    readonly getSnapshot: () => RealtimeSnapshotLike;
    readonly refreshNow: () => void;
    readonly dispose: () => void;
}

interface RealtimeExports {
    readonly createRealtimeManager: (options: {
        readonly api: unknown;
        readonly sseEnabled?: boolean;
        readonly jitterRatio?: number;
        readonly unsubscribeDelayMs?: number;
    }) => RealtimeManagerLike;
}

const cssModuleHooks = registerHooks({
    load(url, context, nextLoad) {
        const cleanUrl = url.split('?')[0] ?? url;
        if (cleanUrl.endsWith('.module.css')) {
            const exportNames = extractCssModuleExports(readFileSync(fileURLToPath(cleanUrl), 'utf8'));
            const source = exportNames.map((name) => `export const ${name} = ${JSON.stringify(name)};`).join('\n');
            return { format: 'module', shortCircuit: true, source };
        }
        if (cleanUrl.endsWith('.css')) {
            return { format: 'module', shortCircuit: true, source: 'export {};' };
        }
        return nextLoad(url, context);
    },
});

const domWindow = new Window({ url: 'https://miniapp.example.test/' });
const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();

const installGlobal = (key: string, value: unknown): void => {
    if (!previousDescriptors.has(key)) {
        previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};

const initialGlobals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: domWindow,
    document: domWindow.document,
    navigator: domWindow.navigator,
    localStorage: domWindow.localStorage,
    HTMLElement: domWindow.HTMLElement,
    HTMLDialogElement: domWindow.HTMLDialogElement,
    HTMLDetailsElement: domWindow.HTMLDetailsElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLAnchorElement: domWindow.HTMLAnchorElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
    HTMLIFrameElement: domWindow.HTMLIFrameElement,
    HTMLVideoElement: domWindow.HTMLVideoElement,
    Node: domWindow.Node,
    Element: domWindow.Element,
    Event: domWindow.Event,
    KeyboardEvent: domWindow.KeyboardEvent,
    MouseEvent: domWindow.MouseEvent,
    CustomEvent: domWindow.CustomEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const [key, value] of Object.entries(initialGlobals)) {
    installGlobal(key, value);
}

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const importV2 = async <T,>(relativePath: string): Promise<T> =>
    import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src', relativePath)).href);

const app = await importV2<AppExports>('app/index.ts');
const hostMod = await importV2<HostExports>('host/index.ts');
const apiMod = await importV2<ApiExports>('api/index.ts');
const queryMod = await importV2<QueryExports>('query/index.ts');
const realtimeMod = await importV2<RealtimeExports>('realtime/index.ts');

// ---------- DOM helpers ----------

const flushTicks = async (count = 8): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 12));
        });
    }
};

const clickElement = async (element: HappyElement | null, description: string): Promise<void> => {
    expect(element !== null, `found ${description}`);
    if (element === null) return;
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flushTicks(4);
};

const setInputValue = async (input: HappyInputElement | null, value: string, description: string): Promise<void> => {
    expect(input !== null, `found ${description}`);
    if (input === null) return;
    const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')?.set;
    await React.act(async () => {
        if (setter !== undefined) setter.call(input, value);
        input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
};

const setTextareaValue = async (
    textarea: HappyTextAreaElement | null,
    value: string,
    description: string
): Promise<void> => {
    expect(textarea !== null, `found ${description}`);
    if (textarea === null) return;
    const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLTextAreaElement.prototype, 'value')?.set;
    await React.act(async () => {
        if (setter !== undefined) setter.call(textarea, value);
        textarea.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
};

const submitForm = async (form: HappyElement | null): Promise<void> => {
    expect(form !== null, 'found manual reference form');
    if (form === null) return;
    await React.act(async () => {
        form.dispatchEvent(new domWindow.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushTicks(3);
};

const buttons = (root: HappyElement | HappyDivElement): HappyElement[] => Array.from(root.querySelectorAll('button'));

const buttonByText = (root: HappyElement | HappyDivElement, text: string): HappyElement | null =>
    buttons(root).find((button) => (button.textContent ?? '').trim() === text) ?? null;

const radioByText = (root: HappyDivElement, groupLabel: string, text: string): HappyElement | null => {
    const group = root.querySelector(`[role="radiogroup"][aria-label="${groupLabel}"]`);
    if (group === null) return null;
    return Array.from(group.querySelectorAll('[role="radio"]')).find((item) => (item.textContent ?? '').trim() === text) ?? null;
};

const promptTextarea = (root: HappyDivElement): HappyTextAreaElement | null =>
    root.querySelector<HappyTextAreaElement>('textarea[placeholder^="描述想要的画面"]');

const briefTextarea = (root: HappyDivElement): HappyTextAreaElement | null =>
    root.querySelector<HappyTextAreaElement>('textarea[placeholder^="例如：猫咪"]');

const switchByLabel = (root: HappyDivElement, labelText: string): HappyElement | null =>
    Array.from(root.querySelectorAll('[role="switch"]')).find((element) => {
        const labelId = element.getAttribute('aria-labelledby');
        return labelId !== null && root.querySelector(`[id="${labelId}"]`)?.textContent === labelText;
    }) ?? null;

const jobCard = (root: HappyDivElement, jobId: string): HappyElement | null => root.querySelector(`li[data-job-id="${jobId}"]`);

// ---------- Fixtures ----------

const CHAT_ID = -1001000005678;
const OWNER_ID = 4242;
const MEMBER_ID = 5001;
const STUDIO_PATH = `/api/chats/${CHAT_ID}/studio`;

const WORKFLOWS = [
    {
        id: 'z-image-turbo',
        name: 'Z-Image Turbo',
        kind: 'text-to-image',
        mediaKind: 'image',
        inputImageRequired: false,
        acceptedInputs: [],
        defaultOptions: { steps: 8 },
    },
    {
        id: 'flux2-edit',
        name: 'FLUX.2 改图',
        kind: 'image-edit',
        mediaKind: 'image',
        inputImageRequired: true,
        acceptedInputs: ['input_image'],
        defaultOptions: {},
    },
    {
        id: 'minimax-h3-turbo',
        name: 'H3 Turbo',
        kind: 'text-to-video',
        mediaKind: 'video',
        inputImageRequired: false,
        acceptedInputs: ['input_image'],
        defaultOptions: { steps: 6, lora_strength: 1 },
    },
    {
        id: 'minimax-h3-base',
        name: 'H3 Base',
        kind: 'text-to-video',
        mediaKind: 'video',
        inputImageRequired: false,
        acceptedInputs: ['input_image', 'first_frame', 'last_frame', 'reference_images'],
        defaultOptions: { steps: 24, sampler_name: 'res_multistep' },
    },
];

const makeMeta = (configured = true) => ({
    configured,
    health: configured
        ? { ok: true, reason: null, queue: { running: 1, pending: 2 }, checkedAt: '2026-12-09T10:00:00.000Z' }
        : { ok: false, reason: '生成服务未配置', queue: null, checkedAt: '2026-12-09T10:00:00.000Z' },
    workflows: configured ? WORKFLOWS : [],
    limits: {
        picSteps: [1, 100],
        picCfg: [0, 100],
        picBatchSize: [1, 8],
        picMegapixels: [0.1, 4],
        vidDurationSeconds: [1, 15],
        vidShots: [1, 5],
        vidLoraStrength: [0, 2],
        vidSizeGrid: 32,
    },
});

const makeMe = (isOwner: boolean) => ({
    user: { id: isOwner ? OWNER_ID : MEMBER_ID, firstName: isOwner ? 'Owner' : 'Alice', lastName: null, username: null },
    isOwner,
    authenticatedBy: 'web',
    globalDefaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro'],
    chats: [],
    startTarget: null,
});

const makeDetail = (access: 'member' | 'observer', imageOverride: boolean | null = null) => ({
    chat: { chatId: CHAT_ID, type: 'supergroup', title: '工坊测试群', username: null, access },
    settings: {
        model: null,
        promptAddendum: null,
        promptTemplateIds: null,
        promptTemplatesAuto: false,
        paused: false,
        settingsLocked: false,
        toolOverrides: imageOverride === null ? null : { image: imageOverride },
        geminiPriority: null,
        thinkingEffort: null,
        richReplies: false,
        notepadReadOnly: false,
        updatedAt: '2026-12-09T10:00:00.000Z',
        updatedBy: null,
    },
    effectiveModel: 'gemini-2.5-pro',
    globalDefaultModel: 'gemini-2.5-pro',
    effectiveGeminiPriority: false,
    globalGeminiPriority: false,
    geminiPriorityCanEnable: false,
    thinkingEffortView: { current: null, effective: null, allowed: [] },
    tools: [],
    notepadSummary: { count: 0, pinnedCount: 0, maxEntries: 50, toolEnabled: true, readOnly: false },
    summary: null,
    recentAudit: [],
});

type JobFixture = Record<string, unknown>;

const makeJob = (overrides: JobFixture = {}): JobFixture => ({
    id: 101,
    jobId: 'studio_job0001',
    chatId: CHAT_ID,
    creatorUserId: MEMBER_ID,
    creatorName: 'Alice',
    kind: 'image',
    engine: 'comfy',
    workflowId: 'z-image-turbo',
    workflowName: 'Z-Image Turbo',
    prompt: '放学后的轻音部活动室',
    expandedPrompt: null,
    negativePrompt: null,
    options: { seed: 42 },
    spoiler: true,
    status: 'queued',
    errorMessage: null,
    media: [],
    mediaExpired: false,
    sentMessageId: null,
    createdAt: '2026-12-09T10:00:00.000Z',
    finishedAt: null,
    canCancel: true,
    ...overrides,
});

const jsonResponse = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json', 'X-Panel-Contract-Version': '2', ...headers },
    });

const errorResponse = (status: number, code: string, message: string, detailCode?: string, headers: Record<string, string> = {}) =>
    jsonResponse({ error: { code, message, ...(detailCode === undefined ? {} : { detailCode }) } }, status, headers);

// ---------- Fake backend ----------

interface RecordedRequest {
    readonly method: string;
    readonly path: string;
    readonly search: URLSearchParams;
    readonly body: unknown;
}

interface BackendConfig {
    isOwner?: boolean;
    access?: 'member' | 'observer';
    imageOverride?: boolean | null;
    configured?: boolean;
    cloudEngines?: readonly {
        readonly engine: 'picbanana' | 'picgpt' | 'picgrok';
        readonly label: string;
        readonly configured: boolean;
        readonly supportsReferences: boolean;
        readonly maxReferences: number;
    }[];
    job?: JobFixture;
    generate?: () => Response;
    cancel?: () => Response;
    gallery?: (search: URLSearchParams) => unknown;
    events?: () => Response;
}

const emptyGallery = { items: [], nextBeforeId: null };

const createBackend = (config: BackendConfig) => {
    const requests: RecordedRequest[] = [];
    const state = { ...config };

    const fetchImpl: FetchImpl = async (input, init) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(raw, 'https://miniapp.example.test');
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        requests.push({ method, path: url.pathname, search: url.searchParams, body });

        if (url.pathname === '/api/events') {
            return state.events?.() ?? errorResponse(404, 'not_found', 'no events');
        }
        if (url.pathname === '/api/me') return jsonResponse(makeMe(state.isOwner === true));
        if (url.pathname === `/api/chats/${CHAT_ID}`) {
            return jsonResponse(makeDetail(state.access ?? 'member', state.imageOverride ?? null));
        }
        if (url.pathname === `${STUDIO_PATH}/meta`) {
            const baseMeta = makeMeta(state.configured !== false);
            return jsonResponse(
                state.cloudEngines === undefined ? baseMeta : { ...baseMeta, cloudEngines: state.cloudEngines }
            );
        }
        if (url.pathname === `${STUDIO_PATH}/generate` && method === 'POST') {
            return state.generate?.() ?? jsonResponse({ job: state.job ?? makeJob() }, 202);
        }
        if (url.pathname.startsWith(`${STUDIO_PATH}/jobs/`) && url.pathname.endsWith('/cancel')) {
            return state.cancel?.() ?? errorResponse(404, 'not_found', '找不到该生成任务');
        }
        if (url.pathname.startsWith(`${STUDIO_PATH}/jobs/`)) {
            return jsonResponse({ job: state.job ?? makeJob() });
        }
        if (url.pathname === `${STUDIO_PATH}/gallery`) {
            return jsonResponse(state.gallery?.(url.searchParams) ?? emptyGallery);
        }
        return errorResponse(404, 'not_found', 'not found');
    };

    const count = (method: string, pathPrefix: string): number =>
        requests.filter((request) => request.method === method && request.path.startsWith(pathPrefix)).length;

    return { requests, state, fetchImpl, count };
};

type Backend = ReturnType<typeof createBackend>;

interface MountOptions {
    readonly backend: Backend;
    readonly sseEnabled?: boolean;
    readonly confirmDecision?: boolean;
}

const mountStudio = async ({ backend, sseEnabled = false, confirmDecision = true }: MountOptions) => {
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    const toasts: ToastLike[] = [];
    const confirms: unknown[] = [];
    const baseHost = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
    const host = {
        ...baseHost,
        ui: {
            ...baseHost.ui,
            toast: (request: ToastLike | string) => {
                toasts.push(typeof request === 'string' ? { message: request } : request);
            },
            confirm: async (request: unknown) => {
                confirms.push(request);
                return { confirmed: confirmDecision, via: 'app-dialog' };
            },
        },
    };
    const api = apiMod.createPanelApiClient({ fetchImpl: backend.fetchImpl });
    const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
    const realtimeManager = realtimeMod.createRealtimeManager({
        api,
        sseEnabled,
        jitterRatio: 0,
        unsubscribeDelayMs: 0,
    });
    const router = app.createPanelMemoryRouter([`/c/${CHAT_ID}/studio`], {
        navMode: 'five-tab-hub',
        isOwner: backend.state.isOwner === true,
    });

    await React.act(async () => {
        root.render(
            React.createElement(app.PanelApp, {
                bridge: host,
                api,
                queryClient,
                realtimeManager,
                router,
                autoStartThemeSync: false,
                autoReady: false,
            })
        );
    });
    await flushTicks(10);

    return {
        container,
        toasts,
        confirms,
        realtimeManager,
        text: () => container.textContent ?? '',
        dispose: async () => {
            await React.act(async () => {
                root.unmount();
            });
            realtimeManager.dispose();
            queryClient.clear();
            container.remove();
        },
    };
};

type Mounted = Awaited<ReturnType<typeof mountStudio>>;

const lastGenerateBody = (backend: Backend): unknown =>
    [...backend.requests].reverse().find((request) => request.path === `${STUDIO_PATH}/generate`)?.body;

const addManualReference = async (mounted: Mounted, addLabel: string, messageText: string): Promise<void> => {
    await clickElement(mounted.container.querySelector(`button[aria-label="${addLabel}"]`), `${addLabel} button`);
    const manual = mounted.container.querySelector<HappyInputElement>('input[aria-label="消息编号或链接"]');
    await setInputValue(manual, messageText, 'manual reference input');
    await submitForm(manual?.closest('form') ?? null);
};

const results: CaseResult[] = [];

results.push(
    await runCase('Member: health pill, Owner-only banner, exact /pic body, 202 → polling → succeeded media', async () => {
        const backend = createBackend({ isOwner: false, job: makeJob({ workflowId: 'flux2-edit', workflowName: 'FLUX.2 改图' }) });
        const mounted = await mountStudio({ backend });
        try {
            const pill = mounted.container.querySelector('[data-testid="studio-health-pill"]');
            expect(pill?.textContent?.includes('ComfyUI 在线 · 运行 1 · 排队 2') === true, `health pill shows queue (${pill?.textContent})`);
            expect(mounted.container.querySelector('[data-testid="studio-owner-only-banner"]') !== null, 'member sees Owner-only cloud banner');
            expect(radioByText(mounted.container, '生成引擎', '/picbanana') === null, 'member does not see cloud engine chips');

            // Validation blocks an empty prompt without calling the API
            await clickElement(buttonByText(mounted.container, '开始生成'), 'inline 开始生成 button');
            expect(mounted.text().includes('请填写提示词'), 'empty prompt shows validation error');
            expect(backend.count('POST', `${STUDIO_PATH}/generate`) === 0, 'validation failure sends no request');

            await clickElement(radioByText(mounted.container, '工作流（-w=）', 'FLUX.2 改图'), 'edit workflow chip');
            await setTextareaValue(promptTextarea(mounted.container), '  雨夜便利店门口的猫  ', 'prompt textarea');
            await addManualReference(mounted, '引用参考图', '#4688');
            expect(mounted.text().includes('#4688'), 'manual #4688 reference tile rendered');
            await clickElement(radioByText(mounted.container, '构图', '832×1216'), '832×1216 preset');
            await clickElement(mounted.container.querySelector('button[aria-label="增加张数"]'), 'batch +');
            await clickElement(mounted.container.querySelector('button[aria-label="增加张数"]'), 'batch +');
            await clickElement(buttonByText(mounted.container, '高级参数 · 负面词 / 步数 / CFG / Seed / 采样器'), 'advanced toggle');
            const stepsInput = Array.from(mounted.container.querySelectorAll<HappyInputElement>('input')).find(
                (element) => element.getAttribute('placeholder') === '默认 8'
            );
            expect(stepsInput === undefined, 'edit workflow has no steps default placeholder');
            const labelled = (text: string): HappyInputElement | null => {
                const label = Array.from(mounted.container.querySelectorAll('label')).find((item) => item.textContent === text);
                const id = label?.getAttribute('for');
                return id === null || id === undefined ? null : mounted.container.querySelector<HappyInputElement>(`[id="${id}"]`);
            };
            await setInputValue(labelled('步数 1–100'), '12', 'steps input');
            await setInputValue(labelled('CFG 0–100'), '3.5', 'cfg input');
            await setInputValue(labelled('Seed'), '42', 'seed input');
            await clickElement(mounted.container.querySelector('button[aria-label="锁定 Seed"]'), 'lock seed');

            await clickElement(buttonByText(mounted.container, '开始生成'), 'inline 开始生成 button');
            const expectedBody = {
                kind: 'image',
                engine: 'comfy',
                workflowId: 'flux2-edit',
                prompt: '雨夜便利店门口的猫',
                spoiler: true,
                deliverToChat: true,
                options: { width: 832, height: 1216, batchSize: 3, steps: 12, cfg: 3.5, seed: 42 },
                referenceMessages: [{ slot: 'input_image', messageId: 4688 }],
            };
            const sentBody = lastGenerateBody(backend);
            expect(isDeepStrictEqual(sentBody, expectedBody), `pic body matches exactly (got ${JSON.stringify(sentBody)})`);
            expect(mounted.toasts.some((toast) => toast.message.includes('已提交生成任务')), 'submit toast shown');

            const card = jobCard(mounted.container, 'studio_job0001');
            expect(card?.getAttribute('data-job-status') === 'queued', 'job card starts queued');
            expect(card?.textContent?.includes('排队中') === true, 'queued chip label');
            expect(mounted.realtimeManager.getSnapshot().activeSubscriberCount === 1, 'subscribes to studio topic while active');

            backend.state.job = makeJob({ workflowId: 'flux2-edit', workflowName: 'FLUX.2 改图', status: 'running' });
            await React.act(async () => {
                mounted.realtimeManager.refreshNow();
            });
            await flushTicks(4);
            expect(jobCard(mounted.container, 'studio_job0001')?.textContent?.includes('生成中') === true, 'poll moves card to 生成中');

            const galleryCallsBefore = backend.count('GET', `${STUDIO_PATH}/gallery`);
            backend.state.job = makeJob({
                workflowId: 'flux2-edit',
                workflowName: 'FLUX.2 改图',
                status: 'succeeded',
                canCancel: false,
                finishedAt: '2026-12-09T10:00:42.000Z',
                sentMessageId: 9100,
                media: [
                    { kind: 'image', mimeType: 'image/png', sizeBytes: 1024, fileName: 'a.png', url: '/m/token-a' },
                    { kind: 'image', mimeType: 'image/png', sizeBytes: 1024, fileName: 'b.png', url: '/m/token-b' },
                ],
            });
            await React.act(async () => {
                mounted.realtimeManager.refreshNow();
            });
            await flushTicks(6);
            const doneCard = jobCard(mounted.container, 'studio_job0001');
            expect(doneCard?.getAttribute('data-job-status') === 'succeeded', 'card reaches succeeded');
            expect(doneCard?.querySelectorAll('img').length === 2, 'two result previews rendered');
            expect(doneCard?.textContent?.includes('剧透遮罩 · 点按揭开') === true, 'spoiler cover shown');
            expect(doneCard?.textContent?.includes('已发送到群 #9100') === true, 'delivery label uses sentMessageId');
            expect(doneCard?.textContent?.includes('42s') === true, `elapsed shows total duration (${doneCard?.textContent})`);
            expect(mounted.toasts.some((toast) => toast.message.includes('生成完成')), 'completion toast');
            expect(backend.count('GET', `${STUDIO_PATH}/gallery`) > galleryCallsBefore, 'terminal job refreshes gallery');
            expect(mounted.realtimeManager.getSnapshot().activeSubscriberCount === 0, 'unsubscribes after terminal state');
            expect(labelled('Seed')?.value === '42', 'locked seed survives submit');
            expect(mounted.container.querySelector('button[aria-label="解锁 Seed"]') !== null, 'seed stays locked');
        } finally {
            await mounted.dispose();
        }
    })
);

const sseStream = () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
            controller = streamController;
        },
    });
    return {
        response: () =>
            new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
        push: (frame: string) => controller?.enqueue(encoder.encode(frame)),
        close: () => {
            try {
                controller?.close();
            } catch {
                // already closed by the manager's abort
            }
        },
    };
};

const studioEventFrame = (id: number, jobId: string, status: string): string =>
    `id: ${id}\nevent: studio.job\ndata: ${JSON.stringify({
        id: String(id),
        topic: 'studio',
        type: 'studio.job',
        at: '2026-12-09T10:00:00.000Z',
        chatId: CHAT_ID,
        payload: { chatId: CHAT_ID, jobId, kind: 'image', status },
    })}\n\n`;

results.push(
    await runCase('SSE studio.job events refresh the tracked job through useLiveResource onEvent', async () => {
        const stream = sseStream();
        const backend = createBackend({ isOwner: false, job: makeJob({ jobId: 'studio_sse0001' }), events: stream.response });
        const mounted = await mountStudio({ backend, sseEnabled: true });
        try {
            await setTextareaValue(promptTextarea(mounted.container), '猫咪在键盘上睡着', 'prompt textarea');
            await clickElement(buttonByText(mounted.container, '高级参数 · 负面词 / 步数 / CFG / Seed / 采样器'), 'advanced toggle');
            await clickElement(mounted.container.querySelector('button[aria-label="随机 Seed"]'), 'random seed');
            const rolledSeed = mounted.container.querySelector<HappyInputElement>('input[placeholder="随机"]')?.value ?? '';
            expect(/^\d+$/.test(rolledSeed), `🎲 fills a numeric seed (${rolledSeed})`);
            await clickElement(buttonByText(mounted.container, '开始生成'), 'inline 开始生成 button');
            await flushTicks(4);
            const submitted = lastGenerateBody(backend);
            expect(
                typeof submitted === 'object' && submitted !== null &&
                    isDeepStrictEqual(Reflect.get(submitted, 'options'), { batchSize: 1, seed: Number(rolledSeed) }),
                `default z-image body sends only batchSize + rolled seed (got ${JSON.stringify(submitted)})`
            );
            expect(
                mounted.container.querySelector<HappyInputElement>('input[placeholder="随机"]')?.value === '',
                'unlocked seed is cleared after a successful submit'
            );
            expect(backend.count('GET', '/api/events') >= 1, 'opens /api/events while a job is active');
            expect(mounted.realtimeManager.getSnapshot().mode === 'sse', `realtime mode is sse (${mounted.realtimeManager.getSnapshot().state})`);
            expect(mounted.text().includes('实时推送'), 'jobs panel says 实时推送');

            const jobGetsBefore = backend.count('GET', `${STUDIO_PATH}/jobs/`);
            backend.state.job = makeJob({ jobId: 'studio_sse0001', status: 'running' });
            stream.push(studioEventFrame(1, 'studio_sse0001', 'running'));
            await flushTicks(4);
            expect(backend.count('GET', `${STUDIO_PATH}/jobs/`) === jobGetsBefore + 1, 'event triggers one job refetch');
            expect(jobCard(mounted.container, 'studio_sse0001')?.textContent?.includes('生成中') === true, 'card shows 生成中 after event');

            // Someone else's job only refreshes the gallery
            const galleryBefore = backend.count('GET', `${STUDIO_PATH}/gallery`);
            stream.push(studioEventFrame(2, 'studio_other999', 'succeeded'));
            await flushTicks(4);
            expect(backend.count('GET', `${STUDIO_PATH}/jobs/`) === jobGetsBefore + 1, 'foreign job event does not refetch our job');
            expect(backend.count('GET', `${STUDIO_PATH}/gallery`) > galleryBefore, 'foreign terminal event refreshes gallery');

            backend.state.job = makeJob({
                jobId: 'studio_sse0001',
                status: 'failed',
                canCancel: false,
                errorMessage: 'CUDA out of memory',
                finishedAt: '2026-12-09T10:00:05.000Z',
            });
            stream.push(studioEventFrame(3, 'studio_sse0001', 'failed'));
            await flushTicks(5);
            const failedCard = jobCard(mounted.container, 'studio_sse0001');
            expect(failedCard?.textContent?.includes('失败') === true, 'card shows 失败');
            expect(failedCard?.textContent?.includes('CUDA out of memory') === true, 'card shows error message');
            expect(mounted.toasts.some((toast) => toast.tone === 'error'), 'failure toast');
        } finally {
            stream.close();
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('Recovered running job is cancelled after host confirm (L2)', async () => {
        const runningJob = makeJob({ id: 88, jobId: 'studio_recover1', status: 'running', prompt: '恢复中的任务' });
        const backend = createBackend({
            isOwner: false,
            job: runningJob,
            gallery: (search) => (search.get('mineOnly') === '1' && search.get('limit') === '10' ? { items: [runningJob], nextBeforeId: null } : emptyGallery),
            cancel: () =>
                jsonResponse({
                    job: makeJob({ ...runningJob, status: 'cancelled', canCancel: false, finishedAt: '2026-12-09T10:00:09.000Z' }),
                    cancelled: true,
                }),
        });
        const mounted = await mountStudio({ backend, confirmDecision: true });
        try {
            const card = jobCard(mounted.container, 'studio_recover1');
            expect(card?.textContent?.includes('生成中') === true, 'recovered running job appears in 我的任务');
            await clickElement(card === null ? null : buttonByText(card, '取消'), 'cancel button');
            const confirmRequest = mounted.confirms[0];
            expect(
                typeof confirmRequest === 'object' && confirmRequest !== null && Reflect.get(confirmRequest, 'level') === 'L2',
                'running job cancel asks for L2 confirm'
            );
            expect(backend.count('POST', `${STUDIO_PATH}/jobs/studio_recover1/cancel`) === 1, 'cancel endpoint called once');
            expect(jobCard(mounted.container, 'studio_recover1')?.getAttribute('data-job-status') === 'cancelled', 'card shows cancelled');
            expect(mounted.toasts.some((toast) => toast.message === '已取消生成任务'), 'cancel toast');
        } finally {
            await mounted.dispose();
        }
    })
);

const imageItem = makeJob({
    id: 60,
    jobId: 'studio_gal0060',
    creatorName: 'Bob',
    prompt: '赛博庙会的舞狮，俯视角',
    status: 'succeeded',
    canCancel: false,
    spoiler: false,
    sentMessageId: 9001,
    options: { seed: 777, steps: 20, aspectMode: 'landscape', batchSize: 2 },
    media: [{ kind: 'image', mimeType: 'image/png', sizeBytes: 2048, fileName: 'lion.png', url: '/m/token-lion' }],
    finishedAt: '2026-12-09T10:01:00.000Z',
});
const videoItem = makeJob({
    id: 55,
    jobId: 'studio_gal0055',
    kind: 'video',
    workflowId: 'minimax-h3-base',
    workflowName: 'H3 Base',
    prompt: '海边灯塔延时，三镜头',
    status: 'succeeded',
    canCancel: false,
    options: { seed: 31, mode: 'ref2va', shots: 3, durationSeconds: 8, aspectRatio: '9:16' },
    media: [{ kind: 'video', mimeType: 'video/mp4', sizeBytes: 4096, fileName: 'tower.mp4', url: '/m/token-tower' }],
});
const olderItem = makeJob({ id: 40, jobId: 'studio_gal0040', prompt: '像素风咖啡馆', status: 'failed', errorMessage: 'OOM', canCancel: false });

results.push(
    await runCase('Gallery filters, beforeId pagination, 复用全部参数 / 同 Seed 微调 / 用作参考图 refill the form', async () => {
        const backend = createBackend({
            isOwner: false,
            gallery: (search) => {
                if (search.get('limit') !== '20') return emptyGallery;
                if (search.get('beforeId') === '55') return { items: [olderItem], nextBeforeId: null };
                return { items: [imageItem, videoItem], nextBeforeId: 55 };
            },
        });
        const mounted = await mountStudio({ backend });
        try {
            expect(mounted.container.querySelectorAll('li[data-gallery-id]').length === 2, 'first gallery page renders 2 items');
            await clickElement(buttonByText(mounted.container, '加载更多'), 'load more');
            const pageTwo = backend.requests.find((request) => request.path === `${STUDIO_PATH}/gallery` && request.search.get('beforeId') === '55');
            expect(pageTwo !== undefined, 'second page requested with beforeId=55');
            expect(mounted.container.querySelectorAll('li[data-gallery-id]').length === 3, 'pagination appends items');
            expect(mounted.container.querySelector('li[data-gallery-id="40"]')?.textContent?.includes('失败') === true, 'failed item shows status overlay');

            const imageCard = mounted.container.querySelector('li[data-gallery-id="60"]');
            await clickElement(imageCard === null ? null : buttonByText(imageCard, '详情'), 'image detail button');
            expect(mounted.text().includes('作品详情'), 'detail sheet opened');
            expect(mounted.text().includes('777'), 'recipe lists seed');
            await clickElement(buttonByText(mounted.container, '复用全部参数'), '复用全部参数');
            expect(promptTextarea(mounted.container)?.value === '赛博庙会的舞狮，俯视角', 'prompt refilled');
            expect(radioByText(mounted.container, '构图', '横屏')?.getAttribute('aria-checked') === 'true', 'aspect mode refilled');
            expect(mounted.container.querySelector('[role="group"][aria-label="张数"]')?.textContent?.includes('2') === true, 'batch size refilled');
            expect(mounted.text().includes('Seed 777') && !mounted.text().includes('Seed 777 🔒'), 'seed refilled unlocked');

            await clickElement(imageCard === null ? null : buttonByText(imageCard, '详情'), 'image detail button again');
            await clickElement(buttonByText(mounted.container, '同 Seed 微调'), '同 Seed 微调');
            expect(mounted.text().includes('Seed 777 🔒'), 'same-seed reuse locks the seed');

            await clickElement(imageCard === null ? null : buttonByText(imageCard, '详情'), 'image detail button third time');
            await clickElement(buttonByText(mounted.container, '用作参考图'), '用作参考图');
            expect(radioByText(mounted.container, '工作流（-w=）', 'FLUX.2 改图')?.getAttribute('aria-checked') === 'true', 'switches to an edit workflow');
            expect(mounted.container.querySelector('img[alt="参考图 #9001"]') !== null, 'gallery work attached as reference #9001');

            const videoCard = mounted.container.querySelector('li[data-gallery-id="55"]');
            await clickElement(videoCard === null ? null : buttonByText(videoCard, '复用参数'), 'video quick reuse');
            expect(mounted.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent === '视频 /vid', 'video reuse switches to vid tab');
            expect(briefTextarea(mounted.container)?.value === '海边灯塔延时，三镜头', 'video brief refilled');
            expect(radioByText(mounted.container, '条件模式', 'ref2va 参考图')?.getAttribute('aria-checked') === 'true', 'video mode refilled');
            expect(radioByText(mounted.container, '宽高比', '9:16')?.getAttribute('aria-checked') === 'true', 'video ratio refilled');

            await clickElement(radioByText(mounted.container, '作品类型', '视频'), 'video filter');
            expect(
                backend.requests.some((request) => request.path === `${STUDIO_PATH}/gallery` && request.search.get('kind') === 'video'),
                'kind=video filter requested'
            );
            await clickElement(buttonByText(mounted.container, '只看我的'), 'mine only toggle');
            expect(
                backend.requests.some(
                    (request) =>
                        request.path === `${STUDIO_PATH}/gallery` && request.search.get('mineOnly') === '1' && request.search.get('limit') === '20'
                ),
                'mineOnly=1 requested'
            );
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('Exact /vid body: fl2va frames, raw greys shots, size aligned to 32; drafts survive tab switches', async () => {
        const backend = createBackend({ isOwner: false, job: makeJob({ kind: 'video', jobId: 'studio_vid0001' }) });
        const mounted = await mountStudio({ backend });
        try {
            await setTextareaValue(promptTextarea(mounted.container), '画图草稿', 'pic prompt');
            await clickElement(mounted.container.querySelector('[role="tab"]:nth-child(2)'), 'vid tab');
            expect(mounted.container.querySelector('[role="radiogroup"][aria-label="生成引擎"]') === null, 'video has no engine picker');
            await clickElement(radioByText(mounted.container, '视频工作流（-w=）', 'H3 Base'), 'base workflow');
            await setTextareaValue(briefTextarea(mounted.container), 'Opening shot: a lighthouse at dusk.', 'vid brief');
            await clickElement(switchByLabel(mounted.container, '直接写 H3 Prompt（-raw=1）'), 'raw switch');
            expect(radioByText(mounted.container, '分镜数', '3')?.hasAttribute('disabled') === true, 'raw=1 disables shots');
            expect(mounted.text().includes('直写模式不使用分镜数'), 'raw hint shown');

            await clickElement(radioByText(mounted.container, '条件模式', 'fl2va 首尾帧'), 'fl2va mode');
            await addManualReference(mounted, '引用首帧', '11');
            await addManualReference(mounted, '引用尾帧', `https://t.me/c/${String(CHAT_ID).slice(4)}/12`);

            await clickElement(buttonByText(mounted.container, '高级参数 · 尺寸 / 步数 / LoRA / Seed / 采样器'), 'vid advanced');
            await setInputValue(mounted.container.querySelector<HappyInputElement>('input[aria-label="视频宽度"]'), '1000', 'width');
            await setInputValue(mounted.container.querySelector<HappyInputElement>('input[aria-label="视频高度"]'), '700', 'height');
            expect(mounted.text().includes('尺寸须在 64–4096 之间且为 32 的倍数'), 'off-grid size warning');
            await clickElement(buttonByText(mounted.container, '对齐到 32 倍数'), 'align button');
            expect(mounted.container.querySelector<HappyInputElement>('input[aria-label="视频宽度"]')?.value === '992', 'width aligned to 992');
            expect(mounted.container.querySelector<HappyInputElement>('input[aria-label="视频高度"]')?.value === '704', 'height aligned to 704');

            await clickElement(buttonByText(mounted.container, '开始生成'), 'inline 开始生成');
            const expectedBody = {
                kind: 'video',
                workflowId: 'minimax-h3-base',
                prompt: 'Opening shot: a lighthouse at dusk.',
                spoiler: true,
                deliverToChat: true,
                options: { mode: 'fl2va', raw: true, durationSeconds: 5, width: 992, height: 704 },
                referenceMessages: [
                    { slot: 'first_frame', messageId: 11 },
                    { slot: 'last_frame', messageId: 12 },
                ],
            };
            const sentBody = lastGenerateBody(backend);
            expect(isDeepStrictEqual(sentBody, expectedBody), `vid body matches exactly (got ${JSON.stringify(sentBody)})`);

            await clickElement(mounted.container.querySelector('[role="tab"]:nth-child(1)'), 'pic tab');
            expect(promptTextarea(mounted.container)?.value === '画图草稿', 'pic draft survives tab switches');
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('Owner sees configured cloud engines enabled & unconfigured disabled; observer gets read-only notice with zero studio calls', async () => {
        // When no cloud engines are configured in meta, all 3 stay disabled with unconfigured note
        const ownerUnconfigured = await mountStudio({ backend: createBackend({ isOwner: true, imageOverride: false }) });
        try {
            expect(ownerUnconfigured.container.querySelector('[data-testid="studio-owner-only-banner"]') === null, 'owner has no member banner');
            for (const engine of ['/picbanana', '/picgpt', '/picgrok']) {
                const chip = radioByText(ownerUnconfigured.container, '生成引擎', engine);
                expect(chip !== null && chip.hasAttribute('disabled'), `${engine} visible but disabled when unconfigured`);
            }
            expect(radioByText(ownerUnconfigured.container, '生成引擎', 'ComfyUI 本地')?.getAttribute('aria-checked') === 'true', 'comfy selected');
            expect(ownerUnconfigured.text().includes('未检测到对应 API 环境变量'), 'owner sees unconfigured cloud note');
            expect(!ownerUnconfigured.text().includes('本聊天已关闭生图能力'), 'image switch does not block the owner');
        } finally {
            await ownerUnconfigured.dispose();
        }

        // When picbanana is configured in meta, Owner can select and submit even if ComfyUI is unconfigured
        const ownerCloudBackend = createBackend({
            isOwner: true,
            configured: false,
            cloudEngines: [
                { engine: 'picbanana', label: '/picbanana (Gemini)', configured: true, supportsReferences: true, maxReferences: 9 },
                { engine: 'picgpt', label: '/picgpt (OpenAI)', configured: false, supportsReferences: true, maxReferences: 9 },
                { engine: 'picgrok', label: '/picgrok (xAI)', configured: false, supportsReferences: false, maxReferences: 0 },
            ],
            job: makeJob({ jobId: 'studio_cloud01', engine: 'picbanana', workflowId: 'picbanana', workflowName: '/picbanana (Gemini)' }),
        });
        const ownerCloud = await mountStudio({ backend: ownerCloudBackend });
        try {
            const bananaChip = radioByText(ownerCloud.container, '生成引擎', '/picbanana');
            const gptChip = radioByText(ownerCloud.container, '生成引擎', '/picgpt');
            expect(bananaChip !== null && !bananaChip.hasAttribute('disabled'), '/picbanana enabled for Owner when configured');
            expect(gptChip !== null && gptChip.hasAttribute('disabled'), '/picgpt stays disabled when unconfigured');
            await clickElement(bananaChip, '/picbanana chip');
            expect(!ownerCloud.text().includes('ComfyUI）未配置，暂时无法提交'), 'Owner not blocked when configured cloud engine is selected');
            await setTextareaValue(promptTextarea(ownerCloud.container), '水彩风格的樱花教室', 'cloud prompt');
            await clickElement(buttonByText(ownerCloud.container, '开始生成'), 'submit cloud job');
            await flushTicks(4);
            const cloudBody = lastGenerateBody(ownerCloudBackend);
            expect(
                typeof cloudBody === 'object' &&
                    cloudBody !== null &&
                    Reflect.get(cloudBody, 'engine') === 'picbanana' &&
                    Reflect.get(cloudBody, 'workflowId') === 'picbanana' &&
                    Reflect.get(cloudBody, 'prompt') === '水彩风格的樱花教室',
                `Owner submits picbanana payload (got ${JSON.stringify(cloudBody)})`
            );
        } finally {
            await ownerCloud.dispose();
        }

        const observerBackend = createBackend({ isOwner: false, access: 'observer' });
        const observer = await mountStudio({ backend: observerBackend });
        try {
            expect(observer.text().includes('视觉工坊仅对本群成员开放'), 'observer read-only notice');
            expect(observer.container.querySelector('textarea') === null, 'observer has no form');
            expect(observerBackend.requests.every((request) => !request.path.startsWith(STUDIO_PATH)), 'observer sends 0 studio requests');
        } finally {
            await observer.dispose();
        }
    })
);

results.push(
    await runCase('Reuse restores replaceNegative & referenceMessages; StudioJobCard renders determinate progress & queuePosition', async () => {
        const queuedJob = makeJob({
            jobId: 'studio_prog01',
            status: 'queued',
            queuePosition: 3,
            progress: null,
        });
        const reuseItem = makeJob({
            id: 77,
            jobId: 'studio_reuse77',
            workflowId: 'flux2-edit',
            workflowName: 'FLUX.2 改图',
            prompt: '夕阳窗边的吉他',
            negativePrompt: '模糊，过曝',
            negativePromptOverride: true,
            replaceNegative: true,
            referenceMessages: [{ slot: 'input_image', messageId: 4688, mediaIndex: 0 }],
            options: { seed: 9123, steps: 18 },
            status: 'succeeded',
            media: [{ kind: 'image', mimeType: 'image/png', sizeBytes: 1200, fileName: 'out.png', url: '/m/reuse77' }],
            canCancel: false,
        });

        const backend = createBackend({
            isOwner: false,
            job: queuedJob,
            gallery: (search) => ({
                items: search.get('mineOnly') === '1' ? [queuedJob] : [reuseItem],
                nextBeforeId: null,
            }),
        });
        const mounted = await mountStudio({ backend });
        try {
            // Queued job displays queue position
            const card1 = jobCard(mounted.container, 'studio_prog01');
            expect(card1?.textContent?.includes('排队第 3 位') === true, `queued job shows 排队第 3 位 (got ${card1?.textContent})`);
            const bar1 = card1?.querySelector('[role="progressbar"]');
            expect(bar1?.getAttribute('aria-valuenow') === null, 'queued bar stays indeterminate');

            // Update job to running with determinate progress=65 & stage=sampling -> triggers refresh on poll
            backend.state.job = makeJob({
                jobId: 'studio_prog01',
                status: 'running',
                progress: 65,
                stage: 'sampling',
                queuePosition: null,
            });
            mounted.realtimeManager.refreshNow();
            await flushTicks(5);
            const card2 = jobCard(mounted.container, 'studio_prog01');
            expect(
                card2?.textContent?.includes('65%') === true && card2?.textContent?.includes('sampling') === true,
                `running job shows 65% and sampling (got ${card2?.textContent})`
            );
            const bar2 = card2?.querySelector('[role="progressbar"]');
            expect(bar2?.getAttribute('aria-valuenow') === '65', `determinate progressbar aria-valuenow=65 (got ${bar2?.getAttribute('aria-valuenow')})`);

            // Reuse params restores negativePromptOverride (replaceNegative) AND referenceMessages
            const galleryCard = mounted.container.querySelector('li[data-gallery-id="77"]');
            await clickElement(galleryCard === null ? null : buttonByText(galleryCard, '复用参数'), '复用参数');
            await flushTicks(3);
            expect(mounted.text().includes('#4688'), 'reuse restores referenceMessage #4688');
            // Open advanced section to inspect replaceNegative switch
            const advButton = buttons(mounted.container).find((b) => (b.textContent ?? '').includes('高级参数'));
            await clickElement(advButton ?? null, 'open advanced fields');
            const overrideSwitch = switchByLabel(mounted.container, '替换内置负面词（-!:）');
            expect(
                overrideSwitch?.getAttribute('aria-checked') === 'true',
                `reuse restores negativePromptOverride/replaceNegative (got ${overrideSwitch?.getAttribute('aria-checked')})`
            );

            // Submitting reused form sends both negativePromptOverride: true and referenceMessages
            await clickElement(buttonByText(mounted.container, '开始生成'), 'submit reused form');
            await flushTicks(4);
            const submitted = lastGenerateBody(backend);
            const submittedRefs =
                typeof submitted === 'object' && submitted !== null ? Reflect.get(submitted, 'referenceMessages') : null;
            const firstRef = Array.isArray(submittedRefs) ? submittedRefs[0] : null;
            expect(
                typeof submitted === 'object' &&
                    submitted !== null &&
                    Reflect.get(submitted, 'negativePromptOverride') === true &&
                    typeof firstRef === 'object' &&
                    firstRef !== null &&
                    Reflect.get(firstRef, 'messageId') === 4688,
                `reused submit preserves negativePromptOverride & referenceMessages (got ${JSON.stringify(submitted)})`
            );
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('Write errors: 409 quota, 429 Retry-After, 503 upstream / feature_disabled, 403 image switch; blocked states', async () => {
        const backend = createBackend({ isOwner: false });
        const mounted = await mountStudio({ backend });
        try {
            await setTextareaValue(promptTextarea(mounted.container), '测试错误映射', 'prompt textarea');
            const attempts: readonly { readonly response: () => Response; readonly expected: string }[] = [
                {
                    response: () => errorResponse(409, 'conflict', '你当前已有正在生成的工坊任务', 'quota_exceeded'),
                    expected: '你已有一个正在生成的工坊任务，请等待完成或先取消',
                },
                {
                    response: () => errorResponse(429, 'rate_limited', '提交生成过于频繁', undefined, { 'Retry-After': '120' }),
                    expected: '请 120 秒后再试',
                },
                {
                    response: () => errorResponse(503, 'internal', '视觉创作服务未配置', 'upstream_unavailable'),
                    expected: '视觉创作服务（ComfyUI）未配置或暂不可用',
                },
                {
                    response: () => errorResponse(503, 'internal', '云端付费工坊引擎尚未接入异步队列', 'feature_disabled'),
                    expected: '云端付费引擎尚未接入工坊异步队列',
                },
                {
                    response: () => errorResponse(403, 'forbidden', '本聊天已关闭生图能力', 'feature_disabled'),
                    expected: '本聊天已关闭生图能力，请联系机主在工具开关中启用',
                },
            ];
            for (const attempt of attempts) {
                backend.state.generate = attempt.response;
                await clickElement(buttonByText(mounted.container, '开始生成'), 'inline 开始生成');
                expect(mounted.text().includes(attempt.expected), `shows "${attempt.expected}"`);
            }
            expect(jobCard(mounted.container, 'studio_job0001') === null, 'failed submits create no job card');
        } finally {
            await mounted.dispose();
        }

        const unconfigured = await mountStudio({ backend: createBackend({ isOwner: false, configured: false }) });
        try {
            expect(
                unconfigured.container.querySelector('[data-testid="studio-health-pill"]')?.textContent?.includes('ComfyUI 未配置') === true,
                'pill shows 未配置'
            );
            expect(unconfigured.text().includes('视觉创作服务（ComfyUI）未配置，暂时无法提交'), 'not-configured block message');
            expect(buttonByText(unconfigured.container, '开始生成')?.hasAttribute('disabled') === true, 'submit disabled when unconfigured');
        } finally {
            await unconfigured.dispose();
        }

        const switchedOff = await mountStudio({ backend: createBackend({ isOwner: false, imageOverride: false }) });
        try {
            expect(switchedOff.text().includes('本聊天已关闭生图能力，请联系机主在工具开关中启用'), 'image switch off blocks members');
            expect(buttonByText(switchedOff.container, '开始生成')?.hasAttribute('disabled') === true, 'submit disabled when switched off');
        } finally {
            await switchedOff.dispose();
        }
    })
);

await domWindow.happyDOM.close();
cssModuleHooks.deregister();
for (const [key, descriptor] of previousDescriptors) {
    if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, key);
    } else {
        Object.defineProperty(globalThis, key, descriptor);
    }
}

reportResults(results);
