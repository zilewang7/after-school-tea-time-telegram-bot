/**
 * Zero-dependency 5-field cron parser, IANA timezone solver (DST-safe via
 * Intl.DateTimeFormat), ISO timestamp parser, and human-readable formatters.
 */
import { SCHEDULE_MIN_INTERVAL_SECONDS } from '../shared/contracts/scheduled-tasks.js';

export interface ParsedCron {
    readonly raw: string;
    readonly minutes: readonly number[];
    readonly hours: readonly number[];
    readonly daysOfMonth: readonly number[];
    readonly months: readonly number[];
    readonly daysOfWeek: readonly number[];
    readonly domWildcard: boolean;
    readonly dowWildcard: boolean;
}

export type CronParseResult =
    | { readonly ok: true; readonly value: ParsedCron }
    | { readonly ok: false; readonly error: string };

export type RunAtParseResult =
    | { readonly ok: true; readonly date: Date }
    | { readonly ok: false; readonly error: string };

const MONTH_NAMES: Readonly<Record<string, number>> = {
    JAN: 1,
    FEB: 2,
    MAR: 3,
    APR: 4,
    MAY: 5,
    JUN: 6,
    JUL: 7,
    AUG: 8,
    SEP: 9,
    OCT: 10,
    NOV: 11,
    DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
    SUN: 0,
    MON: 1,
    TUE: 2,
    WED: 3,
    THU: 4,
    FRI: 5,
    SAT: 6,
};

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

const getPartsFormatter = (timeZone: string): Intl.DateTimeFormat => {
    let formatter = formatterCache.get(timeZone);
    if (formatter === undefined) {
        formatter = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            weekday: 'short',
            hourCycle: 'h23',
        });
        formatterCache.set(timeZone, formatter);
    }
    return formatter;
};

/** Validate an IANA timezone name (e.g. 'Asia/Shanghai', 'UTC', 'America/New_York') */
export const isValidTimeZone = (timeZone: string): boolean => {
    const trimmed = timeZone.trim();
    if (trimmed === '' || trimmed.length > 64) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
        return true;
    } catch {
        return false;
    }
};

interface ZonedParts {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
    readonly second: number;
    readonly dow: number;
}

const zonedPartsOf = (epochMs: number, timeZone: string): ZonedParts => {
    const parts = getPartsFormatter(timeZone).formatToParts(new Date(epochMs));
    let year = 0;
    let month = 1;
    let day = 1;
    let hour = 0;
    let minute = 0;
    let second = 0;
    let dow = 0;
    for (const part of parts) {
        if (part.type === 'year') year = Number.parseInt(part.value, 10);
        else if (part.type === 'month') month = Number.parseInt(part.value, 10);
        else if (part.type === 'day') day = Number.parseInt(part.value, 10);
        else if (part.type === 'hour') hour = Number.parseInt(part.value, 10) % 24;
        else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
        else if (part.type === 'second') second = Number.parseInt(part.value, 10);
        else if (part.type === 'weekday') dow = WEEKDAY_MAP[part.value] ?? 0;
    }
    return { year, month, day, hour, minute, second, dow };
};

/**
 * Convert a wall-clock timestamp in `timeZone` to UTC epoch ms.
 * Returns null if the wall-clock time does not exist due to a DST spring-forward gap.
 */
export const zonedWallClockToUtcMs = (
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second: number,
    timeZone: string
): number | null => {
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    let candidate = targetAsUtc;
    // Two fixed-point steps converge even across DST offset transitions
    for (let step = 0; step < 3; step += 1) {
        const local = zonedPartsOf(candidate, timeZone);
        const localAsUtc = Date.UTC(
            local.year,
            local.month - 1,
            local.day,
            local.hour,
            local.minute,
            local.second
        );
        const diff = localAsUtc - targetAsUtc;
        if (diff === 0) break;
        candidate -= diff;
    }
    const verified = zonedPartsOf(candidate, timeZone);
    if (
        verified.year !== year ||
        verified.month !== month ||
        verified.day !== day ||
        verified.hour !== hour ||
        verified.minute !== minute ||
        verified.second !== second
    ) {
        return null;
    }
    return candidate;
};

const parseTokenNumber = (
    raw: string,
    min: number,
    max: number,
    names: Readonly<Record<string, number>> | null,
    normalizeSevenToZero: boolean
): number | null => {
    const upper = raw.toUpperCase();
    if (names !== null && upper in names) {
        return names[upper] ?? null;
    }
    if (!/^\d+$/.test(raw)) return null;
    const parsed = Number.parseInt(raw, 10);
    if (normalizeSevenToZero && parsed === 7) return 0;
    if (parsed < min || parsed > max) return null;
    return parsed;
};

