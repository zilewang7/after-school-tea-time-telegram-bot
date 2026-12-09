/** Clamps a numeric value into the inclusive range [min, max]. */
export const clampNumber = (value: number, min: number, max: number): number => {
    if (!Number.isFinite(value)) return min;
    if (value < min) return min;
    if (value > max) return max;
    return value;
};

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** Formats a byte count into a human-readable string (e.g. `1.5 KB`). */
export const formatBytes = (bytes: number, decimals = 1): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const safeDecimals = Math.max(0, Math.floor(decimals));
    let unitIndex = 0;
    let scaled = bytes;
    while (scaled >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
        scaled /= 1024;
        unitIndex += 1;
    }
    const unit = BYTE_UNITS[unitIndex] ?? 'B';
    if (unitIndex === 0) return `${Math.round(scaled)} ${unit}`;
    return `${scaled.toFixed(safeDecimals)} ${unit}`;
};

/** Formats an integer/number compactly (e.g. `1.2k`, `3.4M`). */
export const formatCompactNumber = (value: number): string => {
    if (!Number.isFinite(value)) return '0';
    const abs = Math.abs(value);
    const sign = value < 0 ? '-' : '';
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    return `${Math.round(value)}`;
};

/** Formats a ratio (0..1) or percentage into a percentage string. */
export const formatPercent = (ratio: number, decimals = 0): string => {
    if (!Number.isFinite(ratio)) return '0%';
    const safeDecimals = Math.max(0, Math.floor(decimals));
    return `${(ratio * 100).toFixed(safeDecimals)}%`;
};

/** Formats a duration in milliseconds into a concise label (e.g. `450ms`, `12.3s`, `2m 15s`). */
export const formatDurationMs = (durationMs: number): string => {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return '0ms';
    if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
    const totalSeconds = durationMs / 1_000;
    if (totalSeconds < 60) return `${totalSeconds.toFixed(1).replace(/\.0$/, '')}s`;
    const wholeSeconds = Math.floor(totalSeconds);
    const minutes = Math.floor(wholeSeconds / 60);
    const seconds = wholeSeconds % 60;
    if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const remMinutes = minutes % 60;
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
};

/** Truncates text to at most `maxLength` characters, appending an ellipsis when trimmed. */
export const truncateText = (text: string, maxLength: number, ellipsis = '…'): string => {
    if (maxLength <= 0) return '';
    if (text.length <= maxLength) return text;
    if (maxLength <= ellipsis.length) return ellipsis.slice(0, maxLength);
    return `${text.slice(0, maxLength - ellipsis.length)}${ellipsis}`;
};
