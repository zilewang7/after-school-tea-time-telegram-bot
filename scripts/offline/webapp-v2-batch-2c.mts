/**
 * Offline DOM tests for Mini App v2 Batch 2C:
 * - Conversation Workspace File Browser (quota bar, handoff card, safe Markdown/code/HTML preview
 *   with empty `sandbox=""`, Blob download, Fail-Closed L2 delete confirm, observer block).
 * - Luoxu History Archive Workbench (filters, safe `<mark>` highlight without XSS, `around` context
 *   with OCR excerpt, `HostBridge.navigation.openUrl` jump, Decision 3A non-Owner hides deleted
 *   toggle & SQL tab, Owner shows both and runs read-only SQL, gate disabled fallback).
 * - Chat Hub (`/c/:chatId/hub`) live summary cards & direct links to all Phase 2 workbenches.
 *
 * Run: npx tsx scripts/offline/webapp-v2-batch-2c.mts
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

interface MemoryRouterLike {
    readonly state: {
        readonly location: {
            readonly pathname: string;
        };
    };
}

interface AppExports {
    readonly V2App: unknown;
    readonly createV2MemoryRouter: (
        initialEntries: readonly string[],
        options?: { readonly navMode?: 'five-tab-hub' | 'four-tab'; readonly isOwner?: boolean }
    ) => MemoryRouterLike;
}

interface HostBridgeLike {
    readonly navigation: {
        readonly openUrl: (url: string) => string;
    };
    readonly files: {
        readonly download: (request: unknown) => Promise<{ readonly status: string }>;
    };
    readonly ui: {
        readonly confirm: (request: unknown) => Promise<{ readonly confirmed: boolean; readonly via: string }>;
    };
}

interface HostExports {
    readonly createBrowserHostBridge: (options?: {
        readonly window?: unknown;
        readonly document?: unknown;
    }) => HostBridgeLike;
}

interface ApiExports {
    readonly createPanelApiClient: (options: {
        readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    }) => unknown;
}

interface QueryExports {
    readonly createPanelQueryClient: (options?: { readonly maxRetries?: number }) => {
        readonly clear: () => void;
    };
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
    'HTMLIFrameElement',
    'Node',
    'Element',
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
    HTMLIFrameElement: domWindow.HTMLIFrameElement,
    Node: domWindow.Node,
    Element: domWindow.Element,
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

const app: AppExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/app/index.ts')).href);
const hostMod: HostExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/host/index.ts')).href);
const apiMod: ApiExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/api/index.ts')).href);
const queryMod: QueryExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/query/index.ts')).href);

const flushTicks = async (count = 8): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 12));
        });
    }
};

const clickElement = async (element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
};

const jsonResponse = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'X-Panel-Contract-Version': '2',
        },
    });

const CHAT_ID = -1001000001234;
const ROOT_ID = 1001;

const makeMePayload = (isOwner: boolean) => ({
    user: { id: isOwner ? 4242 : 5001, firstName: isOwner ? 'Owner' : 'Alice', username: isOwner ? 'owner' : 'alice' },
    isOwner,
    authenticatedBy: 'web',
    globalDefaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro'],
    chats: [
        {
            chatId: CHAT_ID,
            type: 'supergroup',
            title: '测试群',
            username: null,
            access: 'member',
            model: 'gemini-2.5-pro',
            modelSource: 'chat',
            paused: false,
            settingsLocked: false,
            openIssues: 3,
            lastActivityAt: '2026-12-08T12:00:00.000Z',
        },
    ],
    startTarget: null,
});

const makeChatDetailPayload = (access: 'member' | 'observer' = 'member') => ({
    chat: {
        chatId: CHAT_ID,
        type: 'supergroup',
        title: '测试群',
        username: null,
        access,
    },
    settings: {
        model: 'gemini-2.5-pro',
        promptAddendum: null,
        promptTemplateIds: null,
        promptTemplatesAuto: false,
        paused: false,
        settingsLocked: false,
        toolOverrides: null,
        geminiPriority: null,
        thinkingEffort: null,
        richReplies: true,
        notepadReadOnly: false,
        updatedAt: '2026-12-08T12:00:00.000Z',
        updatedBy: 4242,
    },
    effectiveModel: 'gemini-2.5-pro',
    globalDefaultModel: 'gemini-2.5-pro',
    effectiveGeminiPriority: false,
    globalGeminiPriority: false,
    geminiPriorityCanEnable: true,
    thinkingEffortView: { current: null, effective: null, allowed: [] },
    tools: [
        { key: 'history', tools: ['history'], enabled: true, defaultEnabled: true, override: null, reason: null, blocked: false },
        { key: 'notepad', tools: ['notepad'], enabled: true, defaultEnabled: true, override: null, reason: null, blocked: false },
        { key: 'scheduler', tools: ['schedule_task'], enabled: true, defaultEnabled: true, override: null, reason: null, blocked: false },
        { key: 'workspace', tools: ['workspace'], enabled: true, defaultEnabled: true, override: null, reason: null, blocked: false },
        { key: 'image', tools: ['generate_image'], enabled: false, defaultEnabled: false, override: null, reason: '未在白名单', blocked: false },
    ],
    notepadSummary: {
        count: 4,
        pinnedCount: 1,
        maxEntries: 50,
        toolEnabled: true,
        readOnly: false,
    },
    summary: {
        replies: 18,
        errorReplies: 0,
        activeUsers: 5,
    },
    recentAudit: [],
});

const mountRoute = async (
    initialPath: string,
    options: {
        readonly isOwner: boolean;
        readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
        readonly onOpenUrl?: (url: string) => void;
        readonly onDownload?: (request: unknown) => void;
        readonly confirmDecision?: boolean;
    }
) => {
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    const baseHost = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
    const host: HostBridgeLike = {
        ...baseHost,
        navigation: {
            ...baseHost.navigation,
            openUrl: (url: string) => {
                options.onOpenUrl?.(url);
                return 'telegram';
            },
        },
        files: {
            ...baseHost.files,
            download: async (request: unknown) => {
                options.onDownload?.(request);
                return { status: 'started', method: 'browser-blob' };
            },
        },
        ...(options.confirmDecision !== undefined
            ? {
                  ui: {
                      ...baseHost.ui,
                      confirm: async () => ({
                          confirmed: options.confirmDecision === true,
                          via: 'app-dialog',
                      }),
                  },
              }
            : {}),
    };
    const apiClient = apiMod.createPanelApiClient({ fetchImpl: options.fetchImpl });
    const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
    const router = app.createV2MemoryRouter([initialPath], {
        navMode: 'five-tab-hub',
        isOwner: options.isOwner,
    });

    await React.act(async () => {
        root.render(
            React.createElement(app.V2App, {
                bridge: host,
                api: apiClient,
                queryClient,
                router,
                autoStartThemeSync: false,
                autoReady: false,
            })
        );
    });
    await flushTicks(10);

    return {
        container,
        dispose: async () => {
            await React.act(async () => {
                root.unmount();
            });
            queryClient.clear();
            container.remove();
        },
    };
};

const findButtonByText = (container: HappyDivElement, text: string): HappyElement | null => {
    const buttons = Array.from(container.querySelectorAll('button'));
    return buttons.find((btn) => (btn.textContent ?? '').includes(text)) ?? null;
};

const results: CaseResult[] = [];

results.push(
    await runCase('Workspace browser renders quota, handoff, safe sandboxed HTML preview, Blob download, and Fail-Closed L2 delete', async () => {
        const deletedPaths: string[] = [];
        const downloadedRequests: unknown[] = [];

        const makeFetch = (): ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
            async (input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                const method = init?.method ?? 'GET';
                if (url.endsWith('/api/me')) return jsonResponse(makeMePayload(false));
                if (url.endsWith(`/api/chats/${CHAT_ID}`)) return jsonResponse(makeChatDetailPayload('member'));
                if (url.endsWith(`/api/chats/${CHAT_ID}/conversations/${ROOT_ID}`)) {
                    return jsonResponse({
                        access: 'member',
                        rootId: ROOT_ID,
                        triggerId: ROOT_ID,
                        generating: false,
                        nodes: [
                            {
                                messageId: ROOT_ID,
                                number: 1,
                                date: '2026-12-08T10:00:00.000Z',
                                parentId: null,
                                edge: null,
                                kind: 'user',
                                redacted: false,
                                author: { userId: 5001, name: 'Alice', username: 'alice' },
                                text: '测试工作区',
                                quote: null,
                                annotations: [],
                                mediaHint: null,
                                linkPreview: null,
                                ocrText: null,
                                excluded: false,
                                deleted: false,
                                replyTo: null,
                                media: [],
                                previewMedia: [],
                                telegramLink: null,
                            },
                        ],
                        workspaceSummary: { fileCount: 2, totalBytes: 256, hasHandoff: true },
                    });
                }
                if (url.endsWith(`/api/chats/${CHAT_ID}/conversations/${ROOT_ID}/workspace`)) {
                    return jsonResponse({
                        chatId: CHAT_ID,
                        rootId: ROOT_ID,
                        files: [
                            {
                                path: 'widgets/card.html',
                                sizeBytes: 120,
                                summary: '<h1>Hello</h1>',
                                mimeType: 'text/html',
                                updatedAt: '2026-12-08T10:05:00.000Z',
                                isHandoff: false,
                            },
                            {
                                path: 'handoff.md',
                                sizeBytes: 136,
                                summary: '交接要点',
                                mimeType: 'text/markdown',
                                updatedAt: '2026-12-08T10:04:00.000Z',
                                isHandoff: true,
                            },
                        ],
                        handoff: {
                            path: 'handoff.md',
                            sizeBytes: 136,
                            charCount: 40,
                            previewText: '# 交接摘要\n\n已完成前端初稿',
                            truncated: false,
                            updatedAt: '2026-12-08T10:04:00.000Z',
                        },
                        quota: {
                            fileCount: 2,
                            maxFiles: 100,
                            totalBytes: 256,
                            maxConversationBytes: 10 * 1024 * 1024,
                            maxFileBytes: 1024 * 1024,
                        },
                        canDelete: true,
                    });
                }
                if (url.includes(`/workspace/file?path=`) && method === 'GET') {
                    const parsed = new URL(url, 'https://miniapp.example.test');
                    const path = parsed.searchParams.get('path') ?? '';
                    return jsonResponse({
                        path,
                        mimeType: path.endsWith('.html') ? 'text/html' : 'text/markdown',
                        sizeBytes: 120,
                        updatedAt: '2026-12-08T10:05:00.000Z',
                        content:
                            path.endsWith('.html')
                                ? '<h1>Card</h1><script>window.__xss=1</script>'
                                : '# 交接摘要\n\n已完成前端初稿',
                        truncated: false,
                        lineCount: 1,
                    });
                }
                if (url.includes(`/workspace/file?path=`) && method === 'DELETE') {
                    const parsed = new URL(url, 'https://miniapp.example.test');
                    const path = parsed.searchParams.get('path') ?? '';
                    deletedPaths.push(path);
                    return jsonResponse({
                        deletedPath: path,
                        freedBytes: 120,
                        quota: {
                            fileCount: 1,
                            maxFiles: 100,
                            totalBytes: 136,
                            maxConversationBytes: 10 * 1024 * 1024,
                            maxFileBytes: 1024 * 1024,
                        },
                    });
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            };

        // 1. Mount with confirmDecision = false (cancel): delete must NOT send DELETE request
        const cancelMounted = await mountRoute(`/c/${CHAT_ID}/conv/${ROOT_ID}/workspace`, {
            isOwner: false,
            fetchImpl: makeFetch(),
            onDownload: (req) => downloadedRequests.push(req),
            confirmDecision: false,
        });
        try {
            const text = cancelMounted.container.textContent ?? '';
            expect(text.includes('工作区配额'), 'renders quota bar');
            expect(text.includes('Handoff 交接摘要'), 'renders handoff card');
            expect(text.includes('widgets/card.html'), 'lists HTML file');
            expect(cancelMounted.container.querySelector('script') === null, 'no raw <script> injected into DOM');

            // Switch HTML preview to static sandbox and verify strict empty sandbox=""
            const sandboxBtn = findButtonByText(cancelMounted.container, '静态沙箱');
            expect(sandboxBtn !== null, 'HTML static sandbox toggle exists');
            if (sandboxBtn !== null) {
                await clickElement(sandboxBtn);
                await flushTicks(4);
                const iframe = cancelMounted.container.querySelector('iframe');
                expect(iframe !== null, 'sandboxed iframe rendered');
                expect(iframe?.getAttribute('sandbox') === '', 'iframe uses empty sandbox="" (scripts/same-origin blocked)');
            }

            // Trigger Blob download
            const downloadBtn = findButtonByText(cancelMounted.container, '下载');
            expect(downloadBtn !== null, 'download button exists');
            if (downloadBtn !== null) {
                await clickElement(downloadBtn);
                await flushTicks(3);
            }
            expect(downloadedRequests.length === 1, 'Blob download invoked via HostBridge.files.download');

            // Cancel L2 delete -> 0 DELETE requests
            const deleteBtn = findButtonByText(cancelMounted.container, '删除');
            expect(deleteBtn !== null, 'delete button exists');
            if (deleteBtn !== null) {
                await clickElement(deleteBtn);
                await flushTicks(4);
            }
            expect(deletedPaths.length === 0, 'cancelled L2 confirm sends 0 DELETE requests');
        } finally {
            await cancelMounted.dispose();
        }

        // 2. Mount with confirmDecision = true: delete sends DELETE request
        const confirmMounted = await mountRoute(`/c/${CHAT_ID}/conv/${ROOT_ID}/workspace`, {
            isOwner: false,
            fetchImpl: makeFetch(),
            confirmDecision: true,
        });
        try {
            const deleteBtn = findButtonByText(confirmMounted.container, '删除');
            expect(deleteBtn !== null, 'delete button exists');
            if (deleteBtn !== null) {
                await clickElement(deleteBtn);
                await flushTicks(6);
            }
            expect(deletedPaths.includes('widgets/card.html'), 'confirmed L2 delete sends DELETE for widgets/card.html');
        } finally {
            await confirmMounted.dispose();
        }
    })
);

results.push(
    await runCase('HistoryPage enforces Decision 3A for non-Owner, highlights safely, expands around, and opens Telegram URL', async () => {
        const openedUrls: string[] = [];
        const searchUrls: string[] = [];

        const mounted = await mountRoute(`/c/${CHAT_ID}/history`, {
            isOwner: false,
            onOpenUrl: (url) => openedUrls.push(url),
            fetchImpl: async (input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                if (url.endsWith('/api/me')) return jsonResponse(makeMePayload(false));
                if (url.endsWith(`/api/chats/${CHAT_ID}/history/stats`)) {
                    return jsonResponse({
                        chatId: CHAT_ID,
                        channelId: 1000001234,
                        indexed: true,
                        groupName: '测试群',
                        messages: 12345,
                        firstTimestamp: '2025-01-01T00:00:00.000Z',
                        lastTimestamp: '2026-12-08T12:00:00.000Z',
                        canIncludeDeleted: false,
                        canRunSql: false,
                    });
                }
                if (url.includes(`/api/chats/${CHAT_ID}/history/search`)) {
                    searchUrls.push(url);
                    return jsonResponse({
                        chatId: CHAT_ID,
                        hits: [
                            {
                                messageId: 300,
                                timestamp: '2026-12-08T11:00:00.000Z',
                                fromId: 5001,
                                fromName: 'Alice',
                                segments: [
                                    { text: '排查 ', highlight: false },
                                    { text: 'Docker', highlight: true },
                                    { text: ' <script>alert(1)</script>', highlight: false },
                                ],
                                editedAt: null,
                                hasOcr: true,
                                telegramUrl: 'https://t.me/c/1000001234/300',
                            },
                        ],
                        hasMore: false,
                        nextEndTimestamp: null,
                        includeDeleted: false,
                    });
                }
                if (url.includes(`/api/chats/${CHAT_ID}/history/around`)) {
                    return jsonResponse({
                        chatId: CHAT_ID,
                        anchorMessageId: 300,
                        messages: [
                            {
                                messageId: 299,
                                date: '2026-12-08T10:59:00.000Z',
                                senderId: 5003,
                                senderName: 'Charlie',
                                senderIsBot: false,
                                text: '先看这张截图',
                                ocrExcerpt: 'OOM Killer 触发记录',
                                replyToId: null,
                                media: { type: 'photo', mime: 'image/jpeg', size: 1234, duration: null, fileName: null, imageCount: 1 },
                                deleted: false,
                                telegramUrl: 'https://t.me/c/1000001234/299',
                            },
                            {
                                messageId: 300,
                                date: '2026-12-08T11:00:00.000Z',
                                senderId: 5001,
                                senderName: 'Alice',
                                senderIsBot: false,
                                text: '排查 Docker 问题',
                                ocrExcerpt: null,
                                replyToId: 299,
                                media: null,
                                deleted: false,
                                telegramUrl: 'https://t.me/c/1000001234/300',
                            },
                        ],
                    });
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            },
        });

        try {
            const text = mounted.container.textContent ?? '';
            expect(text.includes('12,345'), 'renders archive coverage count');
            expect(!text.includes('含已删消息'), 'non-Owner NEVER sees includeDeleted toggle');
            expect(!text.includes('只读 SQL'), 'non-Owner NEVER sees SQL mode tab');
            expect(mounted.container.querySelector('script') === null, 'zero <script> elements injected from hit segments');
            const mark = mounted.container.querySelector('mark');
            expect(mark?.textContent === 'Docker', 'keyword highlighted inside safe <mark>');
            expect(searchUrls.every((u) => !u.includes('includeDeleted=1')), 'non-Owner never sends includeDeleted=1');

            // Expand around context
            const aroundBtn = findButtonByText(mounted.container, '展开上下文');
            expect(aroundBtn !== null, 'around expand button exists');
            if (aroundBtn !== null) {
                await clickElement(aroundBtn);
                await flushTicks(8);
            }
            expect((mounted.container.textContent ?? '').includes('OOM Killer 触发记录'), 'renders around OCR excerpt');

            // Click open Telegram URL
            const jumpBtn = findButtonByText(mounted.container, '跳转原消息');
            expect(jumpBtn !== null, 'openUrl jump button exists');
            if (jumpBtn !== null) {
                await clickElement(jumpBtn);
            }
            expect(openedUrls.includes('https://t.me/c/1000001234/300'), 'calls HostBridge.navigation.openUrl with Telegram link');
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('HistoryPage for Owner exposes includeDeleted toggle and controlled read-only SQL mode', async () => {
        let sqlCalled = false;
        const mounted = await mountRoute(`/c/${CHAT_ID}/history`, {
            isOwner: true,
            fetchImpl: async (input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                if (url.endsWith('/api/me')) return jsonResponse(makeMePayload(true));
                if (url.endsWith(`/api/chats/${CHAT_ID}/history/stats`)) {
                    return jsonResponse({
                        chatId: CHAT_ID,
                        channelId: 1000001234,
                        indexed: true,
                        groupName: '测试群',
                        messages: 12345,
                        firstTimestamp: '2025-01-01T00:00:00.000Z',
                        lastTimestamp: '2026-12-08T12:00:00.000Z',
                        canIncludeDeleted: true,
                        canRunSql: true,
                    });
                }
                if (url.includes(`/api/chats/${CHAT_ID}/history/search`)) {
                    return jsonResponse({
                        chatId: CHAT_ID,
                        hits: [],
                        hasMore: false,
                        nextEndTimestamp: null,
                        includeDeleted: false,
                    });
                }
                if (url.endsWith(`/api/chats/${CHAT_ID}/history/sql`) && init?.method === 'POST') {
                    sqlCalled = true;
                    return jsonResponse({
                        columns: ['id', 'from_name'],
                        rows: [[300, 'Alice']],
                        truncated: false,
                        elapsedMs: 9,
                    });
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            },
        });

        try {
            const text = mounted.container.textContent ?? '';
            expect(text.includes('含已删消息'), 'Owner sees includeDeleted toggle');
            const sqlTab = findButtonByText(mounted.container, '只读 SQL');
            expect(sqlTab !== null, 'Owner sees SQL tab');
            if (sqlTab !== null) {
                await clickElement(sqlTab);
                await flushTicks(4);
            }
            const runSqlBtn = findButtonByText(mounted.container, '执行只读查询');
            expect(runSqlBtn !== null, 'SQL execute button rendered');
            if (runSqlBtn !== null) {
                await clickElement(runSqlBtn);
                await flushTicks(6);
            }
            expect(sqlCalled, 'Owner SQL query sent to backend');
            expect((mounted.container.textContent ?? '').includes('耗时 9 ms'), 'SQL result table & timing rendered');
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('ChatHubPage renders live summary cards and links directly to all Phase 2 workbenches', async () => {
        const mounted = await mountRoute(`/c/${CHAT_ID}/hub`, {
            isOwner: false,
            fetchImpl: async (input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                if (url.endsWith('/api/me')) return jsonResponse(makeMePayload(false));
                if (url.endsWith(`/api/chats/${CHAT_ID}`)) return jsonResponse(makeChatDetailPayload('member'));
                if (url.includes(`/api/chats/${CHAT_ID}/scheduled-tasks`)) {
                    return jsonResponse({
                        enabled: true,
                        activeCount: 2,
                        maxPerChat: 20,
                        tasks: [],
                    });
                }
                if (url.includes(`/api/chats/${CHAT_ID}/conversations`)) {
                    return jsonResponse({
                        conversations: [
                            {
                                rootId: ROOT_ID,
                                lastActivityAt: '2026-12-08T12:00:00.000Z',
                                messageCount: 4,
                                replyCount: 2,
                                lastModel: 'gemini-2.5-pro',
                                generating: false,
                                hasError: false,
                                root: {
                                    messageId: ROOT_ID,
                                    date: '2026-12-08T10:00:00.000Z',
                                    kind: 'user',
                                    redacted: false,
                                    excluded: false,
                                    author: { userId: 5001, name: 'Alice', username: 'alice' },
                                    excerpt: '测试',
                                },
                            },
                        ],
                        nextBefore: null,
                    });
                }
                if (url.includes('/api/issues')) {
                    return jsonResponse({ issues: [], matched: 3, total: 3 });
                }
                if (url.endsWith(`/api/chats/${CHAT_ID}/history/stats`)) {
                    return jsonResponse({
                        chatId: CHAT_ID,
                        channelId: 1000001234,
                        indexed: true,
                        groupName: '测试群',
                        messages: 12345,
                        firstTimestamp: '2025-01-01T00:00:00.000Z',
                        lastTimestamp: '2026-12-08T12:00:00.000Z',
                        canIncludeDeleted: false,
                        canRunSql: false,
                    });
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            },
        });

        try {
            const text = mounted.container.textContent ?? '';
            expect(text.includes('12,345'), 'hub shows live Luoxu indexed message count');
            expect(text.includes('2 待执行'), 'hub shows live active tasks count');
            expect(text.includes('4/50'), 'hub shows live notepad count');
            expect(text.includes('去工具矩阵开启'), 'disabled tool card provides shortcut to tool matrix');

            const hrefs = new Set(
                Array.from(mounted.container.querySelectorAll('a'))
                    .map((anchor) => anchor.getAttribute('href'))
                    .filter((href): href is string => href !== null)
            );
            const expectedRoutes = [
                `/c/${CHAT_ID}/conv`,
                `/c/${CHAT_ID}/conv/${ROOT_ID}/workspace`,
                `/c/${CHAT_ID}/history`,
                `/c/${CHAT_ID}/tasks`,
                `/c/${CHAT_ID}/notepad`,
                `/c/${CHAT_ID}/shares`,
                `/c/${CHAT_ID}/studio`,
                `/c/${CHAT_ID}/jailbreak`,
                `/c/${CHAT_ID}/stats`,
                `/c/${CHAT_ID}/issues`,
                `/c/${CHAT_ID}/settings`,
                `/c/${CHAT_ID}/settings/tools`,
                `/c/${CHAT_ID}/settings/audit`,
            ];
            for (const route of expectedRoutes) {
                expect(hrefs.has(route), `hub links directly to ${route}`);
            }

            // Ensure no nested <a> inside <a>
            expect(mounted.container.querySelector('a a') === null, 'no nested anchor tags inside capability cards');
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('Workspace browser blocks observers fail-closed with 0 workspace API calls', async () => {
        let workspaceApiCalls = 0;
        const mounted = await mountRoute(`/c/${CHAT_ID}/conv/${ROOT_ID}/workspace`, {
            isOwner: true,
            fetchImpl: async (input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                if (url.includes('/workspace')) {
                    workspaceApiCalls += 1;
                    return jsonResponse({ error: { code: 'forbidden', message: 'members only' } }, 403);
                }
                if (url.endsWith('/api/me')) return jsonResponse(makeMePayload(true));
                if (url.endsWith(`/api/chats/${CHAT_ID}`)) return jsonResponse(makeChatDetailPayload('observer'));
                if (url.endsWith(`/api/chats/${CHAT_ID}/conversations/${ROOT_ID}`)) {
                    return jsonResponse({
                        access: 'observer',
                        rootId: ROOT_ID,
                        triggerId: ROOT_ID,
                        generating: false,
                        nodes: [],
                        workspaceSummary: null,
                    });
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            },
        });

        try {
            const text = mounted.container.textContent ?? '';
            expect(text.includes('仅限本聊天成员查看'), 'renders observer fail-closed notice');
            expect(workspaceApiCalls === 0, `observer sends 0 workspace API requests (got ${workspaceApiCalls})`);
        } finally {
            await mounted.dispose();
        }
    })
);

results.push(
    await runCase('HistoryPage renders friendly disabled guide linking to tools matrix on 403 feature_disabled', async () => {
        const mounted = await mountRoute(`/c/${CHAT_ID}/history`, {
            isOwner: false,
            fetchImpl: async (input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                if (url.endsWith('/api/me')) return jsonResponse(makeMePayload(false));
                if (url.includes('/history/')) {
                    return jsonResponse(
                        {
                            error: {
                                code: 'forbidden',
                                detailCode: 'feature_disabled',
                                message: '本聊天未开启历史归档检索',
                            },
                        },
                        403
                    );
                }
                return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
            },
        });

        try {
            const text = mounted.container.textContent ?? '';
            expect(text.includes('本聊天未开启历史归档检索'), 'renders disabled history notice');
            const toolsLink = mounted.container.querySelector(`a[href="/c/${CHAT_ID}/settings/tools"]`);
            expect(toolsLink !== null, 'provides direct link to chat tool matrix');
        } finally {
            await mounted.dispose();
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