const parseCronField = (
    raw: string,
    min: number,
    max: number,
    names: Readonly<Record<string, number>> | null,
    normalizeSevenToZero: boolean
): { readonly ok: true; readonly values: readonly number[]; readonly wildcard: boolean } | { readonly ok: false; readonly error: string } => {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: false, error: 'cron 字段不能为空' };
    if (trimmed === '*') {
        const all: number[] = [];
        for (let value = min; value <= max; value += 1) {
            all.push(normalizeSevenToZero && value === 7 ? 0 : value);
        }
        return { ok: true, values: [...new Set(all)].sort((a, b) => a - b), wildcard: true };
    }

    const effectiveMax = normalizeSevenToZero ? 6 : max;
    const result = new Set<number>();
    for (const part of trimmed.split(',')) {
        const segment = part.trim();
        if (segment === '') return { ok: false, error: `cron 字段包含空项：${raw}` };
        const slashParts = segment.split('/');
        if (slashParts.length > 2) {
            return { ok: false, error: `cron 步长语法无效：${segment}` };
        }
        const rangePart = slashParts[0] ?? '';
        let step = 1;
        if (slashParts.length === 2) {
            const stepRaw = slashParts[1] ?? '';
            if (!/^\d+$/.test(stepRaw)) {
                return { ok: false, error: `cron 步长必须是正整数：${segment}` };
            }
            step = Number.parseInt(stepRaw, 10);
            if (step <= 0) {
                return { ok: false, error: `cron 步长必须大于 0：${segment}` };
            }
        }

        if (rangePart === '*') {
            for (let value = min; value <= effectiveMax; value += step) {
                result.add(value);
            }
            continue;
        }

        const dashParts = rangePart.split('-');
        if (dashParts.length > 2) {
            return { ok: false, error: `cron 范围语法无效：${segment}` };
        }
        if (dashParts.length === 1) {
            const start = parseTokenNumber(
                rangePart,
                min,
                max,
                names,
                normalizeSevenToZero
            );
            if (start === null) {
                return { ok: false, error: `cron 数值越界或无效：${segment}` };
            }
            if (slashParts.length === 2) {
                for (let value = start; value <= effectiveMax; value += step) {
                    result.add(value);
                }
            } else {
                result.add(start);
            }
            continue;
        }

        const start = parseTokenNumber(
            dashParts[0] ?? '',
            min,
            max,
            names,
            normalizeSevenToZero
        );
        const rawEnd = dashParts[1] ?? '';
        // Allow `5-7` for Friday..Sunday when normalizing dow 7 -> 0
        const rawEndNumeric = /^\d+$/.test(rawEnd) ? Number.parseInt(rawEnd, 10) : null;
        if (start === null) {
            return { ok: false, error: `cron 范围起点无效：${segment}` };
        }
        if (normalizeSevenToZero && rawEndNumeric === 7) {
            for (let value = start; value <= 7; value += step) {
                result.add(value === 7 ? 0 : value);
            }
            continue;
        }
        const end = parseTokenNumber(rawEnd, min, max, names, normalizeSevenToZero);
        if (end === null || end < start) {
            return { ok: false, error: `cron 范围终点无效或小于起点：${segment}` };
        }
        for (let value = start; value <= end; value += step) {
            result.add(value);
        }
    }

    if (result.size === 0) {
        return { ok: false, error: `cron 字段没有匹配任何值：${raw}` };
    }
    return { ok: true, values: [...result].sort((a, b) => a - b), wildcard: false };
};

/** Parse a standard 5-field cron expression (`min hour dom mon dow`) */
export const parseCronExpression = (expr: string): CronParseResult => {
    const trimmed = expr.trim().replace(/\s+/g, ' ');
    const fields = trimmed.split(' ');
    if (fields.length !== 5) {
        return {
            ok: false,
            error: 'cron 表达式必须包含 5 段（分 时 日 月 周，例如 "0 9 * * 1-5"）。',
        };
    }

    const minute = parseCronField(fields[0] ?? '', 0, 59, null, false);
    if (!minute.ok) return minute;
    const hour = parseCronField(fields[1] ?? '', 0, 23, null, false);
    if (!hour.ok) return hour;
    const dom = parseCronField(fields[2] ?? '', 1, 31, null, false);
    if (!dom.ok) return dom;
    const month = parseCronField(fields[3] ?? '', 1, 12, MONTH_NAMES, false);
    if (!month.ok) return month;
    const dow = parseCronField(fields[4] ?? '', 0, 7, DOW_NAMES, true);
    if (!dow.ok) return dow;

    return {
        ok: true,
        value: {
            raw: trimmed,
            minutes: minute.values,
            hours: hour.values,
            daysOfMonth: dom.values,
            months: month.values,
            daysOfWeek: dow.values,
            domWildcard: dom.wildcard,
            dowWildcard: dow.wildcard,
        },
    };
};

