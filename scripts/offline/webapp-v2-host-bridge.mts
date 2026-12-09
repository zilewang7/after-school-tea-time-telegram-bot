/**
 * Offline unit tests for Mini App v2 F0 (shared) + F1 (HostBridge):
 * - Pure shared formatting, time, validation, and guard helpers.
 * - HostBridge environment auto-detection and Bot API capability probing (6.0..8.0 & Browser).
 * - Strict Fail-Closed ui.confirm across Browser, TG >= 6.2, TG < 6.2, missing/throwing
 *   window.confirm, typedGuard, custom dialog renderer, and popup concurrency.
 * - Ref-counted lifecycle.holdVerticalSwipeLock & holdClosingConfirmation (overlapping & idempotent).
 * - Reactive theme sync (TG themeParams + chrome colors, Browser matchMedia + localStorage override,
 *   applyToDocument, Widget postMessage using M2 `theme` key, React useHostTheme via useSyncExternalStore).
 * - Navigation LIFO pushBackInterceptor (fall-through on false, pop restore), SettingsButton, openUrl routing.
 * - Actions MainButton & SecondaryButton single-stack arbitration (push/update/pop & out-of-order pop).
 * - Files, sharing, storage (kob:v2:* allowlist + 4096B cap), and homeScreen graceful degradation.
 *
 * Run: npx tsx scripts/offline/webapp-v2-host-bridge.mts
 */
import { Window as HappyDomWindow } from 'happy-dom';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    clampNumber,
    compareVersion,
    formatBytes,
    formatCompactNumber,
    formatDateTime,
    formatDurationMs,
    formatPercent,
    formatRelativeTime,
    formatShortTime,
    isCloudStorageKey,
    isSafeCssColor,
    isSafeExternalUrl,
    isSafeThemeCssVarName,
    isTelegramUrl,
    isVersionAtLeast,
    joinClassNames,
    toTimestampMs,
    truncateText,
    utf8ByteLength,
} from '../../webapp/src-v2/shared/index.ts';
import { createBrowserHostBridge } from '../../webapp/src-v2/host/browser-bridge.ts';
import { createHostBridge } from '../../webapp/src-v2/host/create-host-bridge.ts';
import { detectHostKind } from '../../webapp/src-v2/host/host-environment.ts';
import { createTelegramHostBridge } from '../../webapp/src-v2/host/telegram-bridge.ts';
import {
    THEME_PREFERENCE_STORAGE_KEY,
    WIDGET_THEME_MESSAGE_TYPE,
    type ThemeSnapshot,
} from '../../webapp/src-v2/host/types.ts';

interface FakeMediaQueryList {
    matches: boolean;
    readonly media: string;
    readonly listeners: Set<() => void>;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string, listener: () => void) => void;
    setMatches: (next: boolean) => void;
}

const createFakeMediaQueryList = (initialMatches: boolean): FakeMediaQueryList => {
    const listeners = new Set<() => void>();
    const list: FakeMediaQueryList = {
        matches: initialMatches,
        media: '(prefers-color-scheme: dark)',
        listeners,
        addEventListener: (type, listener) => {
            if (type === 'change') listeners.add(listener);
        },
        removeEventListener: (type, listener) => {
            if (type === 'change') listeners.delete(listener);
        },
        setMatches: (next) => {
            list.matches = next;
            for (const listener of Array.from(listeners)) listener();
        },
    };
    return list;
};

interface DomSandbox {
    readonly happyWindow: HappyDomWindow;
    readonly mediaQuery: FakeMediaQueryList;
    readonly openedUrls: { readonly url: string; readonly target: string; readonly features: string }[];
    readonly setConfirm: (fn: ((message?: string) => boolean) | undefined) => void;
    readonly setAlert: (fn: ((message?: string) => void) | undefined) => void;
    readonly dispose: () => void;
}

const withDomSandbox = async <T,>(
    options: { readonly darkMode?: boolean; readonly userAgent?: string },
    run: (sandbox: DomSandbox) => Promise<T> | T
): Promise<T> => {
    const prevWindow = Reflect.get(globalThis, 'window');
    const prevDocument = Reflect.get(globalThis, 'document');
    const prevNavigator = Reflect.get(globalThis, 'navigator');
    const prevHTMLElement = Reflect.get(globalThis, 'HTMLElement');

    const happyWindow = new HappyDomWindow({ url: 'https://miniapp.example.test/' });
    const mediaQuery = createFakeMediaQueryList(options.darkMode === true);
    const openedUrls: { readonly url: string; readonly target: string; readonly features: string }[] = [];

    Object.defineProperty(happyWindow, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => {
            if (query === '(prefers-color-scheme: dark)') return mediaQuery;
            return {
                matches: false,
                media: query,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
            };
        },
    });

    Object.defineProperty(happyWindow, 'open', {
        configurable: true,
        writable: true,
        value: (url: string, target = '', features = '') => {
            openedUrls.push({ url, target, features });
            return null;
        },
    });

    if (options.userAgent !== undefined) {
        Object.defineProperty(happyWindow.navigator, 'userAgent', {
            configurable: true,
            value: options.userAgent,
        });
    }

    const setConfirm = (fn: ((message?: string) => boolean) | undefined): void => {
        Object.defineProperty(happyWindow, 'confirm', {
            configurable: true,
            writable: true,
            value: fn,
        });
    };

    const setAlert = (fn: ((message?: string) => void) | undefined): void => {
        Object.defineProperty(happyWindow, 'alert', {
            configurable: true,
            writable: true,
            value: fn,
        });
    };

    setConfirm(() => false);
    setAlert(() => undefined);

    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: happyWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: happyWindow.document });
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: happyWindow.navigator,
    });
    Object.defineProperty(globalThis, 'HTMLElement', {
        configurable: true,
        writable: true,
        value: happyWindow.HTMLElement,
    });

    let disposed = false;
    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        happyWindow.close();
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
        Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: prevDocument });
        Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: prevNavigator });
        Object.defineProperty(globalThis, 'HTMLElement', {
            configurable: true,
            writable: true,
            value: prevHTMLElement,
        });
    };

    try {
        return await run({ happyWindow, mediaQuery, openedUrls, setConfirm, setAlert, dispose });
    } finally {
        dispose();
    }
};

interface FakeTelegramButtonState {
    text: string;
    visible: boolean;
    enabled: boolean;
    progress: boolean;
    paramsHistory: Record<string, unknown>[];
    readonly clickHandlers: Set<() => void>;
    readonly showCalls: number[];
    readonly hideCalls: number[];
}

