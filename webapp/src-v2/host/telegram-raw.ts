import {
    getBooleanProperty,
    getNonEmptyStringProperty,
    getProperty,
    getStringProperty,
    isCallable,
    isRecord,
    isVersionAtLeast,
} from '../shared';
import type { ColorScheme, HapticImpactStyle, HapticNotificationType, HomeScreenStatus } from './types';

export interface TelegramPopupButton {
    readonly id: string;
    readonly type: 'default' | 'ok' | 'close' | 'cancel' | 'destructive';
    readonly text?: string;
}

export interface TelegramPopupParams {
    readonly title?: string;
    readonly message: string;
    readonly buttons?: readonly TelegramPopupButton[];
}

export interface TelegramButtonParams {
    readonly text?: string;
    readonly color?: string;
    readonly text_color?: string;
    readonly is_active?: boolean;
    readonly is_visible?: boolean;
    readonly position?: 'left' | 'right' | 'top' | 'bottom';
}

export interface TelegramButtonAdapter {
    readonly available: boolean;
    readonly setText: (text: string) => void;
    readonly setParams: (params: TelegramButtonParams) => void;
    readonly show: () => void;
    readonly hide: () => void;
    readonly enable: () => void;
    readonly disable: () => void;
    readonly showProgress: (leaveActive?: boolean) => void;
    readonly hideProgress: () => void;
    readonly onClick: (callback: () => void) => void;
    readonly offClick: (callback: () => void) => void;
}

export interface TelegramSimpleButtonAdapter {
    readonly available: boolean;
    readonly show: () => void;
    readonly hide: () => void;
    readonly onClick: (callback: () => void) => void;
    readonly offClick: (callback: () => void) => void;
}

export interface TelegramWebAppAdapter {
    readonly raw: Record<string, unknown>;
    readonly getInitData: () => string;
    readonly getVersion: () => string;
    readonly getPlatform: () => string;
    readonly isFullscreen: () => boolean;
    readonly getColorScheme: () => ColorScheme;
    readonly getThemeParams: () => Readonly<Record<string, string>>;
    readonly getStartParam: () => string | null;
    readonly getLanguageCode: () => string | null;
    readonly getChatType: () => string | null;
    readonly getChatInstance: () => string | null;
    readonly isVersionAtLeast: (version: string) => boolean;
    readonly hasMethod: (name: string) => boolean;
    readonly ready: () => void;
    readonly expand: () => void;
    readonly close: () => void;
    readonly setHeaderColor: (color: string) => void;
    readonly setBackgroundColor: (color: string) => void;
    readonly setBottomBarColor: (color: string) => void;
    readonly enableClosingConfirmation: () => void;
    readonly disableClosingConfirmation: () => void;
    readonly enableVerticalSwipes: () => void;
    readonly disableVerticalSwipes: () => void;
    readonly onEvent: (eventType: string, handler: (eventData?: unknown) => void) => void;
    readonly offEvent: (eventType: string, handler: (eventData?: unknown) => void) => void;
    readonly openTelegramLink: (url: string) => void;
    readonly openLink: (url: string, options?: { readonly try_instant_view?: boolean }) => void;
    readonly showPopup: (params: TelegramPopupParams, callback: (buttonId: string | undefined) => void) => void;
    readonly showConfirm: (message: string, callback: (confirmed: boolean) => void) => void;
    readonly showAlert: (message: string, callback: () => void) => void;
    readonly downloadFile: (
        params: { readonly url: string; readonly file_name: string },
        callback: (accepted: boolean) => void
    ) => void;
    readonly shareMessage: (preparedMessageId: string, callback: (shared: boolean) => void) => void;
    readonly checkHomeScreenStatus: (callback: (status: HomeScreenStatus) => void) => void;
    readonly addToHomeScreen: () => void;
    readonly hasCloudStorage: () => boolean;
    readonly cloudGetItem: (key: string, callback: (error: unknown, value: string | null) => void) => void;
    readonly cloudSetItem: (key: string, value: string, callback: (error: unknown, stored: boolean) => void) => void;
    readonly cloudRemoveItem: (key: string, callback: (error: unknown, removed: boolean) => void) => void;
    readonly hapticNotify: (type: HapticNotificationType) => void;
    readonly hapticImpact: (style: HapticImpactStyle) => void;
    readonly hapticSelection: () => void;
    readonly backButton: TelegramSimpleButtonAdapter;
    readonly settingsButton: TelegramSimpleButtonAdapter;
    readonly mainButton: TelegramButtonAdapter;
    readonly secondaryButton: TelegramButtonAdapter;
}

