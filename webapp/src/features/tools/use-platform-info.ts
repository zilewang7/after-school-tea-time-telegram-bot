import { useMemo } from 'react';
import { resolveClientPlatform } from '../../../tools-core/platform-channel';
import type { ClientPlatform } from '../../../tools-core/types';
import { useHost } from '../../host';

export interface PlatformInfo {
    readonly platform: ClientPlatform;
    /** The WebView can write text/html to the clipboard via async ClipboardItem. */
    readonly htmlSupported: boolean;
    /** Paste events carry clipboard flavors (direction-2 input path). */
    readonly pasteSupported: boolean;
    /** navigator.clipboard.read() exists; the host may still refuse it. */
    readonly clipboardReadSupported: boolean;
}

const hasHtmlClipboard = (): boolean => {
    if (typeof ClipboardItem === 'undefined') return false;
    if (typeof ClipboardItem.supports === 'function' && !ClipboardItem.supports('text/html')) return false;
    return typeof navigator.clipboard?.write === 'function';
};

const hasPasteEvent = (): boolean => typeof window !== 'undefined' && 'onpaste' in window;

const hasClipboardRead = (): boolean => typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function';

/** Maps HostBridge platform info and browser clipboard capabilities for tools-core. */
export const usePlatformInfo = (): PlatformInfo => {
    const host = useHost();
    const rawPlatform = host.env.kind === 'telegram' ? host.env.platform : 'web';

    return useMemo<PlatformInfo>(
        () => ({
            platform: resolveClientPlatform(rawPlatform),
            htmlSupported: hasHtmlClipboard(),
            pasteSupported: hasPasteEvent(),
            clipboardReadSupported: hasClipboardRead(),
        }),
        [rawPlatform]
    );
};