interface FakeTelegramHarness {
    readonly webApp: Record<string, unknown>;
    readonly calls: string[];
    readonly popupCalls: { readonly params: unknown }[];
    readonly confirmCalls: string[];
    readonly telegramLinks: string[];
    readonly externalLinks: { readonly url: string; readonly options: unknown }[];
    readonly headerColors: string[];
    readonly backgroundColors: string[];
    readonly bottomBarColors: string[];
    readonly haptics: string[];
    readonly cloudData: Map<string, string>;
    readonly backButton: { visible: boolean; clickHandlers: Set<() => void> };
    readonly settingsButton: { visible: boolean; clickHandlers: Set<() => void> };
    readonly mainButton: FakeTelegramButtonState;
    readonly secondaryButton: FakeTelegramButtonState;
    readonly emitThemeChanged: (nextScheme: 'light' | 'dark', nextParams: Record<string, string>) => void;
    readonly clickBackButton: () => void;
    readonly clickSettingsButton: () => void;
    readonly clickMainButton: () => void;
    readonly clickSecondaryButton: () => void;
}

const createFakeTelegramHarness = (config: {
    readonly version: string;
    readonly initData?: string;
    readonly platform?: string;
    readonly colorScheme?: 'light' | 'dark';
    readonly themeParams?: Record<string, string>;
    readonly showPopupBehavior?: 'confirm' | 'cancel' | 'dismiss' | 'throw-opened' | 'throw-generic' | 'omit' | 'hold';
    readonly showConfirmResult?: boolean;
    readonly downloadAccepted?: boolean;
    readonly shareResult?: boolean;
    readonly homeScreenStatus?: string;
    readonly openTelegramLinkThrows?: boolean;
}): FakeTelegramHarness => {
    const calls: string[] = [];
    const popupCalls: { readonly params: unknown }[] = [];
    const confirmCalls: string[] = [];
    const telegramLinks: string[] = [];
    const externalLinks: { readonly url: string; readonly options: unknown }[] = [];
    const headerColors: string[] = [];
    const backgroundColors: string[] = [];
    const bottomBarColors: string[] = [];
    const haptics: string[] = [];
    const cloudData = new Map<string, string>();
    const themeHandlers = new Set<() => void>();

    const backButton = { visible: false, clickHandlers: new Set<() => void>() };
    const settingsButton = { visible: false, clickHandlers: new Set<() => void>() };

    const makeActionButtonState = (): FakeTelegramButtonState => ({
        text: '',
        visible: false,
        enabled: true,
        progress: false,
        paramsHistory: [],
        clickHandlers: new Set<() => void>(),
        showCalls: [],
        hideCalls: [],
    });

    const mainButton = makeActionButtonState();
    const secondaryButton = makeActionButtonState();

    const makeActionButtonObj = (state: FakeTelegramButtonState) => ({
        setText: (text: string) => {
            state.text = text;
        },
        setParams: (params: Record<string, unknown>) => {
            state.paramsHistory.push(params);
            if (typeof params['text'] === 'string') state.text = params['text'];
        },
        show: () => {
            state.visible = true;
            state.showCalls.push(1);
        },
        hide: () => {
            state.visible = false;
            state.hideCalls.push(1);
        },
        enable: () => {
            state.enabled = true;
        },
        disable: () => {
            state.enabled = false;
        },
        showProgress: () => {
            state.progress = true;
        },
        hideProgress: () => {
            state.progress = false;
        },
        onClick: (cb: () => void) => {
            state.clickHandlers.add(cb);
        },
        offClick: (cb: () => void) => {
            state.clickHandlers.delete(cb);
        },
    });

    const webApp: Record<string, unknown> = {
        initData: config.initData ?? 'query_id=AA&auth_date=1700000000&hash=abc123',
        initDataUnsafe: {
            start_param: 'c_-100123',
            user: { language_code: 'zh-hans' },
            chat_type: 'supergroup',
            chat_instance: 'inst-42',
        },
        version: config.version,
        platform: config.platform ?? 'ios',
        isFullscreen: false,
        colorScheme: config.colorScheme ?? 'light',
        themeParams: config.themeParams ?? { bg_color: '#ffffff', secondary_bg_color: '#f1f1f1' },
        isVersionAtLeast: (minimum: string) => isVersionAtLeast(config.version, minimum),
        ready: () => calls.push('ready'),
        expand: () => calls.push('expand'),
        close: () => calls.push('close'),
        setHeaderColor: (color: string) => headerColors.push(color),
        setBackgroundColor: (color: string) => backgroundColors.push(color),
        setBottomBarColor: (color: string) => bottomBarColors.push(color),
        enableClosingConfirmation: () => calls.push('enableClosingConfirmation'),
        disableClosingConfirmation: () => calls.push('disableClosingConfirmation'),
        enableVerticalSwipes: () => calls.push('enableVerticalSwipes'),
        disableVerticalSwipes: () => calls.push('disableVerticalSwipes'),
        onEvent: (eventType: string, handler: () => void) => {
            if (eventType === 'themeChanged') themeHandlers.add(handler);
        },
        offEvent: (eventType: string, handler: () => void) => {
            if (eventType === 'themeChanged') themeHandlers.delete(handler);
        },
        openTelegramLink: (url: string) => {
            if (config.openTelegramLinkThrows === true) throw new Error('openTelegramLink failed');
            telegramLinks.push(url);
        },
        openLink: (url: string, opts?: unknown) => {
            externalLinks.push({ url, options: opts });
        },
        showConfirm: (message: string, cb?: (ok: boolean) => void) => {
            confirmCalls.push(message);
            cb?.(config.showConfirmResult ?? false);
        },
        showAlert: (message: string, cb?: () => void) => {
            calls.push(`showAlert:${message}`);
            cb?.();
        },
        downloadFile: (params: { url: string; file_name: string }, cb?: (accepted: boolean) => void) => {
            calls.push(`downloadFile:${params.file_name}`);
            cb?.(config.downloadAccepted ?? true);
        },
        shareMessage: (id: string, cb?: (shared: boolean) => void) => {
            calls.push(`shareMessage:${id}`);
            cb?.(config.shareResult ?? true);
        },
        checkHomeScreenStatus: (cb?: (status: string) => void) => {
            cb?.(config.homeScreenStatus ?? 'missed');
        },
        addToHomeScreen: () => calls.push('addToHomeScreen'),
        CloudStorage: {
            getItem: (key: string, cb: (err: unknown, val?: string) => void) => {
                cb(null, cloudData.get(key) ?? '');
            },
            setItem: (key: string, value: string, cb: (err: unknown, ok?: boolean) => void) => {
                cloudData.set(key, value);
                cb(null, true);
            },
            removeItem: (key: string, cb: (err: unknown, ok?: boolean) => void) => {
                cloudData.delete(key);
                cb(null, true);
            },
        },
        HapticFeedback: {
            notificationOccurred: (type: string) => haptics.push(`notify:${type}`),
            impactOccurred: (style: string) => haptics.push(`impact:${style}`),
            selectionChanged: () => haptics.push('selection'),
        },
        BackButton: {
            show: () => {
                backButton.visible = true;
            },
            hide: () => {
                backButton.visible = false;
            },
            onClick: (cb: () => void) => backButton.clickHandlers.add(cb),
            offClick: (cb: () => void) => backButton.clickHandlers.delete(cb),
        },
        SettingsButton: {
            show: () => {
                settingsButton.visible = true;
            },
            hide: () => {
                settingsButton.visible = false;
            },
            onClick: (cb: () => void) => settingsButton.clickHandlers.add(cb),
            offClick: (cb: () => void) => settingsButton.clickHandlers.delete(cb),
        },
        MainButton: makeActionButtonObj(mainButton),
        SecondaryButton: makeActionButtonObj(secondaryButton),
    };

    if (config.showPopupBehavior !== 'omit') {
        webApp['showPopup'] = (params: unknown, cb?: (buttonId?: string) => void) => {
            popupCalls.push({ params });
            const mode = config.showPopupBehavior ?? 'confirm';
            if (mode === 'throw-opened') throw new Error('WebAppPopupOpened');
            if (mode === 'throw-generic') throw new Error('popup failed');
            if (mode === 'hold') return; // intentionally leave popup pending to test concurrency guard
            if (mode === 'confirm') cb?.('confirm');
            else if (mode === 'cancel') cb?.('cancel');
            else cb?.(undefined);
        };
    }

    return {
        webApp,
        calls,
        popupCalls,
        confirmCalls,
        telegramLinks,
        externalLinks,
        headerColors,
        backgroundColors,
        bottomBarColors,
        haptics,
        cloudData,
        backButton,
        settingsButton,
        mainButton,
        secondaryButton,
        emitThemeChanged: (nextScheme, nextParams) => {
            webApp['colorScheme'] = nextScheme;
            webApp['themeParams'] = nextParams;
            for (const handler of Array.from(themeHandlers)) handler();
        },
        clickBackButton: () => {
            for (const handler of Array.from(backButton.clickHandlers)) handler();
        },
        clickSettingsButton: () => {
            for (const handler of Array.from(settingsButton.clickHandlers)) handler();
        },
        clickMainButton: () => {
            for (const handler of Array.from(mainButton.clickHandlers)) handler();
        },
        clickSecondaryButton: () => {
            for (const handler of Array.from(secondaryButton.clickHandlers)) handler();
        },
    };
};

