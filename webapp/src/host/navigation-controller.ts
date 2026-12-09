import { isSafeHttpUrl, isTelegramUrl } from '../shared';
import type {
    BackButtonSnapshot,
    BackInterceptor,
    HostNavigationBridge,
    OpenUrlOptions,
    OpenUrlResult,
    SettingsButtonSnapshot,
    SettingsButtonSpec,
} from './types';

const LEGACY_TELEGRAM_WEB_URL_PATTERN = /^https?:\/\/(?:www\.)?telegram\.me(?:\/|\?|$)/i;

const isAnyTelegramUrl = (url: string): boolean =>
    isTelegramUrl(url) || LEGACY_TELEGRAM_WEB_URL_PATTERN.test(url);

interface BackStackEntry {
    readonly id: symbol;
    readonly interceptor: BackInterceptor;
}

export interface NavigationControllerHooks {
    readonly nativeBack: boolean;
    readonly nativeSettings: boolean;
    readonly syncNativeBackVisibility?: (visible: boolean) => void;
    readonly syncNativeSettingsVisibility?: (visible: boolean) => void;
    readonly openTelegramUrl?: (url: string) => boolean;
    readonly openExternalUrl?: (url: string, options?: OpenUrlOptions) => boolean;
    readonly openBrowserWindow: (url: string) => void;
}

/**
 * Shared navigation state machine for Telegram and Browser hosts:
 * - LIFO BackInterceptor stack (top intercepts first; returning false falls through)
 * - Route back handler below interceptors
 * - Settings button state + subscription
 * - Unified URL router (t.me / tg:// vs external http(s))
 */
export const createNavigationController = (hooks: NavigationControllerHooks): HostNavigationBridge => {
    const backStack: BackStackEntry[] = [];
    let routeBackHandler: (() => void) | null = null;
    let settingsHandler: (() => void) | null = null;

    const backListeners = new Set<() => void>();
    const settingsListeners = new Set<() => void>();

    const triggerBack = (): boolean => {
        // Snapshot stack from top (most recently pushed) to bottom
        const snapshot = [...backStack].reverse();
        for (const entry of snapshot) {
            const outcome = entry.interceptor();
            if (outcome !== false) {
                return true;
            }
        }
        if (routeBackHandler !== null) {
            routeBackHandler();
            return true;
        }
        return false;
    };

    const triggerSettings = (): void => {
        settingsHandler?.();
    };

    const computeBackVisible = (): boolean => backStack.length > 0 || routeBackHandler !== null;

    let backSnapshot: BackButtonSnapshot = {
        visible: false,
        native: hooks.nativeBack,
        trigger: () => {
            triggerBack();
        },
    };

    let settingsSnapshot: SettingsButtonSnapshot = {
        visible: false,
        native: hooks.nativeSettings,
        trigger: triggerSettings,
    };

    const updateBackState = (): void => {
        const visible = computeBackVisible();
        if (visible === backSnapshot.visible) return;
        backSnapshot = {
            visible,
            native: hooks.nativeBack,
            trigger: backSnapshot.trigger,
        };
        try {
            hooks.syncNativeBackVisibility?.(visible);
        } catch {
            // Keep JS state consistent even if native SDK throws
        }
        for (const listener of backListeners) listener();
    };

    const updateSettingsState = (nextHandler: (() => void) | null): void => {
        const prevVisible = settingsSnapshot.visible;
        const nextVisible = nextHandler !== null;
        settingsHandler = nextHandler;
        if (prevVisible === nextVisible) return;
        settingsSnapshot = {
            visible: nextVisible,
            native: hooks.nativeSettings,
            trigger: triggerSettings,
        };
        try {
            hooks.syncNativeSettingsVisibility?.(nextVisible);
        } catch {
            // Keep JS state consistent even if native SDK throws
        }
        for (const listener of settingsListeners) listener();
    };

    const setSettingsButton = (spec: SettingsButtonSpec | (() => void) | null): void => {
        if (spec === null) {
            updateSettingsState(null);
            return;
        }
        if (typeof spec === 'function') {
            updateSettingsState(spec);
            return;
        }
        updateSettingsState(spec.visible ? spec.onClick : null);
    };

    const openUrl = (url: string, options?: OpenUrlOptions): OpenUrlResult => {
        const trimmed = url.trim();
        if (trimmed === '') return 'blocked';

        if (isAnyTelegramUrl(trimmed)) {
            if (hooks.openTelegramUrl !== undefined && hooks.openTelegramUrl(trimmed)) {
                return 'telegram';
            }
            if (hooks.openExternalUrl !== undefined && hooks.openExternalUrl(trimmed, options)) {
                return 'external';
            }
            hooks.openBrowserWindow(trimmed);
            return 'window';
        }

        if (isSafeHttpUrl(trimmed)) {
            if (hooks.openExternalUrl !== undefined && hooks.openExternalUrl(trimmed, options)) {
                return 'external';
            }
            hooks.openBrowserWindow(trimmed);
            return 'window';
        }

        // Block unsafe schemes (javascript:, data:, vbscript:, etc.)
        return 'blocked';
    };

    return {
        pushBackInterceptor: (interceptor: BackInterceptor): (() => void) => {
            const entry: BackStackEntry = { id: Symbol('back-interceptor'), interceptor };
            backStack.push(entry);
            updateBackState();

            let removed = false;
            return () => {
                if (removed) return;
                removed = true;
                const index = backStack.findIndex((item) => item.id === entry.id);
                if (index !== -1) {
                    backStack.splice(index, 1);
                    updateBackState();
                }
            };
        },
        setRouteBackHandler: (handler: (() => void) | null): void => {
            routeBackHandler = handler;
            updateBackState();
        },
        triggerBack,
        getBackSnapshot: (): BackButtonSnapshot => backSnapshot,
        subscribeBack: (listener: () => void): (() => void) => {
            backListeners.add(listener);
            return () => {
                backListeners.delete(listener);
            };
        },
        setSettingsHandler: (handler: (() => void) | null): void => {
            updateSettingsState(handler);
        },
        setSettingsButton,
        getSettingsSnapshot: (): SettingsButtonSnapshot => settingsSnapshot,
        subscribeSettings: (listener: () => void): (() => void) => {
            settingsListeners.add(listener);
            return () => {
                settingsListeners.delete(listener);
            };
        },
        openUrl,
    };
};
