/**
 * Offline tests for Mini App v2 Track 3 (Telegram native enhancements + signed export/share wiring):
 * - CloudStorage: Telegram-safe physical keys (no `:` -> no KEY_INVALID), §4.3 whitelist,
 *   `{ v, t }` envelope with newer-wins hydration, 2048-byte cap, TG < 6.9 / browser local fallback.
 * - files.download: Bot API 8.0 `downloadFile` vs < 8.0 same-origin link fallback.
 * - ExportMenu / WorkspacePanel: exact `/api/downloads/ticket` bodies, native download, quiet cancel,
 *   text Blob + "复制全文" fallback on ticket or host failure.
 * - ShareBar / SharesPage "转发到聊天": prepared-message -> shareMessage outcomes,
 *   503 / unsupported fallback to `t.me/share/url` + copy, revoked shares never forwarded.
 * - SecondaryButton pairing + position rule, SettingsButton route mapping (native + browser header),
 *   home-screen entry visibility (`missed` only) on `/tools`.
 *
 * Run: npx tsx scripts/offline/webapp-v2-native-bridge.mts
 */
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window, type Element as HappyElement, type HTMLDivElement as HappyDivElement } from 'happy-dom';
import { extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { createBrowserHostBridge } from '../../webapp/src-v2/host/browser-bridge.ts';
import { createTelegramHostBridge, resolveSecondaryPosition } from '../../webapp/src-v2/host/telegram-bridge.ts';
import type { DownloadOutcome, DownloadRequest, HostBridge } from '../../webapp/src-v2/host/types.ts';
import {
    CLOUD_ENVELOPE_MAX_BYTES,
    CLOUD_SYNC_KEYS,
    isCloudSyncKey,
    isVersionAtLeast,
    toTelegramCloudKey,
} from '../../webapp/src-v2/shared/index.ts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TELEGRAM_CLOUD_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CHAT_ID = -1001;
const ROOT_ID = 10;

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

interface HostModule {
    readonly HostProvider: unknown;
}

interface ApiModule {
    readonly createPanelApiClient: (options: {
        readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    }) => unknown;
}

interface QueryModule {
    readonly PanelQueryProvider: unknown;
    readonly createPanelQueryClient: (options?: { readonly maxRetries?: number }) => { readonly clear: () => void };
}

interface MemoryRouterLike {
    readonly state: { readonly location: { readonly pathname: string } };
    readonly navigate: (to: string) => Promise<void>;
}

interface AppModule {
    readonly V2App: unknown;
    readonly createV2MemoryRouter: (initialEntries: readonly string[]) => MemoryRouterLike;
}

interface ComponentModule {
    readonly [name: string]: unknown;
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
const copiedTexts: string[] = [];
const openedWindows: string[] = [];
Object.defineProperty(domWindow.navigator, 'clipboard', {
    value: {
        writeText: async (text: string) => {
            copiedTexts.push(text);
        },
    },
    configurable: true,
});
Object.defineProperty(domWindow, 'open', {
    configurable: true,
    writable: true,
    value: (url: string) => {
        openedWindows.push(url);
        return null;
    },
});

const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();
const installGlobal = (key: string, value: unknown): void => {
    if (!previousDescriptors.has(key)) {
        previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};

const globalsToInstall: Record<string, unknown> = {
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
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLAnchorElement: domWindow.HTMLAnchorElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
    HTMLIFrameElement: domWindow.HTMLIFrameElement,
    Node: domWindow.Node,
    Event: domWindow.Event,
    MessageEvent: domWindow.MessageEvent,
    KeyboardEvent: domWindow.KeyboardEvent,
    MouseEvent: domWindow.MouseEvent,
    CustomEvent: domWindow.CustomEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const [key, value] of Object.entries(globalsToInstall)) installGlobal(key, value);

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const importV2 = async <T,>(relPath: string): Promise<T> => {
    const mod: T = await import(pathToFileURL(join(REPOSITORY_ROOT, relPath)).href);
    return mod;
};

const hostMod = await importV2<HostModule>('webapp/src-v2/host/index.ts');
const apiMod = await importV2<ApiModule>('webapp/src-v2/api/index.ts');
const queryMod = await importV2<QueryModule>('webapp/src-v2/query/index.ts');
const appMod = await importV2<AppModule>('webapp/src-v2/app/index.ts');
const exportMenuMod = await importV2<ComponentModule>('webapp/src-v2/features/conversations/export-menu.tsx');
const workspaceMod = await importV2<ComponentModule>('webapp/src-v2/features/conversations/workspace-panel.tsx');
const shareBarMod = await importV2<ComponentModule>('webapp/src-v2/features/conversations/share-bar.tsx');
const homeEntryMod = await importV2<ComponentModule>('webapp/src-v2/features/tools/home-screen-entry.tsx');

// ---------------------------------------------------------------------------
// Fake Telegram WebApp (Bot API surface used by HostBridge)
// ---------------------------------------------------------------------------

interface FakeButtonState {
    visible: boolean;
    text: string;
    readonly params: Record<string, unknown>[];
    readonly handlers: Set<() => void>;
}

interface FakeTelegramConfig {
    readonly version: string;
    readonly downloadAccepted?: boolean;
    readonly downloadThrows?: boolean;
    readonly shareResult?: boolean;
    readonly homeScreenStatus?: string;
    readonly secondaryBgColor?: string;
}

interface FakeTelegram {
    readonly webApp: Record<string, unknown>;
    readonly calls: string[];
    readonly haptics: string[];
    readonly telegramLinks: string[];
    readonly downloads: { readonly url: string; readonly fileName: string }[];
    readonly sharedMessageIds: string[];
    readonly cloudData: Map<string, string>;
    readonly cloudRejectedKeys: string[];
    readonly cloudControl: { holdGets: boolean; failGets: boolean };
    readonly heldCloudGets: (() => void)[];
    readonly settingsButton: FakeButtonState;
    readonly mainButton: FakeButtonState;
    readonly secondaryButton: FakeButtonState;
    readonly emit: (eventType: string, eventData?: unknown) => void;
}

const isStringRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const createFakeTelegram = (config: FakeTelegramConfig): FakeTelegram => {
    const calls: string[] = [];
    const haptics: string[] = [];
    const telegramLinks: string[] = [];
    const downloads: { readonly url: string; readonly fileName: string }[] = [];
    const sharedMessageIds: string[] = [];
    const cloudData = new Map<string, string>();
    const cloudRejectedKeys: string[] = [];
    const cloudControl = { holdGets: false, failGets: false };
    const heldCloudGets: (() => void)[] = [];
    const eventHandlers = new Map<string, Set<(eventData?: unknown) => void>>();

    const makeState = (): FakeButtonState => ({ visible: false, text: '', params: [], handlers: new Set() });
    const settingsButton = makeState();
    const backButton = makeState();
    const mainButton = makeState();
    const secondaryButton = makeState();

    const makeActionButton = (state: FakeButtonState) => ({
        setText: (text: string) => {
            state.text = text;
        },
        setParams: (params: Record<string, unknown>) => {
            state.params.push(params);
            const text = params['text'];
            if (typeof text === 'string') state.text = text;
        },
        show: () => {
            state.visible = true;
        },
        hide: () => {
            state.visible = false;
        },
        enable: () => undefined,
        disable: () => undefined,
        showProgress: () => undefined,
        hideProgress: () => undefined,
        onClick: (handler: () => void) => state.handlers.add(handler),
        offClick: (handler: () => void) => state.handlers.delete(handler),
    });

    const makeSimpleButton = (state: FakeButtonState) => ({
        show: () => {
            state.visible = true;
        },
        hide: () => {
            state.visible = false;
        },
        onClick: (handler: () => void) => state.handlers.add(handler),
        offClick: (handler: () => void) => state.handlers.delete(handler),
    });

    const rejectKey = (key: string, callback: (error: unknown) => void): boolean => {
        if (TELEGRAM_CLOUD_KEY_PATTERN.test(key)) return false;
        cloudRejectedKeys.push(key);
        callback('KEY_INVALID');
        return true;
    };

    const webApp: Record<string, unknown> = {
        initData: 'query_id=AA&auth_date=1700000000&hash=abc123',
        initDataUnsafe: { user: { language_code: 'zh-hans' } },
        version: config.version,
        platform: 'ios',
        isFullscreen: false,
        colorScheme: 'light',
        themeParams: {
            bg_color: '#ffffff',
            secondary_bg_color: config.secondaryBgColor ?? '#f1f1f1',
            button_color: '#2481cc',
            button_text_color: '#ffffff',
        },
        isVersionAtLeast: (minimum: string) => isVersionAtLeast(config.version, minimum),
        ready: () => calls.push('ready'),
        expand: () => calls.push('expand'),
        close: () => calls.push('close'),
        setHeaderColor: () => undefined,
        setBackgroundColor: () => undefined,
        setBottomBarColor: () => undefined,
        enableClosingConfirmation: () => undefined,
        disableClosingConfirmation: () => undefined,
        enableVerticalSwipes: () => calls.push('enableVerticalSwipes'),
        disableVerticalSwipes: () => calls.push('disableVerticalSwipes'),
        onEvent: (eventType: string, handler: (eventData?: unknown) => void) => {
            const handlers = eventHandlers.get(eventType) ?? new Set();
            handlers.add(handler);
            eventHandlers.set(eventType, handlers);
        },
        offEvent: (eventType: string, handler: (eventData?: unknown) => void) => {
            eventHandlers.get(eventType)?.delete(handler);
        },
        openTelegramLink: (url: string) => telegramLinks.push(url),
        openLink: (url: string) => calls.push(`openLink:${url}`),
        showPopup: (_params: unknown, callback?: (buttonId?: string) => void) => callback?.('confirm'),
        showConfirm: (_message: string, callback?: (ok: boolean) => void) => callback?.(true),
        showAlert: (_message: string, callback?: () => void) => callback?.(),
        downloadFile: (params: { url: string; file_name: string }, callback?: (accepted: boolean) => void) => {
            if (config.downloadThrows === true) throw new Error('WebAppDownloadFileParamInvalid');
            downloads.push({ url: params.url, fileName: params.file_name });
            callback?.(config.downloadAccepted ?? true);
        },
        shareMessage: (preparedMessageId: string, callback?: (shared: boolean) => void) => {
            sharedMessageIds.push(preparedMessageId);
            callback?.(config.shareResult ?? true);
        },
        checkHomeScreenStatus: (callback?: (status: string) => void) => {
            callback?.(config.homeScreenStatus ?? 'missed');
        },
        addToHomeScreen: () => calls.push('addToHomeScreen'),
        CloudStorage: {
            getItem: (key: string, callback: (error: unknown, value?: string) => void) => {
                if (rejectKey(key, callback)) return;
                const deliver = (): void => {
                    if (cloudControl.failGets) callback('STORAGE_UNAVAILABLE');
                    else callback(null, cloudData.get(key) ?? '');
                };
                if (cloudControl.holdGets) heldCloudGets.push(deliver);
                else deliver();
            },
            setItem: (key: string, value: string, callback: (error: unknown, stored?: boolean) => void) => {
                if (rejectKey(key, callback)) return;
                if (value.length > 4096) {
                    callback('VALUE_INVALID');
                    return;
                }
                cloudData.set(key, value);
                callback(null, true);
            },
            removeItem: (key: string, callback: (error: unknown, removed?: boolean) => void) => {
                if (rejectKey(key, callback)) return;
                cloudData.delete(key);
                callback(null, true);
            },
        },
        HapticFeedback: {
            notificationOccurred: (type: string) => haptics.push(`notify:${type}`),
            impactOccurred: (style: string) => haptics.push(`impact:${style}`),
            selectionChanged: () => haptics.push('selection'),
        },
        BackButton: makeSimpleButton(backButton),
        SettingsButton: makeSimpleButton(settingsButton),
        MainButton: makeActionButton(mainButton),
        SecondaryButton: makeActionButton(secondaryButton),
    };

    return {
        webApp,
        calls,
        haptics,
        telegramLinks,
        downloads,
        sharedMessageIds,
        cloudData,
        cloudRejectedKeys,
        cloudControl,
        heldCloudGets,
        settingsButton,
        mainButton,
        secondaryButton,
        emit: (eventType, eventData) => {
            if (eventType === 'themeChanged' && isStringRecord(eventData)) webApp['themeParams'] = eventData;
            for (const handler of Array.from(eventHandlers.get(eventType) ?? [])) handler(eventData);
        },
    };
};

const readEnvelope = (raw: string | undefined): { readonly v: unknown; readonly t: unknown } | null => {
    if (raw === undefined) return null;
    const parsed: unknown = JSON.parse(raw);
    return isStringRecord(parsed) ? { v: parsed['v'], t: parsed['t'] } : null;
};

const flushPromises = async (rounds = 4): Promise<void> => {
    for (let index = 0; index < rounds; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
};

// ---------------------------------------------------------------------------
// React / API harness
// ---------------------------------------------------------------------------

interface RecordedRequest {
    readonly method: string;
    readonly url: string;
    readonly body: string | null;
}

type RouteHandler = (request: RecordedRequest) => Response | null;

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const notFound = (): Response => jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);

const createRecordingFetch = (handler: RouteHandler) => {
    const requests: RecordedRequest[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const request: RecordedRequest = {
            method: init?.method ?? 'GET',
            url,
            body: typeof init?.body === 'string' ? init.body : null,
        };
        requests.push(request);
        return handler(request) ?? notFound();
    };
    return { requests, fetchImpl };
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

const findButton = (root: HappyElement, text: string): HappyElement | null =>
    [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === text) ?? null;

interface Mounted {
    readonly container: HappyDivElement;
    readonly dispose: () => Promise<void>;
}

const mountWithProviders = async (
    bridge: HostBridge,
    fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
    element: unknown
): Promise<Mounted> => {
    const api = apiMod.createPanelApiClient({ fetchImpl });
    const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    await React.act(async () => {
        root.render(
            React.createElement(
                hostMod.HostProvider,
                { bridge, autoReady: false, autoStartThemeSync: false },
                React.createElement(queryMod.PanelQueryProvider, { queryClient, api }, element)
            )
        );
    });
    await flushTicks(4);
    return {
        container,
        dispose: async () => {
            await React.act(async () => {
                root.unmount();
            });
            container.remove();
            queryClient.clear();
        },
    };
};

const mountApp = async (
    bridge: HostBridge,
    fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
    initialPath: string
): Promise<Mounted & { readonly router: MemoryRouterLike }> => {
    const api = apiMod.createPanelApiClient({ fetchImpl });
    const queryClient = queryMod.createPanelQueryClient({ maxRetries: 0 });
    const router = appMod.createV2MemoryRouter([initialPath]);
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    await React.act(async () => {
        root.render(
            React.createElement(appMod.V2App, {
                bridge,
                api,
                queryClient,
                router,
                autoReady: false,
                autoStartThemeSync: false,
            })
        );
    });
    await flushTicks(8);
    return {
        container,
        router,
        dispose: async () => {
            await React.act(async () => {
                root.unmount();
            });
            container.remove();
            queryClient.clear();
        },
    };
};

/** Wraps `files.download` to record requests; `stub` may short-circuit DOM link/blob clicks. */
const withRecordedDownloads = (
    bridge: HostBridge,
    stub: (request: DownloadRequest) => DownloadOutcome | null
): { readonly bridge: HostBridge; readonly requests: DownloadRequest[] } => {
    const requests: DownloadRequest[] = [];
    return {
        requests,
        bridge: {
            ...bridge,
            files: {
                download: async (request) => {
                    requests.push(request);
                    return stub(request) ?? bridge.files.download(request);
                },
            },
        },
    };
};

const stubDomDownloads = (request: DownloadRequest): DownloadOutcome | null =>
    request.kind === 'text-blob'
        ? { status: 'started', method: 'browser-blob' }
        : null;

const makeMe = (isOwner = true) => ({
    user: { id: 5001, firstName: 'Yui', lastName: 'Hirasawa', username: 'yui' },
    isOwner,
    authenticatedBy: 'telegram',
    globalDefaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro'],
    chats: [
        {
            chatId: CHAT_ID,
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
});

const TICKET_URL = 'https://miniapp.example.test/e/payload123.sig456';
const TICKET_PATH = '/e/payload123.sig456';

const ticketResponse = (fileName: string, mimeType: string) =>
    jsonResponse({ url: TICKET_URL, path: TICKET_PATH, fileName, mimeType, expiresAt: '2026-12-09T10:02:00.000Z' });

const SHARE_TOKEN = 'ShareTokenAbc_1234567890';
const SHARE_URL = `https://miniapp.example.test/s/${SHARE_TOKEN}`;

const makeShareLink = (overrides: Record<string, unknown> = {}) => ({
    token: SHARE_TOKEN,
    url: SHARE_URL,
    kind: 'conversation',
    chatId: CHAT_ID,
    firstMessageId: null,
    rootId: ROOT_ID,
    versionId: null,
    createdAt: '2026-12-08T08:00:00.000Z',
    createdBy: 5001,
    source: 'user',
    revokedAt: null,
    canRevoke: true,
    viewCount: 3,
    lastViewedAt: null,
    previewWidth: null,
    previewHeight: null,
    ...overrides,
});

const results: CaseResult[] = [];

try {
    // 1. Shared helpers: physical key mapping + whitelist
    results.push(
        await runCase('CloudStorage logical keys map to Telegram-safe physical keys; §4.3 whitelist is strict', () => {
            expect(toTelegramCloudKey('kob:v2:conv-view-mode') === 'kob_v2_conv-view-mode', 'replaces ":" with "_"');
            expect(
                CLOUD_SYNC_KEYS.every((key) => TELEGRAM_CLOUD_KEY_PATTERN.test(toTelegramCloudKey(key))),
                'every whitelisted key maps to A-Z a-z 0-9 _ - (1-128 chars)'
            );
            expect(CLOUD_SYNC_KEYS.length === 6, 'exactly the six §4.3 keys are whitelisted');
            expect(
                isCloudSyncKey('kob:v2:pinned-chats') &&
                    isCloudSyncKey('kob:v2:last-route') &&
                    !isCloudSyncKey('kob:v2:addendum-draft:1') &&
                    !isCloudSyncKey('kob:v2:issue-draft:1') &&
                    !isCloudSyncKey('kob:v2:tools:md-draft-v1'),
                'drafts and other kob:v2 keys stay off the cloud path'
            );
            expect(toTelegramCloudKey(`kob:v2:${'x'.repeat(200)}`).length === 128, 'physical key is capped at 128 chars');
        })
    );

    // 2. TG 8.0 cloud writes: envelope under physical key, local plain value, whitelist, size cap
    results.push(
        await runCase('TG >= 6.9 writeCloud stores a { v, t } envelope under the physical key; non-whitelisted keys stay local', async () => {
            domWindow.localStorage.clear();
            const tg = createFakeTelegram({ version: '8.0' });
            const bridge = createTelegramHostBridge(tg.webApp);
            expect(bridge.capabilities.cloudStorage, 'TG 8.0 reports cloudStorage capability');

            const saved = await bridge.storage.writeCloud('kob:v2:conv-view-mode', 'flat');
            expect(saved === true, 'writeCloud resolves true');
            expect(tg.cloudRejectedKeys.length === 0, `Telegram rejected no key (got ${tg.cloudRejectedKeys.join(',')})`);
            expect(![...tg.cloudData.keys()].some((key) => key.includes(':')), 'no physical key contains ":"');
            const envelope = readEnvelope(tg.cloudData.get('kob_v2_conv-view-mode'));
            expect(envelope?.v === 'flat' && typeof envelope.t === 'number', 'cloud value is a { v, t } envelope');
            expect(bridge.storage.readLocal('kob:v2:conv-view-mode') === 'flat', 'localStorage keeps the plain value under the logical key');
            expect((await bridge.storage.readCloud('kob:v2:conv-view-mode')) === 'flat', 'readCloud returns the plain string');

            const draftSaved = await bridge.storage.writeCloud('kob:v2:addendum-draft:42', 'draft text');
            expect(draftSaved === true, 'non-whitelisted kob:v2 key still saves locally');
            expect(tg.cloudData.size === 1, 'non-whitelisted key never reaches CloudStorage');
            expect((await bridge.storage.readCloud('kob:v2:addendum-draft:42')) === 'draft text', 'non-whitelisted readCloud reads local');

            const tooLarge = await bridge.storage.writeCloud('kob:v2:pinned-chats', 'a'.repeat(CLOUD_ENVELOPE_MAX_BYTES));
            expect(tooLarge === false, 'envelope above 2048 bytes is rejected');
            const tooLargeHan = await bridge.storage.writeCloud('kob:v2:pinned-chats', '轻'.repeat(700));
            expect(tooLargeHan === false, 'byte (not char) length is enforced for CJK values');
            expect(bridge.storage.readLocal('kob:v2:pinned-chats') === null && !tg.cloudData.has('kob_v2_pinned-chats'), 'rejected write leaves no trace');
            const fits = await bridge.storage.writeCloud('kob:v2:pinned-chats', JSON.stringify(Array.from({ length: 10 }, (_, index) => -1000000000000 - index)));
            expect(fits === true, 'ten pinned chat ids fit within the envelope cap');

            expect((await bridge.storage.removeCloud('kob:v2:conv-view-mode')) === true, 'removeCloud succeeds');
            expect(!tg.cloudData.has('kob_v2_conv-view-mode') && bridge.storage.readLocal('kob:v2:conv-view-mode') === null, 'removeCloud clears cloud and local');
        })
    );

    // 3. Newer-wins hydration
    results.push(
        await runCase('readCloud hydrates newer cloud values into local, keeps newer local values, survives errors and races', async () => {
            domWindow.localStorage.clear();
            const tg = createFakeTelegram({ version: '7.0' });
            const bridge = createTelegramHostBridge(tg.webApp);

            // Cloud newer than local -> cloud wins and is written back to local
            domWindow.localStorage.setItem('kob:v2:stats-range', '7d');
            domWindow.localStorage.setItem('kob:v2:stats-range#updatedAt', '1000');
            tg.cloudData.set('kob_v2_stats-range', JSON.stringify({ v: '30d', t: 2000 }));
            expect((await bridge.storage.readCloud('kob:v2:stats-range')) === '30d', 'newer cloud value wins');
            expect(bridge.storage.readLocal('kob:v2:stats-range') === '30d', 'newer cloud value is merged back to local');

            // Local newer than cloud -> local kept and pushed back to cloud
            domWindow.localStorage.setItem('kob:v2:conv-view-mode', 'flat');
            domWindow.localStorage.setItem('kob:v2:conv-view-mode#updatedAt', '5000');
            tg.cloudData.set('kob_v2_conv-view-mode', JSON.stringify({ v: 'tree', t: 3000 }));
            expect((await bridge.storage.readCloud('kob:v2:conv-view-mode')) === 'flat', 'newer local value wins');
            await flushPromises();
            const pushed = readEnvelope(tg.cloudData.get('kob_v2_conv-view-mode'));
            expect(pushed?.v === 'flat' && pushed.t === 5000, 'newer local value is pushed back to CloudStorage');

            // Legacy local value without a stamp -> any cloud copy is newer
            domWindow.localStorage.setItem('kob:v2:last-route', '/old');
            tg.cloudData.set('kob_v2_last-route', JSON.stringify({ v: '/c/-1001', t: 10 }));
            expect((await bridge.storage.readCloud('kob:v2:last-route')) === '/c/-1001', 'unstamped legacy local loses to cloud');

            // Missing / invalid cloud value -> local unchanged
            domWindow.localStorage.setItem('kob:v2:tools-md-pref', 'forward');
            tg.cloudData.set('kob_v2_tools-md-pref', 'not-json');
            expect((await bridge.storage.readCloud('kob:v2:tools-md-pref')) === 'forward', 'invalid cloud envelope is ignored');

            // Cloud read error -> local value
            tg.cloudControl.failGets = true;
            expect((await bridge.storage.readCloud('kob:v2:stats-range')) === '30d', 'cloud read error falls back to local');
            tg.cloudControl.failGets = false;

            // Race: a write made while hydration is in flight is never clobbered
            domWindow.localStorage.removeItem('kob:v2:tool-groups-collapsed');
            tg.cloudData.set('kob_v2_tool-groups-collapsed', JSON.stringify({ v: 'old', t: 1 }));
            tg.cloudControl.holdGets = true;
            const pendingRead = bridge.storage.readCloud('kob:v2:tool-groups-collapsed');
            await bridge.storage.writeCloud('kob:v2:tool-groups-collapsed', 'new');
            tg.cloudControl.holdGets = false;
            const held = tg.heldCloudGets.splice(0);
            expect(held.length === 1, 'hydration read was in flight');
            for (const deliver of held) deliver();
            expect((await pendingRead) === 'new', 'in-flight hydration keeps the newer local write');
            expect(bridge.storage.readLocal('kob:v2:tool-groups-collapsed') === 'new', 'local value not clobbered by older cloud copy');
            expect(tg.cloudRejectedKeys.length === 0, 'no KEY_INVALID during hydration');
        })
    );

    // 4. Old clients and browser: local-only fallback
    results.push(
        await runCase('TG < 6.9 and browser keep cloud APIs working local-only', async () => {
            domWindow.localStorage.clear();
            const tg64 = createFakeTelegram({ version: '6.4' });
            const bridge64 = createTelegramHostBridge(tg64.webApp);
            expect(!bridge64.capabilities.cloudStorage, 'TG 6.4 has no cloudStorage capability');
            expect((await bridge64.storage.writeCloud('kob:v2:stats-range', '90d')) === true, 'TG 6.4 writeCloud saves locally');
            expect(tg64.cloudData.size === 0, 'TG 6.4 never touches CloudStorage');
            expect((await bridge64.storage.readCloud('kob:v2:stats-range')) === '90d', 'TG 6.4 readCloud reads local');

            domWindow.localStorage.clear();
            const browser = createBrowserHostBridge();
            expect((await browser.storage.writeCloud('kob:v2:conv-view-mode', 'tree')) === true, 'browser writeCloud saves locally');
            expect((await browser.storage.readCloud('kob:v2:conv-view-mode')) === 'tree', 'browser readCloud reads local');
            expect((await browser.storage.writeCloud('kob:v2:last-route', 'x'.repeat(4097))) === false, 'browser enforces the same size cap');
        })
    );

    // 5. Native downloadFile vs link fallback
    results.push(
        await runCase('files.download uses downloadFile on TG >= 8.0 and a link download below 8.0', async () => {
            const tg8 = createFakeTelegram({ version: '8.0' });
            const bridge8 = createTelegramHostBridge(tg8.webApp);
            const started = await bridge8.files.download({ kind: 'signed-url', url: TICKET_URL, fileName: 'conversation.md' });
            expect(started.status === 'started' && started.method === 'telegram-native', 'TG 8.0 starts a native download');
            expect(tg8.downloads[0]?.url === TICKET_URL && tg8.downloads[0]?.fileName === 'conversation.md', 'downloadFile receives { url, file_name }');

            const declinedTg = createFakeTelegram({ version: '8.0', downloadAccepted: false });
            const declined = await createTelegramHostBridge(declinedTg.webApp).files.download({
                kind: 'signed-url',
                url: TICKET_URL,
                fileName: 'conversation.md',
            });
            expect(declined.status === 'cancelled', 'declining the native popup reports cancelled');

            const throwingTg = createFakeTelegram({ version: '8.0', downloadThrows: true });
            const thrown = await createTelegramHostBridge(throwingTg.webApp).files.download({
                kind: 'signed-url',
                url: TICKET_URL,
                fileName: 'conversation.md',
            });
            expect(thrown.status === 'started' && thrown.method === 'browser-link', 'throwing downloadFile falls back to a link');

            const tg710 = createFakeTelegram({ version: '7.10' });
            const bridge710 = createTelegramHostBridge(tg710.webApp);
            expect(!bridge710.capabilities.nativeDownloadFile, 'TG 7.10 has no native downloadFile');
            const linked = await bridge710.files.download({ kind: 'signed-url', url: TICKET_URL, fileName: 'conversation.md' });
            expect(linked.status === 'started' && linked.method === 'browser-link', 'TG 7.10 uses the link download');
            expect(tg710.downloads.length === 0, 'TG 7.10 never calls downloadFile');
        })
    );

    // 6. SecondaryButton pairing + position + theme sync
    results.push(
        await runCase('SecondaryButton pairs with MainButton only, picks left/bottom by Han width, re-syncs theme colors', async () => {
            expect(resolveSecondaryPosition('取消') === 'left', '2 Han chars -> left');
            expect(resolveSecondaryPosition('退出多选') === 'left', '4 Han chars -> left');
            expect(resolveSecondaryPosition('重置修改内容') === 'left', 'exactly 6 Han chars -> left');
            expect(resolveSecondaryPosition('重置全部已修改配置') === 'bottom', '9 Han chars -> bottom');
            expect(resolveSecondaryPosition('Cancel') === 'left', 'short Latin label counts half width -> left');
            expect(resolveSecondaryPosition('Reset all changes') === 'bottom', 'long Latin label -> bottom');

            const tg = createFakeTelegram({ version: '8.0' });
            const bridge = createTelegramHostBridge(tg.webApp);
            const stopTheme = bridge.theme.startSync();
            const secondary = bridge.actions.pushSecondary({ text: '重置修改', onClick: () => undefined });
            expect(!tg.secondaryButton.visible && bridge.actions.getSnapshot().secondary === null, 'secondary alone stays hidden');

            const primary = bridge.actions.pushPrimary({ text: '保存', onClick: () => undefined });
            const lastParams = tg.secondaryButton.params.at(-1);
            expect(tg.secondaryButton.visible && tg.mainButton.visible, 'secondary shows once primary is visible');
            expect(lastParams?.['position'] === 'left', 'short secondary defaults to left');
            expect(lastParams?.['color'] === '#f1f1f1' && lastParams['text_color'] === '#2481cc', 'secondary uses theme secondary_bg / button colors');

            secondary.update({ text: '放弃全部修改并返回', onClick: () => undefined });
            expect(tg.secondaryButton.params.at(-1)?.['position'] === 'bottom', 'long secondary moves to bottom');
            secondary.update({ text: '放弃全部修改并返回', position: 'left', onClick: () => undefined });
            expect(tg.secondaryButton.params.at(-1)?.['position'] === 'left', 'explicit position wins');

            tg.emit('themeChanged', { bg_color: '#111111', secondary_bg_color: '#222222', button_color: '#3390ec' });
            expect(tg.secondaryButton.params.at(-1)?.['color'] === '#222222', 'themeChanged re-syncs secondary color');

            primary.pop();
            expect(!tg.secondaryButton.visible && !tg.mainButton.visible, 'popping primary hides the paired secondary');
            secondary.pop();
            stopTheme();

            const tg70 = createFakeTelegram({ version: '7.0' });
            const bridge70 = createTelegramHostBridge(tg70.webApp);
            expect(!bridge70.actions.getSnapshot().secondaryNative, 'TG 7.0 renders secondary in DOM (not native)');
        })
    );

    // 7. Home screen bridge + entry visibility
    results.push(
        await runCase('home-screen entry renders only for status "missed" and hides after homeScreenAdded', async () => {
            const tg8 = createFakeTelegram({ version: '8.0', homeScreenStatus: 'missed' });
            const bridge8 = createTelegramHostBridge(tg8.webApp);
            const statuses: string[] = [];
            const unsubscribe = bridge8.homeScreen.subscribe((status) => statuses.push(status));
            tg8.emit('homeScreenChecked', { status: 'added' });
            tg8.emit('homeScreenAdded');
            unsubscribe();
            tg8.emit('homeScreenAdded');
            expect(statuses.join(',') === 'added,added', `subscribe maps Telegram events (got ${statuses.join(',')})`);

            const missed = await mountWithProviders(bridge8, createRecordingFetch(() => null).fetchImpl, React.createElement(homeEntryMod['HomeScreenEntry']));
            try {
                const entry = missed.container.querySelector('[data-testid="home-screen-entry"]');
                expect(entry !== null, 'missed -> entry visible');
                const addButton = findButton(missed.container, '添加到手机桌面');
                if (addButton !== null) await clickElement(addButton);
                expect(tg8.calls.includes('addToHomeScreen'), 'clicking calls addToHomeScreen');
                expect(tg8.haptics.includes('impact:light'), 'add uses light impact haptic');
                await React.act(async () => {
                    tg8.emit('homeScreenAdded');
                });
                expect(missed.container.querySelector('[data-testid="home-screen-entry"]') === null, 'homeScreenAdded hides the entry');
            } finally {
                await missed.dispose();
            }

            const hiddenCases: { readonly label: string; readonly bridge: HostBridge }[] = [
                { label: 'added', bridge: createTelegramHostBridge(createFakeTelegram({ version: '8.0', homeScreenStatus: 'added' }).webApp) },
                { label: 'unsupported', bridge: createTelegramHostBridge(createFakeTelegram({ version: '8.0', homeScreenStatus: 'unsupported' }).webApp) },
                { label: 'TG 7.10', bridge: createTelegramHostBridge(createFakeTelegram({ version: '7.10' }).webApp) },
                { label: 'browser', bridge: createBrowserHostBridge() },
            ];
            for (const hiddenCase of hiddenCases) {
                const mounted = await mountWithProviders(
                    hiddenCase.bridge,
                    createRecordingFetch(() => null).fetchImpl,
                    React.createElement(homeEntryMod['HomeScreenEntry'])
                );
                try {
                    expect(mounted.container.querySelector('[data-testid="home-screen-entry"]') === null, `${hiddenCase.label} -> entry hidden`);
                } finally {
                    await mounted.dispose();
                }
            }
        })
    );

    // 8. ExportMenu: ticket -> native download / cancel / fallbacks
    results.push(
        await runCase('ExportMenu requests an exact conv-export ticket, downloads natively, and falls back to text + copy', async () => {
            const exportMarkdown = '# Exported conversation\n\nhello';
            const exportResponse = () =>
                new Response(exportMarkdown, {
                    status: 200,
                    headers: {
                        'Content-Type': 'text/markdown; charset=utf-8',
                        'Content-Disposition': 'attachment; filename="conversation--1001-10.md"',
                    },
                });
            const exportPath = `/api/chats/${CHAT_ID}/conversations/${ROOT_ID}/export?format=md`;
            const menuElement = React.createElement(exportMenuMod['ExportMenu'], { chatId: CHAT_ID, rootId: ROOT_ID, onClose: () => undefined });

            // a) TG 8.0 native
            const tg = createFakeTelegram({ version: '8.0' });
            const nativeFetch = createRecordingFetch((request) => {
                if (request.url === '/api/downloads/ticket' && request.method === 'POST') {
                    return ticketResponse('conversation--1001-10.md', 'text/markdown; charset=utf-8');
                }
                return request.url === exportPath ? exportResponse() : null;
            });
            const nativeMount = await mountWithProviders(createTelegramHostBridge(tg.webApp), nativeFetch.fetchImpl, menuElement);
            try {
                const mdButton = findButton(nativeMount.container, '导出 Markdown');
                if (mdButton !== null) await clickElement(mdButton);
                await flushTicks(4);
                const ticketRequest = nativeFetch.requests.find((request) => request.url === '/api/downloads/ticket');
                expect(
                    ticketRequest?.body === JSON.stringify({ kind: 'conv-export', chatId: CHAT_ID, rootId: ROOT_ID, format: 'md' }),
                    `ticket body is exact (got ${ticketRequest?.body ?? 'none'})`
                );
                expect(tg.downloads[0]?.url === TICKET_URL && tg.downloads[0]?.fileName === 'conversation--1001-10.md', 'native downloadFile gets the absolute ticket URL');
                expect(!nativeFetch.requests.some((request) => request.url === exportPath), 'native path never fetches the export text');
                expect((nativeMount.container.textContent ?? '').includes('已开始下载 conversation--1001-10.md'), 'shows the started notice');
                expect(tg.haptics.includes('notify:success'), 'success haptic on start');

                // Lazy "复制全文" after a signed download
                copiedTexts.length = 0;
                const copyButton = findButton(nativeMount.container, '复制全文');
                if (copyButton !== null) await clickElement(copyButton);
                await flushTicks(4);
                expect(copiedTexts.includes(exportMarkdown), 'copy fetches the export text lazily and copies it');
            } finally {
                await nativeMount.dispose();
            }

            // b) TG 8.0 user declines -> quiet
            const declinedTg = createFakeTelegram({ version: '8.0', downloadAccepted: false });
            const declinedFetch = createRecordingFetch((request) =>
                request.url === '/api/downloads/ticket' ? ticketResponse('conversation--1001-10.json', 'application/json') : null
            );
            const declinedMount = await mountWithProviders(createTelegramHostBridge(declinedTg.webApp), declinedFetch.fetchImpl, menuElement);
            try {
                const jsonButton = findButton(declinedMount.container, '导出 JSON');
                if (jsonButton !== null) await clickElement(jsonButton);
                await flushTicks(4);
                const body = declinedFetch.requests.find((request) => request.url === '/api/downloads/ticket')?.body;
                expect(body === JSON.stringify({ kind: 'conv-export', chatId: CHAT_ID, rootId: ROOT_ID, format: 'json' }), 'json ticket body is exact');
                const text = declinedMount.container.textContent ?? '';
                expect(!text.includes('已开始下载') && !text.includes('已生成') && declinedMount.container.querySelector('p[class="errorText"]') === null, 'cancel shows nothing');
                expect(!declinedTg.haptics.some((item) => item.startsWith('notify:')), 'cancel triggers no notification haptic');
                expect(!declinedFetch.requests.some((request) => request.url.includes('/export?')), 'cancel does not fall back to text export');
            } finally {
                await declinedMount.dispose();
            }

            // c) Ticket failure (503) -> text export + Blob + copy bar
            const failTg = createFakeTelegram({ version: '8.0' });
            const failedTicket = withRecordedDownloads(createTelegramHostBridge(failTg.webApp), stubDomDownloads);
            const failFetch = createRecordingFetch((request) => {
                if (request.url === '/api/downloads/ticket') {
                    return jsonResponse({ error: { code: 'internal', message: 'down' } }, 503);
                }
                return request.url === exportPath ? exportResponse() : null;
            });
            const failMount = await mountWithProviders(failedTicket.bridge, failFetch.fetchImpl, menuElement);
            try {
                const mdButton = findButton(failMount.container, '导出 Markdown');
                if (mdButton !== null) await clickElement(mdButton);
                await flushTicks(6);
                expect(failFetch.requests.some((request) => request.url === exportPath), 'ticket failure falls back to GET export');
                const blob = failedTicket.requests.find((request) => request.kind === 'text-blob');
                expect(blob?.kind === 'text-blob' && blob.text === exportMarkdown, 'fallback downloads the text as a Blob');
                expect(failTg.downloads.length === 0, 'no native download when the ticket failed');
                expect((failMount.container.textContent ?? '').includes('已生成'), 'shows the copy-all bar');
                copiedTexts.length = 0;
                const copyButton = findButton(failMount.container, '复制全文');
                if (copyButton !== null) await clickElement(copyButton);
                await flushTicks(2);
                expect(copiedTexts.includes(exportMarkdown), 'copy-all copies the fallback text');
            } finally {
                await failMount.dispose();
            }

            // d) Browser: same-origin path + failed host download -> text fallback
            const browserDownloads = withRecordedDownloads(createBrowserHostBridge(), (request) =>
                request.kind === 'signed-url' ? { status: 'failed', fallbackCopyRecommended: false } : stubDomDownloads(request)
            );
            const browserFetch = createRecordingFetch((request) => {
                if (request.url === '/api/downloads/ticket') return ticketResponse('conversation--1001-10.md', 'text/markdown');
                return request.url === exportPath ? exportResponse() : null;
            });
            const browserMount = await mountWithProviders(browserDownloads.bridge, browserFetch.fetchImpl, menuElement);
            try {
                const mdButton = findButton(browserMount.container, '导出 Markdown');
                if (mdButton !== null) await clickElement(mdButton);
                await flushTicks(6);
                const signed = browserDownloads.requests.find((request) => request.kind === 'signed-url');
                expect(signed?.kind === 'signed-url' && signed.url === TICKET_PATH, 'browser link uses the same-origin /e/ path');
                expect(browserDownloads.requests.some((request) => request.kind === 'text-blob'), 'failed host download falls back to the text Blob');
                expect((browserMount.container.textContent ?? '').includes('已生成'), 'failed host download shows the copy-all bar');
            } finally {
                await browserMount.dispose();
            }
        })
    );

    // 9. WorkspacePanel: workspace-file ticket + fallback
    results.push(
        await runCase('WorkspacePanel downloads files through a workspace-file ticket and falls back to the preview Blob', async () => {
            const filePath = 'notes/plan.md';
            const workspaceBody = {
                chatId: CHAT_ID,
                rootId: ROOT_ID,
                files: [
                    {
                        path: filePath,
                        sizeBytes: 64,
                        summary: '计划',
                        mimeType: 'text/markdown',
                        updatedAt: '2026-12-08T09:00:00.000Z',
                        isHandoff: false,
                    },
                ],
                handoff: null,
                quota: { fileCount: 1, maxFiles: 50, totalBytes: 64, maxConversationBytes: 1048576, maxFileBytes: 262144 },
                canDelete: true,
            };
            const previewBody = {
                path: filePath,
                mimeType: 'text/markdown',
                sizeBytes: 64,
                updatedAt: '2026-12-08T09:00:00.000Z',
                content: '# Plan\n\n- step one',
                truncated: false,
                lineCount: 3,
            };
            const workspaceHandler = (ticketOk: boolean): RouteHandler => (request) => {
                if (request.url === `/api/chats/${CHAT_ID}/conversations/${ROOT_ID}/workspace`) return jsonResponse(workspaceBody);
                if (request.url.startsWith(`/api/chats/${CHAT_ID}/conversations/${ROOT_ID}/workspace/file?`)) return jsonResponse(previewBody);
                if (request.url === '/api/downloads/ticket') {
                    return ticketOk ? ticketResponse('plan.md', 'text/markdown') : jsonResponse({ error: { code: 'forbidden', message: 'no' } }, 403);
                }
                return null;
            };
            const panelElement = React.createElement(workspaceMod['WorkspacePanel'], { chatId: CHAT_ID, rootId: ROOT_ID, member: true });

            const tg = createFakeTelegram({ version: '8.0' });
            const nativeFetch = createRecordingFetch(workspaceHandler(true));
            const nativeMount = await mountWithProviders(createTelegramHostBridge(tg.webApp), nativeFetch.fetchImpl, panelElement);
            try {
                const downloadButton = findButton(nativeMount.container, '下载');
                expect(downloadButton !== null, 'renders the download button');
                if (downloadButton !== null) await clickElement(downloadButton);
                await flushTicks(4);
                const body = nativeFetch.requests.find((request) => request.url === '/api/downloads/ticket')?.body;
                expect(
                    body === JSON.stringify({ kind: 'workspace-file', chatId: CHAT_ID, rootId: ROOT_ID, path: filePath }),
                    `workspace ticket body is exact (got ${body ?? 'none'})`
                );
                expect(tg.downloads[0]?.url === TICKET_URL && tg.downloads[0]?.fileName === 'plan.md', 'native downloadFile with ticket file name');
                expect(tg.haptics.includes('notify:success'), 'success haptic');
            } finally {
                await nativeMount.dispose();
            }

            const fallbackTg = createFakeTelegram({ version: '8.0' });
            const fallback = withRecordedDownloads(createTelegramHostBridge(fallbackTg.webApp), stubDomDownloads);
            const fallbackFetch = createRecordingFetch(workspaceHandler(false));
            const fallbackMount = await mountWithProviders(fallback.bridge, fallbackFetch.fetchImpl, panelElement);
            try {
                const downloadButton = findButton(fallbackMount.container, '下载');
                if (downloadButton !== null) await clickElement(downloadButton);
                await flushTicks(4);
                const blob = fallback.requests.find((request) => request.kind === 'text-blob');
                expect(blob?.kind === 'text-blob' && blob.text === previewBody.content && blob.fileName === 'plan.md', 'ticket failure saves the preview text');
                expect(fallbackTg.downloads.length === 0, 'no native download on ticket failure');
            } finally {
                await fallbackMount.dispose();
            }
        })
    );

    // 10. ShareBar "转发到聊天"
    results.push(
        await runCase('ShareBar forwards via prepared-message + shareMessage and falls back to t.me/share/url + copy', async () => {
            const shareLookupPath = `/api/shares?kind=conversation&chatId=${CHAT_ID}&rootId=${ROOT_ID}`;
            const preparedPath = `/api/shares/${SHARE_TOKEN}/prepared-message`;
            const barElement = React.createElement(shareBarMod['ShareBar'], {
                target: { kind: 'conversation', chatId: CHAT_ID, rootId: ROOT_ID },
                chatName: '轻音部主群',
                versionLabel: null,
                confirmMessage: null,
            });
            const shareHandler = (prepared: () => Response): RouteHandler => (request) => {
                if (request.url === shareLookupPath) return jsonResponse({ share: makeShareLink() });
                if (request.url === preparedPath && request.method === 'POST') return prepared();
                return null;
            };
            const expectedShareUrl = `https://t.me/share/url?url=${encodeURIComponent(SHARE_URL)}&text=${encodeURIComponent('来自 轻音部主群 的对话分享')}`;

            const runForward = async (bridge: HostBridge, prepared: () => Response) => {
                const recording = createRecordingFetch(shareHandler(prepared));
                const mounted = await mountWithProviders(bridge, recording.fetchImpl, barElement);
                const forwardButton = findButton(mounted.container, '转发到聊天');
                if (forwardButton !== null) await clickElement(forwardButton);
                await flushTicks(4);
                return { mounted, recording, found: forwardButton !== null };
            };

            // shared
            const sharedTg = createFakeTelegram({ version: '8.0', shareResult: true });
            const shared = await runForward(createTelegramHostBridge(sharedTg.webApp), () =>
                jsonResponse({ preparedMessageId: 'prep-001', expiresAt: '2026-12-10T00:00:00.000Z' })
            );
            try {
                expect(shared.found, 'renders 转发到聊天 for an active share');
                expect(shared.recording.requests.some((request) => request.url === preparedPath && request.method === 'POST'), 'POSTs prepared-message');
                expect(sharedTg.sharedMessageIds.join(',') === 'prep-001', 'calls shareMessage with the prepared id');
                expect(sharedTg.haptics.includes('notify:success'), 'success haptic when shared');
                expect(sharedTg.telegramLinks.length === 0, 'no t.me fallback when shared');
            } finally {
                await shared.mounted.dispose();
            }

            // cancelled
            const cancelTg = createFakeTelegram({ version: '8.0', shareResult: false });
            copiedTexts.length = 0;
            const cancelled = await runForward(createTelegramHostBridge(cancelTg.webApp), () =>
                jsonResponse({ preparedMessageId: 'prep-002', expiresAt: '2026-12-10T00:00:00.000Z' })
            );
            try {
                expect(cancelTg.sharedMessageIds.join(',') === 'prep-002', 'shareMessage invoked');
                expect(cancelTg.telegramLinks.length === 0 && copiedTexts.length === 0, 'cancel stays quiet (no fallback, no copy)');
                expect(!cancelTg.haptics.some((item) => item.startsWith('notify:')), 'cancel has no notification haptic');
            } finally {
                await cancelled.mounted.dispose();
            }

            // 503 upstream_unavailable -> fallback
            const upstreamTg = createFakeTelegram({ version: '8.0' });
            copiedTexts.length = 0;
            const upstream = await runForward(createTelegramHostBridge(upstreamTg.webApp), () =>
                jsonResponse(
                    { error: { code: 'internal', message: '暂时无法生成原生转发卡片，请使用链接复制', detailCode: 'upstream_unavailable' } },
                    503
                )
            );
            try {
                expect(upstreamTg.sharedMessageIds.length === 0, '503 never calls shareMessage');
                expect(upstreamTg.telegramLinks[0] === expectedShareUrl, `503 opens t.me/share/url (got ${upstreamTg.telegramLinks[0] ?? 'none'})`);
                expect(copiedTexts.includes(SHARE_URL), '503 copies the share link');
                expect(findButton(upstream.mounted.container, '已复制') !== null, 'copy button reflects the copied link');
            } finally {
                await upstream.mounted.dispose();
            }

            // 404 (revoked meanwhile) -> no link handed out
            const goneTg = createFakeTelegram({ version: '8.0' });
            const gone = await runForward(createTelegramHostBridge(goneTg.webApp), () =>
                jsonResponse({ error: { code: 'not_found', message: '分享链接不存在或已撤销' } }, 404)
            );
            try {
                expect(goneTg.telegramLinks.length === 0, '404 does not open the share page');
                expect((gone.mounted.container.textContent ?? '').includes('分享链接不存在或已撤销'), '404 shows the revoked message');
            } finally {
                await gone.mounted.dispose();
            }

            // Browser (unsupported) -> no prepared-message request, window fallback
            openedWindows.length = 0;
            copiedTexts.length = 0;
            const browser = await runForward(createBrowserHostBridge(), () => jsonResponse({ preparedMessageId: 'never' }));
            try {
                expect(!browser.recording.requests.some((request) => request.url === preparedPath), 'browser skips prepared-message');
                expect(openedWindows.includes(expectedShareUrl), 'browser opens t.me/share/url in a window');
                expect(copiedTexts.includes(SHARE_URL), 'browser copies the link');
                expect((browser.mounted.container.textContent ?? '').includes('当前客户端没有 Telegram 分享面板'), 'browser shows the no-share-panel hint');
            } finally {
                await browser.mounted.dispose();
            }

            // Revoked lookup -> no forward button
            const revokedTg = createFakeTelegram({ version: '8.0' });
            const revokedFetch = createRecordingFetch((request) =>
                request.url === shareLookupPath ? jsonResponse({ share: makeShareLink({ revokedAt: '2026-12-08T09:00:00.000Z' }) }) : null
            );
            const revokedMount = await mountWithProviders(createTelegramHostBridge(revokedTg.webApp), revokedFetch.fetchImpl, barElement);
            try {
                expect(findButton(revokedMount.container, '转发到聊天') === null, 'revoked share offers no forward button');
            } finally {
                await revokedMount.dispose();
            }
        })
    );

    // 11. SharesPage "转发到聊天"
    results.push(
        await runCase('SharesPage forwards active shares natively, falls back on 503, and hides forward for revoked shares', async () => {
            const activeToken = 'ActiveToken_1234567890123';
            const revokedToken = 'RevokedToken_123456789012';
            const listItem = (token: string, revokedAt: string | null) => ({
                ...makeShareLink({ token, url: `https://miniapp.example.test/s/${token}`, revokedAt, kind: 'reply', firstMessageId: 4001, rootId: null, versionId: 1 }),
                id: revokedAt === null ? 2 : 1,
                chatTitle: '轻音部主群',
                chatType: 'supergroup',
                createdByName: 'Yui Hirasawa',
                lastViewedAt: null,
                targetLabel: revokedAt === null ? '回复 #4001 (v1)' : '回复 #3001 (v1)',
            });
            let preparedStatus = 200;
            const tg = createFakeTelegram({ version: '8.0', shareResult: true });
            const recording = createRecordingFetch((request) => {
                if (request.url.endsWith('/api/me')) return jsonResponse(makeMe());
                if (request.url.startsWith('/api/shares/list')) {
                    return jsonResponse({
                        shares: [listItem(activeToken, null), listItem(revokedToken, '2026-12-08T09:00:00.000Z')],
                        nextBeforeId: null,
                        summary: { activeCount: 1, totalViews: 6 },
                    });
                }
                if (request.url === `/api/shares/${activeToken}/prepared-message`) {
                    return preparedStatus === 200
                        ? jsonResponse({ preparedMessageId: 'prep-list', expiresAt: '2026-12-10T00:00:00.000Z' })
                        : jsonResponse({ error: { code: 'internal', message: '暂时无法生成原生转发卡片，请使用链接复制', detailCode: 'upstream_unavailable' } }, 503);
                }
                return null;
            });
            const mounted = await mountApp(createTelegramHostBridge(tg.webApp), recording.fetchImpl, '/shares');
            try {
                const activeCard = mounted.container.querySelector(`[data-testid="share-item-${activeToken}"]`);
                const revokedCard = mounted.container.querySelector(`[data-testid="share-item-${revokedToken}"]`);
                expect(activeCard !== null && revokedCard !== null, 'renders both share cards');
                expect(revokedCard !== null && findButton(revokedCard, '转发到聊天') === null, 'revoked card has no forward button');
                const forwardButton = activeCard === null ? null : findButton(activeCard, '转发到聊天');
                expect(forwardButton !== null, 'active card has a forward button');
                if (forwardButton !== null) await clickElement(forwardButton);
                await flushTicks(4);
                expect(tg.sharedMessageIds.join(',') === 'prep-list', 'shares page calls shareMessage with the prepared id');
                expect((mounted.container.textContent ?? '').includes('已转发分享卡片'), 'shows shared feedback');

                preparedStatus = 503;
                copiedTexts.length = 0;
                if (forwardButton !== null) await clickElement(forwardButton);
                await flushTicks(4);
                expect(tg.sharedMessageIds.length === 1, '503 does not call shareMessage again');
                expect(tg.telegramLinks.some((url) => url.startsWith('https://t.me/share/url?url=')), '503 opens t.me/share/url');
                expect(copiedTexts.includes(`https://miniapp.example.test/s/${activeToken}`), '503 copies the share link');
                expect((mounted.container.textContent ?? '').includes('暂时无法生成原生转发卡片'), 'shows the 503 fallback message');
            } finally {
                await mounted.dispose();
            }
        })
    );

    // 12. SettingsButton route mapping (native TG >= 7.0 and browser header)
    results.push(
        await runCase('SettingsButton maps chat -> /c/:id/settings, ops -> /ops/settings, global -> /account (native + browser header)', async () => {
            const meFetch = () => createRecordingFetch((request) => (request.url.endsWith('/api/me') ? jsonResponse(makeMe()) : null));
            const tg = createFakeTelegram({ version: '8.0', homeScreenStatus: 'missed' });
            const tgMount = await mountApp(createTelegramHostBridge(tg.webApp), meFetch().fetchImpl, `/c/${CHAT_ID}/stats`);
            const navigate = async (path: string): Promise<void> => {
                await React.act(async () => {
                    await tgMount.router.navigate(path);
                });
                await flushTicks(6);
            };
            const clickNativeSettings = async (): Promise<void> => {
                await React.act(async () => {
                    for (const handler of Array.from(tg.settingsButton.handlers)) handler();
                });
                await flushTicks(4);
            };
            try {
                expect(tg.settingsButton.visible, 'chat page shows native SettingsButton');
                await clickNativeSettings();
                expect(tgMount.router.state.location.pathname === `/c/${CHAT_ID}/settings`, `chat -> /c/:id/settings (got ${tgMount.router.state.location.pathname})`);
                expect(!tg.settingsButton.visible, 'SettingsButton hidden on the chat settings page');
                expect(tgMount.container.querySelector('button[aria-label="设置"]') === null, 'Telegram never renders the header settings fallback');

                await navigate('/ops/stats');
                expect(tg.settingsButton.visible, 'ops page shows native SettingsButton');
                await clickNativeSettings();
                expect(tgMount.router.state.location.pathname === '/ops/settings', `ops -> /ops/settings (got ${tgMount.router.state.location.pathname})`);
                expect(!tg.settingsButton.visible, 'SettingsButton hidden on /ops/settings');

                await navigate('/');
                expect(tg.settingsButton.visible, 'home shows native SettingsButton');
                await clickNativeSettings();
                expect(tgMount.router.state.location.pathname === '/account', `global -> /account (got ${tgMount.router.state.location.pathname})`);
                expect(!tg.settingsButton.visible, 'SettingsButton hidden on /account');

                await navigate('/tools');
                expect(tgMount.container.querySelector('[data-testid="home-screen-entry"]') !== null, '/tools shows the home-screen entry when missed');
            } finally {
                await tgMount.dispose();
            }

            const browserMount = await mountApp(createBrowserHostBridge(), meFetch().fetchImpl, `/c/${CHAT_ID}/stats`);
            try {
                const headerSettings = browserMount.container.querySelector('button[aria-label="设置"]');
                expect(headerSettings !== null, 'browser shows the header settings button');
                if (headerSettings !== null) await clickElement(headerSettings);
                await flushTicks(4);
                expect(browserMount.router.state.location.pathname === `/c/${CHAT_ID}/settings`, 'browser header follows the same mapping');
                expect(browserMount.container.querySelector('button[aria-label="设置"]') === null, 'browser header hides the button on the settings page');
                expect(browserMount.container.querySelector('[data-testid="home-screen-entry"]') === null, 'browser never shows the home-screen entry');
            } finally {
                await browserMount.dispose();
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
