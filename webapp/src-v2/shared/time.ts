export type TimestampInput = Date | number | string | null | undefined;

const pad2 = (value: number): string => String(value).padStart(2, '0');

/** Converts a Date, epoch ms, or ISO string to epoch milliseconds, or null if invalid. */
export const toTimestampMs = (input: TimestampInput): number | null => {
    if (input === null || input === undefined) return null;
    if (input instanceof Date) {
        const ms = input.getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof input === 'number') {
        return Number.isFinite(input) ? input : null;
    }
    if (typeof input === 'string') {
        if (input.trim() === '') return null;
        const parsed = Date.parse(input);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
};

/** Formats a timestamp as `YYYY-MM-DD HH:mm` in local time, returning fallback on invalid input. */
export const formatDateTime = (input: TimestampInput, fallback = '—'): string => {
    const ms = toTimestampMs(input);
    if (ms === null) return fallback;
    const date = new Date(ms);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
};

/** Formats a timestamp as `HH:mm:ss` in local time, returning fallback on invalid input. */
export const formatShortTime = (input: TimestampInput, fallback = '—'): string => {
    const ms = toTimestampMs(input);
    if (ms === null) return fallback;
    const date = new Date(ms);
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
};

/** Formats a timestamp relative to `nowMs` in concise Chinese (e.g. `刚刚`, `5 分钟前`, `3 天前`). */
export const formatRelativeTime = (input: TimestampInput, nowMs: number = Date.now(), fallback = '—'): string => {
    const ms = toTimestampMs(input);
    if (ms === null || !Number.isFinite(nowMs)) return fallback;
    const diffSec = Math.round((nowMs - ms) / 1_000);
    const absSec = Math.abs(diffSec);
    if (absSec < 45) return '刚刚';

    const suffix = diffSec >= 0 ? '前' : '后';
    if (absSec < 3_600) {
        const minutes = Math.max(1, Math.round(absSec / 60));
        return `${minutes} 分钟${suffix}`;
    }
    if (absSec < 86_400) {
        const hours = Math.round(absSec / 3_600);
        return `${hours} 小时${suffix}`;
    }
    if (absSec < 86_400 * 30) {
        const days = Math.round(absSec / 86_400);
        return `${days} 天${suffix}`;
    }
    return formatDateTime(ms, fallback);
};
