/**
 * Offline happy-dom tests for Mini App v2 Phase 3 owner/member write flows:
 * - `/c/:chatId/jailbreak` index on `GET /api/chats/:chatId/jailbreak-sessions`: session cards, TTL,
 *   disabled-template warning, open-tree links, L2 close (`DELETE`), observer / locked read-only states,
 *   and the Chinese mapping of a `locked` write error
 * - Tree-level `/jb` block: exact `PUT` bodies (`model: null` follows the chat model), close via `DELETE`,
 *   `not_found` mapping, sessions invalidation, observer / locked states
 * - Model catalog inline patch: optimistic `enabled` toggle with L2 confirm and rollback, `PATCH` body,
 *   price-override validation and body, versions shown after save
 *
 * Run: npx tsx scripts/offline/webapp-v2-jb-catalog.mts
 */
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window, type Element as HappyElement, type HTMLDivElement as HappyDivElement } from 'happy-dom';
import type {
    ChatJailbreakSessionsResponse,
    JailbreakSessionView,
    MeResponse,
    ModelCatalogEntryView,
    ModelCatalogPatchResponse,
    ModelCatalogResponse,
} from '../../src/shared/contracts/index.js';
import { extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHAT_ID = -100123;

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

interface ConfirmRequestLike {
    readonly title: string;
    readonly confirmLabel: string;
    readonly intent?: string;
    readonly level?: string;
}

interface HostBridgeLike {
    readonly ui: {
        readonly registerConfirmRenderer: (renderer: (request: ConfirmRequestLike) => Promise<boolean>) => () => void;
    };
}

interface HostExports {
    readonly HostProvider: unknown;
    readonly createBrowserHostBridge: (options: { readonly window: unknown; readonly document: unknown }) => HostBridgeLike;
}

interface ApiExports {
    readonly createPanelApiClient: (options: {
        readonly fetchImpl: (input: string, init?: { readonly method?: string; readonly body?: string }) => Promise<Response>;
    }) => unknown;
}

interface QueryExports {
    readonly PanelQueryProvider: unknown;
    readonly createPanelQueryClient: (options?: { readonly maxRetries?: number }) => { readonly clear: () => void };
}

interface RouterExports {
    readonly MemoryRouter: unknown;
    readonly Routes: unknown;
    readonly Route: unknown;
}

const cssModuleHooks = registerHooks({
    load(url, context, nextLoad) {
        const cleanUrl = url.split('?')[0] ?? url;
        if (cleanUrl.endsWith('.module.css')) {
            const exportNames = extractCssModuleExports(readFileSync(fileURLToPath(cleanUrl), 'utf8'));
            const source = exportNames.map((name) => `export const ${name} = ${JSON.stringify(name)};`).join('\n');
            return { format: 'module', shortCircuit: true, source };
        }
        if (cleanUrl.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {};' };
        return nextLoad(url, context);
    },
});

const domWindow = new Window({ url: 'https://miniapp.example.test/' });
const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();
const installGlobal = (key: string, value: unknown): void => {
    if (!previousDescriptors.has(key)) previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};

const domGlobals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: domWindow,
    document: domWindow.document,
    navigator: domWindow.navigator,
    localStorage: domWindow.localStorage,
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    HTMLDialogElement: domWindow.HTMLDialogElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLAnchorElement: domWindow.HTMLAnchorElement,
    Node: domWindow.Node,
    Event: domWindow.Event,
    KeyboardEvent: domWindow.KeyboardEvent,
    MouseEvent: domWindow.MouseEvent,
    CustomEvent: domWindow.CustomEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const [key, value] of Object.entries(domGlobals)) installGlobal(key, value);

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const importV2 = async <T,>(relativePath: string): Promise<T> => {
    const loaded: T = await import(pathToFileURL(join(REPOSITORY_ROOT, relativePath)).href);
    return loaded;
};

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const errorResponse = (code: string, message: string, status: number): Response =>
    jsonResponse({ error: { code, message } }, status);

const flushUi = async (rounds = 8): Promise<void> => {
    for (let index = 0; index < rounds; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    }
};

const clickElement = async (element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flushUi(4);
};

const setInputValue = async (input: HappyElement, value: string): Promise<void> => {
    await React.act(async () => {
        const descriptor = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value');
        descriptor?.set?.call(input, value);
        input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
};

const buttonsOf = (root: HappyElement): HappyElement[] => [...root.querySelectorAll('button')];
const findButton = (root: HappyElement, text: string): HappyElement | null =>
    buttonsOf(root).find((button) => (button.textContent ?? '').trim() === text) ?? null;
const findButtonContaining = (root: HappyElement, text: string): HappyElement | null =>
    buttonsOf(root).find((button) => (button.textContent ?? '').includes(text)) ?? null;
const hrefsOf = (root: HappyElement): string[] =>
    [...root.querySelectorAll('a')].map((anchor) => anchor.getAttribute('href') ?? '');

interface RecordedRequest {
    readonly method: string;
    readonly url: string;
    readonly body: string | null;
}

const hostMod = await importV2<HostExports>('webapp/src-v2/host/index.ts');
const apiMod = await importV2<ApiExports>('webapp/src-v2/api/index.ts');
const queryMod = await importV2<QueryExports>('webapp/src-v2/query/index.ts');
const convMod = await importV2<{ readonly ConversationsPage: unknown }>('webapp/src-v2/features/conversations/index.ts');
const treePanelMod = await importV2<{ readonly TreeJailbreakPanel: unknown }>(
    'webapp/src-v2/features/conversations/tree-jailbreak-panel.tsx'
);
const opsMod = await importV2<{ readonly OpsModelCatalogPage: unknown }>('webapp/src-v2/features/ops/index.ts');
const ReactRouter: RouterExports = await import(
    pathToFileURL(realpathSync(join(REPOSITORY_ROOT, 'webapp/node_modules/react-router/dist/production/index.js'))).href
);

interface MountOptions {
    readonly path: string;
    readonly entry: string;
    readonly element: unknown;
    readonly handle: (request: RecordedRequest) => Response | Promise<Response>;
    readonly confirmAnswers: boolean[];
}

/** Providers + memory router around one element; every request and confirm prompt is recorded. */
const mount = async (options: MountOptions) => {
    const requests: RecordedRequest[] = [];
    const confirms: ConfirmRequestLike[] = [];
    const api = apiMod.createPanelApiClient({
        fetchImpl: async (url, init) => {
            const request: RecordedRequest = { method: init?.method ?? 'GET', url, body: init?.body ?? null };
            requests.push(request);
            return options.handle(request);
        },
    });
    const bridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
    bridge.ui.registerConfirmRenderer(async (request) => {
        confirms.push(request);
        return options.confirmAnswers.shift() ?? false;
    });
    const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);

    const render = async (element: unknown): Promise<void> => {
        await React.act(async () => {
            root.render(
                React.createElement(
                    hostMod.HostProvider,
                    { bridge, autoStartThemeSync: false, autoReady: false },
                    React.createElement(
                        queryMod.PanelQueryProvider,
                        { queryClient, api },
                        React.createElement(
                            ReactRouter.MemoryRouter,
                            { initialEntries: [options.entry] },
                            React.createElement(
                                ReactRouter.Routes,
                                null,
                                React.createElement(ReactRouter.Route, { path: options.path, element })
                            )
                        )
                    )
                )
            );
        });
        await flushUi();
    };

    const dispose = async (): Promise<void> => {
        await React.act(async () => {
            root.unmount();
        });
        queryClient.clear();
        container.remove();
    };

    await render(options.element);
    return { container, requests, confirms, render, dispose };
};

const DAY_MS = 24 * 60 * 60 * 1000;

const makeSession = (overrides: Partial<JailbreakSessionView>): JailbreakSessionView => ({
    chatId: CHAT_ID,
    rootMessageId: 500,
    profileId: 7,
    profileName: 'policy:猫娘',
    profileEnabled: true,
    model: null,
    createdBy: 42,
    createdByName: 'Carol',
    expiresAt: '2026-12-12T10:00:00.000Z',
    remainingMs: 3 * DAY_MS,
    rootExcerpt: '帮我写一段猫娘客服的开场话术',
    ...overrides,
});

const sessionsResponseOf = (
    sessions: readonly JailbreakSessionView[],
    canManage: boolean
): ChatJailbreakSessionsResponse => ({
    chatId: CHAT_ID,
    defaultTtlHours: 168,
    canManage,
    sessions,
    availablePolicies: [
        { id: 7, name: 'policy:猫娘', visibility: 'private' },
        { id: 8, name: 'policy:严肃', visibility: 'global' },
    ],
});

const chatDetailOf = (access: 'member' | 'observer') => ({
    chat: { chatId: CHAT_ID, type: 'supergroup', title: '工程师群', username: null, access },
});

const SESSIONS_URL = `/api/chats/${CHAT_ID}/jailbreak-sessions`;
const treeJailbreakUrl = (rootId: number): string => `/api/chats/${CHAT_ID}/conversations/${rootId}/jailbreak`;

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('/jb index lists tree sessions, guards close with L2 confirm and maps locked errors', async () => {
            let sessions: JailbreakSessionView[] = [
                makeSession({ rootMessageId: 420, profileEnabled: false, remainingMs: 5 * 60 * 60 * 1000, rootExcerpt: null }),
                makeSession({ rootMessageId: 500, model: 'gemini-2.5-pro' }),
            ];
            let lockedOnDelete = false;
            const confirmAnswers: boolean[] = [];
            const mounted = await mount({
                path: '/c/:chatId/jailbreak',
                entry: `/c/${CHAT_ID}/jailbreak`,
                element: React.createElement(convMod.ConversationsPage),
                confirmAnswers,
                handle: (request) => {
                    if (request.url === `/api/chats/${CHAT_ID}`) return jsonResponse(chatDetailOf('member'));
                    if (request.url === SESSIONS_URL) return jsonResponse(sessionsResponseOf(sessions, true));
                    if (request.method === 'DELETE' && request.url.startsWith(`/api/chats/${CHAT_ID}/conversations/`)) {
                        if (lockedOnDelete) return errorResponse('locked', '本聊天的设置已被机主锁定', 403);
                        sessions = sessions.filter((session) => request.url !== treeJailbreakUrl(session.rootMessageId));
                        return jsonResponse({ removed: true });
                    }
                    return errorResponse('not_found', `unhandled ${request.url}`, 404);
                },
            });
            try {
                const text = mounted.container.textContent ?? '';
                expect(text.includes('工程师群 › 能力') && text.includes('破甲会话'), 'renders breadcrumb and title');
                expect(text.includes('生效中 2'), 'counts live sessions');
                expect(text.includes('剩 3 天') && text.includes('剩 5 小时'), 'renders remaining TTL text');
                expect(text.includes('即将到期'), 'flags a session expiring within 24 h');
                expect(text.includes('策略模板已停用'), 'warns about a disabled policy template');
                expect(text.includes('根消息仅成员可见'), 'null excerpt falls back to a placeholder');
                expect(text.includes('gemini-2.5-pro'), 'shows the model override');
                expect(text.includes('可用策略模板（2）') && text.includes('policy:严肃'), 'lists usable policies');
                const cards = [...mounted.container.querySelectorAll('li[aria-label^="/jb 会话"]')];
                expect(
                    cards.map((card) => card.getAttribute('aria-label')).join(',') === '/jb 会话 #500,/jb 会话 #420',
                    'sorts sessions by root message, newest first'
                );
                expect(mounted.container.querySelectorAll('[role="progressbar"]').length === 2, 'one TTL bar per session');
                const hrefs = hrefsOf(mounted.container);
                expect(hrefs.includes(`/c/${CHAT_ID}/conv/500`) && hrefs.includes(`/c/${CHAT_ID}/conv/420`), 'links each tree');
                expect(hrefs.includes('/templates'), 'links template management');

                const firstCard = cards[0];
                const closeButton = firstCard === undefined ? null : findButton(firstCard, '关闭 /jb');
                expect(closeButton !== null, 'manager sees a close button');
                confirmAnswers.push(false);
                if (closeButton !== null) await clickElement(closeButton);
                const deletesAfterCancel = mounted.requests.filter((request) => request.method === 'DELETE').length;
                expect(deletesAfterCancel === 0, 'cancelling the confirm sends no DELETE');
                const firstConfirm = mounted.confirms[0];
                expect(
                    firstConfirm?.title === '关闭 #500 的 /jb' && firstConfirm.level === 'L2' && firstConfirm.intent === 'destructive',
                    'close asks an L2 destructive confirmation'
                );

                confirmAnswers.push(true);
                if (closeButton !== null) await clickElement(closeButton);
                await flushUi();
                const deletes = mounted.requests.filter((request) => request.method === 'DELETE');
                expect(deletes.length === 1 && deletes[0]?.url === treeJailbreakUrl(500), 'confirmed close sends DELETE');
                expect((mounted.container.textContent ?? '').includes('生效中 1'), 'sessions refetched after close');

                lockedOnDelete = true;
                confirmAnswers.push(true);
                const remainingClose = findButton(mounted.container, '关闭 /jb');
                if (remainingClose !== null) await clickElement(remainingClose);
                await flushUi();
                const alert = mounted.container.querySelector('[role="alert"]');
                expect(
                    (alert?.textContent ?? '').includes('机主已锁定本群设置，暂时不能修改 /jb'),
                    `locked error mapped to Chinese (got ${alert?.textContent ?? 'none'})`
                );
            } finally {
                await mounted.dispose();
            }
        })
    );

    results.push(
        await runCase('/jb index is read-only for observers and when the chat is locked', async () => {
            for (const variant of [
                { access: 'observer' as const, text: '观察者只读 · 不能关闭 /jb' },
                { access: 'member' as const, text: '机主已锁定本群设置 · /jb 只读' },
            ]) {
                const mounted = await mount({
                    path: '/c/:chatId/jailbreak',
                    entry: `/c/${CHAT_ID}/jailbreak`,
                    element: React.createElement(convMod.ConversationsPage),
                    confirmAnswers: [],
                    handle: (request) => {
                        if (request.url === `/api/chats/${CHAT_ID}`) return jsonResponse(chatDetailOf(variant.access));
                        if (request.url === SESSIONS_URL) return jsonResponse(sessionsResponseOf([makeSession({})], false));
                        return errorResponse('not_found', `unhandled ${request.url}`, 404);
                    },
                });
                try {
                    const text = mounted.container.textContent ?? '';
                    expect(text.includes(variant.text), `${variant.access}: shows "${variant.text}"`);
                    expect(findButton(mounted.container, '关闭 /jb') === null, `${variant.access}: no close button`);
                    expect(text.includes('打开这棵树'), `${variant.access}: can still open the tree`);
                } finally {
                    await mounted.dispose();
                }
            }
        })
    );

    results.push(
        await runCase('tree /jb block sends exact PUT bodies, closes with DELETE and maps not_found', async () => {
            let putStatus: 'ok' | 'not_found' = 'ok';
            const confirmAnswers: boolean[] = [];
            const panelProps = { chatId: CHAT_ID, rootId: 500, member: true, chatModel: 'claude-sonnet-4' };
            const mounted = await mount({
                path: '/c/:chatId/conv/:rootId',
                entry: `/c/${CHAT_ID}/conv/500`,
                element: React.createElement(treePanelMod.TreeJailbreakPanel, { ...panelProps, jailbreak: null }),
                confirmAnswers,
                handle: (request) => {
                    if (request.url === SESSIONS_URL) return jsonResponse(sessionsResponseOf([], true));
                    if (request.url === treeJailbreakUrl(500) && request.method === 'PUT') {
                        if (putStatus === 'not_found') return errorResponse('not_found', '指定的策略模板不存在', 404);
                        const parsed: { profileId: number; model: string | null } = JSON.parse(request.body ?? '{}');
                        return jsonResponse({ session: makeSession({ profileId: parsed.profileId, model: parsed.model }) });
                    }
                    if (request.url === treeJailbreakUrl(500) && request.method === 'DELETE') {
                        return jsonResponse({ removed: true });
                    }
                    return errorResponse('not_found', `unhandled ${request.url}`, 404);
                },
            });
            const sessionsReads = (): number => mounted.requests.filter((request) => request.url === SESSIONS_URL).length;
            const putBodies = (): (string | null)[] =>
                mounted.requests.filter((request) => request.method === 'PUT').map((request) => request.body);
            try {
                expect((mounted.container.textContent ?? '').includes('/jb 未开启'), 'inactive tree shows /jb off');
                const openButton = findButton(mounted.container, '选择策略开启');
                expect(openButton !== null, 'manager can start /jb from the tree');
                if (openButton !== null) await clickElement(openButton);
                const firstPolicy = findButtonContaining(mounted.container, 'policy:猫娘');
                expect(firstPolicy?.getAttribute('aria-pressed') === 'true', 'first policy preselected');
                const readsBeforePut = sessionsReads();
                const enableButton = findButton(mounted.container, '开启 /jb');
                if (enableButton !== null) await clickElement(enableButton);
                await flushUi();
                expect(putBodies()[0] === '{"profileId":7,"model":null}', `PUT follows chat model (got ${putBodies()[0]})`);
                expect(sessionsReads() > readsBeforePut, 'sessions list invalidated after PUT');

                await mounted.render(
                    React.createElement(treePanelMod.TreeJailbreakPanel, { ...panelProps, jailbreak: makeSession({}) })
                );
                const activeText = mounted.container.textContent ?? '';
                expect(activeText.includes('/jb 破甲策略生效中') && activeText.includes('跟随群模型'), 'active state rendered');
                expect(activeText.includes('有回复时自动续满 7 天') && activeText.includes('Carol'), 'TTL rule and creator');
                const switchButton = findButton(mounted.container, '切换策略');
                if (switchButton !== null) await clickElement(switchButton);
                const secondPolicy = findButtonContaining(mounted.container, 'policy:严肃');
                if (secondPolicy !== null) await clickElement(secondPolicy);
                const modelInput = mounted.container.querySelector('input[placeholder="跟随群模型"]');
                if (modelInput !== null) await setInputValue(modelInput, '  gemini-2.5-pro ');
                const saveButton = findButton(mounted.container, '保存切换');
                if (saveButton !== null) await clickElement(saveButton);
                await flushUi();
                expect(
                    putBodies()[1] === '{"profileId":8,"model":"gemini-2.5-pro"}',
                    `PUT carries policy switch and trimmed model (got ${putBodies()[1]})`
                );

                putStatus = 'not_found';
                const switchAgain = findButton(mounted.container, '切换策略');
                if (switchAgain !== null) await clickElement(switchAgain);
                const saveAgain = findButton(mounted.container, '保存切换');
                if (saveAgain !== null) await clickElement(saveAgain);
                await flushUi();
                const alert = mounted.container.querySelector('[role="alert"]');
                expect((alert?.textContent ?? '').includes('策略模板不存在、已停用或无权使用'), 'not_found mapped to Chinese');

                confirmAnswers.push(true);
                const cancelEditor = findButton(mounted.container, '取消');
                if (cancelEditor !== null) await clickElement(cancelEditor);
                const closeButton = findButton(mounted.container, '关闭 /jb');
                if (closeButton !== null) await clickElement(closeButton);
                await flushUi();
                expect(
                    mounted.requests.some((request) => request.method === 'DELETE' && request.url === treeJailbreakUrl(500)),
                    'close sends DELETE for this tree'
                );
                expect(mounted.confirms.some((request) => request.title === '关闭 #500 的 /jb'), 'close was confirmed');
            } finally {
                await mounted.dispose();
            }
        })
    );

    results.push(
        await runCase('tree /jb block is read-only for observers and locked chats', async () => {
            const mounted = await mount({
                path: '/c/:chatId/conv/:rootId',
                entry: `/c/${CHAT_ID}/conv/500`,
                element: React.createElement(treePanelMod.TreeJailbreakPanel, {
                    chatId: CHAT_ID,
                    rootId: 500,
                    member: false,
                    jailbreak: null,
                }),
                confirmAnswers: [],
                handle: (request) => {
                    if (request.url === SESSIONS_URL) return jsonResponse(sessionsResponseOf([], false));
                    return errorResponse('not_found', `unhandled ${request.url}`, 404);
                },
            });
            try {
                expect(!(mounted.container.textContent ?? '').includes('/jb'), 'observer sees nothing on an inactive tree');
                await mounted.render(
                    React.createElement(treePanelMod.TreeJailbreakPanel, {
                        chatId: CHAT_ID,
                        rootId: 500,
                        member: false,
                        jailbreak: makeSession({}),
                    })
                );
                const observerText = mounted.container.textContent ?? '';
                expect(observerText.includes('观察者只读 · 不能切换或关闭'), 'observer read-only text');
                expect(findButton(mounted.container, '切换策略') === null, 'observer has no manage actions');
                expect(!mounted.requests.some((request) => request.url === SESSIONS_URL), 'observer never reads sessions');

                await mounted.render(
                    React.createElement(treePanelMod.TreeJailbreakPanel, {
                        chatId: CHAT_ID,
                        rootId: 500,
                        member: true,
                        jailbreak: makeSession({ profileEnabled: false }),
                    })
                );
                const lockedText = mounted.container.textContent ?? '';
                expect(lockedText.includes('机主已锁定本群设置 · /jb 只读'), 'locked read-only text');
                expect(lockedText.includes('策略模板已停用'), 'disabled template warning on the tree');
                expect(findButton(mounted.container, '关闭 /jb') === null, 'locked chat hides close');
            } finally {
                await mounted.dispose();
            }
        })
    );

    results.push(
        await runCase('model catalog toggle is optimistic, confirmed, rolled back on error and patched', async () => {
            const meResponse: MeResponse = {
                user: { id: 1, firstName: 'Owner', lastName: null, username: 'owner' },
                isOwner: true,
                authenticatedBy: 'web',
                globalDefaultModel: 'gemini-2.5-pro',
                models: ['gemini-2.5-pro'],
                chats: [],
                startTarget: null,
            };
            const makeEntry = (id: string, enabled: boolean): ModelCatalogEntryView => ({
                id,
                label: id,
                platform: 'grok',
                enabled,
                source: 'models-dev',
                checkedOn: '2026-12-01',
                confidence: 'high',
                traitsOrigin: 'catalog',
                capabilities: {
                    kind: 'chat',
                    vision: true,
                    imageOutput: false,
                    tools: true,
                    reasoningEffort: [],
                    contextTokens: 256000,
                    outputTokens: 32000,
                },
            });
            let enabled = true;
            let versions = { catalogVersion: 'cv-1', priceTableVersion: 'pt-1' };
            let patchMode: 'hold-then-fail' | 'ok' = 'hold-then-fail';
            let releaseHeldPatch: (() => void) | null = null;
            const catalogOf = (): ModelCatalogResponse => ({
                catalogVersion: versions.catalogVersion,
                reconciliation: { catalogVersion: versions.catalogVersion, rows: [], totalDiffs: 0 },
                models: [makeEntry('x-ai/grok-4', enabled)],
            });
            const confirmAnswers: boolean[] = [];
            const mounted = await mount({
                path: '/ops/model-catalog',
                entry: '/ops/model-catalog',
                element: React.createElement(opsMod.OpsModelCatalogPage),
                confirmAnswers,
                handle: async (request) => {
                    if (request.url === '/api/me') return jsonResponse(meResponse);
                    if (request.url.startsWith('/api/model-catalog?')) return jsonResponse(catalogOf());
                    if (request.method === 'PATCH' && request.url === '/api/model-catalog/x-ai%2Fgrok-4') {
                        if (patchMode === 'hold-then-fail') {
                            await new Promise<void>((resolve) => {
                                releaseHeldPatch = resolve;
                            });
                            return errorResponse('internal', 'boom', 500);
                        }
                        const body: { enabled?: boolean; priceOverride?: unknown } = JSON.parse(request.body ?? '{}');
                        if (body.enabled !== undefined) enabled = body.enabled;
                        versions =
                            body.priceOverride === undefined
                                ? { catalogVersion: 'cv-2', priceTableVersion: 'pt-1' }
                                : { catalogVersion: 'cv-3', priceTableVersion: 'pt-3' };
                        const response: ModelCatalogPatchResponse = {
                            ...versions,
                            model: makeEntry('x-ai/grok-4', enabled),
                            priceUpdated: body.priceOverride !== undefined,
                        };
                        return jsonResponse(response);
                    }
                    return errorResponse('not_found', `unhandled ${request.url}`, 404);
                },
            });
            const switchState = (): string | null =>
                mounted.container.querySelector('button[role="switch"]')?.getAttribute('aria-checked') ?? null;
            const patches = (): RecordedRequest[] => mounted.requests.filter((request) => request.method === 'PATCH');
            try {
                expect(switchState() === 'true', 'enabled model shows a checked switch');
                const toggle = mounted.container.querySelector('button[role="switch"]');

                confirmAnswers.push(false);
                if (toggle !== null) await clickElement(toggle);
                expect(patches().length === 0 && switchState() === 'true', 'cancelled disable sends nothing');
                expect(mounted.confirms[0]?.level === 'L2' && mounted.confirms[0]?.intent === 'destructive', 'L2 confirm');

                confirmAnswers.push(true);
                if (toggle !== null) await clickElement(toggle);
                expect(switchState() === 'false', 'switch flips optimistically while the PATCH is in flight');
                expect(patches()[0]?.body === '{"enabled":false}', `PATCH body (got ${patches()[0]?.body})`);
                await React.act(async () => {
                    releaseHeldPatch?.();
                });
                await flushUi();
                expect(switchState() === 'true', 'failed PATCH rolls the switch back');
                expect(mounted.container.querySelector('[role="alert"]') !== null, 'failure is shown');

                patchMode = 'ok';
                confirmAnswers.push(true);
                if (toggle !== null) await clickElement(toggle);
                await flushUi();
                expect(switchState() === 'false', 'successful PATCH keeps the model disabled');
                expect(
                    (mounted.container.textContent ?? '').includes('已保存 · 价格表 pt-1 · 目录 cv-2'),
                    'versions shown after save'
                );

                const priceButton = findButton(mounted.container, '改价');
                if (priceButton !== null) await clickElement(priceButton);
                const saveButton = findButton(mounted.container, '保存手工价');
                if (saveButton !== null) await clickElement(saveButton);
                expect(patches().length === 2, 'empty price form is rejected client-side');
                expect((mounted.container.textContent ?? '').includes('必填'), 'required price fields flagged');

                const fieldInput = (name: string): HappyElement | null =>
                    mounted.container.querySelector(`input[name="${name}"]`);
                const inputField = fieldInput('inputPerM');
                const outputField = fieldInput('outputPerM');
                const cacheWriteField = fieldInput('cacheWritePerM');
                const noteField = fieldInput('note');
                if (inputField !== null) await setInputValue(inputField, '-1');
                if (outputField !== null) await setInputValue(outputField, '10');
                if (saveButton !== null) await clickElement(saveButton);
                expect((mounted.container.textContent ?? '').includes('需为非负数字'), 'negative price flagged');
                expect(patches().length === 2, 'invalid price form sends nothing');

                if (inputField !== null) await setInputValue(inputField, '1.25');
                if (cacheWriteField !== null) await setInputValue(cacheWriteField, '0');
                if (noteField !== null) await setInputValue(noteField, ' 官方降价 ');
                if (saveButton !== null) await clickElement(saveButton);
                await flushUi();
                const priceBody = patches()[2]?.body ?? '';
                expect(
                    priceBody ===
                        '{"priceOverride":{"tier":"standard","inputPerM":1.25,"outputPerM":10,"cacheWritePerM":0,"note":"官方降价"}}',
                    `price override PATCH body (got ${priceBody})`
                );
                expect(
                    (mounted.container.textContent ?? '').includes('手工价已生效 · 价格表 pt-3 · 目录 cv-3'),
                    'price update and versions shown'
                );
                expect(fieldInput('inputPerM') === null, 'editor closes after a successful save');
            } finally {
                await mounted.dispose();
            }
        })
    );

    results.push(
        await runCase('Owner model catalog pre-fills current effective pricing (standard & priority) and shows manual badge', async () => {
            const pricedEntry: ModelCatalogEntryView = {
                id: 'gemini-4-neon',
                label: 'Gemini 4 Neon',
                platform: 'gemini',
                enabled: true,
                source: 'manual',
                checkedOn: '2026-12-09',
                confidence: 'high',
                traitsOrigin: 'catalog',
                capabilities: {
                    kind: 'chat',
                    vision: true,
                    imageOutput: false,
                    tools: true,
                    reasoningEffort: [],
                    contextTokens: 1_000_000,
                    outputTokens: 65_536,
                },
                pricing: {
                    standard: {
                        inputPerM: 3,
                        cachedInputPerM: 0.15,
                        outputPerM: 15,
                        cacheWritePerM: null,
                        imageOutputPerM: null,
                        perImageUsd: null,
                        source: 'manual',
                        checkedOn: '2026-12-09',
                        isManualOverride: true,
                        note: '标准档备注',
                    },
                    priority: {
                        inputPerM: 5.4,
                        cachedInputPerM: 0.27,
                        outputPerM: 27,
                        source: 'manual',
                        checkedOn: '2026-12-09',
                        isManualOverride: false,
                        note: '优先档备注',
                    },
                },
            };
            const catalogResponse: ModelCatalogResponse = {
                catalogVersion: 'cv-price-1',
                reconciliation: { catalogVersion: 'cv-price-1', rows: [], totalDiffs: 0 },
                models: [pricedEntry],
            };
            const meResponse: MeResponse = {
                user: { id: 1, firstName: 'Owner', lastName: null, username: 'owner' },
                isOwner: true,
                authenticatedBy: 'web',
                globalDefaultModel: 'gemini-4-neon',
                models: ['gemini-4-neon'],
                chats: [],
                startTarget: null,
            };
            const mounted = await mount({
                path: '/ops/model-catalog',
                entry: '/ops/model-catalog',
                element: React.createElement(opsMod.OpsModelCatalogPage),
                confirmAnswers: [],
                handle: (request) => {
                    if (request.url === '/api/me') return jsonResponse(meResponse);
                    if (request.url.startsWith('/api/model-catalog?')) return jsonResponse(catalogResponse);
                    return errorResponse('not_found', `unhandled ${request.url}`, 404);
                },
            });
            try {
                const text = mounted.container.textContent ?? '';
                expect(text.includes('手工价'), 'shows 手工价 badge for manual override');
                expect(text.includes('$3 / $0.15 / $15 per M'), 'shows current standard pricing summary');
                expect(text.includes('$5.4 / $0.27 / $27 per M'), 'shows current priority pricing summary');

                const priceButton = findButton(mounted.container, '改价');
                expect(priceButton !== null, 'found 改价 button');
                if (priceButton !== null) await clickElement(priceButton);

                const readInput = (name: string): string => {
                    const element = mounted.container.querySelector(`input[name="${name}"]`);
                    const value = element === null ? undefined : Reflect.get(element, 'value');
                    return typeof value === 'string' ? value : '';
                };
                expect(readInput('inputPerM') === '3', `pre-fills standard inputPerM (got "${readInput('inputPerM')}")`);
                expect(readInput('cachedInputPerM') === '0.15', `pre-fills standard cachedInputPerM (got "${readInput('cachedInputPerM')}")`);
                expect(readInput('outputPerM') === '15', `pre-fills standard outputPerM (got "${readInput('outputPerM')}")`);
                expect(readInput('note') === '标准档备注', `pre-fills standard note (got "${readInput('note')}")`);

                // Switch tier to priority -> pre-fills priority pricing
                const tierSelect = mounted.container.querySelector('select');
                expect(tierSelect !== null, 'found tier select');
                if (tierSelect !== null) {
                    const selectSetter = Object.getOwnPropertyDescriptor(
                        domWindow.HTMLSelectElement.prototype,
                        'value'
                    )?.set;
                    await React.act(async () => {
                        selectSetter?.call(tierSelect, 'priority');
                        tierSelect.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
                    });
                    await flushUi();
                }
                expect(readInput('inputPerM') === '5.4', `switches to priority inputPerM (got "${readInput('inputPerM')}")`);
                expect(readInput('outputPerM') === '27', `switches to priority outputPerM (got "${readInput('outputPerM')}")`);
                expect(readInput('note') === '优先档备注', `switches to priority note (got "${readInput('note')}")`);
            } finally {
                await mounted.dispose();
            }
        })
    );
} finally {
    cssModuleHooks.deregister();
    await domWindow.happyDOM.close();
    for (const [key, descriptor] of previousDescriptors) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
        else Object.defineProperty(globalThis, key, descriptor);
    }
}

reportResults(results);