const daysInMonth = (year: number, month: number): number =>
    new Date(Date.UTC(year, month, 0)).getUTCDate();

const dayOfWeekOfYmd = (year: number, month: number, day: number): number =>
    new Date(Date.UTC(year, month - 1, day)).getUTCDay();

const dayMatchesCron = (cron: ParsedCron, year: number, month: number, day: number): boolean => {
    const domMatch = cron.daysOfMonth.includes(day);
    const dowMatch = cron.daysOfWeek.includes(dayOfWeekOfYmd(year, month, day));
    if (cron.domWildcard && cron.dowWildcard) return true;
    if (cron.domWildcard) return dowMatch;
    if (cron.dowWildcard) return domMatch;
    // Standard Vixie cron: when both dom and dow are restricted, either matches
    return domMatch || dowMatch;
};

/**
 * Compute the next UTC timestamp strictly after `afterMs` matching `cron` in `timeZone`.
 * Searches up to 4 years ahead (covering Feb 29 leap years). Returns null if unreachable.
 */
export const computeNextCronRun = (
    cron: ParsedCron,
    afterMs: number,
    timeZone: string
): Date | null => {
    const startMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
    const startLocal = zonedPartsOf(startMs, timeZone);
    const maxYear = startLocal.year + 4;

    let year = startLocal.year;
    let month = startLocal.month;
    let day = startLocal.day;
    let hour = startLocal.hour;
    let minute = startLocal.minute;

    while (year <= maxYear) {
        if (!cron.months.includes(month)) {
            const nextMonth = cron.months.find((candidate) => candidate > month);
            if (nextMonth === undefined) {
                year += 1;
                month = cron.months[0] ?? 1;
            } else {
                month = nextMonth;
            }
            day = 1;
            hour = 0;
            minute = 0;
            continue;
        }

        const monthDays = daysInMonth(year, month);
        if (day > monthDays) {
            month += 1;
            if (month > 12) {
                year += 1;
                month = 1;
            }
            day = 1;
            hour = 0;
            minute = 0;
            continue;
        }

        if (!dayMatchesCron(cron, year, month, day)) {
            day += 1;
            hour = 0;
            minute = 0;
            continue;
        }

        if (!cron.hours.includes(hour)) {
            const nextHour = cron.hours.find((candidate) => candidate > hour);
            if (nextHour === undefined) {
                day += 1;
                hour = 0;
            } else {
                hour = nextHour;
            }
            minute = 0;
            continue;
        }

        const nextMinute = cron.minutes.find((candidate) => candidate >= minute);
        if (nextMinute === undefined) {
            hour += 1;
            minute = 0;
            if (hour > 23) {
                day += 1;
                hour = 0;
            }
            continue;
        }

        minute = nextMinute;
        const utcMs = zonedWallClockToUtcMs(year, month, day, hour, minute, 0, timeZone);
        if (utcMs !== null && utcMs > afterMs) {
            return new Date(utcMs);
        }

        // Advance one minute past a DST spring-forward gap or repeated fall-back minute
        minute += 1;
        if (minute > 59) {
            minute = 0;
            hour += 1;
            if (hour > 23) {
                hour = 0;
                day += 1;
            }
        }
    }

    return null;
};

/**
 * Reject high-frequency cron expressions whose consecutive runs fall below the
 * minimum allowed interval (default 15 minutes).
 */
