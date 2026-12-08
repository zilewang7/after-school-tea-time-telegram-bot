import { createBrowserHostBridge } from './browser-bridge';
import { resolveTargetWindow } from './dom-helpers';
import { createTelegramHostBridge } from './telegram-bridge';
import { readRawTelegramWebApp } from './telegram-raw';
import type { HostBridge, HostBridgeOptions } from './types';

/** Auto-detects Telegram WebApp (with non-empty initData) vs standalone Browser and creates the matching HostBridge. */
export const createHostBridge = (options: HostBridgeOptions = {}): HostBridge => {
    const win = resolveTargetWindow(options.window);
    const rawWebApp = readRawTelegramWebApp(win);
    if (rawWebApp !== null) {
        return createTelegramHostBridge(rawWebApp, options);
    }
    return createBrowserHostBridge(options);
};
