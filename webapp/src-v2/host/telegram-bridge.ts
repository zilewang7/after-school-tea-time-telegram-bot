import { match } from 'ts-pattern';
import {
    CLOUD_STORAGE_MAX_BYTES,
    isCloudStorageKey,
    isSafeExternalUrl,
    utf8ByteLength,
    type CloudStorageKey,
} from '../shared';
import { createActionBarController } from './action-bar-controller';
import { createUiController, fitsTelegramPopupLimits } from './confirm-controller';
import {
    createLocalStorageOps,
    downloadViaBrowserBlob,
    downloadViaBrowserLink,
    resolveTargetDocument,
    resolveTargetWindow,
    safeWindowAlert,
    safeWindowConfirm,
    safeWindowOpen,
} from './dom-helpers';
import {
    isMobilePlatform,
    normalizeTelegramPlatform,
    probeTelegramCapabilities,
} from './host-environment';
import { createNavigationController } from './navigation-controller';
import { createRefCountedSwitch } from './shared-switch';
import {
    createTelegramWebAppAdapter,
    type TelegramButtonAdapter,
    type TelegramPopupButton,
    type TelegramWebAppAdapter,
} from './telegram-raw';
import {
    applyThemeSnapshotToDocument,
    isSafeBottomBarColor,
    isThemeSnapshotEqual,
    normalizeTelegramThemeParams,
    postWidgetThemeMessage,
} from './theme-helpers';
import type {
    ActionButtonSpec,
    BottomBarColor,
    ConfirmIntent,
    ConfirmRequest,
    ConfirmResult,
    DownloadOutcome,
    DownloadRequest,
    HomeScreenStatus,
    HostBridge,
    HostBridgeOptions,
    HostHaptics,
    HostStorage,
    ShareMessageOutcome,
    ThemeSnapshot,
} from './types';

const POPUP_OPENED_ERROR_PATTERN = /WebAppPopupOpened|popup.*already.*open/i;

/** Creates a single-button synchronizer that cleanly swaps Telegram button click handlers. */
const createTelegramButtonSync = (
    button: TelegramButtonAdapter,
    kind: 'primary' | 'secondary',
    getThemeSnapshot: () => ThemeSnapshot
): ((spec: ActionButtonSpec | null) => void) => {
    let activeClickHandler: (() => void) | null = null;

    return (spec: ActionButtonSpec | null): void => {
        if (activeClickHandler !== null) {
            button.offClick(activeClickHandler);
            activeClickHandler = null;
        }
        if (spec === null) {
            button.hideProgress();
            button.hide();
            return;
        }

        const themeVars = getThemeSnapshot().themeVars;
        const destructiveColor = themeVars['--tg-theme-destructive-text-color'] ?? '#e53935';
        const defaultButtonColor = themeVars['--tg-theme-button-color'];
        const defaultButtonTextColor = themeVars['--tg-theme-button-text-color'];
        const secondaryBgColor = themeVars['--tg-theme-secondary-bg-color'];

        button.setText(spec.text);
        if (kind === 'secondary') {
            // Long secondary labels (>6 code points) stack below primary to avoid cramped horizontal split
            const labelLength = Array.from(spec.text).length;
            const resolvedPosition = spec.position ?? (labelLength > 6 ? 'bottom' : 'left');
            button.setParams({
                text: spec.text,
                position: resolvedPosition,
                ...(spec.tone === 'destructive'
                    ? { color: destructiveColor, text_color: '#ffffff' }
                    : {
                          ...(secondaryBgColor !== undefined ? { color: secondaryBgColor } : {}),
                          ...(defaultButtonColor !== undefined ? { text_color: defaultButtonColor } : {}),
                      }),
            });
        } else if (spec.tone === 'destructive') {
            button.setParams({ text: spec.text, color: destructiveColor, text_color: '#ffffff' });
        } else if (defaultButtonColor !== undefined) {
            button.setParams({
                text: spec.text,
                color: defaultButtonColor,
                ...(defaultButtonTextColor !== undefined ? { text_color: defaultButtonTextColor } : {}),
            });
        }

        if (spec.enabled === false) {
            button.disable();
        } else {
            button.enable();
        }

        if (spec.loading === true) {
            button.showProgress(false);
        } else {
            button.hideProgress();
        }

        activeClickHandler = spec.onClick;
        button.onClick(activeClickHandler);
        button.show();
    };
};

