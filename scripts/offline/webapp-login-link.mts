/**
 * `/login?code=<CODE>`: the copyable login link `/web` sends.
 * - helpers: code parsing, query without the code, address-bar stripping, error text
 * - the page strips `code` from the address bar (history.replaceState) and the
 *   router location at once, keeps `next`, signs in automatically and returns
 * - an expired/invalid code shows a clear message, is tried only once, stays in
 *   the field, and a manual retry with a new code works
 * - an existing session is never replaced by the link's code
 *
 * Run: npx tsx scripts/offline/webapp-login-link.mts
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
const WEBAPP_SOURCE = 'webapp/src';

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
    readonly state: { readonly location: { readonly pathname: string; readonly search: string } };
}

interface AppExports {
    readonly PanelApp: unknown;
    readonly createPanelMemoryRouter: (initialEntries: readonly string[]) => MemoryRouterLike;
}

interface HostExports {
    readonly createBrowserHostBridge: (options?: { readonly window?: unknown; readonly document?: unknown }) => unknown;
}

interface ApiExports {
    readonly createPanelApiClient: (options: {
        readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    }) => unknown;
    readonly PanelApiError: new (detail: Record<string, unknown>) => Error;
}

interface QueryExports {
    readonly createPanelQueryClient: (options?: { readonly maxRetries?: number }) => { readonly clear: () => void };
}

interface LoginLinkExports {
    readonly readLoginLinkCode: (searchParams: URLSearchParams) => string | null;
    readonly searchWithoutLoginCode: (searchParams: URLSearchParams) => URLSearchParams;
    readonly stripLoginCodeFromBrowserUrl: (browser: {
        readonly location: { readonly href: string };
        readonly history: { readonly state: unknown; replaceState: (state: unknown, unused: string, url: string) => void };
    }) => boolean;
    readonly describeLoginError: (error: unknown, fromLink: boolean) => string;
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

const DOM_GLOBALS: Record<string, unknown> = {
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
for (const [key, value] of Object.entries(DOM_GLOBALS)) {
    installGlobal(key, value);
}

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const importWebapp = async <T,>(relativePath: string): Promise<T> => {
    const loaded: T = await import(pathToFileURL(join(REPOSITORY_ROOT, WEBAPP_SOURCE, relativePath)).href);
    return loaded;
};

const app = await importWebapp<AppExports>('app/index.ts');
const hostMod = await importWebapp<HostExports>('host/index.ts');
const apiMod = await importWebapp<ApiExports>('api/index.ts');
const queryMod = await importWebapp<QueryExports>('query/index.ts');
const loginLink = await importWebapp<LoginLinkExports>('features/home/login-link-code.ts');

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
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const SAMPLE_ME = {
    user: { id: 42, firstName: 'Yui', lastName: 'Hirasawa', username: 'yui_htt' },
    isOwner: false,
    authenticatedBy: 'web',
    globalDefaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro'],
    chats: [],
};

interface LoginServerStub {
    readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    readonly submittedCodes: string[];
    readonly requestUrls: string[];
}

/** /api/me answers 401 until a code in `validCodes` is posted to /api/auth/code */
const createLoginServerStub = (validCodes: readonly string[], options: { readonly loggedIn?: boolean } = {}): LoginServerStub => {
    let loggedIn = options.loggedIn === true;
    const submittedCodes: string[] = [];
    const requestUrls: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requestUrls.push(url);
        if (url.endsWith('/api/me')) {
            return loggedIn ? jsonResponse(SAMPLE_ME) : jsonResponse({ error: { code: 'unauthorized', message: '未登录' } }, 401);
        }
        if (url.endsWith('/api/public/web-config')) {
            return jsonResponse({ webLoginEnabled: true, botUsername: 'k_on_test_bot', miniAppUrl: null });
        }
        if (url.endsWith('/api/auth/code') && init?.method === 'POST') {
            const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
            const code = typeof body === 'object' && body !== null ? String(Reflect.get(body, 'code')) : '';
            submittedCodes.push(code);
            if (!validCodes.includes(code.replace(/-/g, ''))) {
                return jsonResponse({ error: { code: 'unauthorized', message: '身份码无效或已过期' } }, 401);
            }
            loggedIn = true;
            return jsonResponse({ user: SAMPLE_ME.user, isOwner: false, expiresAt: '2026-12-15T00:00:00.000Z', sessionId: 's1' });
        }
        if (url.endsWith('/api/prompt-templates')) return jsonResponse({ templates: [] });
        return jsonResponse({}, 404);
    };
    return { fetchImpl, submittedCodes, requestUrls };
};