const invokeMethod = (target: Record<string, unknown>, methodName: string, args: readonly unknown[]): unknown => {
    const method = getProperty(target, methodName);
    if (!isCallable(method)) {
        throw new Error(`Telegram WebApp method "${methodName}" is unavailable`);
    }
    return Reflect.apply(method, target, args);
};

const invokeOptionalMethod = (target: Record<string, unknown>, methodName: string, args: readonly unknown[]): boolean => {
    const method = getProperty(target, methodName);
    if (!isCallable(method)) return false;
    Reflect.apply(method, target, args);
    return true;
};

const hasCallableProperty = (target: Record<string, unknown>, key: string): boolean => isCallable(getProperty(target, key));

const createSimpleButtonAdapter = (rawButton: unknown): TelegramSimpleButtonAdapter => {
    if (!isRecord(rawButton)) {
        const noop = (): void => undefined;
        return { available: false, show: noop, hide: noop, onClick: noop, offClick: noop };
    }
    return {
        available: hasCallableProperty(rawButton, 'show') && hasCallableProperty(rawButton, 'hide'),
        show: () => {
            invokeOptionalMethod(rawButton, 'show', []);
        },
        hide: () => {
            invokeOptionalMethod(rawButton, 'hide', []);
        },
        onClick: (callback) => {
            invokeOptionalMethod(rawButton, 'onClick', [callback]);
        },
        offClick: (callback) => {
            invokeOptionalMethod(rawButton, 'offClick', [callback]);
        },
    };
};

const createActionButtonAdapter = (rawButton: unknown): TelegramButtonAdapter => {
    if (!isRecord(rawButton)) {
        const noop = (): void => undefined;
        return {
            available: false,
            setText: noop,
            setParams: noop,
            show: noop,
            hide: noop,
            enable: noop,
            disable: noop,
            showProgress: noop,
            hideProgress: noop,
            onClick: noop,
            offClick: noop,
        };
    }
    return {
        available: hasCallableProperty(rawButton, 'show') && hasCallableProperty(rawButton, 'setText'),
        setText: (text) => {
            invokeOptionalMethod(rawButton, 'setText', [text]);
        },
        setParams: (params) => {
            invokeOptionalMethod(rawButton, 'setParams', [params]);
        },
        show: () => {
            invokeOptionalMethod(rawButton, 'show', []);
        },
        hide: () => {
            invokeOptionalMethod(rawButton, 'hide', []);
        },
        enable: () => {
            invokeOptionalMethod(rawButton, 'enable', []);
        },
        disable: () => {
            invokeOptionalMethod(rawButton, 'disable', []);
        },
        showProgress: (leaveActive) => {
            invokeOptionalMethod(rawButton, 'showProgress', leaveActive === undefined ? [] : [leaveActive]);
        },
        hideProgress: () => {
            invokeOptionalMethod(rawButton, 'hideProgress', []);
        },
        onClick: (callback) => {
            invokeOptionalMethod(rawButton, 'onClick', [callback]);
        },
        offClick: (callback) => {
            invokeOptionalMethod(rawButton, 'offClick', [callback]);
        },
    };
};

export const parseHomeScreenStatus = (raw: unknown): HomeScreenStatus => {
    if (raw === 'unsupported' || raw === 'unknown' || raw === 'added' || raw === 'missed') {
        return raw;
    }
    return 'unknown';
};

/** Reads `window.Telegram?.WebApp` without type casts; returns null when absent or lacking initData. */
export const readRawTelegramWebApp = (win: Window | null | undefined): Record<string, unknown> | null => {
    if (win === null || win === undefined) return null;
    const telegram = getProperty(win, 'Telegram');
    if (!isRecord(telegram)) return null;
    const webApp = getProperty(telegram, 'WebApp');
    if (!isRecord(webApp)) return null;
    const initData = getStringProperty(webApp, 'initData');
    return initData !== null && initData.length > 0 ? webApp : null;
};

