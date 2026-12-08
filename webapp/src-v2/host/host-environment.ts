export type HostKind = 'telegram' | 'browser';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Detects whether the Mini App is running inside Telegram WebApp with initData. */
export const detectHostKind = (): HostKind => {
    if (typeof window === 'undefined') return 'browser';
    const telegram: unknown = Reflect.get(window, 'Telegram');
    if (!isRecord(telegram)) return 'browser';
    const webApp = telegram['WebApp'];
    if (!isRecord(webApp)) return 'browser';
    const initData = webApp['initData'];
    return typeof initData === 'string' && initData.length > 0 ? 'telegram' : 'browser';
};
