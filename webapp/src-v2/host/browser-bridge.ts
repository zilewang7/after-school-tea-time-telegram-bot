import { match } from 'ts-pattern';
import {
    CLOUD_STORAGE_MAX_BYTES,
    isCloudStorageKey,
    isSafeExternalUrl,
    utf8ByteLength,
    type CloudStorageKey,
} from '../shared';
import { createActionBarController } from './action-bar-controller';
import { createUiController } from './confirm-controller';
import {
    createLocalStorageOps,
    downloadViaBrowserBlob,
    downloadViaBrowserLink,
    NOOP_HAPTICS,
    resolveTargetDocument,
    resolveTargetWindow,
    safeWindowAlert,
    safeWindowClose,
    safeWindowConfirm,
    safeWindowOpen,
} from './dom-helpers';
import { BROWSER_CAPABILITIES, detectBrowserPlatform, isMobilePlatform } from './host-environment';
import { createNavigationController } from './navigation-controller';
import { createRefCountedSwitch } from './shared-switch';
import {
    applyThemeSnapshotToDocument,
    DEFAULT_THEME_VARS,
    isThemeSnapshotEqual,
    parseThemePreference,
    postWidgetThemeMessage,
} from './theme-helpers';
import {
    THEME_PREFERENCE_STORAGE_KEY,
    type ColorScheme,
    type DownloadOutcome,
    type DownloadRequest,
    type HostBridge,
    type HostBridgeOptions,
    type HostStorage,
    type ThemePreference,
    type ThemeSnapshot,
} from './types';

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';

const queryMediaList = (win: Window | null): MediaQueryList | null => {
    if (win === null || typeof win.matchMedia !== 'function') return null;
    try {
        return win.matchMedia(DARK_MEDIA_QUERY);
    } catch {
        return null;
    }
};

