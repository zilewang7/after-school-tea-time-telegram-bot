/**
 * Offline end-to-end DOM tests for Mini App Batch 2B:
 * - Share Links Management Center (`/shares`, `/c/:chatId/shares`, `/ops/shares`):
 *   summary counts, viewCount/lastViewedAt/source display, one-click copy link,
 *   Owner guard on `/ops/shares`, and Fail-Closed L2 confirm dialogs for single & batch revoke.
 * - Multi-device Web Sessions (`/account`, `/account/sessions`, `startapp=sessions` deep link):
 *   current-device marking, remote single revoke & revoke-others with Fail-Closed L2 confirm.
 * - Read-only Reference Catalog (`/catalog`, `/tools` entry, desktop sidebar entry):
 *   skills list + detail preview, stickers grid, search filter, and click-to-copy.
 *
 * Run: npx tsx scripts/offline/webapp-batch-2b.mts
 */
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    Window,
    type Element as HappyElement,
    type HTMLDivElement as HappyDivElement,
    type HTMLInputElement as HappyInputElement,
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
            readonly search: string;
        };
    };
}

interface AppExports {
    readonly PanelApp: unknown;
    readonly createPanelMemoryRouter: (
        initialEntries: readonly string[],
        options?: { readonly navMode?: 'five-tab-hub' | 'four-tab'; readonly isOwner?: boolean }
    ) => MemoryRouterLike;
    readonly resolveStartTargetRoute: (target: unknown) => string | null;
}

interface HostExports {
    readonly createBrowserHostBridge: (options?: {
        readonly window?: unknown;
        readonly document?: unknown;
    }) => unknown;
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
    'HTMLInputElement',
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
const copiedTexts: string[] = [];
Object.defineProperty(domWindow.navigator, 'clipboard', {
    value: {
        writeText: async (text: string) => {
            copiedTexts.push(text);
        },
    },
    configurable: true,
});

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
    HTMLInputElement: domWindow.HTMLInputElement,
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

const app: AppExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/app/index.ts')).href);
const hostMod: HostExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/host/index.ts')).href);
const apiMod: ApiExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/api/index.ts')).href);
const queryMod: QueryExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/query/index.ts')).href);

interface DomHarness {
    readonly container: HappyDivElement;
    readonly render: (element: unknown) => Promise<void>;
    readonly dispose: () => Promise<void>;
}

const createDomHarness = (): DomHarness => {
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    return {
        container,
        render: async (element: unknown) => {
            await React.act(async () => {
                root.render(element);
            });
        },
        dispose: async () => {
            await React.act(async () => {
                root.unmount();
            });
            container.remove();
        },
    };
};

const flushTicks = async (count = 8): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    }
};

const clickElement = async (element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
};