const results: CaseResult[] = [];

// 1. Shared F0 pure helpers
results.push(
    await runCase('shared F0 pure helpers: format, time, validation, class-names', () => {
        expect(joinClassNames('a', false, null, undefined, '', 'b') === 'a b', 'joinClassNames filters falsy tokens');
        expect(clampNumber(15, 0, 10) === 10 && clampNumber(Number.NaN, 2, 8) === 2, 'clampNumber clamps & handles NaN');
        expect(formatBytes(0) === '0 B' && formatBytes(1536) === '1.5 KB', 'formatBytes scales cleanly');
        expect(formatCompactNumber(1250) === '1.3k' && formatCompactNumber(2_000_000) === '2M', 'formatCompactNumber formats k/M');
        expect(formatPercent(0.514, 1) === '51.4%', 'formatPercent formats percentage');
        expect(
            formatDurationMs(420) === '420ms' && formatDurationMs(12_500) === '12.5s' && formatDurationMs(125_000) === '2m 5s',
            'formatDurationMs formats ms/s/m'
        );
        expect(truncateText('hello world', 8) === 'hello w…', 'truncateText appends ellipsis');

        const baseMs = Date.UTC(2026, 0, 15, 10, 30, 0);
        expect(toTimestampMs(baseMs) === baseMs && toTimestampMs('not-a-date') === null, 'toTimestampMs parses valid/invalid');
        expect(formatRelativeTime(baseMs - 10_000, baseMs) === '刚刚', 'formatRelativeTime handles <45s');
        expect(formatRelativeTime(baseMs - 300_000, baseMs) === '5 分钟前', 'formatRelativeTime handles minutes');
        expect(formatDateTime('invalid', 'N/A') === 'N/A' && formatShortTime(null, '--') === '--', 'date formatters return fallback');

        expect(compareVersion('7.10', '7.7') === 1 && compareVersion('6.2', '6.2.0') === 0, 'compareVersion compares numeric parts');
        expect(isVersionAtLeast('8.0', '7.10') && !isVersionAtLeast('6.1', '6.2'), 'isVersionAtLeast gates versions');
        expect(
            isTelegramUrl('https://t.me/mygroup/42') &&
                isTelegramUrl('tg://resolve?domain=bot') &&
                !isTelegramUrl('https://example.com/t.me'),
            'isTelegramUrl matches only t.me and tg://'
        );
        expect(isSafeExternalUrl('https://example.com') && !isSafeExternalUrl('javascript:alert(1)'), 'blocks unsafe schemes');
        expect(
            isSafeThemeCssVarName('--tg-theme-bg-color') && !isSafeThemeCssVarName('--evil-var'),
            'theme CSS var whitelist'
        );
        expect(
            isSafeCssColor('#17212b') && isSafeCssColor('rgba(0, 0, 0, 0.5)') && !isSafeCssColor('red; background:url(x)'),
            'CSS color whitelist blocks injection'
        );
        expect(utf8ByteLength('中文') === 6, 'utf8ByteLength counts UTF-8 bytes');
        expect(isCloudStorageKey('kob:v2:last-route') && !isCloudStorageKey('kob:v1:secret'), 'CloudStorage key allowlist');
    })
);

