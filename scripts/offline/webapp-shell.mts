/**
 * Offline responsive AppShell, Router, HostConfirmBridge, and ErrorBoundary tests for Mini App (Batch 0C):
 * - Verifies Chat route /c/123 renders 5-Tab mobile bar (Decision 5A) with /c/123/hub link and /hub 6-card grid,
 *   and 4-Tab mobile bar in `four-tab` mode (Decision 5B).
 * - Verifies Global (4-Tab) and Ops (4-Tab) mobile bottom bars, desktop grouped sidebar sections (Global/Chat/Ops),
 *   non-owner Ops hiding, and sidebar collapse/expand toggle.
 * - Verifies the shell has no version switch link and no v1/v2 label (one panel).
 * - Verifies top bar BackButton wired to `host.navigation` on nested routes and theme toggle gated by `theme.canOverride`.
 * - Verifies backward-compat redirects (/status -> /ops/status, /stats -> /ops/stats, /c/123/audit -> /c/123/settings/audit).
 * - Verifies end-to-end HostProvider + HostConfirmBridge + ConfirmDialog L3 typedGuard Fail-Closed lifecycle.
 * - Verifies AppErrorBoundary catches a throwing child, renders ErrorState, and recovers on Retry.
 *
 * Run: npx tsx scripts/offline/webapp-shell.mts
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

interface ConfirmTypedGuard {
    readonly expected: string;
    readonly label: string;
    readonly placeholder: string;
}

interface ConfirmRequest {
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly cancelLabel?: string;
    readonly intent?: 'default' | 'destructive';
    readonly level?: 'L0' | 'L1' | 'L2' | 'L3';
    readonly typedGuard?: ConfirmTypedGuard;
}

interface ConfirmResult {
    readonly confirmed: boolean;
    readonly via: 'telegram-popup' | 'app-dialog' | 'window-confirm' | 'aborted';
}

interface ThemeSnapshot {
    readonly colorScheme: 'light' | 'dark';
    readonly preference: 'system' | 'light' | 'dark';
    readonly canOverride: boolean;
}

interface HostBridgeLike {
    readonly theme: {
        readonly getSnapshot: () => ThemeSnapshot;
    };
    readonly ui: {
        readonly confirm: (request: ConfirmRequest) => Promise<ConfirmResult>;
    };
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
    readonly AppErrorBoundary: unknown;
    readonly PanelApp: unknown;
    readonly CHUNK_RELOAD_COOLDOWN_MS: number;
    readonly isChunkLoadError: (thrown: unknown) => boolean;
    readonly tryRecoverChunkLoadError: (options?: {
        readonly now?: () => number;
        readonly storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
        readonly reload?: () => void;
    }) => boolean;
    readonly installChunkPreloadErrorRecovery: (
        target?: EventTarget,
        options?: {
            readonly now?: () => number;
            readonly storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
            readonly reload?: () => void;
        }
    ) => () => void;
    readonly createPanelMemoryRouter: (
        initialEntries: readonly string[],
        options?: { readonly navMode?: 'five-tab-hub' | 'four-tab'; readonly isOwner?: boolean }
    ) => MemoryRouterLike;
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
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLAnchorElement',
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
    HTMLElement: domWindow.HTMLElement,
    HTMLDialogElement: domWindow.HTMLDialogElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLAnchorElement: domWindow.HTMLAnchorElement,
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

interface DomHarness {
    readonly window: Window;
    readonly container: HappyDivElement;
    readonly render: (element: unknown) => Promise<void>;
    readonly dispose: () => Promise<void>;
}

const createDomHarness = (): DomHarness => {
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);

    const render = async (element: unknown): Promise<void> => {
        await React.act(async () => {
            root.render(element);
        });
    };

    const dispose = async (): Promise<void> => {
        await React.act(async () => {
            root.unmount();
        });
        container.remove();
    };

    return { window: domWindow, container, render, dispose };
};

const flushLazy = async (): Promise<void> => {
    for (let index = 0; index < 4; index += 1) {
        await React.act(async () => {
            await Promise.resolve();
        });
    }
};

const clickElement = async (win: Window, element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
};

const setInputValue = async (win: Window, input: HappyInputElement, value: string): Promise<void> => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set;
    await React.act(async () => {
        if (setter !== undefined) {
            setter.call(input, value);
        } else {
            input.value = value;
        }
        input.dispatchEvent(new win.Event('input', { bubbles: true }));
    });
};

// Load webapp modules dynamically via file URL so scripts-dom compiles cleanly without --jsx.
const appModuleUrl = pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/app/index.ts')).href;
const hostModuleUrl = pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src/host/index.ts')).href;
const app: AppExports = await import(appModuleUrl);
const hostMod: HostExports = await import(hostModuleUrl);

const findTextInput = (root: HappyElement | null): HappyInputElement | null => {
    const candidate = root?.querySelector('input[type="text"]') ?? null;
    return candidate instanceof domWindow.HTMLInputElement ? candidate : null;
};

const createTestBrowserBridge = (): HostBridgeLike =>
    hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('Chat route /c/123 renders 5-Tab mobile bar (Decision 5A) with /c/123/hub and 4-Tab bar in four-tab mode', async () => {
            const dom = createDomHarness();
            try {
                // Default Decision 5A: five-tab-hub
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: createTestBrowserBridge(),
                        initialEntries: ['/c/123'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();

                const mobileNav = dom.container.querySelector('nav[aria-label="底部导航"]');
                expect(mobileNav !== null, 'renders mobile bottom TabBar on /c/123');
                expect(
                    mobileNav?.getAttribute('data-nav-mode') === 'five-tab-hub',
                    'defaults to Decision 5A five-tab-hub mode'
                );

                const links = mobileNav === null ? [] : [...mobileNav.querySelectorAll('a')];
                const labels = links.map((link) => link.textContent?.trim() ?? '');
                const hrefs = links.map((link) => link.getAttribute('href') ?? '');
                expect(
                    labels.join('|') === '会话|能力|统计|反馈|设置',
                    `renders 5-Tab chat bar labels (got: ${labels.join('|')})`
                );
                expect(
                    hrefs.join('|') === '/c/123|/c/123/hub|/c/123/stats|/c/123/issues|/c/123/settings',
                    `renders 5-Tab chat bar hrefs including /c/123/hub (got: ${hrefs.join('|')})`
                );

                // Navigate to /c/123/hub and verify 6 capability cards render cleanly
                const hubLink = links[1];
                if (hubLink !== undefined) {
                    await clickElement(dom.window, hubLink);
                    await flushLazy();
                }
                const hubSection = dom.container.querySelector('section[aria-label="群能力中枢"]');
                expect(hubSection !== null, 'lazy-loads ChatHubPage at /c/123/hub');
                const hubCardHrefs = hubSection === null
                    ? []
                    : [...hubSection.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
                expect(
                    hubCardHrefs.includes('/c/123/studio') &&
                        hubCardHrefs.includes('/c/123/history') &&
                        hubCardHrefs.includes('/c/123/notepad') &&
                        hubCardHrefs.includes('/c/123/tasks') &&
                        hubCardHrefs.includes('/c/123/shares') &&
                        hubCardHrefs.includes('/c/123/jailbreak'),
                    `ChatHubPage renders all 6 capability links (got: ${hubCardHrefs.join(', ')})`
                );
            } finally {
                await dom.dispose();
            }

            // Decision 5B optional switch: four-tab omits 能力
            const domFourTab = createDomHarness();
            try {
                await domFourTab.render(
                    React.createElement(app.PanelApp, {
                        bridge: createTestBrowserBridge(),
                        initialEntries: ['/c/123'],
                        navMode: 'four-tab',
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();

                const mobileNav = domFourTab.container.querySelector('nav[aria-label="底部导航"]');
                expect(
                    mobileNav?.getAttribute('data-nav-mode') === 'four-tab',
                    'supports four-tab mode switch'
                );
                const labels = mobileNav === null
                    ? []
                    : [...mobileNav.querySelectorAll('a')].map((link) => link.textContent?.trim() ?? '');
                expect(
                    labels.join('|') === '会话|统计|反馈|设置',
                    `four-tab mode renders 4 items omitting 能力 (got: ${labels.join('|')})`
                );
            } finally {
                await domFourTab.dispose();
            }
        })
    );

    results.push(
        await runCase('Desktop sidebar renders grouped navigation (Global/Chat/Ops) and toggles collapsed state', async () => {
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: createTestBrowserBridge(),
                        initialEntries: ['/c/123'],
                        isOwner: true,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();

                const sidebar = dom.container.querySelector('aside[aria-label="侧边导航"]');
                expect(sidebar !== null, 'renders desktop sidebar aside');
                expect(sidebar?.getAttribute('data-collapsed') === 'false', 'sidebar starts expanded');

                const groupIds = sidebar === null
                    ? []
                    : [...sidebar.querySelectorAll('section[data-sidebar-group]')].map(
                          (section) => section.getAttribute('data-sidebar-group') ?? ''
                      );
                expect(
                    groupIds.join('|') === 'global|chat|ops',
                    `sidebar renders Global, Current Chat, and Owner Ops sections (got: ${groupIds.join('|')})`
                );

                const collapseBtn = sidebar?.querySelector('button[aria-label="折叠侧边栏"]') ?? null;
                expect(collapseBtn !== null, 'collapse toggle button is present');
                expect(collapseBtn?.getAttribute('aria-expanded') === 'true', 'collapse button aria-expanded=true');

                if (collapseBtn !== null) {
                    await clickElement(dom.window, collapseBtn);
                }
                expect(sidebar?.getAttribute('data-collapsed') === 'true', 'clicking toggle collapses sidebar');

                const expandBtn = sidebar?.querySelector('button[aria-label="展开侧边栏"]') ?? null;
                expect(expandBtn !== null, 'collapsed sidebar shows expand button');
                expect(expandBtn?.getAttribute('aria-expanded') === 'false', 'expand button aria-expanded=false');

                if (expandBtn !== null) {
                    await clickElement(dom.window, expandBtn);
                }
                expect(sidebar?.getAttribute('data-collapsed') === 'false', 'clicking expand restores sidebar');
            } finally {
                await dom.dispose();
            }

            // Non-owner omits Owner Ops sidebar section
            const domMember = createDomHarness();
            try {
                await domMember.render(
                    React.createElement(app.PanelApp, {
                        bridge: createTestBrowserBridge(),
                        initialEntries: ['/'],
                        isOwner: false,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();
                const opsGroup = domMember.container.querySelector('section[data-sidebar-group="ops"]');
                expect(opsGroup === null, 'non-owner hides Owner Ops sidebar section');

                const globalNav = domMember.container.querySelector('nav[aria-label="底部导航"]');
                const globalLabels = globalNav === null
                    ? []
                    : [...globalNav.querySelectorAll('a')].map((a) => a.textContent?.trim() ?? '');
                expect(
                    globalLabels.join('|') === '聊天|模板|反馈|我的',
                    `Global 4-Tab mobile bar renders expected items (got: ${globalLabels.join('|')})`
                );
            } finally {
                await domMember.dispose();
            }
        })
    );

    results.push(
        await runCase('one panel: no version switch link and no v1/v2 label anywhere in the shell', async () => {
            for (const initialEntry of ['/c/123/settings?section=tools', '/', '/ops/status']) {
                const dom = createDomHarness();
                try {
                    await dom.render(
                        React.createElement(app.PanelApp, {
                            bridge: createTestBrowserBridge(),
                            initialEntries: [initialEntry],
                            autoReady: false,
                            autoStartThemeSync: false,
                        })
                    );
                    await flushLazy();

                    const hrefs = [...dom.container.querySelectorAll('a')].map((anchor) => anchor.getAttribute('href') ?? '');
                    expect(
                        hrefs.every((href) => !/[?&]ui=/.test(href)),
                        `${initialEntry}: no ?ui= switch link (got: ${hrefs.filter((href) => href.includes('ui=')).join(', ')})`
                    );
                    const text = dom.container.textContent ?? '';
                    for (const label of ['切回旧版', '切回新版', 'v2 控制台', '旧版', '新版']) {
                        expect(!text.includes(label), `${initialEntry}: no "${label}" label`);
                    }
                    expect(!/\bv[12]\b/i.test(text), `${initialEntry}: no v1/v2 badge text`);
                } finally {
                    await dom.dispose();
                }
            }
        })
    );

    results.push(
        await runCase('Header BackButton wires host.navigation and theme toggle obeys theme.canOverride', async () => {
            const browserBridge = createTestBrowserBridge();
            const router = app.createPanelMemoryRouter(['/c/123/studio']);
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge: browserBridge,
                        router,
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();

                // Nested drill-down hides mobile bottom TabBar and exposes BackButton
                expect(
                    dom.container.querySelector('nav[aria-label="底部导航"]') === null,
                    'nested drill-down /c/123/studio hides mobile bottom TabBar'
                );
                const backBtn = dom.container.querySelector('button[aria-label="返回"]');
                expect(backBtn !== null, 'browser host shows top bar BackButton on nested route');

                // Theme toggle present when canOverride === true
                const themeBtn = dom.container.querySelector('button[aria-label="切换主题"]');
                expect(themeBtn !== null, 'browser host renders theme toggle button');
                const initialPref = browserBridge.theme.getSnapshot().preference;
                if (themeBtn !== null) {
                    await clickElement(dom.window, themeBtn);
                }
                const nextPref = browserBridge.theme.getSnapshot().preference;
                expect(
                    nextPref !== initialPref,
                    `clicking theme toggle updates preference (${initialPref} -> ${nextPref})`
                );

                // Clicking BackButton navigates via host.navigation to logical parent /c/123/hub
                if (backBtn !== null) {
                    await clickElement(dom.window, backBtn);
                    await flushLazy();
                }
                expect(
                    router.state.location.pathname === '/c/123/hub',
                    `BackButton navigates to logical parent /c/123/hub (got: ${router.state.location.pathname})`
                );
            } finally {
                await dom.dispose();
            }

            // Telegram host: theme.canOverride === false & nativeBackButton === true -> neither web button rendered
            const telegramBridge = hostMod.createTelegramHostBridge(
                {
                    version: '8.0',
                    platform: 'ios',
                    colorScheme: 'dark',
                    themeParams: {},
                    initData: 'user=1',
                    initDataUnsafe: {},
                    BackButton: {
                        show: () => {},
                        hide: () => {},
                        onClick: () => {},
                        offClick: () => {},
                    },
                    ready: () => {},
                },
                { window: domWindow, document: domWindow.document }
            );
            const tgDom = createDomHarness();
            try {
                await tgDom.render(
                    React.createElement(app.PanelApp, {
                        bridge: telegramBridge,
                        initialEntries: ['/c/123/studio'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();

                expect(
                    tgDom.container.querySelector('button[aria-label="切换主题"]') === null,
                    'Telegram host hides theme toggle when canOverride is false'
                );
                expect(
                    tgDom.container.querySelector('button[aria-label="返回"]') === null,
                    'Telegram host hides web BackButton when nativeBackButton is true'
                );
            } finally {
                await tgDom.dispose();
            }
        })
    );

    results.push(
        await runCase('Legacy routes (/status, /stats, /c/123/audit) redirect cleanly to the canonical paths', async () => {
            const redirectCases: readonly { readonly from: string; readonly to: string }[] = [
                { from: '/status', to: '/ops/status' },
                { from: '/stats', to: '/ops/stats' },
                { from: '/c/123/audit', to: '/c/123/settings/audit' },
            ];

            for (const entry of redirectCases) {
                const router = app.createPanelMemoryRouter([entry.from]);
                const dom = createDomHarness();
                try {
                    await dom.render(
                        React.createElement(app.PanelApp, {
                            bridge: createTestBrowserBridge(),
                            router,
                            autoReady: false,
                            autoStartThemeSync: false,
                        })
                    );
                    await flushLazy();
                    expect(
                        router.state.location.pathname === entry.to,
                        `redirects ${entry.from} -> ${entry.to} (got: ${router.state.location.pathname})`
                    );

                    if (entry.to === '/ops/status') {
                        const opsNav = dom.container.querySelector('nav[aria-label="底部导航"]');
                        const opsLabels = opsNav === null
                            ? []
                            : [...opsNav.querySelectorAll('a')].map((a) => a.textContent?.trim() ?? '');
                        expect(
                            opsLabels.join('|') === '状态|模型|统计|审计',
                            `Ops 4-Tab mobile bar renders expected items (got: ${opsLabels.join('|')})`
                        );
                    }
                } finally {
                    await dom.dispose();
                }
            }
        })
    );

    results.push(
        await runCase('End-to-end HostProvider + HostConfirmBridge + ConfirmDialog enforces L3 typedGuard and Fail-Closed', async () => {
            const bridge = createTestBrowserBridge();
            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(app.PanelApp, {
                        bridge,
                        initialEntries: ['/'],
                        autoReady: false,
                        autoStartThemeSync: false,
                    })
                );
                await flushLazy();

                const l3Request: ConfirmRequest = {
                    level: 'L3',
                    intent: 'destructive',
                    title: '清空群小本本',
                    message: '清空后所有条目将不可恢复',
                    confirmLabel: '确认清空',
                    cancelLabel: '取消',
                    typedGuard: {
                        expected: 'CONFIRM',
                        label: '请输入确认词',
                        placeholder: 'CONFIRM',
                    },
                };

                // 1) Open dialog -> confirm button disabled until 'CONFIRM' is typed -> Cancel resolves false
                let cancelPromise: Promise<ConfirmResult> | null = null;
                await React.act(async () => {
                    cancelPromise = bridge.ui.confirm(l3Request);
                });

                const dialog1 = dom.container.querySelector('dialog[role="alertdialog"]');
                expect(dialog1 !== null, 'HostConfirmBridge opens native alertdialog on host.ui.confirm');

                const buttons1 = dialog1 === null ? [] : [...dialog1.querySelectorAll('button')];
                const cancelBtn1 = buttons1.find((btn) => btn.textContent?.trim() === '取消');
                const confirmBtn1 = buttons1.find((btn) => btn.textContent?.trim() === '确认清空');
                expect(
                    confirmBtn1 !== undefined && confirmBtn1.hasAttribute('disabled'),
                    'L3 confirm button starts disabled before typing guard phrase'
                );

                const input1 = findTextInput(dialog1);
                expect(input1 !== null, 'L3 typedGuard renders text input');
                if (input1 !== null) {
                    await setInputValue(dom.window, input1, 'CONFI');
                }
                expect(
                    confirmBtn1 !== undefined && confirmBtn1.hasAttribute('disabled'),
                    'partial guard phrase keeps confirm button disabled'
                );

                if (cancelBtn1 !== undefined) {
                    await clickElement(dom.window, cancelBtn1);
                }
                expect(cancelPromise !== null, 'cancel confirm promise created');
                if (cancelPromise !== null) {
                    const cancelResult: ConfirmResult = await cancelPromise;
                    expect(
                        cancelResult.confirmed === false && cancelResult.via === 'app-dialog',
                        `Cancel resolves { confirmed: false, via: 'app-dialog' } (got: ${JSON.stringify(cancelResult)})`
                    );
                }
                expect(
                    dom.container.querySelector('dialog[role="alertdialog"]') === null,
                    'dialog closes after cancel'
                );

                // 2) Open dialog again -> concurrent call fails closed -> typing 'CONFIRM' unlocks -> Confirm resolves true
                let confirmPromise: Promise<ConfirmResult> | null = null;
                await React.act(async () => {
                    confirmPromise = bridge.ui.confirm(l3Request);
                });

                const concurrentResult = await bridge.ui.confirm(l3Request);
                expect(
                    concurrentResult.confirmed === false,
                    'concurrent confirm request fails closed while dialog is active'
                );

                const dialog2 = dom.container.querySelector('dialog[role="alertdialog"]');
                const input2 = findTextInput(dialog2);
                const confirmBtn2 = dialog2 === null
                    ? undefined
                    : [...dialog2.querySelectorAll('button')].find(
                          (btn) => btn.textContent?.trim() === '确认清空'
                      );
                if (input2 !== null) {
                    await setInputValue(dom.window, input2, 'CONFIRM');
                }
                expect(
                    confirmBtn2 !== undefined && !confirmBtn2.hasAttribute('disabled'),
                    'typing exact CONFIRM unlocks confirm button'
                );

                if (confirmBtn2 !== undefined) {
                    await clickElement(dom.window, confirmBtn2);
                }
                expect(confirmPromise !== null, 'confirm promise created');
                if (confirmPromise !== null) {
                    const confirmResult: ConfirmResult = await confirmPromise;
                    expect(
                        confirmResult.confirmed === true && confirmResult.via === 'app-dialog',
                        `Confirm resolves { confirmed: true, via: 'app-dialog' } (got: ${JSON.stringify(confirmResult)})`
                    );
                }
                expect(
                    dom.container.querySelector('dialog[role="alertdialog"]') === null,
                    'dialog closes after confirm'
                );
            } finally {
                await dom.dispose();
            }
        })
    );

    results.push(
        await runCase('AppErrorBoundary catches a throwing child, renders ErrorState, and recovers on Retry', async () => {
            const dom = createDomHarness();
            let shouldThrow = true;
            let caughtMessage = '';

            const UnstableChild = () => {
                if (shouldThrow) {
                    throw new Error('模拟页面崩溃错误');
                }
                return React.createElement('p', { 'data-testid': 'recovered' }, '页面已恢复');
            };

            const originalConsoleError = console.error;
            console.error = () => {};
            try {
                await dom.render(
                    React.createElement(
                        app.AppErrorBoundary,
                        {
                            title: '渲染异常',
                            onError: (err: Error) => {
                                caughtMessage = err.message;
                            },
                        },
                        React.createElement(UnstableChild)
                    )
                );

                const alertEl = dom.container.querySelector('[role="alert"]');
                expect(
                    alertEl !== null && alertEl.textContent?.includes('模拟页面崩溃错误') === true,
                    'AppErrorBoundary renders F2 ErrorState with thrown error message'
                );
                expect(caughtMessage === '模拟页面崩溃错误', 'onError callback receives thrown error');

                // Flip failure flag and click Retry button
                shouldThrow = false;
                const retryBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '重试'
                );
                expect(retryBtn !== undefined, 'ErrorState exposes Retry button');
                if (retryBtn !== undefined) {
                    await clickElement(dom.window, retryBtn);
                }

                const recovered = dom.container.querySelector('[data-testid="recovered"]');
                expect(
                    recovered !== null && recovered.textContent === '页面已恢复',
                    'clicking Retry resets boundary and renders recovered child'
                );
            } finally {
                console.error = originalConsoleError;
                await dom.dispose();
            }
        })
    );

    results.push(
        await runCase('chunk recovery detects stale module errors, enforces reload cooldown, and hooks vite:preloadError', async () => {
            expect(
                app.isChunkLoadError(new TypeError('Importing a module script failed.')),
                'matches Safari dynamic import error'
            );
            expect(
                app.isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/a.js')),
                'matches Chrome dynamic import error'
            );
            expect(
                app.isChunkLoadError(new Error('error loading dynamically imported module')),
                'matches Firefox dynamic import error'
            );
            expect(!app.isChunkLoadError(new Error('ordinary runtime error')), 'ignores non-chunk errors');

            const store = new Map<string, string>();
            const storage = {
                getItem: (key: string) => store.get(key) ?? null,
                setItem: (key: string, value: string) => {
                    store.set(key, value);
                },
            };
            let currentTime = 1_000_000;
            let reloadCount = 0;
            const opts = {
                now: () => currentTime,
                storage,
                reload: () => {
                    reloadCount += 1;
                },
            };

            expect(app.tryRecoverChunkLoadError(opts) === true, 'first chunk error triggers reload');
            expect(reloadCount === 1, 'reload called once');

            currentTime += 1_000;
            expect(app.tryRecoverChunkLoadError(opts) === false, 'repeat within cooldown skips reload');
            expect(reloadCount === 1, 'reload count unchanged inside cooldown');

            currentTime += app.CHUNK_RELOAD_COOLDOWN_MS + 1;
            const dispose = app.installChunkPreloadErrorRecovery(undefined, opts);
            try {
                const evt = new Event('vite:preloadError', { cancelable: true });
                window.dispatchEvent(evt);
                expect(evt.defaultPrevented === true, 'vite:preloadError prevented when reload triggered');
                expect(reloadCount === 2, 'vite:preloadError triggers reload after cooldown');
            } finally {
                dispose();
            }
        })
    );

    results.push(
        await runCase('AppErrorBoundary renders refresh action and invokes onReload for chunk load errors', async () => {
            const dom = createDomHarness();
            let reloadTriggered = 0;

            const StaleChunkChild = () => {
                throw new TypeError('Importing a module script failed.');
            };

            const originalConsoleError = console.error;
            console.error = () => {};
            try {
                await dom.render(
                    React.createElement(
                        app.AppErrorBoundary,
                        {
                            onReload: () => {
                                reloadTriggered += 1;
                            },
                        },
                        React.createElement(StaleChunkChild)
                    )
                );

                const alertEl = dom.container.querySelector('[role="alert"]');
                expect(
                    alertEl !== null &&
                        alertEl.textContent?.includes('页面已更新') === true &&
                        alertEl.textContent?.includes('刷新页面') === true,
                    'AppErrorBoundary shows friendly update copy and refresh button for chunk errors'
                );

                const refreshBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '刷新页面'
                );
                expect(refreshBtn !== undefined, 'ErrorState exposes Refresh button');
                if (refreshBtn !== undefined) {
                    await clickElement(dom.window, refreshBtn);
                }
                expect(reloadTriggered === 1, 'clicking Refresh triggers onReload');
            } finally {
                console.error = originalConsoleError;
                await dom.dispose();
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
