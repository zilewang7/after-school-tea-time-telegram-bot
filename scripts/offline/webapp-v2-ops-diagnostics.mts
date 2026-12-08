/**
 * Offline unit + DOM tests for Mini App v2 Batch 2D `/ops/status` diagnostics center:
 * - Pure ops formatters (`formatOpsBytes`, `dependencyStatusBadgeInfo`, `formatDependencyExtra`, `formatStorageQuotaPercent`)
 * - Typed `PanelApiClient` methods (`getOpsDependencies`, `getOpsConfigSummary`, `runOpsWidgetProbe`, `stopActiveReply`)
 * - Full `OpsStatusPage` DOM render via happy-dom:
 *   - Displays 6 external deps, 5 AI platforms, MCP tools + excludePlatforms, storage watermarks, sanitized config summary
 *   - One-click「一键重探」hits `GET /api/ops/dependencies?refresh=1`
 *   - One-click「运行就绪度诊断」hits `POST /api/ops/widget-probe` (`{ mode: 'readiness' }`)
 *   - Decision 4A「紧急中止」requires Fail-Closed L2 confirmation (cancel sends 0 requests; confirm calls `POST /api/ops/active-replies/:chatId/:firstMessageId/stop`)
 *
 * Run: npx tsx scripts/offline/webapp-v2-ops-diagnostics.mts
 */
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    Window,
    type Element as HappyElement,
    type HTMLDivElement as HappyDivElement,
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

const DOM_GLOBAL_KEYS = [
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'navigator',
    'localStorage',
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLDetailsElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLAnchorElement',
    'HTMLSelectElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'CustomEvent',
    'MutationObserver',
] as const;

const domWindow = new Window({ url: 'https://miniapp.example.test/' });
const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();

const installGlobal = (key: string, value: unknown): void => {
    if (!previousDescriptors.has(key)) {
        previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
    });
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
    Node: domWindow.Node,
    Event: domWindow.Event,
    KeyboardEvent: domWindow.KeyboardEvent,
    MouseEvent: domWindow.MouseEvent,
    CustomEvent: domWindow.CustomEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const key of DOM_GLOBAL_KEYS) {
    installGlobal(key, initialGlobals[key]);
}

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

import type {
    OpsConfigSummaryResponse,
    OpsDependenciesResponse,
    OpsDependencyProbeView,
    OpsDependencyStatus,
    OpsStopActiveReplyResponse,
    OpsWidgetProbeRequest,
    OpsWidgetProbeResponse,
} from '../../src/shared/contracts/ops/status.js';

interface AppExports {
    readonly V2App: unknown;
    readonly createV2MemoryRouter: (
        initialEntries: readonly string[],
        options?: { readonly navMode?: 'five-tab-hub' | 'four-tab'; readonly isOwner?: boolean }
    ) => unknown;
}

interface HostExports {
    readonly createBrowserHostBridge: (options?: {
        readonly window?: unknown;
        readonly document?: unknown;
    }) => unknown;
}

interface PanelApiClientLike {
    readonly getOpsDependencies: (options?: { readonly refresh?: boolean }) => Promise<OpsDependenciesResponse>;
    readonly getOpsConfigSummary: () => Promise<OpsConfigSummaryResponse>;
    readonly runOpsWidgetProbe: (input?: OpsWidgetProbeRequest) => Promise<OpsWidgetProbeResponse>;
    readonly stopActiveReply: (chatId: number, firstMessageId: number) => Promise<OpsStopActiveReplyResponse>;
}

interface ApiExports {
    readonly createPanelApiClient: (options: {
        readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    }) => PanelApiClientLike;
}

interface QueryExports {
    readonly createPanelQueryClient: (options?: { readonly maxRetries?: number }) => {
        readonly clear: () => void;
    };
}

interface OpsFormatExports {
    readonly dependencyStatusBadgeInfo: (status: OpsDependencyStatus) => { readonly tone: string; readonly label: string };
    readonly formatDependencyExtra: (dep: OpsDependencyProbeView) => string | null;
    readonly formatOpsBytes: (bytes: number | null | undefined) => string;
    readonly formatStorageQuotaPercent: (usedBytes: number, maxBytes: number) => number;
}