/** Creates a standalone browser HostBridge with full graceful degradation across all 9 namespaces. */
export const createBrowserHostBridge = (options: HostBridgeOptions = {}): HostBridge => {
    const win = resolveTargetWindow(options.window);
    const doc = resolveTargetDocument(options.document, win);
    const localOps = createLocalStorageOps(win);
    const platform = detectBrowserPlatform(win);

    // 1. Lifecycle: ref-counted beforeunload guard & no-op vertical swipe lock
    const beforeUnloadHandler = (event: BeforeUnloadEvent): void => {
        event.preventDefault();
        event.returnValue = '';
    };

    const closingConfirmation = createRefCountedSwitch(
        () => {
            win?.addEventListener('beforeunload', beforeUnloadHandler);
        },
        () => {
            win?.removeEventListener('beforeunload', beforeUnloadHandler);
        }
    );

    const verticalSwipeLock = createRefCountedSwitch(
        () => undefined,
        () => undefined
    );

    // 2. Theme: reactive matchMedia + localStorage override + Widget iframe sync
    const mediaQuery = queryMediaList(win);
    let preference: ThemePreference = parseThemePreference(localOps.read(THEME_PREFERENCE_STORAGE_KEY));
    const appliedThemeKeys = new Set<string>();
    const themeListeners = new Set<() => void>();

    const buildThemeSnapshot = (): ThemeSnapshot => {
        const systemScheme: ColorScheme = mediaQuery?.matches === true ? 'dark' : 'light';
        const resolvedScheme: ColorScheme = match(preference)
            .with('light', (): ColorScheme => 'light')
            .with('dark', (): ColorScheme => 'dark')
            .with('system', (): ColorScheme => systemScheme)
            .exhaustive();
        return {
            colorScheme: resolvedScheme,
            preference,
            canOverride: true,
            source: preference === 'system' ? 'media-query' : 'user-override',
            themeVars: DEFAULT_THEME_VARS[resolvedScheme],
        };
    };

    let themeSnapshot: ThemeSnapshot = buildThemeSnapshot();

    const refreshThemeSnapshot = (applyToDoc: boolean): void => {
        const next = buildThemeSnapshot();
        const changed = !isThemeSnapshotEqual(themeSnapshot, next);
        if (changed) {
            themeSnapshot = next;
        }
        if (applyToDoc) {
            applyThemeSnapshotToDocument(themeSnapshot, doc, appliedThemeKeys);
        }
        if (changed) {
            for (const listener of themeListeners) listener();
        }
    };

    const handleMediaChange = (): void => {
        refreshThemeSnapshot(true);
    };

    // 3. Navigation: shared LIFO back stack + SettingsButton + window.open routing
    const navigation = createNavigationController({
        nativeBack: false,
        nativeSettings: false,
        openBrowserWindow: (url) => safeWindowOpen(win, url),
    });

    // 4. Actions: single-stack arbitrator rendered by Web ActionBar DOM
    const actions = createActionBarController({
        primaryNative: false,
        secondaryNative: false,
    });

    // 5. UI: strict Fail-Closed confirm (custom dialog renderer -> window.confirm -> aborted)
    const ui = createUiController({
        haptic: NOOP_HAPTICS,
        windowConfirm: (message) => safeWindowConfirm(win, message),
        windowAlert: (message) => safeWindowAlert(win, message),
    });

    // 6. Files: signed-url link or text-blob download
    const download = async (request: DownloadRequest): Promise<DownloadOutcome> =>
        match(request)
            .with({ kind: 'signed-url' }, (item) => downloadViaBrowserLink(doc, item.url, item.fileName))
            .with({ kind: 'text-blob' }, (item) =>
                downloadViaBrowserBlob(win, doc, item.text, item.fileName, item.mimeType)
            )
            .exhaustive();

    // 8. Storage: localStorage with strict allowlist enforcement on cloud methods
    const storage: HostStorage = {
        readLocal: (key) => localOps.read(key),
        writeLocal: (key, value) => {
            localOps.write(key, value);
        },
        removeLocal: (key) => {
            localOps.remove(key);
        },
        readCloud: async (key: CloudStorageKey) => (isCloudStorageKey(key) ? localOps.read(key) : null),
        writeCloud: async (key: CloudStorageKey, value: string) => {
            if (!isCloudStorageKey(key) || utf8ByteLength(value) > CLOUD_STORAGE_MAX_BYTES) {
                return false;
            }
            return localOps.write(key, value);
        },
        removeCloud: async (key: CloudStorageKey) => (isCloudStorageKey(key) ? localOps.remove(key) : false),
    };

    return {
        env: {
            kind: 'browser',
            platform,
            apiVersion: null,
            isMobile: isMobilePlatform(platform),
            isFullscreen: false,
        },
        auth: {
            mode: options.browserAuthMode ?? 'cookie',
            getInitData: () => '',
            startParam: null,
            languageCode: typeof win?.navigator?.language === 'string' ? win.navigator.language : null,
            chatType: null,
            chatInstance: null,
        },
        capabilities: BROWSER_CAPABILITIES,
        lifecycle: {
            ready: () => undefined,
            expand: () => undefined,
            close: () => safeWindowClose(win),
            holdClosingConfirmation: () => closingConfirmation.acquire(),
            holdVerticalSwipeLock: () => verticalSwipeLock.acquire(),
        },
        theme: {
            getSnapshot: () => themeSnapshot,
            subscribe: (listener) => {
                themeListeners.add(listener);
                return () => {
                    themeListeners.delete(listener);
                };
            },
            startSync: () => {
                refreshThemeSnapshot(true);
                mediaQuery?.addEventListener('change', handleMediaChange);
                let stopped = false;
                return () => {
                    if (stopped) return;
                    stopped = true;
                    mediaQuery?.removeEventListener('change', handleMediaChange);
                };
            },
            setPreference: (nextPreference: ThemePreference) => {
                const validated = parseThemePreference(nextPreference);
                preference = validated;
                localOps.write(THEME_PREFERENCE_STORAGE_KEY, validated);
                refreshThemeSnapshot(true);
            },
            setBottomBarColor: () => {
                // Standalone browsers manage their own bottom bar styling via CSS tokens
            },
            holdBottomBarColor: () => () => undefined,
            applyToDocument: (targetDoc?: Document) => {
                applyThemeSnapshotToDocument(themeSnapshot, targetDoc ?? doc, appliedThemeKeys);
            },
            syncWidgetFrame: (iframe, targetOrigin) =>
                postWidgetThemeMessage(themeSnapshot, iframe, targetOrigin ?? '*'),
        },
        navigation,
        actions,
        ui,
        files: {
            download,
        },
        sharing: {
            sharePreparedMessage: async () => 'unsupported',
            openShareUrl: (shareUrl) => {
                if (isSafeExternalUrl(shareUrl)) {
                    safeWindowOpen(win, shareUrl.trim());
                }
                return 'window';
            },
        },
        storage,
        homeScreen: {
            checkStatus: async () => 'unsupported',
            add: () => undefined,
        },
    };
};