// 2. Auto-detection & capabilities matrix
results.push(
    await runCase('createHostBridge auto-detects Browser vs Telegram and probes Bot API capabilities', async () => {
        await withDomSandbox({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, ({ happyWindow }) => {
            expect(detectHostKind() === 'browser', 'detectHostKind returns browser when Telegram SDK absent');
            const browserBridge = createHostBridge();
            expect(browserBridge.env.kind === 'browser' && browserBridge.env.platform === 'browser-desktop', 'browser env detected');
            expect(!browserBridge.capabilities.nativePopup && browserBridge.capabilities.closingConfirmation, 'browser capabilities accurate');

            // SDK present in normal browser tab with empty initData -> still browser!
            Reflect.set(happyWindow, 'Telegram', { WebApp: { initData: '' } });
            expect(detectHostKind() === 'browser', 'empty initData stays in browser mode');

            // Full Telegram 8.0 SDK
            const tg8 = createFakeTelegramHarness({ version: '8.0', platform: 'ios' });
            Reflect.set(happyWindow, 'Telegram', { WebApp: tg8.webApp });
            expect(detectHostKind() === 'telegram', 'non-empty initData detects telegram');
            const tgBridge8 = createHostBridge();
            expect(tgBridge8.env.kind === 'telegram' && tgBridge8.env.isMobile && tgBridge8.env.apiVersion === '8.0', 'TG 8.0 env info');
            expect(
                tgBridge8.auth.mode === 'init-data' &&
                    tgBridge8.auth.startParam === 'c_-100123' &&
                    tgBridge8.auth.languageCode === 'zh-hans' &&
                    tgBridge8.auth.chatType === 'supergroup',
                'TG auth metadata extracted'
            );
            expect(
                tgBridge8.capabilities.nativeBackButton &&
                    tgBridge8.capabilities.nativeMainButton &&
                    tgBridge8.capabilities.nativeSecondaryButton &&
                    tgBridge8.capabilities.nativeSettingsButton &&
                    tgBridge8.capabilities.nativePopup &&
                    tgBridge8.capabilities.verticalSwipeLock &&
                    tgBridge8.capabilities.nativeDownloadFile &&
                    tgBridge8.capabilities.nativeShareMessage &&
                    tgBridge8.capabilities.cloudStorage &&
                    tgBridge8.capabilities.homeScreenShortcut &&
                    tgBridge8.capabilities.bottomBarColor,
                'TG 8.0 enables all native capability flags'
            );

            // Legacy Telegram 6.1 SDK
            const tg61 = createFakeTelegramHarness({ version: '6.1', platform: 'tdesktop' });
            const tgBridge61 = createTelegramHostBridge(tg61.webApp);
            expect(!tgBridge61.env.isMobile && tgBridge61.env.platform === 'tdesktop', 'tdesktop is non-mobile');
            expect(
                tgBridge61.capabilities.nativeBackButton &&
                    tgBridge61.capabilities.haptics &&
                    !tgBridge61.capabilities.nativePopup &&
                    !tgBridge61.capabilities.closingConfirmation &&
                    !tgBridge61.capabilities.verticalSwipeLock &&
                    !tgBridge61.capabilities.nativeSecondaryButton &&
                    !tgBridge61.capabilities.nativeDownloadFile,
                'TG 6.1 disables >=6.2/7.x/8.0 flags accurately'
            );
        });
    })
);

// 3. Fail-Closed ui.confirm across Browser & Telegram
results.push(
    await runCase('ui.confirm is strictly Fail-Closed across Browser, TG >=6.2, TG <6.2, typedGuard, and custom renderer', async () => {
        await withDomSandbox({}, async ({ setConfirm }) => {
            const browserBridge = createBrowserHostBridge();

            // Browser window.confirm: OK vs Cancel
            setConfirm(() => true);
            const okBrowser = await browserBridge.ui.confirm({
                title: '删除条目',
                message: '确定删除该条目？',
                confirmLabel: '删除条目',
                level: 'L2',
            });
            expect(okBrowser.confirmed === true && okBrowser.via === 'window-confirm', 'Browser window.confirm OK');

            setConfirm(() => false);
            const cancelBrowser = await browserBridge.ui.confirm({
                title: '删除条目',
                message: '确定删除该条目？',
                confirmLabel: '删除条目',
                level: 'L2',
            });
            expect(cancelBrowser.confirmed === false && cancelBrowser.via === 'window-confirm', 'Browser window.confirm Cancel');

            // Missing window.confirm -> MUST fail closed (aborted)
            setConfirm(undefined);
            const missingConfirm = await browserBridge.ui.confirm({
                title: '清空',
                message: '确定清空？',
                confirmLabel: '清空',
                level: 'L3',
            });
            expect(missingConfirm.confirmed === false && missingConfirm.via === 'aborted', 'missing window.confirm fails closed');

            // Throwing window.confirm -> MUST fail closed (aborted)
            setConfirm(() => {
                throw new Error('blocked by sandbox');
            });
            const throwingConfirm = await browserBridge.ui.confirm({
                title: '清空',
                message: '确定清空？',
                confirmLabel: '清空',
                level: 'L2',
            });
            expect(throwingConfirm.confirmed === false && throwingConfirm.via === 'aborted', 'throwing window.confirm fails closed');

            // typedGuard WITHOUT custom renderer -> NEVER falls back to window.confirm, fails closed!
            let windowConfirmCalled = false;
            setConfirm(() => {
                windowConfirmCalled = true;
                return true;
            });
            const unguardedTyped = await browserBridge.ui.confirm({
                title: '清空小本本',
                message: '将永久清空全部 24 条记录',
                confirmLabel: '确认清空',
                level: 'L3',
                typedGuard: { expected: '清空', label: '输入清空', placeholder: '清空' },
            });
            expect(
                unguardedTyped.confirmed === false && unguardedTyped.via === 'aborted' && !windowConfirmCalled,
                'typedGuard without custom renderer fails closed without calling window.confirm'
            );

            // Custom renderer registered -> handles typedGuard & L2/L3 cleanly
            const receivedTitles: string[] = [];
            const unregister = browserBridge.ui.registerConfirmRenderer(async (req) => {
                receivedTitles.push(req.title);
                return req.typedGuard?.expected === '清空';
            });
            const customOk = await browserBridge.ui.confirm({
                title: '清空小本本',
                message: '将永久清空全部 24 条记录',
                confirmLabel: '确认清空',
                level: 'L3',
                typedGuard: { expected: '清空', label: '输入清空', placeholder: '清空' },
            });
            expect(
                customOk.confirmed === true && customOk.via === 'app-dialog' && receivedTitles[0] === '清空小本本',
                'custom renderer confirms typedGuard via app-dialog'
            );

            // Custom renderer throwing -> fails closed
            const unregisterThrow = browserBridge.ui.registerConfirmRenderer(async () => {
                throw new Error('dialog crashed');
            });
            const customCrash = await browserBridge.ui.confirm({
                title: '崩溃测试',
                message: '测试异常',
                confirmLabel: '继续',
            });
            expect(customCrash.confirmed === false && customCrash.via === 'aborted', 'throwing custom renderer fails closed');
            unregisterThrow();
            unregister();

            // Telegram >= 6.2: showPopup destructive + haptics
            const tgOk = createFakeTelegramHarness({ version: '8.0', showPopupBehavior: 'confirm' });
            const tgBridgeOk = createTelegramHostBridge(tgOk.webApp);
            const tgResOk = await tgBridgeOk.ui.confirm({
                title: '清空本群小本本',
                message: '不可恢复',
                confirmLabel: '清空全部',
                level: 'L3',
            });
            expect(tgResOk.confirmed === true && tgResOk.via === 'telegram-popup', 'TG >=6.2 confirms via showPopup');
            expect(
                tgOk.haptics.includes('notify:warning') && tgOk.haptics.includes('impact:heavy'),
                'L3 triggers warning before & heavy impact on confirm'
            );

            // Telegram >= 6.2: cancel & dismiss
            const tgCancel = createFakeTelegramHarness({ version: '7.0', showPopupBehavior: 'cancel' });
            const tgResCancel = await createTelegramHostBridge(tgCancel.webApp).ui.confirm({
                title: '删除',
                message: '确认删除？',
                confirmLabel: '删除',
            });
            expect(tgResCancel.confirmed === false && tgResCancel.via === 'telegram-popup', 'TG showPopup cancel returns false');

            const tgDismiss = createFakeTelegramHarness({ version: '7.0', showPopupBehavior: 'dismiss' });
            const tgResDismiss = await createTelegramHostBridge(tgDismiss.webApp).ui.confirm({
                title: '删除',
                message: '确认删除？',
                confirmLabel: '删除',
            });
            expect(tgResDismiss.confirmed === false && tgResDismiss.via === 'telegram-popup', 'TG showPopup dismiss returns false');

            // Telegram >= 6.2: WebAppPopupOpened error fails closed (aborted)
            const tgOpened = createFakeTelegramHarness({ version: '7.0', showPopupBehavior: 'throw-opened' });
            const tgResOpened = await createTelegramHostBridge(tgOpened.webApp).ui.confirm({
                title: '并发测试',
                message: '弹窗已打开',
                confirmLabel: '确认',
            });
            expect(tgResOpened.confirmed === false && tgResOpened.via === 'aborted', 'WebAppPopupOpened aborts fail-closed');

            // Telegram >= 6.2: concurrent second confirm while first popup is still pending aborts immediately
            const tgHold = createFakeTelegramHarness({ version: '8.0', showPopupBehavior: 'hold' });
            const tgHoldBridge = createTelegramHostBridge(tgHold.webApp);
            void tgHoldBridge.ui.confirm({ title: 'First', message: 'Pending', confirmLabel: 'OK' });
            const secondConcurrent = await tgHoldBridge.ui.confirm({ title: 'Second', message: 'Concurrent', confirmLabel: 'OK' });
            expect(secondConcurrent.confirmed === false && secondConcurrent.via === 'aborted', 'concurrent popup aborts immediately');

            // Telegram >= 6.2: typedGuard bypasses showPopup and fails closed without custom renderer
            const tgTyped = createFakeTelegramHarness({ version: '8.0', showPopupBehavior: 'confirm' });
            const tgTypedBridge = createTelegramHostBridge(tgTyped.webApp);
            const tgTypedNoRenderer = await tgTypedBridge.ui.confirm({
                title: '危险操作',
                message: '需要输入确认词',
                confirmLabel: '执行',
                typedGuard: { expected: '确认', label: '输入确认', placeholder: '确认' },
            });
            expect(
                tgTypedNoRenderer.confirmed === false &&
                    tgTypedNoRenderer.via === 'aborted' &&
                    tgTyped.popupCalls.length === 0,
                'TG typedGuard skips showPopup and fails closed when no custom renderer'
            );

            // Telegram >= 6.2: over-length message bypasses showPopup to custom renderer
            let overLengthHandled = false;
            tgTypedBridge.ui.registerConfirmRenderer(async () => {
                overLengthHandled = true;
                return true;
            });
            const overLengthRes = await tgTypedBridge.ui.confirm({
                title: '长文本',
                message: 'x'.repeat(300),
                confirmLabel: '继续',
            });
            expect(
                overLengthRes.confirmed === true && overLengthRes.via === 'app-dialog' && overLengthHandled && tgTyped.popupCalls.length === 0,
                'message > 256 chars routes to app-dialog instead of showPopup'
            );

            // Telegram >= 6.2 without showPopup falls back to showConfirm
            const tgConfirmOnly = createFakeTelegramHarness({ version: '6.2', showPopupBehavior: 'omit', showConfirmResult: true });
            const tgConfirmOnlyRes = await createTelegramHostBridge(tgConfirmOnly.webApp).ui.confirm({
                title: '保存',
                message: '确认保存？',
                confirmLabel: '保存',
            });
            expect(
                tgConfirmOnlyRes.confirmed === true &&
                    tgConfirmOnlyRes.via === 'telegram-popup' &&
                    tgConfirmOnly.confirmCalls.length === 1,
                'TG 6.2 without showPopup uses showConfirm'
            );

            // Legacy Telegram < 6.2: NEVER auto-confirms! Uses custom renderer or window.confirm or aborted
            const tgLegacy = createFakeTelegramHarness({ version: '6.1' });
            const tgLegacyBridge = createTelegramHostBridge(tgLegacy.webApp);
            setConfirm(undefined);
            const legacyNoWindow = await tgLegacyBridge.ui.confirm({
                title: '旧端测试',
                message: '必须拦截',
                confirmLabel: '删除',
            });
            expect(legacyNoWindow.confirmed === false && legacyNoWindow.via === 'aborted', 'TG <6.2 without confirm fails closed');

            setConfirm(() => false);
            const legacyCancel = await tgLegacyBridge.ui.confirm({
                title: '旧端测试',
                message: '用户取消',
                confirmLabel: '删除',
            });
            expect(legacyCancel.confirmed === false && legacyCancel.via === 'window-confirm', 'TG <6.2 falls back to window.confirm');
        });
    })
);

// 4. Ref-counted lifecycle locks
results.push(
    await runCase('lifecycle holdVerticalSwipeLock & holdClosingConfirmation are ref-counted and idempotent', async () => {
        await withDomSandbox({}, ({ happyWindow }) => {
            // Telegram >= 7.7 ref-counting
            const tg = createFakeTelegramHarness({ version: '8.0' });
            const tgBridge = createTelegramHostBridge(tg.webApp);

            const r1 = tgBridge.lifecycle.holdVerticalSwipeLock();
            const r2 = tgBridge.lifecycle.holdVerticalSwipeLock();
            const r3 = tgBridge.lifecycle.holdVerticalSwipeLock();
            expect(
                tg.calls.filter((c) => c === 'disableVerticalSwipes').length === 1 &&
                    tg.calls.filter((c) => c === 'enableVerticalSwipes').length === 0,
                'overlapping swipe locks disable swipes exactly once'
            );

            // Idempotent double-release on r1 must NOT prematurely decrement count
            r1();
            r1();
            r2();
            expect(
                tg.calls.filter((c) => c === 'enableVerticalSwipes').length === 0,
                'releasing 2 of 3 holds (plus duplicate release) stays locked'
            );
            r3();
            r3();
            expect(
                tg.calls.filter((c) => c === 'enableVerticalSwipes').length === 1,
                'releasing final hold re-enables swipes once'
            );

            // Closing confirmation ref-counting in TG
            const c1 = tgBridge.lifecycle.holdClosingConfirmation();
            const c2 = tgBridge.lifecycle.holdClosingConfirmation();
            expect(tg.calls.filter((c) => c === 'enableClosingConfirmation').length === 1, 'closing confirmation enables once');
            c1();
            c1();
            expect(tg.calls.filter((c) => c === 'disableClosingConfirmation').length === 0, 'duplicate release does not unlock');
            c2();
            expect(tg.calls.filter((c) => c === 'disableClosingConfirmation').length === 1, 'last release disables closing confirmation');

            // Browser beforeunload ref-counting
            const browserBridge = createBrowserHostBridge();
            const b1 = browserBridge.lifecycle.holdClosingConfirmation();
            const b2 = browserBridge.lifecycle.holdClosingConfirmation();
            const evtWhileHeld = new happyWindow.Event('beforeunload', { cancelable: true });
            happyWindow.dispatchEvent(evtWhileHeld);
            expect(evtWhileHeld.defaultPrevented === true, 'Browser beforeunload prevented while held');

            b1();
            b1();
            const evtOneLeft = new happyWindow.Event('beforeunload', { cancelable: true });
            happyWindow.dispatchEvent(evtOneLeft);
            expect(evtOneLeft.defaultPrevented === true, 'Browser beforeunload stays active with 1 holder left');

            b2();
            const evtReleased = new happyWindow.Event('beforeunload', { cancelable: true });
            happyWindow.dispatchEvent(evtReleased);
            expect(evtReleased.defaultPrevented === false, 'Browser beforeunload detached when count drops to 0');
        });
    })
);

// 5. Theme sync: TG + Browser + applyToDocument + Widget postMessage + React useHostTheme
results.push(
    await runCase('theme sync handles TG themeParams, Browser matchMedia + override, applyToDocument, Widget postMessage, and useSyncExternalStore', async () => {
        await withDomSandbox({ darkMode: false }, async ({ happyWindow, mediaQuery }) => {
            happyWindow.document.head.innerHTML = '<meta name="theme-color" content="#000000" />';

            // A) Telegram theme sync & chrome colors
            const tg = createFakeTelegramHarness({
                version: '7.10',
                colorScheme: 'light',
                themeParams: {
                    bg_color: '#fefefe',
                    secondary_bg_color: '#ededed',
                    evil_inject: 'red; position:fixed',
                },
            });
            const tgBridge = createTelegramHostBridge(tg.webApp);
            const tgEvents: ThemeSnapshot[] = [];
            const unsubTg = tgBridge.theme.subscribe(() => tgEvents.push(tgBridge.theme.getSnapshot()));
            const stopTg = tgBridge.theme.startSync();

            expect(tgBridge.theme.getSnapshot().source === 'telegram' && !tgBridge.theme.getSnapshot().canOverride, 'TG theme cannot override');
            expect(tgBridge.theme.getSnapshot().themeVars['--tg-theme-bg-color'] === '#fefefe', 'TG themeParams mapped to CSS var');
            expect(tgBridge.theme.getSnapshot().themeVars['--tg-theme-evil-inject'] === undefined, 'unsafe CSS value stripped');
            expect(
                tg.headerColors[0] === 'secondary_bg_color' &&
                    tg.backgroundColors[0] === 'secondary_bg_color' &&
                    tg.bottomBarColors[0] === 'secondary_bg_color',
                'TG 7.10 syncs header, background, and bottom bar colors'
            );

            // setPreference is no-op in TG
            tgBridge.theme.setPreference('dark');
            expect(tgBridge.theme.getSnapshot().colorScheme === 'light', 'TG setPreference is a no-op');

            // themeChanged updates snapshot, document, and notifies subscribers
            tg.emitThemeChanged('dark', { bg_color: '#111820', secondary_bg_color: '#1b2430' });
            expect(tgBridge.theme.getSnapshot().colorScheme === 'dark' && tgEvents.length === 1, 'TG themeChanged notifies subscribers');
            expect(
                happyWindow.document.documentElement.dataset.colorScheme === 'dark' &&
                    happyWindow.document.documentElement.style.getPropertyValue('--tg-theme-bg-color') === '#111820' &&
                    happyWindow.document.querySelector('meta[name="theme-color"]')?.getAttribute('content') === '#1b2430',
                'applyToDocument updates dataset, CSS vars, and theme-color meta'
            );
            stopTg();
            unsubTg();

            // B) Browser matchMedia + localStorage override + Widget postMessage
            const browserBridge = createBrowserHostBridge();
            const browserEvents: string[] = [];
            const unsubBrowser = browserBridge.theme.subscribe(() =>
                browserEvents.push(`${browserBridge.theme.getSnapshot().colorScheme}:${browserBridge.theme.getSnapshot().source}`)
            );
            const stopBrowser = browserBridge.theme.startSync();

            expect(
                browserBridge.theme.getSnapshot().colorScheme === 'light' &&
                    browserBridge.theme.getSnapshot().preference === 'system' &&
                    browserBridge.theme.getSnapshot().source === 'media-query' &&
                    browserBridge.theme.getSnapshot().canOverride,
                'Browser starts in system light mode'
            );

            mediaQuery.setMatches(true);
            expect(browserBridge.theme.getSnapshot().colorScheme === 'dark', 'Browser follows matchMedia dark change');

            browserBridge.theme.setPreference('light');
            expect(
                browserBridge.theme.getSnapshot().colorScheme === 'light' &&
                    browserBridge.theme.getSnapshot().source === 'user-override' &&
                    happyWindow.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY) === 'light',
                'Browser manual override persists to localStorage'
            );

            // While overridden to light, media query change should NOT flip scheme
            mediaQuery.setMatches(false);
            mediaQuery.setMatches(true);
            expect(browserBridge.theme.getSnapshot().colorScheme === 'light', 'user-override ignores matchMedia flips');

            // Restoring system follows current dark mediaQuery immediately
            browserBridge.theme.setPreference('system');
            expect(
                browserBridge.theme.getSnapshot().colorScheme === 'dark' &&
                    browserBridge.theme.getSnapshot().source === 'media-query',
                'switching back to system follows current mediaQuery'
            );

            // Widget iframe postMessage uses unified M2 `theme` key
            const postedMessages: { readonly message: unknown; readonly targetOrigin: string }[] = [];
            const fakeIframe = happyWindow.document.createElement('iframe');
            Object.defineProperty(fakeIframe, 'contentWindow', {
                configurable: true,
                value: {
                    postMessage: (message: unknown, targetOrigin: string) => {
                        postedMessages.push({ message, targetOrigin });
                    },
                },
            });
            const posted = browserBridge.theme.syncWidgetFrame(fakeIframe);
            expect(posted === true && postedMessages.length === 1, 'syncWidgetFrame posts message to iframe');
            const payload = postedMessages[0]?.message;
            expect(
                typeof payload === 'object' &&
                    payload !== null &&
                    Reflect.get(payload, 'type') === WIDGET_THEME_MESSAGE_TYPE &&
                    Reflect.get(payload, 'theme') === 'dark' &&
                    Reflect.get(payload, 'colorScheme') === undefined,
                'Widget postMessage uses M2 `theme` key (not colorScheme)'
            );
            expect(browserBridge.theme.syncWidgetFrame(null) === false, 'syncWidgetFrame(null) returns false safely');

            // C) ExternalStore contract for useSyncExternalStore: referential stability + subscription notifications
            const snapBefore = browserBridge.theme.getSnapshot();
            const snapRepeat = browserBridge.theme.getSnapshot();
            expect(snapBefore === snapRepeat, 'getSnapshot() is referentially stable between unchanged reads');

            let storeNotifications = 0;
            const unsubStore = browserBridge.theme.subscribe(() => {
                storeNotifications += 1;
            });
            // Setting same preference ('system') must NOT churn snapshot reference or notify
            browserBridge.theme.setPreference('system');
            expect(
                browserBridge.theme.getSnapshot() === snapBefore && storeNotifications === 0,
                'no-op setPreference preserves snapshot reference and avoids spurious notifications'
            );

            // Switching preference produces a new snapshot reference and notifies once
            browserBridge.theme.setPreference('light');
            const snapAfter = browserBridge.theme.getSnapshot();
            expect(
                snapAfter !== snapBefore &&
                    snapAfter.colorScheme === 'light' &&
                    snapAfter.preference === 'light' &&
                    storeNotifications === 1,
                'theme change creates new snapshot reference and notifies ExternalStore subscribers once'
            );

            // Unsubscribing stops further notifications
            unsubStore();
            browserBridge.theme.setPreference('dark');
            expect(storeNotifications === 1, 'unsubscribed listener receives no further theme notifications');

            stopBrowser();
            unsubBrowser();
        });
    })
);