const { V2App, createV2MemoryRouter }: AppExports = await import(
    pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/app/index.ts')).href
);
const { createBrowserHostBridge }: HostExports = await import(
    pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/host/index.ts')).href
);
const { createPanelApiClient }: ApiExports = await import(
    pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/api/index.ts')).href
);
const { createPanelQueryClient }: QueryExports = await import(
    pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/query/index.ts')).href
);
const {
    dependencyStatusBadgeInfo,
    formatDependencyExtra,
    formatOpsBytes,
    formatStorageQuotaPercent,
}: OpsFormatExports = await import(
    pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/features/ops/index.ts')).href
);

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const flushUi = async (ticks = 6): Promise<void> => {
    for (let i = 0; i < ticks; i += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
        });
    }
};

const findButtonByText = (root: HappyElement, needle: string): HappyElement | null => {
    const buttons = [...root.querySelectorAll('button')];
    return buttons.find((button) => (button.textContent ?? '').includes(needle)) ?? null;
};

const clickElement = async (element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flushUi(4);
};

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('ops formatters render bytes, dependency badges, extra details, and quota ratio', () => {
            expect(formatOpsBytes(null) === '—', 'null bytes -> em dash');
            expect(formatOpsBytes(512) === '512 B', 'sub-KB bytes');
            expect(formatOpsBytes(2048) === '2.0 KB', 'KB bytes');
            expect(formatOpsBytes(5 * 1024 * 1024) === '5.0 MB', 'MB bytes');
            expect(formatOpsBytes(2 * 1024 * 1024 * 1024) === '2.00 GB', 'GB bytes');

            expect(dependencyStatusBadgeInfo('ok').tone === 'success', 'ok badge tone=success');
            expect(dependencyStatusBadgeInfo('degraded').tone === 'warning', 'degraded badge tone=warning');
            expect(dependencyStatusBadgeInfo('down').tone === 'danger', 'down badge tone=danger');
            expect(dependencyStatusBadgeInfo('disabled').tone === 'neutral', 'disabled badge tone=neutral');

            const comfyExtra = formatDependencyExtra({
                key: 'comfy',
                label: 'ComfyUI',
                configured: true,
                status: 'ok',
                latencyMs: 32,
                detail: '可用',
                extra: { running: 1, pending: 3 },
            });
            expect(comfyExtra === '队列 1 运行 / 3 排队', `comfy extra formatted (got ${String(comfyExtra)})`);

            expect(formatStorageQuotaPercent(25, 100) === 25, 'quota percent 25');
            expect(formatStorageQuotaPercent(150, 100) === 100, 'quota percent clamped to 100');
            expect(formatStorageQuotaPercent(10, 0) === 0, 'zero max -> 0');
        })
    );

    results.push(
        await runCase('PanelApiClient exposes typed ops diagnostics and Decision 4A stop calls', async () => {
            const seen: { method: string; url: string; body: string | null }[] = [];
            const api = createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                    seen.push({
                        method: init?.method ?? 'GET',
                        url,
                        body: typeof init?.body === 'string' ? init.body : null,
                    });
                    if (url.includes('/api/ops/dependencies')) {
                        return jsonResponse({
                            checkedAt: '2026-12-08T12:00:00.000Z',
                            cached: !url.includes('refresh=1'),
                            dependencies: [],
                            platforms: [],
                            storage: {
                                sqliteBytes: 100,
                                sqliteWalBytes: 20,
                                mediaBlobBytes: 0,
                                mediaBlobFiles: 0,
                                workspaceFiles: 0,
                                workspaceBytes: 0,
                                workspaceMaxGlobalBytes: 1000,
                                mediaCacheRows: 0,
                            },
                            resumableReplies: 0,
                        });
                    }
                    if (url.includes('/api/ops/config-summary')) {
                        return jsonResponse({
                            instance: {
                                testInstance: false,
                                timeZone: 'Asia/Shanghai',
                                allowedChatCount: 3,
                                webLoginEnabled: true,
                                shareEnabled: true,
                                thinkingLinkEnabled: true,
                                searchLinkEnabled: true,
                                toolLogLinkEnabled: true,
                            },
                            features: {
                                geminiClientTools: true,
                                imageTools: true,
                                imageReverseSearch: true,
                                historyTools: true,
                                historyChatCount: 2,
                                stickerTools: true,
                                fileTools: true,
                                harnessIssues: true,
                                widgetAllowHtml: false,
                                widgetGroupFallback: true,
                            },
                            quotas: {
                                workspaceMaxFileBytes: 1048576,
                                workspaceMaxConversationBytes: 10485760,
                                workspaceMaxFiles: 100,
                                workspaceMaxGlobalBytes: 1073741824,
                                notepadMaxEntries: 100,
                                notepadMaxChatChars: 50000,
                                schedulerMaxPerChat: 20,
                                schedulerMaxPerUser: 5,
                                schedulerMaxGlobal: 200,
                            },
                        });
                    }
                    if (url.includes('/api/ops/widget-probe')) {
                        return jsonResponse({
                            checkedAt: '2026-12-08T12:00:00.000Z',
                            mode: 'readiness',
                            apiRoot: 'https://api.telegram.org',
                            cloud: { available: true, detail: 'ok' },
                            local: null,
                            renderer: { configured: true, ok: true, detail: 'ready' },
                        });
                    }
                    if (url.includes('/api/ops/active-replies/')) {
                        return jsonResponse({
                            ok: true,
                            stopped: true,
                            chatId: -1001,
                            firstMessageId: 88,
                            message: '已发送紧急中止信号',
                        });
                    }
                    return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
                },
            });

            const deps = await api.getOpsDependencies({ refresh: true });
            expect(deps.cached === false, 'refresh=true hits ?refresh=1');
            const cfg = await api.getOpsConfigSummary();
            expect(cfg.instance.allowedChatCount === 3, 'config summary parsed');
            const probe = await api.runOpsWidgetProbe({ mode: 'readiness' });
            expect(probe.cloud.available === true, 'widget probe parsed');
            const stop = await api.stopActiveReply(-1001, 88);
            expect(stop.stopped === true && stop.firstMessageId === 88, 'stopActiveReply parsed');

            expect(
                seen.some((req) => req.method === 'GET' && req.url.endsWith('/api/ops/dependencies?refresh=1')),
                'called GET /api/ops/dependencies?refresh=1'
            );
            expect(
                seen.some((req) => req.method === 'POST' && req.url.endsWith('/api/ops/active-replies/-1001/88/stop')),
                'called POST /api/ops/active-replies/-1001/88/stop'
            );
        })
    );

    results.push(
        await runCase('OpsStatusPage renders full diagnostics center and guards Decision 4A stop with Fail-Closed L2 confirm', async () => {
            const requests: { method: string; url: string; body: string | null }[] = [];
            let stopCalls = 0;

            const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                const method = init?.method ?? 'GET';
                const body = typeof init?.body === 'string' ? init.body : null;
                requests.push({ method, url, body });

                if (url.endsWith('/api/me')) {
                    return jsonResponse({
                        user: { id: 4242, firstName: 'Owner', lastName: null, username: 'owner' },
                        isOwner: true,
                        authMethod: 'web',
                        startTarget: null,
                        chats: [],
                    });
                }
                if (url.endsWith('/api/status')) {
                    return jsonResponse({
                        serverTime: '2026-12-08T12:00:00.000Z',
                        resumableReplies: 2,
                        process: {
                            online: true,
                            startedAt: '2026-12-08T08:00:00.000Z',
                            uptimeSeconds: 14400,
                            version: 'abc2d00',
                            testInstance: false,
                            globalDefaultModel: 'gemini-4-neon',
                            globalDefaultModelSource: 'panel',
                            resumableReplies: 2,
                            memory: { rssMb: 185.4, heapUsedMb: 92.1 },
                            mcpServers: [
                                {
                                    name: 'github-mcp',
                                    toolCount: 2,
                                    state: 'connected',
                                    consecutiveFailures: 0,
                                    lastError: null,
                                    excludePlatforms: ['grok'],
                                    tools: [
                                        { name: 'search_issues', description: 'Search issues', excludePlatforms: ['grok'] },
                                        { name: 'get_pr', description: 'Get PR', excludePlatforms: ['grok'] },
                                    ],
                                },
                            ],
                            lastCleanup: null,
                        },
                        active: [
                            {
                                chat: { chatId: -1001, type: 'supergroup', title: '前端闲聊群', username: null },
                                access: 'member',
                                firstMessageId: 505,
                                userMessageId: 504,
                                model: 'gemini-4-neon',
                                platform: 'gemini',
                                commandType: 'chat',
                                isRetry: false,
                                startedAt: '2026-12-08T11:59:45.000Z',
                                elapsedMs: 15000,
                                phase: 'streaming',
                                statusLine: '正在调用工具',
                                trigger: { messageId: 504, authorName: 'Alice', text: '帮我查一下' },
                            },
                        ],
                        recentErrors: [],
                    });
                }
                if (url.includes('/api/ops/dependencies')) {
                    return jsonResponse({
                        checkedAt: '2026-12-08T12:00:00.000Z',
                        cached: !url.includes('refresh=1'),
                        resumableReplies: 2,
                        dependencies: [
                            { key: 'comfy', label: 'ComfyUI', configured: true, status: 'ok', latencyMs: 42, detail: '运行 0 · 排队 0', extra: { running: 0, pending: 0 } },
                            { key: 'luoxu', label: 'Luoxu 归档', configured: true, status: 'ok', latencyMs: 18, detail: '已索引 4 个群', extra: { indexedGroupsCount: 4 } },
                            { key: 'searxng', label: 'SearXNG', configured: true, status: 'ok', latencyMs: 65, detail: '可用', extra: { host: 'searxng:8080' } },
                            { key: 'tgsConverter', label: 'tgs-converter', configured: true, status: 'ok', latencyMs: 9, detail: '可用' },
                            { key: 'widgetRender', label: 'widget-render', configured: true, status: 'ok', latencyMs: 31, detail: 'chromium ready' },
                            { key: 'gcs', label: 'GCS 对象存储', configured: true, status: 'ok', latencyMs: 54, detail: '存储桶可用', extra: { prefix: 'media/' } },
                        ],
                        platforms: [
                            { platform: 'gemini', configured: true, modelCount: 3, priorityPaygoAvailable: true },
                            { platform: 'openai', configured: true, modelCount: 3 },
                            { platform: 'anthropic', configured: true, modelCount: 2 },
                            { platform: 'grok', configured: true, modelCount: 2 },
                            { platform: 'deepseek', configured: false, modelCount: 1 },
                        ],
                        storage: {
                            sqliteBytes: 120 * 1024 * 1024,
                            sqliteWalBytes: 8 * 1024 * 1024,
                            sqliteShmBytes: 32 * 1024,
                            mediaBlobBytes: 300 * 1024 * 1024,
                            mediaBlobFiles: 142,
                            mediaBlobMaxBytes: 2 * 1024 * 1024 * 1024,
                            workspaceFiles: 12,
                            workspaceBytes: 24 * 1024 * 1024,
                            workspaceMaxGlobalBytes: 1024 * 1024 * 1024,
                            mediaCacheRows: 520,
                            mediaCacheBytes: 300 * 1024 * 1024,
                        },
                    });
                }
                if (url.endsWith('/api/ops/config-summary')) {
                    return jsonResponse({
                        instance: {
                            testInstance: false,
                            timeZone: 'Asia/Shanghai',
                            allowedChatCount: 5,
                            webLoginEnabled: true,
                            shareEnabled: true,
                            thinkingLinkEnabled: true,
                            searchLinkEnabled: true,
                            toolLogLinkEnabled: true,
                        },
                        features: {
                            geminiClientTools: true,
                            imageTools: true,
                            imageReverseSearch: true,
                            historyTools: true,
                            historyChatCount: 4,
                            stickerTools: true,
                            fileTools: true,
                            harnessIssues: true,
                            widgetAllowHtml: false,
                            widgetGroupFallback: true,
                        },
                        quotas: {
                            workspaceMaxFileBytes: 1048576,
                            workspaceMaxConversationBytes: 10485760,
                            workspaceMaxFiles: 100,
                            workspaceMaxGlobalBytes: 1073741824,
                            notepadMaxEntries: 100,
                            notepadMaxChatChars: 50000,
                            schedulerMaxPerChat: 20,
                            schedulerMaxPerUser: 5,
                            schedulerMaxGlobal: 200,
                        },
                    });
                }
                if (url.endsWith('/api/ops/widget-probe') && method === 'POST') {
                    return jsonResponse({
                        checkedAt: '2026-12-08T12:00:05.000Z',
                        mode: 'readiness',
                        apiRoot: 'https://api.telegram.org',
                        cloud: { available: true, detail: 'method answered' },
                        local: null,
                        renderer: { configured: true, ok: true, detail: 'chromium ok' },
                    });
                }
                if (url.endsWith('/api/ops/active-replies/-1001/505/stop') && method === 'POST') {
                    stopCalls += 1;
                    return jsonResponse({
                        ok: true,
                        stopped: true,
                        chatId: -1001,
                        firstMessageId: 505,
                        message: '已发送紧急中止信号',
                    });
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            };

            const container = domWindow.document.createElement('div');
            domWindow.document.body.appendChild(container);
            const root = ReactDomClient.createRoot(container);
            const host = createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            const api = createPanelApiClient({ fetchImpl });
            const queryClient = createPanelQueryClient({ maxRetries: 0 });
            const router = createV2MemoryRouter(['/ops/status'], { isOwner: true });

            try {
                await React.act(async () => {
                    root.render(
                        React.createElement(V2App, {
                            router,
                            host,
                            api,
                            queryClient,
                        })
                    );
                });
                await flushUi(12);

                const pageText = container.textContent ?? '';
                expect(pageText.includes('外部依赖实时探活'), 'renders external dependencies section');
                expect(pageText.includes('ComfyUI') && pageText.includes('Luoxu 归档') && pageText.includes('GCS 对象存储'), 'renders all external deps');
                expect(pageText.includes('5 大 AI 平台就绪态') && pageText.includes('Priority PayGo 可用'), 'renders 5 AI platforms and Priority PayGo');
                expect(pageText.includes('search_issues') && pageText.includes('排除平台：'), 'renders MCP tools and excludePlatforms');
                expect(pageText.includes('185.4 MB'), 'renders process memory RSS');
                expect(pageText.includes('存储水位观测') && pageText.includes('MediaBlobStore') && pageText.includes('Workspace 文件'), 'renders storage watermarks');
                expect(pageText.includes('脱敏运行时配置') && pageText.includes('白名单聊天 5 个'), 'renders sanitized config summary');

                // 1) One-click re-probe hits ?refresh=1
                const refreshBtn = findButtonByText(container, '一键重探');
                expect(refreshBtn !== null, 'found 一键重探 button');
                if (refreshBtn !== null) await clickElement(refreshBtn);
                expect(
                    requests.some((req) => req.method === 'GET' && req.url.endsWith('/api/ops/dependencies?refresh=1')),
                    '一键重探 triggered GET /api/ops/dependencies?refresh=1'
                );

                // 2) One-click widget probe readiness
                const probeBtn = findButtonByText(container, '运行就绪度诊断');
                expect(probeBtn !== null, 'found 运行就绪度诊断 button');
                if (probeBtn !== null) await clickElement(probeBtn);
                expect(
                    requests.some((req) => req.method === 'POST' && req.url.endsWith('/api/ops/widget-probe')),
                    '运行就绪度诊断 triggered POST /api/ops/widget-probe'
                );
                expect((container.textContent ?? '').includes('就绪度诊断完成'), 'widget probe result rendered');

                // 3) Decision 4A emergency stop: Fail-Closed L2 confirmation — Cancel sends 0 requests
                const stopBtn = findButtonByText(container, '紧急中止');
                expect(stopBtn !== null, 'found 紧急中止 button');
                if (stopBtn !== null) await clickElement(stopBtn);

                const dialogAfterOpen = domWindow.document.querySelector('dialog[open]');
                expect(dialogAfterOpen !== null, 'Fail-Closed confirm dialog opened');
                expect(
                    (dialogAfterOpen?.textContent ?? '').includes('操作确认 · L2'),
                    `confirm dialog shows L2 badge (got ${(dialogAfterOpen?.textContent ?? '').slice(0, 80)})`
                );

                const cancelBtn = dialogAfterOpen === null ? null : findButtonByText(dialogAfterOpen, '取消');
                expect(cancelBtn !== null, 'found cancel button in L2 dialog');
                if (cancelBtn !== null) await clickElement(cancelBtn);
                expect(stopCalls === 0, 'cancelling L2 confirm sent 0 stop requests');

                // 4) Re-open and confirm -> calls POST /api/ops/active-replies/-1001/505/stop
                const stopBtnAgain = findButtonByText(container, '紧急中止');
                if (stopBtnAgain !== null) await clickElement(stopBtnAgain);
                const dialogSecond = domWindow.document.querySelector('dialog[open]');
                const confirmBtn = dialogSecond === null ? null : findButtonByText(dialogSecond, '紧急中止');
                expect(confirmBtn !== null, 'found confirm button in L2 dialog');
                if (confirmBtn !== null) await clickElement(confirmBtn);
                expect(stopCalls === 1, `confirming L2 dialog sent 1 stop request (got ${stopCalls})`);
                expect((container.textContent ?? '').includes('已发送紧急中止信号'), 'rendered stop success notice');
            } finally {
                await React.act(async () => {
                    root.unmount();
                });
                queryClient.clear();
                container.remove();
            }
        })
    );
} finally {
    cssModuleHooks.deregister();
    await domWindow.happyDOM.close();
    for (const key of DOM_GLOBAL_KEYS) {
        const previous = previousDescriptors.get(key);
        if (previous === undefined) {
            Reflect.deleteProperty(globalThis, key);
        } else {
            Object.defineProperty(globalThis, key, previous);
        }
    }
    const prevReact = previousDescriptors.get('React');
    if (prevReact === undefined) {
        Reflect.deleteProperty(globalThis, 'React');
    } else {
        Object.defineProperty(globalThis, 'React', prevReact);
    }
}

reportResults(results);