const setInputValue = async (input: HappyInputElement, value: string): Promise<void> => {
    const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')?.set;
    await React.act(async () => {
        if (setter !== undefined) setter.call(input, value);
        else input.value = value;
        input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
};

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const makeMe = (overrides: Record<string, unknown> = {}) => ({
    user: { id: 5001, firstName: 'Yui', lastName: 'Hirasawa', username: 'yui' },
    isOwner: true,
    authenticatedBy: 'web',
    globalDefaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro'],
    chats: [
        {
            chatId: -1001,
            type: 'supergroup',
            title: '轻音部主群',
            username: 'k_on_group',
            access: 'member',
            model: null,
            modelSource: 'global',
            paused: false,
            settingsLocked: false,
            openIssues: 0,
            lastActivityAt: '2026-12-08T10:00:00.000Z',
        },
    ],
    startTarget: null,
    ...overrides,
});

const SAMPLE_SHARES = [
    {
        id: 102,
        token: 'TokenOne_123456789012345',
        url: 'https://miniapp.test/s/TokenOne_123456789012345',
        kind: 'reply',
        chatId: -1001,
        firstMessageId: 4001,
        rootId: null,
        versionId: 1,
        createdAt: '2026-12-08T08:00:00.000Z',
        createdBy: 5001,
        createdByName: 'Yui Hirasawa',
        source: 'user',
        revokedAt: null,
        canRevoke: true,
        viewCount: 12,
        lastViewedAt: '2026-12-08T09:30:00.000Z',
        previewWidth: null,
        previewHeight: null,
        chatTitle: '轻音部主群',
        chatType: 'supergroup',
        targetLabel: '回复 #4001 (v1)',
    },
    {
        id: 101,
        token: 'TokenTwo_123456789012345',
        url: 'https://miniapp.test/s/TokenTwo_123456789012345',
        kind: 'conversation',
        chatId: -1001,
        firstMessageId: null,
        rootId: 3900,
        versionId: null,
        createdAt: '2026-12-08T07:00:00.000Z',
        createdBy: 5001,
        createdByName: 'Yui Hirasawa',
        source: 'user',
        revokedAt: null,
        canRevoke: true,
        viewCount: 5,
        lastViewedAt: null,
        previewWidth: null,
        previewHeight: null,
        chatTitle: '轻音部主群',
        chatType: 'supergroup',
        targetLabel: '对话 #3900',
    },
];

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('SharesPage (/shares, /c/:chatId/shares, /ops/shares) supports copy, Fail-Closed L2 single & batch revoke, and Owner guard', async () => {
            const requestedUrls: string[] = [];
            let singleRevokeCalls = 0;
            const batchPayloads: string[][] = [];

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : String(input);
                    requestedUrls.push(url);
                    if (url.endsWith('/api/me')) return jsonResponse(makeMe());
                    if (url.startsWith('/api/shares/list')) {
                        return jsonResponse({
                            shares: SAMPLE_SHARES,
                            nextBeforeId: null,
                            summary: { activeCount: 2, totalViews: 17 },
                        });
                    }
                    if (url.includes('/revoke') && !url.includes('batch-revoke') && init?.method === 'POST') {
                        singleRevokeCalls += 1;
                        return jsonResponse({ ok: true });
                    }
                    if (url.endsWith('/api/shares/batch-revoke') && init?.method === 'POST') {
                        const parsed: { tokens?: string[] } = JSON.parse(String(init.body ?? '{}'));
                        batchPayloads.push(parsed.tokens ?? []);
                        return jsonResponse({
                            revoked: [SAMPLE_SHARES[0]!.token],
                            alreadyRevoked: [],
                            notFound: [],
                            forbidden: [SAMPLE_SHARES[1]!.token],
                        });
                    }
                    return jsonResponse({}, 404);
                },
            });

            const bridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            copiedTexts.length = 0;

            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge,
                        api,
                        queryClient,
                        initialEntries: ['/shares'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                expect(dom.container.querySelector('[data-testid="shares-page-mine"]') !== null, 'renders /shares mine page');
                expect(
                    dom.container.querySelector('[data-testid="shares-active-count"]')?.textContent === '2',
                    'shows active share count'
                );
                expect(
                    dom.container.querySelector('[data-testid="shares-total-views"]')?.textContent === '17',
                    'shows total views'
                );
                expect(
                    dom.container.textContent?.includes('回复 #4001 (v1)') === true &&
                        dom.container.textContent?.includes('浏览 12 次') === true,
                    'renders share target label and viewCount'
                );

                // One-click copy link
                const copyBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('复制链接')
                );
                expect(copyBtn !== undefined, 'renders copy link button');
                if (copyBtn !== undefined) {
                    await clickElement(copyBtn);
                    await flushTicks(2);
                }
                expect(
                    copiedTexts.includes(SAMPLE_SHARES[0]!.url),
                    `copies share URL to clipboard (got: ${copiedTexts.join(',')})`
                );

                // Single revoke -> Fail-Closed L2 dialog (cancel = 0 calls, confirm = 1 call)
                const revokeBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '撤销'
                );
                expect(revokeBtn !== undefined, 'renders single revoke button');
                if (revokeBtn !== undefined) {
                    await clickElement(revokeBtn);
                    await flushTicks(2);
                }
                const dialogCancel = dom.container.querySelector('dialog[role="alertdialog"]');
                expect(dialogCancel !== null, 'single revoke opens Fail-Closed ConfirmDialog');
                const cancelBtn = [...(dialogCancel?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '取消'
                );
                if (cancelBtn !== undefined) {
                    await clickElement(cancelBtn);
                    await flushTicks(2);
                }
                expect(singleRevokeCalls === 0, 'cancelling L2 dialog makes zero single revoke requests');

                if (revokeBtn !== undefined) {
                    await clickElement(revokeBtn);
                    await flushTicks(2);
                }
                const dialogConfirm = dom.container.querySelector('dialog[role="alertdialog"]');
                const confirmBtn = [...(dialogConfirm?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '确认撤销'
                );
                if (confirmBtn !== undefined) {
                    await clickElement(confirmBtn);
                    await flushTicks(4);
                }
                expect(singleRevokeCalls === 1, 'confirming L2 dialog executes single revoke');

                // Batch revoke: select all -> Fail-Closed L2 confirm -> shows partial result summary
                const selectAllBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('全选当前页')
                );
                expect(selectAllBtn !== undefined, 'renders select-all button');
                if (selectAllBtn !== undefined) {
                    await clickElement(selectAllBtn);
                    await flushTicks(2);
                }
                const batchBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('批量撤销 (2)')
                );
                expect(batchBtn !== undefined, 'batch revoke button reflects selected count');
                if (batchBtn !== undefined) {
                    await clickElement(batchBtn);
                    await flushTicks(2);
                }
                const batchDialog = dom.container.querySelector('dialog[role="alertdialog"]');
                expect(batchDialog !== null, 'batch revoke opens Fail-Closed ConfirmDialog');
                const batchConfirmBtn = [...(batchDialog?.querySelectorAll('button') ?? [])].find((btn) =>
                    btn.textContent?.includes('撤销 2 条')
                );
                if (batchConfirmBtn !== undefined) {
                    await clickElement(batchConfirmBtn);
                    await flushTicks(4);
                }
                expect(batchPayloads.length === 1 && batchPayloads[0]?.length === 2, 'batch revoke sends selected tokens');
                expect(
                    dom.container.textContent?.includes('已撤销 1 条，无权限跳过 1 条') === true,
                    'displays partial batch revoke summary'
                );
            } finally {
                await dom.dispose();
                queryClient.clear();
            }

            // Non-owner visiting /ops/shares is blocked without querying scope=all
            const nonOwnerRequests: string[] = [];
            const nonOwnerApi = apiMod.createPanelApiClient({
                fetchImpl: async (input) => {
                    const url = typeof input === 'string' ? input : String(input);
                    nonOwnerRequests.push(url);
                    if (url.endsWith('/api/me')) return jsonResponse(makeMe({ isOwner: false }));
                    return jsonResponse({}, 404);
                },
            });
            const nonOwnerClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const domNonOwner = createDomHarness();
            try {
                await domNonOwner.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api: nonOwnerApi,
                        queryClient: nonOwnerClient,
                        isOwner: false,
                        initialEntries: ['/ops/shares'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();
                expect(
                    domNonOwner.container.textContent?.includes('仅机主可访问全站分享监控') === true,
                    'non-owner /ops/shares renders owner-only guard'
                );
                expect(
                    !nonOwnerRequests.some((url) => url.includes('scope=all')),
                    'non-owner never queries scope=all'
                );
            } finally {
                await domNonOwner.dispose();
                nonOwnerClient.clear();
            }

            // Chat-scoped /c/-1001/shares requests scope=chat&chatId=-1001
            const chatRequests: string[] = [];
            const chatApi = apiMod.createPanelApiClient({
                fetchImpl: async (input) => {
                    const url = typeof input === 'string' ? input : String(input);
                    chatRequests.push(url);
                    if (url.endsWith('/api/me')) return jsonResponse(makeMe());
                    if (url.startsWith('/api/shares/list')) {
                        return jsonResponse({ shares: SAMPLE_SHARES, nextBeforeId: null, summary: { activeCount: 2, totalViews: 17 } });
                    }
                    return jsonResponse({}, 404);
                },
            });
            const chatClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const domChat = createDomHarness();
            try {
                await domChat.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api: chatApi,
                        queryClient: chatClient,
                        initialEntries: ['/c/-1001/shares'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();
                expect(
                    chatRequests.some((url) => url.includes('scope=chat') && url.includes('chatId=-1001')),
                    `chat shares page queries scope=chat&chatId=-1001 (got: ${chatRequests.join(', ')})`
                );
            } finally {
                await domChat.dispose();
                chatClient.clear();
            }
        })
    );

    results.push(
        await runCase('AccountSessionsPage handles startapp=sessions routing, current-device marking, and Fail-Closed L2 remote revoke', async () => {
            expect(
                app.resolveStartTargetRoute({ kind: 'sessions' }) === '/account/sessions',
                'resolveStartTargetRoute maps sessions -> /account/sessions'
            );

            let deletedSessionId: string | null = null;
            let revokeOthersCalls = 0;
            const sessionsData = [
                {
                    sessionId: 'sid_current_123456',
                    deviceLabel: 'Chrome 131 · macOS',
                    ipHint: '203.0.*.*',
                    createdAt: '2026-12-08T08:00:00.000Z',
                    lastSeenAt: '2026-12-08T10:00:00.000Z',
                    expiresAt: '2027-01-07T08:00:00.000Z',
                    isCurrent: true,
                },
                {
                    sessionId: 'sid_other_98765432',
                    deviceLabel: 'Safari 18 · iOS',
                    ipHint: '198.51.*.*',
                    createdAt: '2026-12-07T08:00:00.000Z',
                    lastSeenAt: '2026-12-08T09:00:00.000Z',
                    expiresAt: '2027-01-06T08:00:00.000Z',
                    isCurrent: false,
                },
            ];

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) {
                        return jsonResponse(makeMe({ startTarget: { kind: 'sessions' } }));
                    }
                    if (url.endsWith('/api/auth/sessions') && (init?.method ?? 'GET') === 'GET') {
                        return jsonResponse({ sessions: sessionsData });
                    }
                    if (url.endsWith('/api/auth/sessions/others') && init?.method === 'DELETE') {
                        revokeOthersCalls += 1;
                        return jsonResponse({ revokedCount: 1 });
                    }
                    if (url.includes('/api/auth/sessions/') && init?.method === 'DELETE') {
                        deletedSessionId = url.split('/').pop() ?? null;
                        return jsonResponse({ revoked: true, revokedCurrent: false });
                    }
                    return jsonResponse({}, 404);
                },
            });

            const router = app.createPanelMemoryRouter(['/']);
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient,
                        router,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks(10);

                // startapp=sessions redirected / -> /account/sessions
                expect(
                    router.state.location.pathname === '/account/sessions',
                    `startapp=sessions redirects to /account/sessions (got: ${router.state.location.pathname})`
                );
                expect(
                    dom.container.querySelector('[data-testid="account-sessions-page"]') !== null,
                    'renders AccountSessionsPage'
                );
                expect(
                    dom.container.textContent?.includes('Chrome 131 · macOS') === true &&
                        dom.container.textContent?.includes('当前设备') === true &&
                        dom.container.textContent?.includes('Safari 18 · iOS') === true,
                    'renders both devices and current badge'
                );

                // Remote revoke other device -> Fail-Closed L2 confirm
                const revokeOtherBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '下线此设备'
                );
                expect(revokeOtherBtn !== undefined, 'renders remote revoke button for other device');
                if (revokeOtherBtn !== undefined) {
                    await clickElement(revokeOtherBtn);
                    await flushTicks(2);
                }
                const dialog1 = dom.container.querySelector('dialog[role="alertdialog"]');
                expect(dialog1 !== null, 'remote revoke opens Fail-Closed L2 ConfirmDialog');
                const cancelBtn = [...(dialog1?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '取消'
                );
                if (cancelBtn !== undefined) {
                    await clickElement(cancelBtn);
                    await flushTicks(2);
                }
                expect(deletedSessionId === null, 'cancelling dialog sends zero DELETE calls');

                if (revokeOtherBtn !== undefined) {
                    await clickElement(revokeOtherBtn);
                    await flushTicks(2);
                }
                const dialog2 = dom.container.querySelector('dialog[role="alertdialog"]');
                const confirmBtn = [...(dialog2?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '确认下线'
                );
                if (confirmBtn !== undefined) {
                    await clickElement(confirmBtn);
                    await flushTicks(4);
                }
                expect(
                    deletedSessionId === 'sid_other_98765432',
                    `confirming revokes target session (got: ${String(deletedSessionId)})`
                );

                // Revoke others button -> Fail-Closed L2 confirm
                const revokeAllOthersBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('下线其余全部')
                );
                if (revokeAllOthersBtn !== undefined) {
                    await clickElement(revokeAllOthersBtn);
                    await flushTicks(2);
                }
                const dialog3 = dom.container.querySelector('dialog[role="alertdialog"]');
                const confirmOthersBtn = [...(dialog3?.querySelectorAll('button') ?? [])].find((btn) =>
                    btn.textContent?.includes('下线 1 台')
                );
                if (confirmOthersBtn !== undefined) {
                    await clickElement(confirmOthersBtn);
                    await flushTicks(4);
                }
                expect(revokeOthersCalls === 1, 'revoke-others calls DELETE /api/auth/sessions/others');
            } finally {
                await dom.dispose();
                queryClient.clear();
            }
        })
    );

    results.push(
        await runCase('CatalogPage renders skills & stickers with search/copy and is linked from /tools, /account, and sidebar', async () => {
            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) return jsonResponse(makeMe());
                    if (url.endsWith('/api/health')) {
                        return jsonResponse({
                            ok: true,
                            startedAt: '2026-12-08T00:00:00.000Z',
                            version: 'batch2b',
                            priceTableVersion: 'v1',
                            catalogVersion: 'v1',
                            settingsLoaded: true,
                            resumableReplies: 0,
                        });
                    }
                    if (url.endsWith('/api/catalog/reference')) {
                        return jsonResponse({
                            stickerPackName: 'ColorfulHachimi',
                            skills: [
                                {
                                    name: 'notepad-usage',
                                    description: '小本本长期备忘使用规范',
                                    version: '1',
                                    scope: 'all',
                                    ownerOnly: false,
                                    requiredTools: ['notepad'],
                                    anyTools: [],
                                    requiredFlags: [],
                                    triggers: ['需工具: notepad'],
                                    bodyPreview: '# 小本本使用规范\n按聊天隔离',
                                    bodyTruncated: false,
                                },
                                {
                                    name: 'history-sql',
                                    description: 'Luoxu 只读 SQL 检索规范',
                                    version: '1',
                                    scope: 'group',
                                    ownerOnly: false,
                                    requiredTools: ['history'],
                                    anyTools: [],
                                    requiredFlags: [],
                                    triggers: ['需工具: history'],
                                    bodyPreview: '# SQL 规范\nSELECT ...',
                                    bodyTruncated: false,
                                },
                            ],
                            stickers: [
                                { packIndex: 1, label: '眯眼猫嘴', emoji: '😊' },
                                { packIndex: 6, label: '吃汉堡', emoji: '🍔' },
                            ],
                        });
                    }
                    return jsonResponse({}, 404);
                },
            });

            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            copiedTexts.length = 0;

            try {
                // Verify /tools has link to /catalog and desktop sidebar has /catalog + /account/sessions + /ops/shares
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient,
                        initialEntries: ['/tools'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                const toolsMain = dom.container.querySelector('[data-testid="tools-page"]');
                const catalogLinkInTools = toolsMain?.querySelector('a[href="/catalog"]') ?? null;
                expect(catalogLinkInTools !== null, '/tools exposes entry link to /catalog');

                const sidebar = dom.container.querySelector('aside[aria-label="侧边导航"]');
                expect(sidebar?.querySelector('a[href="/catalog"]') !== null, 'desktop sidebar links to /catalog');
                expect(sidebar?.querySelector('a[href="/account/sessions"]') !== null, 'desktop sidebar links to /account/sessions');
                expect(sidebar?.querySelector('a[href="/ops/shares"]') !== null, 'owner sidebar links to /ops/shares');

                // Navigate to /catalog by clicking link in /tools
                if (catalogLinkInTools !== null) {
                    await clickElement(catalogLinkInTools);
                    await flushTicks(8);
                }

                expect(dom.container.querySelector('[data-testid="catalog-page"]') !== null, 'renders /catalog page');
                expect(
                    dom.container.querySelector('[data-testid="catalog-skill-detail"]')?.textContent?.includes('小本本使用规范') ===
                        true,
                    'renders default skill spec preview'
                );

                // Copy skill name
                const copySkillBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('复制技能名')
                );
                if (copySkillBtn !== undefined) {
                    await clickElement(copySkillBtn);
                    await flushTicks(2);
                }
                expect(copiedTexts.includes('notepad-usage'), 'copies skill name to clipboard');

                // Switch to Stickers tab, search & copy
                const stickersTab = [...dom.container.querySelectorAll('button[role="tab"]')].find((btn) =>
                    btn.textContent?.includes('贴纸图鉴')
                );
                expect(stickersTab !== undefined, 'renders stickers tab');
                if (stickersTab !== undefined) {
                    await clickElement(stickersTab);
                    await flushTicks(2);
                }
                const searchInput = dom.container.querySelector('input[aria-label="搜索图鉴"]');
                expect(searchInput instanceof domWindow.HTMLInputElement, 'renders catalog search input');
                if (searchInput instanceof domWindow.HTMLInputElement) {
                    await setInputValue(searchInput, '汉堡');
                    await flushTicks(2);
                }
                const stickerButtons = [
                    ...(dom.container.querySelector('[data-testid="catalog-stickers-grid"]')?.querySelectorAll('button') ?? []),
                ];
                expect(stickerButtons.length === 1, `filters stickers by keyword (got ${stickerButtons.length})`);
                if (stickerButtons[0] !== undefined) {
                    await clickElement(stickerButtons[0]);
                    await flushTicks(2);
                }
                expect(copiedTexts.includes('06吃汉堡'), `copies sticker index+label (got ${copiedTexts.join(',')})`);
            } finally {
                await dom.dispose();
                queryClient.clear();
            }

            // Also verify /account links to /account/sessions and /catalog
            const accountClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const domAccount = createDomHarness();
            try {
                await domAccount.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient: accountClient,
                        initialEntries: ['/account'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();
                const accountPage = domAccount.container.querySelector('[data-testid="account-page"]');
                expect(accountPage?.querySelector('a[href="/account/sessions"]') !== null, '/account links to /account/sessions');
                expect(accountPage?.querySelector('a[href="/catalog"]') !== null, '/account links to /catalog');
            } finally {
                await domAccount.dispose();
                accountClient.clear();
            }
        })
    );
} finally {
    await domWindow.happyDOM.close();
    for (const [key, descriptor] of previousDescriptors) {
        if (descriptor === undefined) {
            Reflect.deleteProperty(globalThis, key);
        } else {
            Object.defineProperty(globalThis, key, descriptor);
        }
    }
    cssModuleHooks.deregister();
}

reportResults(results);