// 6. Navigation: LIFO BackInterceptor stack, SettingsButton, openUrl routing
results.push(
    await runCase('navigation LIFO BackInterceptor stack, SettingsButton, and openUrl routing', async () => {
        await withDomSandbox({}, ({ openedUrls }) => {
            const tg = createFakeTelegramHarness({ version: '8.0' });
            const tgBridge = createTelegramHostBridge(tg.webApp);

            const trace: string[] = [];
            tgBridge.navigation.setRouteBackHandler(() => trace.push('route'));
            expect(tg.backButton.visible && tgBridge.navigation.getBackSnapshot().visible, 'BackButton visible when route handler set');

            const popA = tgBridge.navigation.pushBackInterceptor(() => {
                trace.push('A');
                return true;
            });
            const popB = tgBridge.navigation.pushBackInterceptor(() => {
                trace.push('B-fallthrough');
                return false;
            });

            // Trigger via Telegram BackButton: B returns false -> falls through to A -> stops before route
            tg.clickBackButton();
            expect(trace.join(',') === 'B-fallthrough,A', `top false falls through to next interceptor (got ${trace.join(',')})`);

            // Push C (void return counts as handled)
            const popC = tgBridge.navigation.pushBackInterceptor(() => {
                trace.push('C-handled');
            });
            trace.length = 0;
            tg.clickBackButton();
            expect(trace.join(',') === 'C-handled', 'top void interceptor handles back without falling through');

            // Pop C & A (idempotent pop), leaving only B (returns false) -> falls through to route!
            popC();
            popC();
            popA();
            trace.length = 0;
            tg.clickBackButton();
            expect(trace.join(',') === 'B-fallthrough,route', 'unhandled stack falls through to routeBackHandler');

            // Clear all -> BackButton hides
            popB();
            tgBridge.navigation.setRouteBackHandler(null);
            expect(!tg.backButton.visible && !tgBridge.navigation.getBackSnapshot().visible, 'BackButton hides when empty');

            // SettingsButton
            let settingsClicks = 0;
            tgBridge.navigation.setSettingsButton({ visible: true, onClick: () => (settingsClicks += 1) });
            expect(tg.settingsButton.visible, 'SettingsButton shown in TG >= 7.0');
            tg.clickSettingsButton();
            expect(settingsClicks === 1, 'SettingsButton click fires handler');
            tgBridge.navigation.setSettingsButton(null);
            expect(!tg.settingsButton.visible, 'SettingsButton hidden when cleared');

            // openUrl routing in Telegram
            expect(tgBridge.navigation.openUrl('https://t.me/mychat/123') === 'telegram', 'https://t.me routes to openTelegramLink');
            expect(tgBridge.navigation.openUrl('tg://resolve?domain=konbot') === 'telegram', 'tg:// routes to openTelegramLink');
            expect(tg.telegramLinks.length === 2, 'openTelegramLink called twice');

            expect(
                tgBridge.navigation.openUrl('https://docs.example.test/page', { tryInstantView: true }) === 'external',
                'external https routes to openLink'
            );
            expect(tg.externalLinks.length === 1, 'openLink called once');
            expect(tgBridge.navigation.openUrl('javascript:alert(1)') === 'blocked', 'javascript: URL blocked');

            // openTelegramLink throwing falls back to openLink
            const tgThrow = createFakeTelegramHarness({ version: '8.0', openTelegramLinkThrows: true });
            const tgThrowBridge = createTelegramHostBridge(tgThrow.webApp);
            expect(tgThrowBridge.navigation.openUrl('https://t.me/fallback') === 'external', 'throwing openTelegramLink falls back to openLink');

            // Browser openUrl routing
            const browserBridge = createBrowserHostBridge();
            expect(browserBridge.navigation.openUrl('https://t.me/test') === 'window', 'Browser routes t.me to window.open');
            expect(browserBridge.navigation.openUrl('https://example.com') === 'window', 'Browser routes https to window.open');
            expect(
                openedUrls.length === 2 && openedUrls.every((entry) => entry.target === '_blank' && entry.features === 'noopener,noreferrer'),
                'Browser opens links with _blank + noopener,noreferrer'
            );
        });
    })
);

