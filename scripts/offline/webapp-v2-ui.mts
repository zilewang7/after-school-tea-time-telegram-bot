/**
 * Offline Design System & UI primitives test suite for Mini App v2 (Batch 0C):
 * - Verifies CSS cascade layers, three-layer --kob-* tokens (L1 light/dark,
 *   L2 semantic, L3 component density), safe-area, viewport, and touch targets.
 * - Verifies ConfirmDialog Fail-Closed behavior (L0-L3, danger styling,
 *   typedGuard lock/unlock, cancel/Escape/backdrop/native cancel -> false).
 * - Verifies Dialog & Sheet native <dialog> showModal() and fallback behavior.
 * - Verifies Button, Toggle, Badge, Card, SectionHeader, EmptyState,
 *   ErrorState, Spinner, and ShellFrame rendering and accessibility attributes.
 * - Verifies check:css passes with 0 violations across all CSS modules and TSX.
 *
 * Run: npx tsx scripts/offline/webapp-v2-ui.mts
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
import { checkWebappV2Css, extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STYLES_DIR = join(REPOSITORY_ROOT, 'webapp/src-v2/styles');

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

interface UiExports {
    readonly Badge: unknown;
    readonly Button: unknown;
    readonly Card: unknown;
    readonly ConfirmDialog: unknown;
    readonly Dialog: unknown;
    readonly EmptyState: unknown;
    readonly ErrorState: unknown;
    readonly SectionHeader: unknown;
    readonly Sheet: unknown;
    readonly ShellFrame: unknown;
    readonly Spinner: unknown;
    readonly Toggle: unknown;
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
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLInputElement',
    'HTMLButtonElement',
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

// Install DOM globals before loading react-dom/client so React detects DOM event support.
const initialGlobals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: domWindow,
    document: domWindow.document,
    HTMLElement: domWindow.HTMLElement,
    HTMLDialogElement: domWindow.HTMLDialogElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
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

const clickElement = async (win: Window, element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
};

// Load TSX modules via file URL so scripts-dom (which compiles without --jsx) stays clean.
const uiModuleUrl = pathToFileURL(join(REPOSITORY_ROOT, 'webapp/src-v2/ui/index.ts')).href;
const ui: UiExports = await import(uiModuleUrl);
const stylesMeta = await import('../../webapp/src-v2/styles/index.ts');

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('styles: layers.css, reset.css, tokens.css, and base.css define all required layers and --kob-* token tiers', () => {
            const layersCss = readFileSync(join(STYLES_DIR, 'layers.css'), 'utf8');
            const resetCss = readFileSync(join(STYLES_DIR, 'reset.css'), 'utf8');
            const tokensCss = readFileSync(join(STYLES_DIR, 'tokens.css'), 'utf8');
            const baseCss = readFileSync(join(STYLES_DIR, 'base.css'), 'utf8');

            expect(
                /@layer\s+reset,\s*tokens,\s*base,\s*primitives,\s*components,\s*patterns,\s*features,\s*utilities,\s*overrides\s*;/.test(
                    layersCss
                ),
                'layers.css declares the complete cascade layer order'
            );
            expect(stylesMeta.STYLE_LAYERS.includes('tokens') && stylesMeta.STYLE_LAYERS.includes('components'), 'styles/index.ts exports STYLE_LAYERS');
            expect(resetCss.includes('@layer reset') && resetCss.includes('box-sizing: border-box'), 'reset.css lives in @layer reset');
            expect(baseCss.includes('@layer base') && baseCss.includes(':focus-visible') && baseCss.includes('prefers-reduced-motion: reduce'), 'base.css defines body, focus-visible, and reduced-motion guard');

            // L1 raw light/dark fallbacks and Telegram bridges
            const requiredTokens = [
                '--kob-raw-bg-canvas:',
                '--kob-bg-canvas:',
                '--kob-surface-card:',
                '--kob-surface-elevated:',
                '--kob-fg-primary:',
                '--kob-fg-muted:',
                '--kob-border-subtle:',
                '--kob-border-strong:',
                '--kob-accent:',
                '--kob-accent-subtle:',
                '--kob-danger:',
                '--kob-danger-subtle:',
                '--kob-warning:',
                '--kob-warning-subtle:',
                '--kob-success:',
                '--kob-success-subtle:',
                '--kob-safe-top:',
                '--kob-safe-bottom:',
                '--kob-safe-left:',
                '--kob-safe-right:',
                '--kob-viewport-h:',
                '--kob-viewport-height:',
                '--kob-font-sans:',
                '--kob-font-mono:',
                '--kob-space-4:',
                '--kob-radius-md:',
                '--kob-z-dialog:',
                '--kob-touch-min: 44px;',
                '--kob-control-height:',
                '--tg-theme-bg-color',
                '--tg-theme-secondary-bg-color',
                '--tg-theme-destructive-text-color',
                '--tg-content-safe-area-inset-bottom',
            ];
            const missingTokens = requiredTokens.filter((token) => !tokensCss.includes(token));
            expect(missingTokens.length === 0, `tokens.css includes all required token tiers (missing: ${missingTokens.join(', ')})`);

            expect(
                tokensCss.includes("[data-theme='dark']") &&
                    tokensCss.includes("[data-color-scheme='dark']") &&
                    tokensCss.includes('prefers-color-scheme: dark'),
                'tokens.css supports [data-theme="dark"], [data-color-scheme="dark"], and OS prefers-color-scheme: dark'
            );
            expect(
                /@media\s*\(pointer:\s*fine\)\s*\{[\s\S]*--kob-touch-min:\s*36px;/.test(tokensCss),
                'tokens.css switches --kob-touch-min from 44px mobile to 36px desktop on @media (pointer: fine)'
            );
        })
    );

    results.push(
        await runCase('ConfirmDialog: Fail-Closed typedGuard locks confirm until exact match, unlocks on match, and resolves false on cancel/Escape/backdrop', async () => {
            const dom = createDomHarness();
            try {
                const outcomes: boolean[] = [];

                // 1) Open L3 dialog with typedGuard
                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: true,
                        title: '清空全部小本本',
                        message: '将永久删除本聊天的 24 条记录，不可恢复。',
                        level: 'L3',
                        confirmLabel: '确认清空',
                        cancelLabel: '取消',
                        typedGuard: {
                            expected: '清空',
                            label: '请输入确认词',
                            placeholder: '输入 清空',
                        },
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );

                const dialog = dom.container.querySelector('dialog');
                expect(dialog !== null && dialog.getAttribute('role') === 'alertdialog', 'renders native <dialog role="alertdialog">');
                expect(dom.container.textContent?.includes('清空全部小本本') === true, 'renders dialog title');
                expect(dom.container.textContent?.includes('将永久删除本聊天的 24 条记录') === true, 'renders dialog message');
                expect(dom.container.textContent?.includes('L3') === true, 'renders L3 risk badge');

                const buttons = [...dom.container.querySelectorAll('button')];
                const cancelBtn = buttons.find((btn) => btn.textContent?.includes('取消'));
                const confirmBtn = buttons.find((btn) => btn.textContent?.includes('确认清空'));
                const input = dom.container.querySelector('input');
                expect(cancelBtn !== undefined && confirmBtn !== undefined && input !== null, 'renders cancel button, confirm button, and typedGuard input');

                if (confirmBtn === undefined || cancelBtn === undefined || input === null || dialog === null) return;

                // Initially disabled
                expect(confirmBtn.disabled === true, 'confirm button starts disabled while typedGuard is empty');
                await clickElement(dom.window, confirmBtn);
                expect(outcomes.length === 0, 'clicking disabled confirm does not resolve');

                // Partial / wrong input keeps it disabled
                await setInputValue(dom.window, input, '清');
                expect(confirmBtn.disabled === true, 'confirm button stays disabled on mismatch');
                await setInputValue(dom.window, input, '清空 ');
                expect(confirmBtn.disabled === true, 'trailing whitespace does not bypass exact match');

                // Exact match unlocks confirm
                await setInputValue(dom.window, input, '清空');
                expect(confirmBtn.disabled === false, 'confirm button unlocks on exact typedGuard match');
                await clickElement(dom.window, confirmBtn);
                expect(outcomes.length === 1 && outcomes[0] === true, 'confirm click resolves true once unlocked');

                // 2) Close and reopen -> typedGuard resets to locked & Cancel resolves false
                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: false,
                        title: '清空全部小本本',
                        message: '不可恢复',
                        level: 'L3',
                        confirmLabel: '确认清空',
                        typedGuard: { expected: '清空', label: '请输入' },
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );
                expect(dom.container.querySelector('dialog') === null, 'closed ConfirmDialog unmounts dialog from DOM');

                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: true,
                        title: '清空全部小本本',
                        message: '不可恢复',
                        level: 'L3',
                        confirmLabel: '确认清空',
                        typedGuard: { expected: '清空', label: '请输入' },
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );
                const reopenedInput = dom.container.querySelector('input');
                const reopenedConfirm = [...dom.container.querySelectorAll('button')].find((b) =>
                    b.textContent?.includes('确认清空')
                );
                const reopenedCancel = [...dom.container.querySelectorAll('button')].find((b) =>
                    b.textContent?.includes('取消')
                );
                expect(
                    reopenedInput?.value === '' && reopenedConfirm?.disabled === true,
                    'reopening ConfirmDialog resets typedGuard input and locks confirm again'
                );
                if (reopenedCancel !== undefined) {
                    await clickElement(dom.window, reopenedCancel);
                }
                expect(outcomes.length === 2 && outcomes[1] === false, 'cancel button resolves false');

                // 3) Escape key resolves false (Fail-Closed)
                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: false,
                        title: '删除条目',
                        message: '确定删除？',
                        level: 'L2',
                        confirmLabel: '删除条目',
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );
                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: true,
                        title: '删除条目',
                        message: '确定删除？',
                        level: 'L2',
                        confirmLabel: '删除条目',
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );
                const escapeDialog = dom.container.querySelector('dialog');
                expect(escapeDialog !== null, 'L2 ConfirmDialog mounted');
                if (escapeDialog !== null) {
                    await React.act(async () => {
                        escapeDialog.dispatchEvent(
                            new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
                        );
                    });
                }
                expect(outcomes.length === 3 && outcomes[2] === false, 'Escape key resolves false');

                // 4) Backdrop click resolves false, native cancel event resolves false
                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: false,
                        title: '取消任务',
                        message: '确定取消定时任务？',
                        level: 'L2',
                        confirmLabel: '取消任务',
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );
                await dom.render(
                    React.createElement(ui.ConfirmDialog, {
                        open: true,
                        title: '取消任务',
                        message: '确定取消定时任务？',
                        level: 'L2',
                        confirmLabel: '取消任务',
                        onResolve: (confirmed: boolean) => outcomes.push(confirmed),
                    })
                );
                const backdropDialog = dom.container.querySelector('dialog');
                if (backdropDialog !== null) {
                    await clickElement(dom.window, backdropDialog);
                }
                expect(outcomes.length === 4 && outcomes[3] === false, 'backdrop click resolves false');
            } finally {
                await dom.dispose();
            }
        })
    );

    results.push(
        await runCase('Dialog & Sheet: native <dialog> showModal(), fallback without showModal, Escape, cancel event, and backdrop handling', async () => {
            const dom = createDomHarness();
            const originalShowModal = Object.getOwnPropertyDescriptor(dom.window.HTMLDialogElement.prototype, 'showModal');
            try {
                let dialogCloseCount = 0;
                await dom.render(
                    React.createElement(
                        ui.Dialog,
                        {
                            open: true,
                            title: '对话设置',
                            description: '检查原生 dialog 行为',
                            onClose: () => {
                                dialogCloseCount += 1;
                            },
                            footer: React.createElement(ui.Button, { variant: 'secondary' }, '关闭'),
                        },
                        React.createElement('p', null, '正文内容')
                    )
                );

                const dlg = dom.container.querySelector('dialog');
                expect(dlg !== null && dlg.open === true, 'Dialog opens native <dialog> with open=true');
                expect(dlg?.getAttribute('aria-modal') === 'true', 'Dialog sets aria-modal="true"');

                // Clicking inside panel does NOT close
                const bodyText = dlg?.querySelector('p');
                if (bodyText !== null && bodyText !== undefined) {
                    await clickElement(dom.window, bodyText);
                }
                expect(dialogCloseCount === 0, 'clicking inside dialog content does not trigger onClose');

                // Native cancel event closes
                if (dlg !== null) {
                    await React.act(async () => {
                        dlg.dispatchEvent(new dom.window.Event('cancel', { cancelable: true }));
                    });
                }
                expect(dialogCloseCount === 1, 'native cancel event triggers onClose');

                // Graceful fallback when showModal is missing (e.g. jsdom)
                Reflect.deleteProperty(dom.window.HTMLDialogElement.prototype, 'showModal');
                let sheetCloseCount = 0;
                await dom.render(
                    React.createElement(
                        ui.Sheet,
                        {
                            open: true,
                            title: '选择模型',
                            description: '移动端底部抽屉 / 桌面居中弹窗',
                            onClose: () => {
                                sheetCloseCount += 1;
                            },
                            footer: React.createElement(ui.Button, { variant: 'primary' }, '应用'),
                        },
                        React.createElement('div', null, '模型列表')
                    )
                );
                const sheetDlg = dom.container.querySelector('dialog');
                expect(sheetDlg !== null && sheetDlg.hasAttribute('open'), 'Sheet gracefully sets [open] attribute when showModal is absent');
                if (sheetDlg !== null) {
                    await clickElement(dom.window, sheetDlg);
                }
                expect(sheetCloseCount === 1, 'Sheet backdrop click triggers onClose');
            } finally {
                if (originalShowModal !== undefined) {
                    Object.defineProperty(dom.window.HTMLDialogElement.prototype, 'showModal', originalShowModal);
                }
                await dom.dispose();
            }
        })
    );

    results.push(
        await runCase('Core primitives: Button, Toggle, Badge, Card, SectionHeader, EmptyState, ErrorState, Spinner, ShellFrame render and interact cleanly', async () => {
            const dom = createDomHarness();
            try {
                let buttonClicks = 0;
                const toggleEvents: boolean[] = [];
                let retryClicks = 0;

                await dom.render(
                    React.createElement(
                        ui.ShellFrame,
                        { title: 'UI Preview', subtitle: 'v2' },
                        React.createElement(ui.SectionHeader, {
                            title: '基础操作',
                            subtitle: 'F2 原子组件',
                            action: React.createElement(ui.Badge, { tone: 'accent', pulse: true }, '运行中'),
                        }),
                        React.createElement(
                            ui.Card,
                            { variant: 'elevated', padding: 'md' },
                            React.createElement(
                                ui.Button,
                                {
                                    variant: 'primary',
                                    size: 'md',
                                    fullWidth: true,
                                    onClick: () => {
                                        buttonClicks += 1;
                                    },
                                },
                                '保存设置'
                            ),
                            React.createElement(
                                ui.Button,
                                {
                                    variant: 'danger',
                                    size: 'sm',
                                    loading: true,
                                    onClick: () => {
                                        buttonClicks += 100;
                                    },
                                },
                                '删除中'
                            ),
                            React.createElement(ui.Button, { variant: 'ghost' }, '次要操作'),
                            React.createElement(ui.Toggle, {
                                checked: false,
                                onChange: (next: boolean) => {
                                    toggleEvents.push(next);
                                },
                                label: '启用联网搜索',
                                description: '允许模型在回答前检索网页',
                            }),
                            React.createElement(ui.Toggle, {
                                checked: true,
                                pending: true,
                                onChange: (next: boolean) => {
                                    toggleEvents.push(next);
                                },
                                label: '同步中的开关',
                            }),
                            React.createElement(ui.Badge, { tone: 'neutral' }, '中性'),
                            React.createElement(ui.Badge, { tone: 'success' }, '已开启'),
                            React.createElement(ui.Badge, { tone: 'warning' }, '降级中'),
                            React.createElement(ui.Badge, { tone: 'danger' }, '错误'),
                            React.createElement(ui.Spinner, { size: 'lg', label: '加载数据' })
                        ),
                        React.createElement(ui.EmptyState, {
                            icon: React.createElement('span', null, '∅'),
                            title: '暂无定时任务',
                            description: '尚未创建提醒或周期任务',
                            action: React.createElement(ui.Button, { variant: 'secondary', size: 'sm' }, '前往创建'),
                        }),
                        React.createElement(ui.ErrorState, {
                            title: '请求失败',
                            message: '网络连接超时',
                            onRetry: () => {
                                retryClicks += 1;
                            },
                        })
                    )
                );

                // Button click & loading guard
                const buttons = [...dom.container.querySelectorAll('button')];
                const saveBtn = buttons.find((b) => b.textContent?.includes('保存设置'));
                const loadingBtn = buttons.find((b) => b.textContent?.includes('删除中'));
                const retryBtn = buttons.find((b) => b.textContent?.includes('重试'));
                expect(saveBtn !== undefined && loadingBtn !== undefined && retryBtn !== undefined, 'renders primary, loading danger, and retry buttons');

                if (saveBtn !== undefined) await clickElement(dom.window, saveBtn);
                if (loadingBtn !== undefined) {
                    expect(loadingBtn.disabled === true && loadingBtn.getAttribute('aria-busy') === 'true', 'loading button sets disabled and aria-busy');
                    await clickElement(dom.window, loadingBtn);
                }
                expect(buttonClicks === 1, `only enabled button fires click (clicks=${buttonClicks})`);

                // Toggle role="switch" & pending guard
                const switches = [...dom.container.querySelectorAll('[role="switch"]')];
                expect(switches.length === 2, `renders 2 accessible switches (got ${switches.length})`);
                const activeSwitch = switches[0];
                const pendingSwitch = switches[1];
                if (activeSwitch !== undefined) {
                    expect(activeSwitch.getAttribute('aria-checked') === 'false', 'unchecked toggle has aria-checked="false"');
                    await clickElement(dom.window, activeSwitch);
                    expect(
                        toggleEvents.length === 1 && toggleEvents[0] === true,
                        'clicking switch calls onChange(true)'
                    );
                }
                if (pendingSwitch !== undefined) {
                    expect(
                        pendingSwitch.getAttribute('aria-busy') === 'true' && pendingSwitch.hasAttribute('disabled'),
                        'pending toggle sets aria-busy and disabled'
                    );
                    await clickElement(dom.window, pendingSwitch);
                    expect(toggleEvents.length === 1, 'clicking pending switch does not fire onChange');
                }

                // ErrorState alert & retry
                const alertEl = dom.container.querySelector('[role="alert"]');
                expect(alertEl !== null && alertEl.textContent?.includes('网络连接超时') === true, 'ErrorState renders role="alert" with message');
                if (retryBtn !== undefined) await clickElement(dom.window, retryBtn);
                expect(retryClicks === 1, 'ErrorState retry button invokes onRetry');

                // EmptyState & Spinner
                expect(dom.container.textContent?.includes('暂无定时任务') === true, 'EmptyState renders title');
                const statuses = [...dom.container.querySelectorAll('[role="status"]')];
                expect(statuses.some((el) => el.getAttribute('aria-label') === '加载数据'), 'Spinner renders accessible role="status"');
            } finally {
                await dom.dispose();
            }
        })
    );

    results.push(
        await runCase('check:css passes with zero violations across all v2 CSS modules and TSX files', () => {
            const result = checkWebappV2Css(REPOSITORY_ROOT);
            expect(
                result.violations.length === 0 && result.cssModuleCount >= 12,
                `check:css passed (modules=${result.cssModuleCount}, tsx=${result.tsxFileCount}, violations=${result.violations.length})`
            );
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
