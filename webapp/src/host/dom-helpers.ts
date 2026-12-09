import { getProperty, isCallable, isRecord } from '../shared';
import type { DownloadOutcome, HostHaptics } from './types';

export const NOOP_HAPTICS: HostHaptics = {
    notify: () => undefined,
    impact: () => undefined,
    selection: () => undefined,
};

export const resolveTargetWindow = (override?: Window | null): Window | null => {
    if (override !== undefined) return override;
    return typeof window !== 'undefined' ? window : null;
};

export const resolveTargetDocument = (override?: Document | null, win?: Window | null): Document | null => {
    if (override !== undefined) return override;
    if (win !== null && win !== undefined && win.document !== undefined) return win.document;
    return typeof document !== 'undefined' ? document : null;
};

/** Safe window.confirm wrapper: returns null when unavailable or throwing so callers fail closed. */
export const safeWindowConfirm = (win: Window | null, message: string): boolean | null => {
    if (win === null || !isCallable(win.confirm)) return null;
    try {
        return Boolean(win.confirm(message));
    } catch {
        return null;
    }
};

/** Safe window.alert wrapper that never throws in headless or restricted environments. */
export const safeWindowAlert = (win: Window | null, message: string): void => {
    if (win === null || !isCallable(win.alert)) return;
    try {
        win.alert(message);
    } catch {
        // Ignore alert failures in non-interactive WebViews
    }
};

/** Safe window.open wrapper with noopener,noreferrer. */
export const safeWindowOpen = (win: Window | null, url: string): void => {
    if (win === null || !isCallable(win.open)) return;
    try {
        win.open(url, '_blank', 'noopener,noreferrer');
    } catch {
        // Ignore popup blocker or environment errors
    }
};

/** Safe window.close wrapper. */
export const safeWindowClose = (win: Window | null): void => {
    if (win === null || !isCallable(win.close)) return;
    try {
        win.close();
    } catch {
        // Browsers ignore close() on tabs not opened by script
    }
};

export interface LocalStorageOps {
    readonly read: (key: string) => string | null;
    readonly write: (key: string, value: string) => boolean;
    readonly remove: (key: string) => boolean;
}

/** Exception-safe localStorage wrapper (handles private mode / quota errors). */
export const createLocalStorageOps = (win: Window | null): LocalStorageOps => ({
    read: (key: string): string | null => {
        if (win === null) return null;
        try {
            return win.localStorage.getItem(key);
        } catch {
            return null;
        }
    },
    write: (key: string, value: string): boolean => {
        if (win === null) return false;
        try {
            win.localStorage.setItem(key, value);
            return true;
        } catch {
            return false;
        }
    },
    remove: (key: string): boolean => {
        if (win === null) return false;
        try {
            win.localStorage.removeItem(key);
            return true;
        } catch {
            return false;
        }
    },
});

/** Triggers a browser download via a temporary `<a download>` anchor element. */
export const downloadViaBrowserLink = (doc: Document | null, url: string, fileName: string): DownloadOutcome => {
    if (doc === null || doc.body === null) {
        return { status: 'failed', fallbackCopyRecommended: false };
    }
    try {
        const anchor = doc.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        anchor.rel = 'noopener noreferrer';
        anchor.style.display = 'none';
        doc.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return { status: 'started', method: 'browser-link' };
    } catch {
        return { status: 'failed', fallbackCopyRecommended: false };
    }
};

/** Triggers a text file download via Blob + object URL. */
export const downloadViaBrowserBlob = (
    win: Window | null,
    doc: Document | null,
    text: string,
    fileName: string,
    mimeType: string
): DownloadOutcome => {
    if (doc === null || doc.body === null) {
        return { status: 'failed', fallbackCopyRecommended: true };
    }
    const candidateUrlApi = win !== null ? getProperty(win, 'URL') : undefined;
    const urlApi =
        (isRecord(candidateUrlApi) || isCallable(candidateUrlApi)) &&
        isCallable(getProperty(candidateUrlApi, 'createObjectURL'))
            ? candidateUrlApi
            : typeof URL !== 'undefined'
              ? URL
              : null;
    if (urlApi === null) {
        return { status: 'failed', fallbackCopyRecommended: true };
    }
    const createObjectUrlFn = getProperty(urlApi, 'createObjectURL');
    const revokeObjectUrlFn = getProperty(urlApi, 'revokeObjectURL');
    if (!isCallable(createObjectUrlFn)) {
        return { status: 'failed', fallbackCopyRecommended: true };
    }
    let objectUrl: string | null = null;
    try {
        const blob = new Blob([text], { type: mimeType });
        const created = Reflect.apply(createObjectUrlFn, urlApi, [blob]);
        if (typeof created !== 'string') {
            return { status: 'failed', fallbackCopyRecommended: true };
        }
        objectUrl = created;
        const anchor = doc.createElement('a');
        anchor.href = created;
        anchor.download = fileName;
        anchor.style.display = 'none';
        doc.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return { status: 'started', method: 'browser-blob' };
    } catch {
        return { status: 'failed', fallbackCopyRecommended: true };
    } finally {
        if (objectUrl !== null && isCallable(revokeObjectUrlFn)) {
            try {
                Reflect.apply(revokeObjectUrlFn, urlApi, [objectUrl]);
            } catch {
                // Ignore revoke errors
            }
        }
    }
};