// 7. Actions: MainButton & SecondaryButton single-stack arbitration
results.push(
    await runCase('actions MainButton & SecondaryButton single-stack arbitration push/update/pop restores state', async () => {
        await withDomSandbox({}, () => {
            const tg = createFakeTelegramHarness({ version: '8.0' });
            const tgBridge = createTelegramHostBridge(tg.webApp);

            const clicks: string[] = [];
            tgBridge.actions.setPrimary({ text: '保存设置', onClick: () => clicks.push('base-save') });
            expect(tg.mainButton.visible && tg.mainButton.text === '保存设置', 'base MainButton synced');

            // Overlay #1 pushes destructive primary
            const h1 = tgBridge.actions.pushPrimary({
                text: '确认删除',
                tone: 'destructive',
                onClick: () => clicks.push('overlay-1'),
            });
            expect(tg.mainButton.text === '确认删除', 'overlay #1 takes over MainButton');
            expect(tg.mainButton.clickHandlers.size === 1, 'previous click handler detached (no duplicate listeners)');
            tg.clickMainButton();
            expect(clicks.join(',') === 'overlay-1', 'clicking MainButton fires only active top handler');

            // Overlay #2 pushes loading primary on top of #1
            const h2 = tgBridge.actions.pushPrimary({
                text: '提交中…',
                loading: true,
                enabled: false,
                onClick: () => clicks.push('overlay-2'),
            });
            expect(tg.mainButton.text === '提交中…' && tg.mainButton.progress && !tg.mainButton.enabled, 'overlay #2 applies loading & disabled');

            // Out-of-order pop of middle handle h1 keeps h2 active!
            h1.pop();
            expect(tg.mainButton.text === '提交中…', 'out-of-order middle pop preserves top overlay');

            // Update h2 in place
            h2.update({ text: '完成', enabled: true, loading: false, onClick: () => clicks.push('overlay-2-updated') });
            expect(tg.mainButton.text === '完成' && !tg.mainButton.progress && tg.mainButton.enabled, 'handle.update updates top button');

            // Pop h2 -> cleanly restores base button!
            h2.pop();
            h2.pop();
            clicks.length = 0;
            tg.clickMainButton();
            expect(tg.mainButton.text === '保存设置' && clicks.join(',') === 'base-save', 'pop restores base MainButton & click handler');

            // SecondaryButton position auto-selection (short -> left, >6 chars -> bottom)
            const secShort = tgBridge.actions.pushSecondary({ text: '取消', onClick: () => clicks.push('sec-short') });
            const shortParams = tg.secondaryButton.paramsHistory[tg.secondaryButton.paramsHistory.length - 1];
            expect(tg.secondaryButton.visible && shortParams?.['position'] === 'left', 'short secondary button defaults to left');

            const secLong = tgBridge.actions.pushSecondary({ text: '重置全部已修改配置', onClick: () => clicks.push('sec-long') });
            const longParams = tg.secondaryButton.paramsHistory[tg.secondaryButton.paramsHistory.length - 1];
            expect(longParams?.['position'] === 'bottom', 'long secondary button auto-stacks to bottom');

            secLong.pop();
            expect(tg.secondaryButton.text === '取消', 'popping top secondary restores previous secondary');
            secShort.pop();
            expect(!tg.secondaryButton.visible, 'popping last secondary hides SecondaryButton');

            // Legacy TG 7.0: primaryNative true, secondaryNative false
            const tg70 = createFakeTelegramHarness({ version: '7.0' });
            const tg70Bridge = createTelegramHostBridge(tg70.webApp);
            expect(
                tg70Bridge.actions.getSnapshot().primaryNative === true &&
                    tg70Bridge.actions.getSnapshot().secondaryNative === false,
                'TG 7.0 reports primaryNative=true, secondaryNative=false'
            );
        });
    })
);

