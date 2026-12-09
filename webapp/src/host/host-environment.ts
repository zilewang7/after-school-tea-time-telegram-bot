import { match } from 'ts-pattern';
import type { TelegramWebAppAdapter } from './telegram-raw';
import { readRawTelegramWebApp } from './telegram-raw';
import type { HostCapabilities, HostKind, HostPlatform } from './types';

/** Detects whether the Mini App is running inside Telegram WebApp with initData. */
export const detectHostKind = (win?: Window | null): HostKind => {
    const targetWindow = win !== undefined ? win : typeof window !== 'undefined' ? window : null;
    return readRawTelegramWebApp(targetWindow) !== null ? 'telegram' : 'browser';
};

/** Maps a raw Telegram platform string to a typed HostPlatform. */
export const normalizeTelegramPlatform = (rawPlatform: string): HostPlatform =>
    match(rawPlatform.toLowerCase())
        .with('ios', (): HostPlatform => 'ios')
        .with('android', 'android_x', (): HostPlatform => 'android')
        .with('tdesktop', (): HostPlatform => 'tdesktop')
        .with('macos', (): HostPlatform => 'macos')
        .with('weba', (): HostPlatform => 'weba')
        .with('webk', (): HostPlatform => 'webk')
        .with('web', (): HostPlatform => 'web')
        .otherwise((): HostPlatform => 'unknown');

const MOBILE_UA_PATTERN = /Android|iPhone|iPad|iPod|Mobile/i;

/** Detects whether a standalone browser environment is mobile or desktop. */
export const detectBrowserPlatform = (win: Window | null): HostPlatform => {
    if (win === null) return 'unknown';
    const userAgent = typeof win.navigator?.userAgent === 'string' ? win.navigator.userAgent : '';
    if (MOBILE_UA_PATTERN.test(userAgent)) return 'browser-mobile';
    if (typeof win.matchMedia === 'function') {
        try {
            if (win.matchMedia('(max-width: 767px)').matches) return 'browser-mobile';
        } catch {
            // Fall through to desktop
        }
    }
    return 'browser-desktop';
};

/** Returns true for touch-first mobile platforms. */
export const isMobilePlatform = (platform: HostPlatform): boolean =>
    platform === 'ios' || platform === 'android' || platform === 'browser-mobile';

/** Probes Telegram host capabilities once at bootstrap. */
export const probeTelegramCapabilities = (webApp: TelegramWebAppAdapter): HostCapabilities => ({
    nativeBackButton: webApp.isVersionAtLeast('6.1') && webApp.backButton.available,
    nativeMainButton: webApp.isVersionAtLeast('6.0') && webApp.mainButton.available,
    nativeSecondaryButton: webApp.isVersionAtLeast('7.10') && webApp.secondaryButton.available,
    nativeSettingsButton: webApp.isVersionAtLeast('7.0') && webApp.settingsButton.available,
    nativePopup:
        webApp.isVersionAtLeast('6.2') && (webApp.hasMethod('showPopup') || webApp.hasMethod('showConfirm')),
    haptics: webApp.isVersionAtLeast('6.1'),
    closingConfirmation: webApp.isVersionAtLeast('6.2') && webApp.hasMethod('enableClosingConfirmation'),
    verticalSwipeLock: webApp.isVersionAtLeast('7.7') && webApp.hasMethod('disableVerticalSwipes'),
    openTelegramLink: webApp.isVersionAtLeast('6.1') && webApp.hasMethod('openTelegramLink'),
    openExternalLink: webApp.isVersionAtLeast('6.0') && webApp.hasMethod('openLink'),
    nativeDownloadFile: webApp.isVersionAtLeast('8.0') && webApp.hasMethod('downloadFile'),
    nativeShareMessage: webApp.isVersionAtLeast('8.0') && webApp.hasMethod('shareMessage'),
    cloudStorage: webApp.isVersionAtLeast('6.9') && webApp.hasCloudStorage(),
    homeScreenShortcut: webApp.isVersionAtLeast('8.0') && webApp.hasMethod('addToHomeScreen'),
    bottomBarColor: webApp.isVersionAtLeast('7.10') && webApp.hasMethod('setBottomBarColor'),
});

/** Static capability profile for standalone browser mode. */
export const BROWSER_CAPABILITIES: HostCapabilities = {
    nativeBackButton: false,
    nativeMainButton: false,
    nativeSecondaryButton: false,
    nativeSettingsButton: false,
    nativePopup: false,
    haptics: false,
    closingConfirmation: true,
    verticalSwipeLock: false,
    openTelegramLink: false,
    openExternalLink: true,
    nativeDownloadFile: false,
    nativeShareMessage: false,
    cloudStorage: false,
    homeScreenShortcut: false,
    bottomBarColor: false,
};