const renderLoginApp = async (entry: string, server: LoginServerStub) => {
    domWindow.happyDOM.setURL(`https://miniapp.example.test${entry}`);
    const router = app.createPanelMemoryRouter([entry]);
    const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
    const api = apiMod.createPanelApiClient({ fetchImpl: server.fetchImpl });
    const bridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    await React.act(async () => {
        root.render(
            React.createElement(app.PanelApp, { bridge, api, queryClient, router, autoReady: false, autoStartThemeSync: false })
        );
    });
    const dispose = async (): Promise<void> => {
        await React.act(async () => {
            root.unmount();
        });
        container.remove();
        queryClient.clear();
        domWindow.happyDOM.setURL('https://miniapp.example.test/');
    };
    return { router, container, dispose };
};

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('helpers parse the code, strip it from the URL and word the errors', () => {
            expect(loginLink.readLoginLinkCode(new URLSearchParams('code=abcd2345')) === 'ABCD2345', 'uppercases the code');
            expect(loginLink.readLoginLinkCode(new URLSearchParams('code=ABCD-2345')) === 'ABCD-2345', 'accepts the grouped form');
            expect(loginLink.readLoginLinkCode(new URLSearchParams('next=%2F')) === null, 'no code param -> null');
            expect(loginLink.readLoginLinkCode(new URLSearchParams('code=<script>')) === null, 'rejects non-code characters');
            expect(loginLink.readLoginLinkCode(new URLSearchParams(`code=${'A'.repeat(64)}`)) === null, 'rejects oversized values');
            expect(
                loginLink.searchWithoutLoginCode(new URLSearchParams('code=X&next=%2Ftemplates')).toString() === 'next=%2Ftemplates',
                'query without the code keeps next'
            );

            const replaced: string[] = [];
            const fakeBrowser = {
                location: { href: 'https://panel.example.test/login?code=ABCD2345&next=%2Ftemplates#top' },
                history: {
                    state: { idx: 0 },
                    replaceState: (_state: unknown, _unused: string, url: string) => {
                        replaced.push(url);
                    },
                },
            };
            expect(loginLink.stripLoginCodeFromBrowserUrl(fakeBrowser), 'reports a stripped URL');
            expect(replaced[0] === '/login?next=%2Ftemplates#top', `replaceState drops only the code (got ${replaced[0]})`);
            const cleanBrowser = { ...fakeBrowser, location: { href: 'https://panel.example.test/login' } };
            expect(!loginLink.stripLoginCodeFromBrowserUrl(cleanBrowser) && replaced.length === 1, 'no code -> no replaceState');

            const invalid = new apiMod.PanelApiError({
                kind: 'http',
                status: 401,
                code: 'unauthorized',
                detailCode: null,
                knownDetailCode: null,
                serverMessage: '身份码无效或已过期',
                currentUpdatedAt: null,
                retryAfterSeconds: null,
                contractVersion: null,
            });
            expect(loginLink.describeLoginError(invalid, true).startsWith('登录链接中的身份码无效或已过期'), 'link-specific 401 text');
            expect(loginLink.describeLoginError(invalid, false).startsWith('身份码无效或已过期'), 'manual 401 text');
            expect(loginLink.describeLoginError(new Error('boom'), true) === '登录失败，请检查身份码后重试', 'unknown errors fall back');
        })
    );

    results.push(
        await runCase('/login?code= strips the code at once, signs in automatically and returns to next', async () => {
            const server = createLoginServerStub(['ABCD2345']);
            const view = await renderLoginApp('/login?code=abcd2345&next=%2Ftemplates', server);
            try {
                await flushTicks();
                expect(!domWindow.location.search.includes('code='), `address bar no longer carries the code (got ${domWindow.location.href})`);
                expect(server.submittedCodes.length === 1 && server.submittedCodes[0] === 'ABCD2345', `auto-submitted the link code once (got ${server.submittedCodes.join(',')})`);
                expect(
                    view.router.state.location.pathname === '/templates',
                    `returned to next after login (got ${view.router.state.location.pathname}${view.router.state.location.search})`
                );
                expect(!view.router.state.location.search.includes('code='), 'router location carries no code');
            } finally {
                await view.dispose();
            }
        })
    );

    results.push(
        await runCase('an expired link code shows a clear message once and a manual retry works', async () => {
            const server = createLoginServerStub(['NEWC0DE1']);
            const view = await renderLoginApp('/login?code=EXPIRED1&next=%2Ftemplates', server);
            try {
                await flushTicks();
                expect(server.submittedCodes.length === 1, `the bad link code is tried exactly once (got ${server.submittedCodes.length})`);
                expect(view.router.state.location.pathname === '/login', 'stays on /login after the failure');
                expect(
                    view.router.state.location.search === '?next=%2Ftemplates',
                    `URL keeps next but drops code (got ${view.router.state.location.search})`
                );
                expect(!domWindow.location.search.includes('code='), 'address bar no longer carries the code');
                const alert = view.container.querySelector('[role="alert"]');
                expect(
                    alert?.textContent?.includes('登录链接中的身份码无效或已过期') === true &&
                        alert.textContent.includes('/web'),
                    `explains the expired link code (got ${alert?.textContent ?? 'no alert'})`
                );
                const input = view.container.querySelector('#kob-web-login-code');
                expect(input instanceof domWindow.HTMLInputElement && input.value === 'EXPIRED1', 'the failed code stays in the field');

                await flushTicks(4);
                expect(server.submittedCodes.length === 1, 'no automatic retry loop');

                if (input instanceof domWindow.HTMLInputElement) await setInputValue(input, 'newc-0de1');
                const submit = view.container.querySelector('button[type="submit"]');
                if (submit !== null) await clickElement(submit);
                await flushTicks();
                expect(server.submittedCodes.at(-1) === 'NEWC-0DE1', `manual retry submits the typed code (got ${server.submittedCodes.at(-1)})`);
                expect(view.router.state.location.pathname === '/templates', 'manual retry signs in and returns to next');
            } finally {
                await view.dispose();
            }
        })
    );

    results.push(
        await runCase('an existing session is kept: the link code is stripped but never submitted', async () => {
            const server = createLoginServerStub(['ABCD2345'], { loggedIn: true });
            const view = await renderLoginApp('/login?code=ABCD2345&next=%2Ftemplates', server);
            try {
                await flushTicks();
                expect(server.submittedCodes.length === 0, 'no login request while a session exists');
                expect(!domWindow.location.search.includes('code='), 'address bar no longer carries the code');
                expect(view.router.state.location.pathname === '/templates', 'logged-in user goes straight to next');
            } finally {
                await view.dispose();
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