// 8. Files, Sharing, Storage, HomeScreen namespaces
results.push(
    await runCase('files, sharing, storage, and homeScreen support TG native + graceful degradation', async () => {
        await withDomSandbox({}, async () => {
            // Telegram 8.0 native paths
            const tg8 = createFakeTelegramHarness({
                version: '8.0',
                downloadAccepted: true,
                shareResult: true,
                homeScreenStatus: 'missed',
            });
            const tg8Bridge = createTelegramHostBridge(tg8.webApp);

            const dlNative = await tg8Bridge.files.download({
                kind: 'signed-url',
                url: 'https://miniapp.example.test/e/tok',
                fileName: 'export.md',
            });
            expect(dlNative.status === 'started' && dlNative.method === 'telegram-native', 'TG 8.0 uses native downloadFile');

            const shareOk = await tg8Bridge.sharing.sharePreparedMessage('prep-123');
            expect(shareOk === 'shared', 'TG 8.0 sharePreparedMessage returns shared');
            expect(tg8Bridge.sharing.openShareUrl('https://t.me/share/url?url=x') === 'telegram', 'TG openShareUrl uses openTelegramLink');

            // CloudStorage write-through & validation
            const saved = await tg8Bridge.storage.writeCloud('kob:v2:conv-view-mode', 'tree');
            // Telegram keys allow only A-Z a-z 0-9 _ -: the logical key maps to a physical one and the value is a { v, t } envelope
            const storedEnvelope: unknown = JSON.parse(tg8.cloudData.get('kob_v2_conv-view-mode') ?? 'null');
            expect(
                saved === true &&
                    typeof storedEnvelope === 'object' &&
                    storedEnvelope !== null &&
                    Reflect.get(storedEnvelope, 'v') === 'tree',
                'TG 6.9+ writes CloudStorage under the Telegram-safe physical key'
            );
            expect(tg8Bridge.storage.readLocal('kob:v2:conv-view-mode') === 'tree', 'writeCloud writes through to localStorage');
            expect((await tg8Bridge.storage.readCloud('kob:v2:conv-view-mode')) === 'tree', 'readCloud retrieves saved value');

            // Rejects oversized value (> 4096 bytes)
            const tooLarge = await tg8Bridge.storage.writeCloud('kob:v2:last-route', 'a'.repeat(4097));
            expect(tooLarge === false, 'writeCloud rejects values exceeding 4096 bytes');
            expect((await tg8Bridge.storage.removeCloud('kob:v2:conv-view-mode')) === true, 'removeCloud removes key');

            // HomeScreen
            expect((await tg8Bridge.homeScreen.checkStatus()) === 'missed', 'TG 8.0 checks homeScreen status');
            tg8Bridge.homeScreen.add();
            expect(tg8.calls.includes('addToHomeScreen'), 'TG 8.0 calls addToHomeScreen');

            // Browser graceful degradation
            const browserBridge = createBrowserHostBridge();
            const dlLink = await browserBridge.files.download({
                kind: 'signed-url',
                url: 'https://miniapp.example.test/e/tok',
                fileName: 'export.md',
            });
            expect(dlLink.status === 'started' && dlLink.method === 'browser-link', 'Browser signed-url uses browser-link');

            const dlBlob = await browserBridge.files.download({
                kind: 'text-blob',
                text: '# Hello',
                fileName: 'note.md',
                mimeType: 'text/markdown',
            });
            expect(dlBlob.status === 'started' && dlBlob.method === 'browser-blob', 'Browser text-blob uses browser-blob');
            expect((await browserBridge.sharing.sharePreparedMessage('prep-123')) === 'unsupported', 'Browser sharePreparedMessage unsupported');
            expect(browserBridge.sharing.openShareUrl('https://t.me/share/url?url=x') === 'window', 'Browser openShareUrl opens window');
            expect((await browserBridge.homeScreen.checkStatus()) === 'unsupported', 'Browser homeScreen unsupported');
            expect((await browserBridge.storage.writeCloud('kob:v2:stats-range', '7d')) === true, 'Browser cloud storage falls back to localStorage');
            expect((await browserBridge.storage.readCloud('kob:v2:stats-range')) === '7d', 'Browser cloud storage reads localStorage');
        });
    })
);

reportResults(results);
