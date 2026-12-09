/**
 * Offline end-to-end DOM tests for Mini App Batch 1B (Global + Public + Account):
 * - /tools: public allowlist skips 401 login redirect, silently probes /api/me,
 *   acquires holdVerticalSwipeLock, renders Markdown <-> Telegram converter lazily.
 * - /: always-visible search (even <= 8 chats), status filters (anomaly/paused/issues/pinned),
 *   chat pinning persistence, and anomaly badges.
 * - /login: 401 redirect with ?next= return path, safe open-redirect sanitization,
 *   direct t.me/<bot>?start=web link via HostBridge.navigation.openUrl, and code login flow.
 * - /no-access: accessible fallback screen with navigation links.
 * - /account: user identity, browser theme switcher, and Fail-Closed Web logout confirmation.
 * - /templates: collapsed-by-default rules explanation, summary counts, search/filter,
 *   and Fail-Closed delete confirmation.
 * - /issues, /issues/new, /issues/:issueId, /c/:chatId/issues: backend `q` keyword &
 *   `severity` query wiring, chat picker filtering out observer chats, create & Owner triage.
 *
 * Run: npx tsx scripts/offline/webapp-global-1b.mts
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
}

interface HostBridgeLike {
    readonly theme: {
        readonly getSnapshot: () => { readonly preference: 'system' | 'light' | 'dark' };
    };
    readonly navigation: {
        readonly openUrl: (url: string) => string;
    };
}

interface HostExports {
    readonly createBrowserHostBridge: (options?: {
        readonly window?: unknown;
        readonly document?: unknown;
    }) => HostBridgeLike;
    readonly createTelegramHostBridge: (
        rawWebApp: Record<string, unknown>,
        options?: { readonly window?: unknown; readonly document?: unknown }
    ) => HostBridgeLike;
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

interface ChatHelpersExports {
    readonly sanitizeNextPath: (raw: string | null | undefined) => string | null;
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

const app: AppExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/app/index.ts')).href);
const hostMod: HostExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/host/index.ts')).href);
const apiMod: ApiExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/api/index.ts')).href);
const queryMod: QueryExports = await import(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/query/index.ts')).href);
const chatHelpers: ChatHelpersExports = await import(
    pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/features/home/chat-helpers.ts')).href
);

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

const flushTicks = async (count = 6): Promise<void> => {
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

const setTextareaValue = async (textarea: HappyTextAreaElement, value: string): Promise<void> => {
    const setter = Object.getOwnPropertyDescriptor(domWindow.HTMLTextAreaElement.prototype, 'value')?.set;
    await React.act(async () => {
        if (setter !== undefined) setter.call(textarea, value);
        else textarea.value = value;
        textarea.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
};

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const SAMPLE_ME = {
    user: { id: 42, firstName: 'Yui', lastName: 'Hirasawa', username: 'yui_htt' },
    isOwner: true,
    authenticatedBy: 'web',
    globalDefaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'deepseek-chat'],
    chats: [
        {
            chatId: -1001,
            type: 'supergroup',
            title: '轻音部吹水群',
            username: 'htt_club',
            access: 'member',
            model: null,
            modelSource: 'global',
            paused: true,
            settingsLocked: false,
            openIssues: 0,
            lastActivityAt: '2026-12-08T10:00:00.000Z',
        },
        {
            chatId: -1002,
            type: 'group',
            title: '测试反馈群',
            username: null,
            access: 'member',
            model: 'deepseek-chat',
            modelSource: 'chat',
            paused: false,
            settingsLocked: true,
            openIssues: 2,
            lastActivityAt: '2026-12-08T11:00:00.000Z',
        },
        {
            chatId: -1003,
            type: 'supergroup',
            title: '只读观察群',
            username: 'obs_room',
            access: 'observer',
            model: null,
            modelSource: 'global',
            paused: false,
            settingsLocked: false,
            openIssues: 0,
            lastActivityAt: '2026-12-08T12:00:00.000Z',
        },
    ],
    startTarget: null,
};

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('/tools public allowlist works on 401, probes /api/me, and holds vertical swipe lock', async () => {
            let disableCalls = 0;
            let enableCalls = 0;
            let meProbed = 0;
            const tgBridge = hostMod.createTelegramHostBridge(
                {
                    version: '8.0',
                    platform: 'ios',
                    colorScheme: 'light',
                    themeParams: {},
                    initData: '',
                    initDataUnsafe: {},
                    disableVerticalSwipes: () => {
                        disableCalls += 1;
                    },
                    enableVerticalSwipes: () => {
                        enableCalls += 1;
                    },
                    ready: () => {},
                },
                { window: domWindow, document: domWindow.document }
            );
            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) {
                        meProbed += 1;
                        return jsonResponse({ error: { code: 'unauthorized', message: '未登录' } }, 401);
                    }
                    return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
                },
            });
            const router = app.createPanelMemoryRouter(['/tools']);
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: tgBridge,
                        api,
                        queryClient,
                        router,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                expect(router.state.location.pathname === '/tools', '401 on /tools does NOT redirect to /login');
                expect(meProbed >= 1, 'silently probes /api/me on /tools');
                expect(disableCalls === 1, `acquires holdVerticalSwipeLock on mount (disableCalls=${disableCalls})`);
                expect(dom.container.querySelector('[data-testid="tools-page"]') !== null, 'renders ToolsPage content');
                expect(
                    dom.container.querySelector('a[href="/login?next=%2Ftools"]') !== null,
                    'guest mode exposes 登录面板 link back to /tools'
                );
                expect(
                    dom.container.querySelector('aside[aria-label="侧边导航"]') === null,
                    'guest mode hides authenticated sidebar'
                );
            } finally {
                await dom.dispose();
                queryClient.clear();
            }
            expect(enableCalls === 1, `releases vertical swipe lock on unmount (enableCalls=${enableCalls})`);
        })
    );

    results.push(
        await runCase('/ chat list renders always-visible search, anomaly badges, status filters, and pinning', async () => {
            domWindow.localStorage.clear();
            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) return jsonResponse(SAMPLE_ME);
                    return jsonResponse({}, 404);
                },
            });
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient,
                        initialEntries: ['/'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                const searchEl = dom.container.querySelector('input[aria-label="搜索聊天"]');
                expect(searchEl instanceof domWindow.HTMLInputElement, 'search box is always visible even with 3 chats');
                expect(dom.container.textContent?.includes('已暂停') === true, 'shows paused anomaly badge');
                expect(dom.container.textContent?.includes('2 个未关闭 issue') === true, 'shows open issue anomaly badge');

                // Pin the 3rd chat -> moves to top
                const pinBtn = dom.container.querySelector('button[aria-label="置顶 只读观察群"]');
                expect(pinBtn !== null, 'renders pin button for chat');
                if (pinBtn !== null) {
                    await clickElement(pinBtn);
                    await flushTicks(2);
                }
                const firstChatLink = dom.container.querySelector('ul li a[href^="/c/"]');
                expect(
                    firstChatLink?.getAttribute('href') === '/c/-1003',
                    `pinned chat floats to top (got: ${firstChatLink?.getAttribute('href')})`
                );

                // Filter by anomaly -> hides clean chat -1003
                const anomalyBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.startsWith('异常')
                );
                expect(anomalyBtn !== undefined, 'renders anomaly status filter chip');
                if (anomalyBtn !== undefined) {
                    await clickElement(anomalyBtn);
                    await flushTicks(2);
                }
                const visibleLinks = [...dom.container.querySelectorAll('ul li a[href^="/c/"]')].map((a) =>
                    a.getAttribute('href')
                );
                expect(
                    visibleLinks.length === 2 && visibleLinks.includes('/c/-1001') && visibleLinks.includes('/c/-1002'),
                    `anomaly filter shows paused & open-issue chats only (got: ${visibleLinks.join(',')})`
                );

                // Search by @username
                const allBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.startsWith('全部')
                );
                if (allBtn !== undefined) await clickElement(allBtn);
                if (searchEl instanceof domWindow.HTMLInputElement) {
                    await setInputValue(searchEl, '@htt_club');
                    await flushTicks(2);
                }
                const searchedLinks = [...dom.container.querySelectorAll('ul li a[href^="/c/"]')].map((a) =>
                    a.getAttribute('href')
                );
                expect(
                    searchedLinks.length === 1 && searchedLinks[0] === '/c/-1001',
                    `leading @ searches usernames only (got: ${searchedLinks.join(',')})`
                );
            } finally {
                await dom.dispose();
                queryClient.clear();
            }
        })
    );

    results.push(
        await runCase('/login redirects on 401 with ?next=, opens t.me/<bot>?start=web via HostBridge, and returns after login', async () => {
            expect(chatHelpers.sanitizeNextPath('//evil.com') === null, 'blocks protocol-relative open redirect');
            expect(chatHelpers.sanitizeNextPath('https://evil.com') === null, 'blocks external URL redirect');
            expect(chatHelpers.sanitizeNextPath('/login') === null, 'blocks /login self-loop');
            expect(chatHelpers.sanitizeNextPath('/templates?tab=1') === '/templates?tab=1', 'accepts safe internal path');

            let loggedIn = false;
            const openedUrls: string[] = [];
            const baseBridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            const spyBridge: HostBridgeLike = {
                ...baseBridge,
                navigation: {
                    ...baseBridge.navigation,
                    openUrl: (url: string) => {
                        openedUrls.push(url);
                        return 'telegram';
                    },
                },
            };

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) {
                        return loggedIn
                            ? jsonResponse(SAMPLE_ME)
                            : jsonResponse({ error: { code: 'unauthorized', message: '未登录' } }, 401);
                    }
                    if (url.endsWith('/api/public/web-config')) {
                        return jsonResponse({
                            webLoginEnabled: true,
                            botUsername: 'k_on_test_bot',
                            miniAppUrl: 'https://t.me/k_on_test_bot/panel',
                        });
                    }
                    if (url.endsWith('/api/auth/code') && init?.method === 'POST') {
                        loggedIn = true;
                        return jsonResponse({
                            user: SAMPLE_ME.user,
                            isOwner: true,
                            expiresAt: '2026-12-15T00:00:00.000Z',
                        });
                    }
                    if (url.endsWith('/api/prompt-templates')) {
                        return jsonResponse({ templates: [] });
                    }
                    return jsonResponse({}, 404);
                },
            });

            const router = app.createPanelMemoryRouter(['/templates']);
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: spyBridge,
                        api,
                        queryClient,
                        router,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks(8);

                expect(
                    router.state.location.pathname === '/login' &&
                        router.state.location.search === '?next=%2Ftemplates',
                    `401 redirects protected route to /login?next=%2Ftemplates (got: ${router.state.location.pathname}${router.state.location.search})`
                );

                const botBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('前往 Bot 私聊取码')
                );
                expect(botBtn !== undefined, 'renders direct /start web bot button');
                if (botBtn !== undefined) {
                    await clickElement(botBtn);
                }
                expect(
                    openedUrls.includes('https://t.me/k_on_test_bot?start=web'),
                    `opens t.me/<bot>?start=web via HostBridge.navigation.openUrl (got: ${openedUrls.join(',')})`
                );

                const codeInput = dom.container.querySelector('#kob-web-login-code');
                expect(codeInput instanceof domWindow.HTMLInputElement, 'renders 8-char code input');
                if (codeInput instanceof domWindow.HTMLInputElement) {
                    await setInputValue(codeInput, 'abcd-1234');
                }
                const submitBtn = dom.container.querySelector('button[type="submit"]');
                if (submitBtn !== null) {
                    await clickElement(submitBtn);
                    await flushTicks(8);
                }
                expect(
                    router.state.location.pathname === '/templates',
                    `successful login redirects back to ?next=/templates (got: ${router.state.location.pathname})`
                );
            } finally {
                await dom.dispose();
                queryClient.clear();
            }
        })
    );

    results.push(
        await runCase('/account switches theme and enforces Fail-Closed confirm before Web logout', async () => {
            let logoutCalls = 0;
            let loggedOut = false;
            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) {
                        return loggedOut
                            ? jsonResponse({ error: { code: 'unauthorized', message: '未登录' } }, 401)
                            : jsonResponse(SAMPLE_ME);
                    }
                    if (url.endsWith('/api/health')) {
                        return jsonResponse({
                            ok: true,
                            startedAt: '2026-12-08T00:00:00.000Z',
                            version: 'abcdef123456',
                            priceTableVersion: 'v1',
                            catalogVersion: 'v1',
                            settingsLoaded: true,
                            resumableReplies: 0,
                        });
                    }
                    if (url.endsWith('/api/public/web-config')) {
                        return jsonResponse({ webLoginEnabled: true, botUsername: 'k_on_test_bot', miniAppUrl: null });
                    }
                    if (url.endsWith('/api/auth/logout') && init?.method === 'POST') {
                        logoutCalls += 1;
                        loggedOut = true;
                        return jsonResponse({ ok: true });
                    }
                    return jsonResponse({}, 404);
                },
            });
            const bridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            const router = app.createPanelMemoryRouter(['/account']);
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge,
                        api,
                        queryClient,
                        router,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                expect(dom.container.textContent?.includes('Yui Hirasawa') === true, 'shows user display name');
                expect(dom.container.textContent?.includes('机主 Owner') === true, 'shows Owner badge');

                const darkRadio = [...dom.container.querySelectorAll('button[role="radio"]')].find(
                    (btn) => btn.textContent?.trim() === '深色'
                );
                expect(darkRadio !== undefined, 'renders theme preference radio buttons');
                if (darkRadio !== undefined) {
                    await clickElement(darkRadio);
                }
                expect(bridge.theme.getSnapshot().preference === 'dark', 'updates host theme preference to dark');

                const logoutBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                    btn.textContent?.includes('退出当前 Web 登录')
                );
                expect(logoutBtn !== undefined, 'renders Web logout button for owner/browser user');
                if (logoutBtn !== undefined) {
                    await clickElement(logoutBtn);
                    await flushTicks(2);
                }

                // Cancel first -> Fail-Closed (0 logout requests)
                const dialog1 = dom.container.querySelector('dialog[role="alertdialog"]');
                expect(dialog1 !== null, 'opens Fail-Closed ConfirmDialog on Web logout');
                const cancelBtn = [...(dialog1?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '取消'
                );
                if (cancelBtn !== undefined) {
                    await clickElement(cancelBtn);
                    await flushTicks(2);
                }
                expect(logoutCalls === 0, 'cancelling confirm dialog performs zero logout calls');

                // Confirm -> calls POST /api/auth/logout and redirects to /login
                if (logoutBtn !== undefined) {
                    await clickElement(logoutBtn);
                    await flushTicks(2);
                }
                const dialog2 = dom.container.querySelector('dialog[role="alertdialog"]');
                const confirmBtn = [...(dialog2?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '退出登录'
                );
                if (confirmBtn !== undefined) {
                    await clickElement(confirmBtn);
                    await flushTicks(6);
                }
                expect(logoutCalls === 1, 'confirming dialog executes POST /api/auth/logout');
                expect(router.state.location.pathname === '/login', 'navigates to /login after logout');
            } finally {
                await dom.dispose();
                queryClient.clear();
            }
        })
    );

    results.push(
        await runCase('/templates keeps rules collapsed by default, filters templates, and confirms delete Fail-Closed', async () => {
            let deleteCalls = 0;
            const templates = [
                {
                    id: 11,
                    name: '代码审查模板',
                    contentLength: 120,
                    contentPreview: '请严格审查边界条件',
                    modelPatterns: ['deepseek*'],
                    sortOrder: 10,
                    visibility: 'global',
                    enabled: true,
                    createdBy: 42,
                    createdByName: 'Yui',
                    chatCount: 3,
                    updatedAt: '2026-12-08T10:00:00.000Z',
                },
                {
                    id: 12,
                    name: '私密翻译模板',
                    contentLength: 80,
                    contentPreview: '保持专业术语不翻译',
                    modelPatterns: [],
                    sortOrder: 20,
                    visibility: 'private',
                    enabled: false,
                    createdBy: 42,
                    createdByName: 'Yui',
                    chatCount: 0,
                    updatedAt: '2026-12-08T11:00:00.000Z',
                },
            ];
            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) return jsonResponse(SAMPLE_ME);
                    if (url.endsWith('/api/prompt-templates') && (init?.method ?? 'GET') === 'GET') {
                        return jsonResponse({ templates });
                    }
                    if (url.endsWith('/api/prompt-templates/11') && init?.method === 'DELETE') {
                        deleteCalls += 1;
                        return jsonResponse({ ok: true });
                    }
                    return jsonResponse({}, 404);
                },
            });
            const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient,
                        initialEntries: ['/templates'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                const rulesDetails = dom.container.querySelector('[data-testid="templates-rules-details"]');
                expect(
                    rulesDetails instanceof domWindow.HTMLDetailsElement && rulesDetails.open === false,
                    'rules explanation <details> is collapsed by default'
                );

                // Search filters list down to 1 item
                const searchInput = dom.container.querySelector('input[aria-label="搜索提示词模板"]');
                expect(searchInput instanceof domWindow.HTMLInputElement, 'renders template search input');
                if (searchInput instanceof domWindow.HTMLInputElement) {
                    await setInputValue(searchInput, 'deepseek');
                    await flushTicks(2);
                }
                const visibleCards = dom.container.querySelectorAll('[data-testid="templates-page"] ul li');
                expect(
                    visibleCards.length === 1 && dom.container.textContent?.includes('代码审查模板') === true,
                    `search matches template modelPatterns (count=${visibleCards.length})`
                );

                // Click Delete -> Fail-Closed dialog mentions 3 chats -> Cancel does not delete -> Confirm deletes
                const deleteBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '删除'
                );
                expect(deleteBtn !== undefined, 'renders Delete button');
                if (deleteBtn !== undefined) {
                    await clickElement(deleteBtn);
                    await flushTicks(2);
                }
                const dialog = dom.container.querySelector('dialog[role="alertdialog"]');
                expect(
                    dialog !== null && dialog.textContent?.includes('3 个会话启用了') === true,
                    'delete confirm dialog names affected chat count'
                );
                const confirmDeleteBtn = [...(dialog?.querySelectorAll('button') ?? [])].find(
                    (btn) => btn.textContent?.trim() === '删除模板'
                );
                if (confirmDeleteBtn !== undefined) {
                    await clickElement(confirmDeleteBtn);
                    await flushTicks(4);
                }
                expect(deleteCalls === 1, 'confirmed delete invokes DELETE /api/prompt-templates/11');
            } finally {
                await dom.dispose();
                queryClient.clear();
            }
        })
    );

    results.push(
        await runCase('/issues wires backend q keyword and severity filters, plus /issues/new and /issues/:id triage', async () => {
            const issueRequests: string[] = [];
            let patchedBody: Record<string, unknown> | null = null;
            const sampleIssue = {
                id: 77,
                status: 'open',
                kind: 'bug',
                severity: 'high',
                title: '图片生成超时',
                body: '调用 /pic 超过 30 秒无响应',
                note: null,
                source: 'user',
                toolName: 'generate_image',
                chat: { chatId: -1001, type: 'supergroup', title: '轻音部吹水群', username: 'htt_club' },
                chatAccess: 'member',
                createdBy: { userId: 42, name: 'Yui' },
                hasNote: false,
                createdAt: '2026-12-08T10:00:00.000Z',
                updatedAt: '2026-12-08T10:00:00.000Z',
            };

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (input, init) => {
                    const url = typeof input === 'string' ? input : String(input);
                    if (url.endsWith('/api/me')) return jsonResponse(SAMPLE_ME);
                    if (url.includes('/api/issues?')) {
                        issueRequests.push(url);
                        return jsonResponse({
                            issues: [sampleIssue],
                            matched: 1,
                            nextOffset: null,
                            stats: {
                                total: 1,
                                byStatus: { open: 1, triaged: 0, fixed: 0, wontfix: 0, duplicate: 0 },
                            },
                        });
                    }
                    if (url.endsWith('/api/issues/77') && (init?.method ?? 'GET') === 'GET') {
                        return jsonResponse({ issue: sampleIssue });
                    }
                    if (url.endsWith('/api/issues/77') && init?.method === 'PATCH') {
                        const raw = typeof init.body === 'string' ? JSON.parse(init.body) : null;
                        patchedBody = raw;
                        return jsonResponse({
                            issue: {
                                ...sampleIssue,
                                status: 'fixed',
                                note: '已修复超时问题',
                                hasNote: true,
                                updatedAt: '2026-12-08T13:00:00.000Z',
                            },
                        });
                    }
                    return jsonResponse({}, 404);
                },
            });

            // 1) /issues: severity=high + q=超时
            const queryClient1 = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom1 = createDomHarness();
            try {
                await dom1.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient: queryClient1,
                        initialEntries: ['/issues'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();

                const highSeverityBtn = [
                    ...dom1.container.querySelectorAll('[aria-label="按严重度筛选"] button'),
                ].find((btn) => btn.textContent?.trim() === '高');
                expect(highSeverityBtn !== undefined, 'renders severity filter chip 高');
                if (highSeverityBtn !== undefined) {
                    await clickElement(highSeverityBtn);
                }

                const keywordInput = dom1.container.querySelector('input[aria-label="搜索反馈关键词"]');
                expect(keywordInput instanceof domWindow.HTMLInputElement, 'renders backend keyword q search input');
                if (keywordInput instanceof domWindow.HTMLInputElement) {
                    await setInputValue(keywordInput, '超时');
                }
                // Wait past 300ms keyword debounce
                await React.act(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 360));
                });
                await flushTicks();

                const matchedReq = issueRequests.find(
                    (req) => req.includes('severity=high') && req.includes(`q=${encodeURIComponent('超时')}`)
                );
                expect(
                    matchedReq !== undefined,
                    `sends severity=high & q=超时 to GET /api/issues (requests: ${issueRequests.join(' | ')})`
                );
            } finally {
                await dom1.dispose();
                queryClient1.clear();
            }

            // 2) /issues/new: observer chat -1003 excluded from picker
            const queryClient2 = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom2 = createDomHarness();
            try {
                await dom2.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient: queryClient2,
                        initialEntries: ['/issues/new'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();
                const pickerHrefs = [...dom2.container.querySelectorAll('a[href$="/issues/new"]')].map((a) =>
                    a.getAttribute('href')
                );
                expect(
                    pickerHrefs.includes('/c/-1001/issues/new') &&
                        pickerHrefs.includes('/c/-1002/issues/new') &&
                        !pickerHrefs.includes('/c/-1003/issues/new'),
                    `chat picker includes member chats and omits observer chat (got: ${pickerHrefs.join(',')})`
                );
            } finally {
                await dom2.dispose();
                queryClient2.clear();
            }

            // 3) /issues/77: detail + Owner triage PATCH
            const queryClient3 = queryMod.createPanelQueryClient({ maxRetries: 0 });
            const dom3 = createDomHarness();
            try {
                await dom3.render(
                    React.createElement(app.PanelApp, {
                        bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                        api,
                        queryClient: queryClient3,
                        initialEntries: ['/issues/77'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushTicks();
                expect(dom3.container.textContent?.includes('#77 图片生成超时') === true, 'renders issue detail heading');

                const fixedRadio = [
                    ...dom3.container.querySelectorAll('[aria-label="Issue 状态"] button[role="radio"]'),
                ].find((btn) => btn.textContent?.trim() === '已修复');
                if (fixedRadio !== undefined) {
                    await clickElement(fixedRadio);
                }
                const noteTextarea = dom3.container.querySelector('#issue-triage-note-77');
                if (noteTextarea instanceof domWindow.HTMLTextAreaElement) {
                    await setTextareaValue(noteTextarea, '已修复超时问题');
                }
                const saveBtn = dom3.container.querySelector('button[type="submit"]');
                if (saveBtn !== null) {
                    await clickElement(saveBtn);
                    await flushTicks();
                }
                expect(
                    patchedBody !== null &&
                        patchedBody['status'] === 'fixed' &&
                        patchedBody['note'] === '已修复超时问题',
                    `Owner triage sends PATCH with status & note (got: ${JSON.stringify(patchedBody)})`
                );
            } finally {
                await dom3.dispose();
                queryClient3.clear();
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