/** Wraps a raw Telegram WebApp object behind runtime-validated method adapters (zero `as` casts). */
export const createTelegramWebAppAdapter = (raw: Record<string, unknown>): TelegramWebAppAdapter => {
    const getInitDataUnsafe = (): Record<string, unknown> | null => {
        const unsafe = getProperty(raw, 'initDataUnsafe');
        return isRecord(unsafe) ? unsafe : null;
    };

    const getCloudStorage = (): Record<string, unknown> | null => {
        const storage = getProperty(raw, 'CloudStorage');
        return isRecord(storage) ? storage : null;
    };

    const getHapticFeedback = (): Record<string, unknown> | null => {
        const haptic = getProperty(raw, 'HapticFeedback');
        return isRecord(haptic) ? haptic : null;
    };

    const getVersion = (): string => getNonEmptyStringProperty(raw, 'version') ?? '6.0';

    const checkVersionAtLeast = (minimum: string): boolean => {
        const fn = getProperty(raw, 'isVersionAtLeast');
        if (isCallable(fn)) {
            try {
                return Reflect.apply(fn, raw, [minimum]) === true;
            } catch {
                return false;
            }
        }
        return isVersionAtLeast(getVersion(), minimum);
    };

    return {
        raw,
        getInitData: () => getStringProperty(raw, 'initData') ?? '',
        getVersion,
        getPlatform: () => getNonEmptyStringProperty(raw, 'platform') ?? 'unknown',
        isFullscreen: () => getBooleanProperty(raw, 'isFullscreen') === true,
        getColorScheme: () => (getStringProperty(raw, 'colorScheme') === 'dark' ? 'dark' : 'light'),
        getThemeParams: () => {
            const params = getProperty(raw, 'themeParams');
            if (!isRecord(params)) return {};
            const cleaned: Record<string, string> = {};
            for (const [key, value] of Object.entries(params)) {
                if (typeof value === 'string' && value.trim().length > 0) {
                    cleaned[key] = value.trim();
                }
            }
            return cleaned;
        },
        getStartParam: () => {
            const unsafe = getInitDataUnsafe();
            return unsafe === null ? null : getNonEmptyStringProperty(unsafe, 'start_param');
        },
        getLanguageCode: () => {
            const unsafe = getInitDataUnsafe();
            if (unsafe === null) return null;
            const user = getProperty(unsafe, 'user');
            return isRecord(user) ? getNonEmptyStringProperty(user, 'language_code') : null;
        },
        getChatType: () => {
            const unsafe = getInitDataUnsafe();
            return unsafe === null ? null : getNonEmptyStringProperty(unsafe, 'chat_type');
        },
        getChatInstance: () => {
            const unsafe = getInitDataUnsafe();
            return unsafe === null ? null : getNonEmptyStringProperty(unsafe, 'chat_instance');
        },
        isVersionAtLeast: checkVersionAtLeast,
        hasMethod: (name) => hasCallableProperty(raw, name),
        ready: () => {
            invokeOptionalMethod(raw, 'ready', []);
        },
        expand: () => {
            invokeOptionalMethod(raw, 'expand', []);
        },
        close: () => {
            invokeOptionalMethod(raw, 'close', []);
        },
        setHeaderColor: (color) => {
            invokeOptionalMethod(raw, 'setHeaderColor', [color]);
        },
        setBackgroundColor: (color) => {
            invokeOptionalMethod(raw, 'setBackgroundColor', [color]);
        },
        setBottomBarColor: (color) => {
            invokeOptionalMethod(raw, 'setBottomBarColor', [color]);
        },
        enableClosingConfirmation: () => {
            invokeOptionalMethod(raw, 'enableClosingConfirmation', []);
        },
        disableClosingConfirmation: () => {
            invokeOptionalMethod(raw, 'disableClosingConfirmation', []);
        },
        enableVerticalSwipes: () => {
            invokeOptionalMethod(raw, 'enableVerticalSwipes', []);
        },
        disableVerticalSwipes: () => {
            invokeOptionalMethod(raw, 'disableVerticalSwipes', []);
        },
        onEvent: (eventType, handler) => {
            invokeOptionalMethod(raw, 'onEvent', [eventType, handler]);
        },
        offEvent: (eventType, handler) => {
            invokeOptionalMethod(raw, 'offEvent', [eventType, handler]);
        },
        openTelegramLink: (url) => {
            invokeMethod(raw, 'openTelegramLink', [url]);
        },
        openLink: (url, options) => {
            const args = options === undefined ? [url] : [url, options];
            invokeMethod(raw, 'openLink', args);
        },
        showPopup: (params, callback) => {
            invokeMethod(raw, 'showPopup', [
                params,
                (buttonId: unknown) => {
                    callback(typeof buttonId === 'string' ? buttonId : undefined);
                },
            ]);
        },
        showConfirm: (message, callback) => {
            invokeMethod(raw, 'showConfirm', [
                message,
                (confirmed: unknown) => {
                    callback(confirmed === true);
                },
            ]);
        },
        showAlert: (message, callback) => {
            invokeMethod(raw, 'showAlert', [message, callback]);
        },
        downloadFile: (params, callback) => {
            invokeMethod(raw, 'downloadFile', [
                params,
                (accepted: unknown) => {
                    callback(accepted === true);
                },
            ]);
        },
        shareMessage: (preparedMessageId, callback) => {
            invokeMethod(raw, 'shareMessage', [
                preparedMessageId,
                (shared: unknown) => {
                    callback(shared === true);
                },
            ]);
        },
        checkHomeScreenStatus: (callback) => {
            invokeMethod(raw, 'checkHomeScreenStatus', [
                (status: unknown) => {
                    callback(parseHomeScreenStatus(status));
                },
            ]);
        },
        addToHomeScreen: () => {
            invokeOptionalMethod(raw, 'addToHomeScreen', []);
        },
        hasCloudStorage: () => {
            const storage = getCloudStorage();
            return (
                storage !== null &&
                hasCallableProperty(storage, 'getItem') &&
                hasCallableProperty(storage, 'setItem') &&
                hasCallableProperty(storage, 'removeItem')
            );
        },
        cloudGetItem: (key, callback) => {
            const storage = getCloudStorage();
            if (storage === null) {
                callback(new Error('CloudStorage unavailable'), null);
                return;
            }
            invokeMethod(storage, 'getItem', [
                key,
                (error: unknown, value: unknown) => {
                    callback(error, typeof value === 'string' ? value : null);
                },
            ]);
        },
        cloudSetItem: (key, value, callback) => {
            const storage = getCloudStorage();
            if (storage === null) {
                callback(new Error('CloudStorage unavailable'), false);
                return;
            }
            invokeMethod(storage, 'setItem', [
                key,
                value,
                (error: unknown, stored: unknown) => {
                    callback(error, stored === true || (error === null && stored === undefined));
                },
            ]);
        },
        cloudRemoveItem: (key, callback) => {
            const storage = getCloudStorage();
            if (storage === null) {
                callback(new Error('CloudStorage unavailable'), false);
                return;
            }
            invokeMethod(storage, 'removeItem', [
                key,
                (error: unknown, removed: unknown) => {
                    callback(error, removed === true || (error === null && removed === undefined));
                },
            ]);
        },
        hapticNotify: (type) => {
            const haptic = getHapticFeedback();
            if (haptic !== null) invokeOptionalMethod(haptic, 'notificationOccurred', [type]);
        },
        hapticImpact: (style) => {
            const haptic = getHapticFeedback();
            if (haptic !== null) invokeOptionalMethod(haptic, 'impactOccurred', [style]);
        },
        hapticSelection: () => {
            const haptic = getHapticFeedback();
            if (haptic !== null) invokeOptionalMethod(haptic, 'selectionChanged', []);
        },
        backButton: createSimpleButtonAdapter(getProperty(raw, 'BackButton')),
        settingsButton: createSimpleButtonAdapter(getProperty(raw, 'SettingsButton')),
        mainButton: createActionButtonAdapter(getProperty(raw, 'MainButton')),
        secondaryButton: createActionButtonAdapter(getProperty(raw, 'SecondaryButton')),
    };
};
