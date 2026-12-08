// Version-gated Telegram features. Chrome/haptics degrade to no-ops; confirms fail closed via window.confirm.

import type { TelegramWebApp } from './telegram';

const HAPTICS_VERSION = '6.1';
const OPEN_TELEGRAM_LINK_VERSION = '6.1';
const POPUP_VERSION = '6.2';
const CLOSING_CONFIRMATION_VERSION = '6.2';
const VERTICAL_SWIPES_VERSION = '7.7';

export const supportsVersion = (webApp: TelegramWebApp, version: string): boolean =>
    typeof webApp.isVersionAtLeast === 'function' && webApp.isVersionAtLeast(version);

/** How a share link was opened: Telegram's own share sheet, or a new browser tab */
export type ShareOpenResult = 'telegram' | 'window';

/**
 * Telegram's share sheet for a t.me/share/url link (Bot API 6.1+). Older
 * clients, or a client refusing the URL, fall back to a new tab; either way the
 * caller keeps showing the link so it can be copied.
 */
export const openShareSheet = (webApp: TelegramWebApp, shareUrl: string): ShareOpenResult => {
    if (supportsVersion(webApp, OPEN_TELEGRAM_LINK_VERSION) && typeof webApp.openTelegramLink === 'function') {
        try {
            webApp.openTelegramLink(shareUrl);
            return 'telegram';
        } catch {
            // An old client may warn instead of opening; the fallback below still works
        }
    }
    window.open(shareUrl, '_blank', 'noopener,noreferrer');
    return 'window';
};

export const notifySuccessHaptic = (webApp: TelegramWebApp): void => {
    if (supportsVersion(webApp, HAPTICS_VERSION)) webApp.HapticFeedback.notificationOccurred('success');
};

const confirmWithWindow = (message: string): boolean => {
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return false;
    try {
        return Boolean(window.confirm(message));
    } catch {
        return false;
    }
};

/**
 * Native confirm dialog: uses Telegram's popup on Bot API 6.2+, otherwise falls back
 * to window.confirm (browser mode and legacy clients). Always fails closed (false)
 * when no confirm dialog is available or if showing it throws.
 */
export const confirmWithTelegram = (webApp: TelegramWebApp, message: string): Promise<boolean> => {
    if (supportsVersion(webApp, POPUP_VERSION)) {
        if (typeof webApp.showConfirm !== 'function') return Promise.resolve(false);
        return new Promise((resolve) => {
            try {
                webApp.showConfirm(message, (confirmed) => resolve(Boolean(confirmed)));
            } catch {
                // Another popup is already open (e.g. a double tap): treat as cancelled
                resolve(false);
            }
        });
    }
    return Promise.resolve(confirmWithWindow(message));
};

/**
 * A setting that several mounted components may want at once (e.g. two editors);
 * it is switched on by the first holder and off again by the last one.
 */
const createSharedSwitch = (turnOn: () => void, turnOff: () => void) => {
    let holders = 0;
    return (): (() => void) => {
        holders += 1;
        if (holders === 1) turnOn();
        let released = false;
        return () => {
            if (released) return;
            released = true;
            holders -= 1;
            if (holders === 0) turnOff();
        };
    };
};

let verticalSwipeLock: (() => () => void) | null = null;
let closingConfirmation: (() => () => void) | null = null;

/** Stops the swipe-down-to-close gesture until the returned release is called */
export const holdVerticalSwipeLock = (webApp: TelegramWebApp): (() => void) => {
    if (!supportsVersion(webApp, VERTICAL_SWIPES_VERSION)) return () => undefined;
    verticalSwipeLock ??= createSharedSwitch(
        () => webApp.disableVerticalSwipes(),
        () => webApp.enableVerticalSwipes()
    );
    return verticalSwipeLock();
};

/** Asks before the panel closes until the returned release is called */
export const holdClosingConfirmation = (webApp: TelegramWebApp): (() => void) => {
    if (!supportsVersion(webApp, CLOSING_CONFIRMATION_VERSION)) return () => undefined;
    closingConfirmation ??= createSharedSwitch(
        () => webApp.enableClosingConfirmation(),
        () => webApp.disableClosingConfirmation()
    );
    return closingConfirmation();
};
