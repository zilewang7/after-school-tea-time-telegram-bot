/**
 * Shared scheduled-task constants and Panel/Mini App DTOs.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies so both `src/` and
 * `webapp/src/` import from this single source of truth.
 */
import type { ChatType } from '../core/common.js';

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

export interface ScheduledTaskTargetUserView {
    readonly userId: number;
    readonly displayName: string;
    readonly username: string | null;
}

export interface ScheduledTaskView {
    readonly id: number;
    readonly chatId: number;
    readonly creatorUserId: number | null;
    readonly creatorName?: string | null;
    readonly sourceMessageId: number | null;
    readonly targetMessageId: number | null;
    readonly targetThreadId: number | null;
    readonly targetUserIds: readonly number[];
    readonly targetUsers?: readonly ScheduledTaskTargetUserView[];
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
    readonly canEdit?: boolean;
}

export interface ChatScheduledTasksResponse {
    readonly chatId: number;
    readonly enabled: boolean;
    readonly activeCount: number;
    readonly maxPerChat: number;
    readonly settingsLocked: boolean;
    readonly canCreate?: boolean;
    readonly chatTimezone?: string;
    readonly tasks: readonly ScheduledTaskView[];
}

export interface ScheduledTaskCreateRequest {
    readonly title?: string;
    readonly payloadText: string;
    readonly mode?: ScheduleMode;
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
    readonly targetUserIds?: readonly number[];
    readonly targetMessageId?: number | null;
    readonly targetThreadId?: number | null;
}

export interface ScheduledTaskCreateResponse {
    readonly task: ScheduledTaskView;
    readonly deduplicated: boolean;
}

export interface ScheduledTaskPatchRequest {
    readonly title?: string;
    readonly payloadText?: string;
    readonly mode?: ScheduleMode;
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
    readonly targetUserIds?: readonly number[];
    readonly targetMessageId?: number | null;
    readonly expectedUpdatedAt?: string;
}

export interface ScheduledTaskPatchResponse {
    readonly task: ScheduledTaskView;
}

export interface ScheduledTaskPreviewRequest {
    readonly delaySeconds?: number;
    readonly runAt?: string;
    readonly intervalSeconds?: number;
    readonly cronExpr?: string;
    readonly timezone?: string;
    readonly maxRuns?: number;
}

export interface ScheduledTaskPreviewResponse {
    readonly scheduleKind: ScheduleKind;
    readonly timezone: string;
    readonly nextRuns: readonly string[];
    readonly expiresAt: string | null;
}

export interface ChatMemberOption {
    readonly userId: number;
    readonly displayName: string;
    readonly username: string | null;
    readonly messageCount: number;
    readonly lastSeenAt: string;
}

export interface ChatMembersResponse {
    readonly members: readonly ChatMemberOption[];
}

export interface OpsScheduledTaskItem extends ScheduledTaskView {
    readonly chatTitle: string | null;
    readonly chatType: ChatType | null;
}

export interface OpsScheduledTasksResponse {
    readonly globalActiveCount: number;
    readonly maxGlobal: number;
    readonly tasks: readonly OpsScheduledTaskItem[];
    readonly nextBeforeId: number | null;
}

export interface CancelScheduledTaskResponse {
    readonly cancelled: boolean;
    readonly task: ScheduledTaskView;
}