export const validateCronMinInterval = (
    cron: ParsedCron,
    timeZone: string,
    fromMs: number,
    minIntervalSeconds: number = SCHEDULE_MIN_INTERVAL_SECONDS
): { readonly ok: true; readonly firstRun: Date } | { readonly ok: false; readonly error: string } => {
    const minIntervalMs = minIntervalSeconds * 1000;
    const minMinutes = Math.ceil(minIntervalSeconds / 60);

    // Fast static check on the minute list within the same hour
    for (let index = 1; index < cron.minutes.length; index += 1) {
        const gapMinutes = (cron.minutes[index] ?? 0) - (cron.minutes[index - 1] ?? 0);
        if (gapMinutes * 60 < minIntervalSeconds) {
            return {
                ok: false,
                error: `周期任务的最小触发间隔为 ${minMinutes} 分钟，当前 cron 过于频繁：${cron.raw}`,
            };
        }
    }

    const firstRun = computeNextCronRun(cron, fromMs, timeZone);
    if (firstRun === null) {
        return { ok: false, error: `cron 表达式在未来 4 年内没有任何有效触发时间：${cron.raw}` };
    }

    let previous = firstRun.getTime();
    for (let sample = 0; sample < 16; sample += 1) {
        const next = computeNextCronRun(cron, previous, timeZone);
        if (next === null) break;
        const gapMs = next.getTime() - previous;
        if (gapMs < minIntervalMs) {
            return {
                ok: false,
                error: `周期任务的最小触发间隔为 ${minMinutes} 分钟，当前 cron 存在过密触发：${cron.raw}`,
            };
        }
        previous = next.getTime();
    }

    return { ok: true, firstRun };
};

const LOCAL_ISO_PATTERN =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const EXPLICIT_OFFSET_PATTERN = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Parse an ISO 8601 timestamp string. Strings with an explicit offset (`Z` or
 * `±HH:MM`) are parsed directly; strings without an offset are interpreted in
 * `fallbackTimeZone`.
 */
export const parseRunAtIso = (raw: string, fallbackTimeZone: string): RunAtParseResult => {
    const trimmed = raw.trim();
    if (trimmed === '') {
        return { ok: false, error: 'run_at 不能为空。' };
    }
    if (EXPLICIT_OFFSET_PATTERN.test(trimmed)) {
        const parsedMs = Date.parse(trimmed);
        if (!Number.isFinite(parsedMs)) {
            return { ok: false, error: `run_at 时间格式无效：${raw}` };
        }
        return { ok: true, date: new Date(parsedMs) };
    }

    const matched = LOCAL_ISO_PATTERN.exec(trimmed);
    if (matched === null) {
        return {
            ok: false,
            error: `run_at 必须是 ISO 8601 格式（如 "2026-12-08T09:00:00+08:00" 或 "2026-12-08T09:00"）：${raw}`,
        };
    }

    const year = Number.parseInt(matched[1] ?? '', 10);
    const month = Number.parseInt(matched[2] ?? '', 10);
    const day = Number.parseInt(matched[3] ?? '', 10);
    const hour = Number.parseInt(matched[4] ?? '', 10);
    const minute = Number.parseInt(matched[5] ?? '', 10);
    const second = matched[6] === undefined ? 0 : Number.parseInt(matched[6], 10);
    if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysInMonth(year, month) ||
        hour > 23 ||
        minute > 59 ||
        second > 59
    ) {
        return { ok: false, error: `run_at 包含非法日期或时间：${raw}` };
    }

    const utcMs = zonedWallClockToUtcMs(year, month, day, hour, minute, second, fallbackTimeZone);
    if (utcMs === null) {
        return {
            ok: false,
            error: `run_at 在时区 ${fallbackTimeZone} 中因夏令时跳变不存在：${raw}`,
        };
    }
    return { ok: true, date: new Date(utcMs) };
};

/** Format a UTC Date into `YYYY/MM/DD HH:mm 周X（TimeZone）` */
export const formatScheduledTimeLocal = (date: Date, timeZone: string): string => {
    const safeTz = isValidTimeZone(timeZone) ? timeZone : 'Asia/Shanghai';
    const datePart = new Intl.DateTimeFormat('zh-CN', {
        timeZone: safeTz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);
    const timePart = new Intl.DateTimeFormat('zh-CN', {
        timeZone: safeTz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).format(date);
    const weekday = new Intl.DateTimeFormat('zh-CN', {
        timeZone: safeTz,
        weekday: 'short',
    }).format(date);
    return `${datePart} ${timePart} ${weekday}（${safeTz}）`;
};

/** Format a human-friendly Chinese relative countdown like `约 2 小时 15 分钟后` */
export const formatRelativeDelay = (targetMs: number, nowMs: number): string => {
    const diffSeconds = Math.round((targetMs - nowMs) / 1000);
    if (diffSeconds <= 0) return '即将执行';
    if (diffSeconds < 60) return `${diffSeconds} 秒后`;
    const totalMinutes = Math.round(diffSeconds / 60);
    if (totalMinutes < 60) return `约 ${totalMinutes} 分钟后`;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours < 24) {
        return minutes === 0 ? `约 ${hours} 小时后` : `约 ${hours} 小时 ${minutes} 分钟后`;
    }
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours === 0 ? `约 ${days} 天后` : `约 ${days} 天 ${remHours} 小时后`;
};