/** Creates a Telegram Mini App HostBridge implementing all 9 namespaces with version gating. */
export const createTelegramHostBridge = (
    rawWebApp: Record<string, unknown>,
    options: HostBridgeOptions = {}
): HostBridge => {
    const webApp: TelegramWebAppAdapter = createTelegramWebAppAdapter(rawWebApp);
    const win = resolveTargetWindow(options.window);
    const doc = resolveTargetDocument(options.document, win);
    const localOps = createLocalStorageOps(win);
    const capabilities = probeTelegramCapabilities(webApp);
    const platform = normalizeTelegramPlatform(webApp.getPlatform());

    // 1. Lifecycle: instance-scoped ref-counted switches
    const closingConfirmation = createRefCountedSwitch(
        () => {
            if (capabilities.closingConfirmation) webApp.enableClosingConfirmation();
        },
        () => {
            if (capabilities.closingConfirmation) webApp.disableClosingConfirmation();
        }
    );

    const verticalSwipeLock = createRefCountedSwitch(
        () => {
            if (capabilities.verticalSwipeLock) webApp.disableVerticalSwipes();
        },
        () => {
            if (capabilities.verticalSwipeLock) webApp.enableVerticalSwipes();
        }
    );

    // 2. Theme: reactive TG themeChanged sync + header/bg/bottomBar chrome + Widget iframe sync
    const appliedThemeKeys = new Set<string>();
    const themeListeners = new Set<() => void>();

    const buildThemeSnapshot = (): ThemeSnapshot => {
        const colorScheme = webApp.getColorScheme();
        return {
            colorScheme,
            preference: 'system',
            canOverride: false,
            source: 'telegram',
            themeVars: normalizeTelegramThemeParams(colorScheme, webApp.getThemeParams()),
        };
    };

    let themeSnapshot: ThemeSnapshot = buildThemeSnapshot();
    let baseBottomBarColor: BottomBarColor = 'secondary_bg_color';
    const bottomBarColorStack: { readonly id: symbol; readonly color: BottomBarColor }[] = [];

    const activeBottomBarColor = (): BottomBarColor => {
        const top = bottomBarColorStack[bottomBarColorStack.length - 1];
        return top === undefined ? baseBottomBarColor : top.color;
    };

    const applyBottomBarColor = (color: BottomBarColor): void => {
        if (!capabilities.bottomBarColor || !isSafeBottomBarColor(color)) return;
        try {
            webApp.setBottomBarColor(color);
        } catch {
            // Ignore unsupported client warnings on legacy builds
        }
    };

    const syncTelegramChromeColors = (): void => {
        if (webApp.isVersionAtLeast('6.1')) {
            webApp.setHeaderColor('secondary_bg_color');
        }
        if (webApp.isVersionAtLeast('6.9') || webApp.hasMethod('setBackgroundColor')) {
            webApp.setBackgroundColor('secondary_bg_color');
        }
        applyBottomBarColor(activeBottomBarColor());
    };

    const setBottomBarColor = (color: BottomBarColor): void => {
        if (!isSafeBottomBarColor(color)) return;
        baseBottomBarColor = color;
        if (bottomBarColorStack.length === 0) {
            applyBottomBarColor(color);
        }
    };

    const holdBottomBarColor = (color: BottomBarColor): (() => void) => {
        if (!isSafeBottomBarColor(color)) return () => undefined;
        const entry = { id: Symbol('bottom-bar-color'), color };
        bottomBarColorStack.push(entry);
        applyBottomBarColor(color);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const index = bottomBarColorStack.findIndex((item) => item.id === entry.id);
            if (index !== -1) {
                bottomBarColorStack.splice(index, 1);
                applyBottomBarColor(activeBottomBarColor());
            }
        };
    };

    let resyncNativeActions: (() => void) | null = null;

    const handleThemeChanged = (): void => {
        const next = buildThemeSnapshot();
        const changed = !isThemeSnapshotEqual(themeSnapshot, next);
        if (changed) {
            themeSnapshot = next;
        }
        applyThemeSnapshotToDocument(themeSnapshot, doc, appliedThemeKeys);
        syncTelegramChromeColors();
        resyncNativeActions?.();
        if (changed) {
            for (const listener of themeListeners) listener();
        }
    };

    // 3. Navigation: LIFO back stack synced with Telegram BackButton + SettingsButton + openUrl
    const navigation = createNavigationController({
        nativeBack: capabilities.nativeBackButton,
        nativeSettings: capabilities.nativeSettingsButton,
        syncNativeBackVisibility: (visible) => {
            if (!capabilities.nativeBackButton) return;
            if (visible) webApp.backButton.show();
            else webApp.backButton.hide();
        },
        syncNativeSettingsVisibility: (visible) => {
            if (!capabilities.nativeSettingsButton) return;
            if (visible) webApp.settingsButton.show();
            else webApp.settingsButton.hide();
        },
        openTelegramUrl: (url) => {
            if (!capabilities.openTelegramLink) return false;
            try {
                webApp.openTelegramLink(url);
                return true;
            } catch {
                return false;
            }
        },
        openExternalUrl: (url, urlOptions) => {
            if (!capabilities.openExternalLink) return false;
            try {
                webApp.openLink(
                    url,
                    urlOptions?.tryInstantView !== undefined
                        ? { try_instant_view: urlOptions.tryInstantView }
                        : undefined
                );
                return true;
            } catch {
                return false;
            }
        },
        openBrowserWindow: (url) => safeWindowOpen(win, url),
    });

    if (capabilities.nativeBackButton) {
        webApp.backButton.onClick(() => {
            navigation.triggerBack();
        });
    }
    if (capabilities.nativeSettingsButton) {
        webApp.settingsButton.onClick(() => {
            navigation.getSettingsSnapshot().trigger();
        });
    }

    // 4. Actions: single-stack arbitrator for MainButton + SecondaryButton
    const syncPrimaryNative = capabilities.nativeMainButton
        ? createTelegramButtonSync(webApp.mainButton, 'primary', () => themeSnapshot)
        : undefined;
    const syncSecondaryNative = capabilities.nativeSecondaryButton
        ? createTelegramButtonSync(webApp.secondaryButton, 'secondary', () => themeSnapshot)
        : undefined;

    const actions = createActionBarController({
        primaryNative: capabilities.nativeMainButton,
        secondaryNative: capabilities.nativeSecondaryButton,
        syncPrimary: syncPrimaryNative,
        syncSecondary: syncSecondaryNative,
    });

    // Keep native MainButton / SecondaryButton colors synchronized after themeChanged
    resyncNativeActions = () => {
        const current = actions.getSnapshot();
        if (current.primary !== null) {
            try {
                syncPrimaryNative?.(current.primary);
            } catch {
                // Ignore host SDK errors during theme re-sync
            }
        }
        if (current.secondary !== null) {
            try {
                syncSecondaryNative?.(current.secondary);
            } catch {
                // Ignore host SDK errors during theme re-sync
            }
        }
    };

    // 5. UI: version-gated haptics + strict Fail-Closed native/in-app confirm
    const haptic: HostHaptics = {
        notify: (type) => {
            if (!capabilities.haptics) return;
            try {
                webApp.hapticNotify(type);
            } catch {
                // Ignore unsupported haptic calls on desktop/older clients
            }
        },
        impact: (style) => {
            if (!capabilities.haptics) return;
            try {
                webApp.hapticImpact(style);
            } catch {
                // Ignore unsupported haptic calls on desktop/older clients
            }
        },
        selection: () => {
            if (!capabilities.haptics) return;
            try {
                webApp.hapticSelection();
            } catch {
                // Ignore unsupported haptic calls on desktop/older clients
            }
        },
    };

    let popupInFlight = false;

    const nativeConfirm = async (
        request: ConfirmRequest,
        intent: ConfirmIntent
    ): Promise<ConfirmResult | 'fallback'> => {
        if (!capabilities.nativePopup) return 'fallback';
        if (!fitsTelegramPopupLimits(request)) return 'fallback';
        if (popupInFlight) return { confirmed: false, via: 'aborted' };

        if (webApp.hasMethod('showPopup')) {
            const buttons: TelegramPopupButton[] = [
                {
                    id: 'confirm',
                    type: intent === 'destructive' ? 'destructive' : 'default',
                    text: request.confirmLabel,
                },
                {
                    id: 'cancel',
                    type: 'cancel',
                    text: request.cancelLabel ?? '取消',
                },
            ];
            return new Promise<ConfirmResult | 'fallback'>((resolve) => {
                popupInFlight = true;
                try {
                    webApp.showPopup(
                        {
                            title: request.title,
                            message: request.message,
                            buttons,
                        },
                        (buttonId) => {
                            popupInFlight = false;
                            resolve({ confirmed: buttonId === 'confirm', via: 'telegram-popup' });
                        }
                    );
                } catch (error) {
                    popupInFlight = false;
                    const message = error instanceof Error ? error.message : String(error);
                    if (POPUP_OPENED_ERROR_PATTERN.test(message)) {
                        resolve({ confirmed: false, via: 'aborted' });
                    } else {
                        resolve('fallback');
                    }
                }
            });
        }

        if (webApp.hasMethod('showConfirm')) {
            const promptText = request.title.trim().length > 0 ? `${request.title}\n\n${request.message}` : request.message;
            return new Promise<ConfirmResult | 'fallback'>((resolve) => {
                popupInFlight = true;
                try {
                    webApp.showConfirm(promptText, (confirmed) => {
                        popupInFlight = false;
                        resolve({ confirmed: confirmed === true, via: 'telegram-popup' });
                    });
                } catch (error) {
                    popupInFlight = false;
                    const message = error instanceof Error ? error.message : String(error);
                    if (POPUP_OPENED_ERROR_PATTERN.test(message)) {
                        resolve({ confirmed: false, via: 'aborted' });
                    } else {
                        resolve('fallback');
                    }
                }
            });
        }

        return 'fallback';
    };

    const nativeAlert = async (message: string, title?: string): Promise<boolean> => {
        if (!webApp.isVersionAtLeast('6.2') || !webApp.hasMethod('showAlert')) return false;
        const formatted = title !== undefined && title.trim().length > 0 ? `${title}\n\n${message}` : message;
        return new Promise<boolean>((resolve) => {
            try {
                webApp.showAlert(formatted, () => resolve(true));
            } catch {
                resolve(false);
            }
        });
    };

    const ui = createUiController({
        haptic,
        nativeConfirm,
        nativeAlert,
        windowConfirm: (message) => safeWindowConfirm(win, message),
        windowAlert: (message) => safeWindowAlert(win, message),
    });

    // 6. Files: Bot API 8.0 native downloadFile with graceful link/blob fallback
    const download = async (request: DownloadRequest): Promise<DownloadOutcome> =>
        match(request)
            .with({ kind: 'signed-url' }, async (item): Promise<DownloadOutcome> => {
                if (capabilities.nativeDownloadFile) {
                    const nativeOutcome = await new Promise<DownloadOutcome | null>((resolve) => {
                        try {
                            webApp.downloadFile({ url: item.url, file_name: item.fileName }, (accepted) => {
                                resolve(
                                    accepted
                                        ? { status: 'started', method: 'telegram-native' }
                                        : { status: 'cancelled' }
                                );
                            });
                        } catch {
                            resolve(null);
                        }
                    });
                    if (nativeOutcome !== null) return nativeOutcome;
                }
                return downloadViaBrowserLink(doc, item.url, item.fileName);
            })
            .with({ kind: 'text-blob' }, async (item): Promise<DownloadOutcome> =>
                downloadViaBrowserBlob(win, doc, item.text, item.fileName, item.mimeType)
            )
            .exhaustive();

    // 7. Sharing: Bot API 8.0 shareMessage + openShareUrl fallback
    const sharePreparedMessage = async (preparedMessageId: string): Promise<ShareMessageOutcome> => {
        if (!capabilities.nativeShareMessage || preparedMessageId.trim() === '') {
            return 'unsupported';
        }
        return new Promise<ShareMessageOutcome>((resolve) => {
            try {
                webApp.shareMessage(preparedMessageId, (shared) => {
                    resolve(shared ? 'shared' : 'cancelled');
                });
            } catch {
                resolve('unsupported');
            }
        });
    };

    const openShareUrl = (shareUrl: string): 'telegram' | 'window' => {
        const trimmed = shareUrl.trim();
        if (!isSafeExternalUrl(trimmed)) return 'window';
        if (capabilities.openTelegramLink) {
            try {
                webApp.openTelegramLink(trimmed);
                return 'telegram';
            } catch {
                // Fall back to window.open below
            }
        }
        safeWindowOpen(win, trimmed);
        return 'window';
    };

    // 8. Storage: CloudStorage (TG >= 6.9) + localStorage write-through cache
    const storage: HostStorage = {
        readLocal: (key) => localOps.read(key),
        writeLocal: (key, value) => {
            localOps.write(key, value);
        },
        removeLocal: (key) => {
            localOps.remove(key);
        },
        readCloud: async (key: CloudStorageKey): Promise<string | null> => {
            if (!isCloudStorageKey(key)) return null;
            if (!capabilities.cloudStorage) return localOps.read(key);
            return new Promise<string | null>((resolve) => {
                try {
                    webApp.cloudGetItem(key, (error, value) => {
                        if (error !== null && error !== undefined) {
                            resolve(localOps.read(key));
                            return;
                        }
                        if (value !== null && value !== '') {
                            localOps.write(key, value);
                            resolve(value);
                            return;
                        }
                        resolve(localOps.read(key));
                    });
                } catch {
                    resolve(localOps.read(key));
                }
            });
        },
        writeCloud: async (key: CloudStorageKey, value: string): Promise<boolean> => {
            if (!isCloudStorageKey(key) || utf8ByteLength(value) > CLOUD_STORAGE_MAX_BYTES) {
                return false;
            }
            const localSaved = localOps.write(key, value);
            if (!capabilities.cloudStorage) return localSaved;
            return new Promise<boolean>((resolve) => {
                try {
                    webApp.cloudSetItem(key, value, (error, stored) => {
                        resolve((error === null || error === undefined) && stored);
                    });
                } catch {
                    resolve(false);
                }
            });
        },
        removeCloud: async (key: CloudStorageKey): Promise<boolean> => {
            if (!isCloudStorageKey(key)) return false;
            const localRemoved = localOps.remove(key);
            if (!capabilities.cloudStorage) return localRemoved;
            return new Promise<boolean>((resolve) => {
                try {
                    webApp.cloudRemoveItem(key, (error, removed) => {
                        resolve((error === null || error === undefined) && removed);
                    });
                } catch {
                    resolve(false);
                }
            });
        },
    };

    // 9. HomeScreen: Bot API 8.0 shortcut probing & add
    const checkHomeScreenStatus = async (): Promise<HomeScreenStatus> => {
        if (!capabilities.homeScreenShortcut || !webApp.hasMethod('checkHomeScreenStatus')) {
            return 'unsupported';
        }
        return new Promise<HomeScreenStatus>((resolve) => {
            try {
                webApp.checkHomeScreenStatus((status) => resolve(status));
            } catch {
                resolve('unsupported');
            }
        });
    };

    return {
        env: {
            kind: 'telegram',
            platform,
            apiVersion: webApp.getVersion(),
            isMobile: isMobilePlatform(platform),
            isFullscreen: webApp.isFullscreen(),
        },
        auth: {
            mode: 'init-data',
            getInitData: () => webApp.getInitData(),
            startParam: webApp.getStartParam(),
            languageCode: webApp.getLanguageCode(),
            chatType: webApp.getChatType(),
            chatInstance: webApp.getChatInstance(),
        },
        capabilities,
        lifecycle: {
            ready: () => webApp.ready(),
            expand: () => webApp.expand(),
            close: () => webApp.close(),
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
                handleThemeChanged();
                webApp.onEvent('themeChanged', handleThemeChanged);
                let stopped = false;
                return () => {
                    if (stopped) return;
                    stopped = true;
                    webApp.offEvent('themeChanged', handleThemeChanged);
                };
            },
            setPreference: () => {
                // Telegram theme follows the host client; override is intentionally a no-op
            },
            setBottomBarColor,
            holdBottomBarColor,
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
            sharePreparedMessage,
            openShareUrl,
        },
        storage,
        homeScreen: {
            checkStatus: checkHomeScreenStatus,
            add: () => {
                if (!capabilities.homeScreenShortcut) return;
                try {
                    webApp.addToHomeScreen();
                } catch {
                    // Ignore unsupported client warnings
                }
            },
        },
    };
};
