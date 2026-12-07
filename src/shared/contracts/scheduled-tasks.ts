/**
 * Shared scheduled-task constants and Panel/Mini App DTOs.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies so both `src/` and
 * `webapp/src/` import from this single source of truth.
 */

export const SCHEDULE_KINDS = ['once', 'interval', 'cron'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export const SCHEDULE_MODES = ['static', 'agent'] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

export const SCHEDULE_STATUSES = [
    'pending',
    'running',
    'completed',
    'failed',
    'missed',
    'cancelled',
] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export const SCHEDULE_ACTIVE_STATUSES: readonly ScheduleStatus[] = ['pending', 'running'];
export const SCHEDULE_TERMINAL_STATUSES: readonly ScheduleStatus[] = [
    'completed',
    'failed',
    'missed',
    'cancelled',
];

export const SCHEDULE_MISFIRE_POLICIES = ['grace', 'skip', 'always'] as const;
export type ScheduleMisfirePolicy = (typeof SCHEDULE_MISFIRE_POLICIES)[number];

export const SCHEDULE_STATUS_FILTERS = ['active', 'terminal', 'all'] as const;
export type ScheduleStatusFilter = (typeof SCHEDULE_STATUS_FILTERS)[number];

const SCHEDULE_KIND_SET: ReadonlySet<string> = new Set(SCHEDULE_KINDS);
const SCHEDULE_MODE_SET: ReadonlySet<string> = new Set(SCHEDULE_MODES);
const SCHEDULE_STATUS_SET: ReadonlySet<string> = new Set(SCHEDULE_STATUSES);
const SCHEDULE_FILTER_SET: ReadonlySet<string> = new Set(SCHEDULE_STATUS_FILTERS);

export const isScheduleKind = (value: string): value is ScheduleKind => SCHEDULE_KIND_SET.has(value);
export const isScheduleMode = (value: string): value is ScheduleMode => SCHEDULE_MODE_SET.has(value);
export const isScheduleStatus = (value: string): value is ScheduleStatus => SCHEDULE_STATUS_SET.has(value);
export const isScheduleStatusFilter = (value: string): value is ScheduleStatusFilter =>
    SCHEDULE_FILTER_SET.has(value);

/** Validation & anti-abuse bounds shared by tools, services and UI */
export const SCHEDULE_TITLE_MAX_CODE_POINTS = 60;
export const SCHEDULE_PAYLOAD_MAX_CODE_POINTS = 2000;
export const SCHEDULE_CONTEXT_SNAPSHOT_MAX_CODE_POINTS = 800;
export const SCHEDULE_DEDUPE_KEY_MAX_LENGTH = 128;
export const SCHEDULE_MIN_DELAY_SECONDS = 15;
export const SCHEDULE_MAX_DELAY_SECONDS = 365 * 24 * 60 * 60;
export const SCHEDULE_MIN_INTERVAL_SECONDS = 15 * 60;
export const SCHEDULE_MAX_INTERVAL_SECONDS = 365 * 24 * 60 * 60;
export const SCHEDULE_MAX_RUNS_LIMIT = 365;
export const SCHEDULE_DEFAULT_RECURRING_TTL_DAYS = 90;
export const SCHEDULE_DEFAULT_MISFIRE_GRACE_MS = 30 * 60 * 1000;
export const SCHEDULE_DEFAULT_MAX_RETRIES = 3;
export const SCHEDULE_MAX_PER_REPLY = 3;
export const SCHEDULE_DEFAULT_MAX_PER_CHAT = 20;
export const SCHEDULE_DEFAULT_MAX_PER_USER = 5;
export const SCHEDULE_DEFAULT_MAX_GLOBAL = 200;
export const SCHEDULE_TERMINAL_RETENTION_DAYS = 30;
export const SCHEDULE_MAX_MENTION_USERS = 10;

export interface ScheduledTaskView {
    readonly id: number;
    readonly chatId: number;
    readonly creatorUserId: number | null;
    readonly sourceMessageId: number | null;
    readonly targetMessageId: number | null;
    readonly targetThreadId: number | null;
    readonly targetUserIds: readonly number[];
    readonly scheduleKind: ScheduleKind;
    readonly nextRunAt: string;
    readonly intervalSeconds: number | null;
    readonly cronExpr: string | null;
    readonly timezone: string;
    readonly maxRuns: number | null;
    readonly runCount: number;
    readonly expiresAt: string | null;
    readonly mode: ScheduleMode;
    readonly title: string;
    readonly payloadText: string;
    readonly status: ScheduleStatus;
    readonly retryCount: number;
    readonly maxRetries: number;
    readonly lastError: string | null;
    readonly lastRunAt: string | null;
    readonly sentMessageId: number | null;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly canCancel: boolean;
}

export interface ChatScheduledTasksResponse {
    readonly chatId: number;
    readonly enabled: boolean;
    readonly activeCount: number;
    readonly maxPerChat: number;
    readonly settingsLocked: boolean;
    readonly tasks: readonly ScheduledTaskView[];
}

export interface CancelScheduledTaskResponse {
    readonly cancelled: boolean;
    readonly task: ScheduledTaskView;
}
