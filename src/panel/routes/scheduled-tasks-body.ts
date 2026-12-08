/**
 * Request body parsers and batched user-name enrichment for scheduled task
 * REST routes (`src/panel/routes/scheduled-tasks.ts`).
 */
import type { TelegramUser } from '../../db/telegramUserDTO.js';
import { findTelegramUsersByIds } from '../../db/queries/user-queries.js';
import type { ScheduledTask } from '../../services/scheduler-service.js';
import {
    isScheduleMode,
    type ScheduleMode,
    type ScheduledTaskCreateRequest,
    type ScheduledTaskPatchRequest,
    type ScheduledTaskPreviewRequest,
    type ScheduledTaskTargetUserView,
} from '../../shared/contracts/scheduled-tasks.js';
import type { JsonRecord } from '../json.js';
import { invalid } from '../request.js';

const IF_MATCH_MS_PATTERN = /^(?:W\/)?"(\d{1,16})"$/;

const CREATE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    'title',
    'payloadText',
    'mode',
    'delaySeconds',
    'runAt',
    'intervalSeconds',
    'cronExpr',
    'timezone',
    'maxRuns',
    'targetUserIds',
    'targetMessageId',
    'targetThreadId',
]);

const PATCH_MUTABLE_KEYS: readonly string[] = [
    'title',
    'payloadText',
    'mode',
    'delaySeconds',
    'runAt',
    'intervalSeconds',
    'cronExpr',
    'timezone',
    'maxRuns',
    'targetUserIds',
    'targetMessageId',
];

const PATCH_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    ...PATCH_MUTABLE_KEYS,
    'expectedUpdatedAt',
]);

const PREVIEW_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    'delaySeconds',
    'runAt',
    'intervalSeconds',
    'cronExpr',
    'timezone',
    'maxRuns',
]);

const assertOnlyAllowedKeys = (body: JsonRecord, allowed: ReadonlySet<string>): void => {
    const unknown = Object.keys(body).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
        throw invalid(`不支持的字段：${unknown.join(', ')}`);
    }
};

const optionalString = (body: JsonRecord, key: string): string | undefined => {
    if (!Object.hasOwn(body, key) || body[key] === undefined) return undefined;
    const value = body[key];
    if (typeof value !== 'string') throw invalid(`${key} 必须是字符串`);
    return value;
};

const optionalInteger = (body: JsonRecord, key: string): number | undefined => {
    if (!Object.hasOwn(body, key) || body[key] === undefined) return undefined;
    const value = body[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
        throw invalid(`${key} 必须是整数`);
    }
    return value;
};

const optionalNullablePositiveInt = (body: JsonRecord, key: string): number | null | undefined => {
    if (!Object.hasOwn(body, key) || body[key] === undefined) return undefined;
    const value = body[key];
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw invalid(`${key} 必须是正整数或 null`);
    }
    return value;
};

const optionalMode = (body: JsonRecord): ScheduleMode | undefined => {
    const raw = optionalString(body, 'mode');
    if (raw === undefined) return undefined;
    if (!isScheduleMode(raw)) {
        throw invalid('mode 必须是 static 或 agent');
    }
    return raw;
};

const optionalTargetUserIds = (body: JsonRecord): readonly number[] | undefined => {
    if (!Object.hasOwn(body, 'targetUserIds') || body.targetUserIds === undefined) return undefined;
    const value = body.targetUserIds;
    if (!Array.isArray(value)) {
        throw invalid('targetUserIds 必须是用户 ID 数组');
    }
    const ids: number[] = [];
    for (const item of value) {
        if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
            throw invalid('targetUserIds 只能包含正整数用户 ID');
        }
        ids.push(item);
    }
    return ids;
};

const parseExpectedUpdatedAt = (raw: unknown): Date | null => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') {
        throw invalid('expectedUpdatedAt 必须是 ISO 时间字符串');
    }
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) {
        throw invalid('expectedUpdatedAt 必须是 ISO 时间字符串');
    }
    return new Date(ms);
};

/** Parse `If-Match: W/"<ms>"` as a fallback optimistic lock when body omits `expectedUpdatedAt` */
export const parseIfMatchUpdatedAt = (raw: string | undefined): Date | null => {
    if (raw === undefined) return null;
    const matched = IF_MATCH_MS_PATTERN.exec(raw.trim());
    if (matched?.[1] === undefined) return null;
    const ms = Number(matched[1]);
    return Number.isSafeInteger(ms) ? new Date(ms) : null;
};

export const parseCreateScheduledTaskBody = (body: JsonRecord): ScheduledTaskCreateRequest => {
    assertOnlyAllowedKeys(body, CREATE_ALLOWED_KEYS);
    const payloadText = optionalString(body, 'payloadText');
    if (payloadText === undefined) {
        throw invalid('缺少必填字段 payloadText');
    }
    return {
        title: optionalString(body, 'title'),
        payloadText,
        mode: optionalMode(body),
        delaySeconds: optionalInteger(body, 'delaySeconds'),
        runAt: optionalString(body, 'runAt'),
        intervalSeconds: optionalInteger(body, 'intervalSeconds'),
        cronExpr: optionalString(body, 'cronExpr'),
        timezone: optionalString(body, 'timezone'),
        maxRuns: optionalInteger(body, 'maxRuns'),
        targetUserIds: optionalTargetUserIds(body),
        targetMessageId: optionalNullablePositiveInt(body, 'targetMessageId'),
        targetThreadId: optionalNullablePositiveInt(body, 'targetThreadId'),
    };
};

export interface ParsedPatchScheduledTaskBody {
    readonly patch: Omit<ScheduledTaskPatchRequest, 'expectedUpdatedAt'>;
    readonly expectedUpdatedAt: Date | null;
}

export const parsePatchScheduledTaskBody = (body: JsonRecord): ParsedPatchScheduledTaskBody => {
    assertOnlyAllowedKeys(body, PATCH_ALLOWED_KEYS);
    const hasMutableField = PATCH_MUTABLE_KEYS.some(
        (key) => Object.hasOwn(body, key) && body[key] !== undefined
    );
    if (!hasMutableField) {
        throw invalid('至少需要提供一个要修改的字段');
    }
    return {
        patch: {
            title: optionalString(body, 'title'),
            payloadText: optionalString(body, 'payloadText'),
            mode: optionalMode(body),
            delaySeconds: optionalInteger(body, 'delaySeconds'),
            runAt: optionalString(body, 'runAt'),
            intervalSeconds: optionalInteger(body, 'intervalSeconds'),
            cronExpr: optionalString(body, 'cronExpr'),
            timezone: optionalString(body, 'timezone'),
            maxRuns: optionalInteger(body, 'maxRuns'),
            targetUserIds: optionalTargetUserIds(body),
            targetMessageId: optionalNullablePositiveInt(body, 'targetMessageId'),
        },
        expectedUpdatedAt: parseExpectedUpdatedAt(body.expectedUpdatedAt),
    };
};

export const parsePreviewScheduledTaskBody = (body: JsonRecord): ScheduledTaskPreviewRequest => {
    assertOnlyAllowedKeys(body, PREVIEW_ALLOWED_KEYS);
    return {
        delaySeconds: optionalInteger(body, 'delaySeconds'),
        runAt: optionalString(body, 'runAt'),
        intervalSeconds: optionalInteger(body, 'intervalSeconds'),
        cronExpr: optionalString(body, 'cronExpr'),
        timezone: optionalString(body, 'timezone'),
        maxRuns: optionalInteger(body, 'maxRuns'),
    };
};

/** Build a clean display name from a stored TelegramUser row */
export const displayNameOfTelegramUser = (user: Pick<TelegramUser, 'firstName' | 'lastName' | 'username' | 'userId'>): string => {
    const fullName = [user.firstName, user.lastName].filter((part): part is string => Boolean(part && part.trim() !== '')).join(' ').trim();
    if (fullName !== '') return fullName;
    if (user.username !== null && user.username !== '') return `@${user.username}`;
    return `用户 #${user.userId}`;
};

export interface BatchedTaskUserDirectory {
    readonly usersById: ReadonlyMap<number, TelegramUser>;
}

/** Load all creator & target users across a list of scheduled tasks in one batched query */
export const loadTaskUserDirectory = async (
    tasks: readonly Pick<ScheduledTask, 'creatorUserId' | 'targetUserIds'>[]
): Promise<BatchedTaskUserDirectory> => {
    const idSet = new Set<number>();
    for (const task of tasks) {
        if (task.creatorUserId !== null && task.creatorUserId > 0) {
            idSet.add(task.creatorUserId);
        }
        for (const uid of task.targetUserIds) {
            if (uid > 0) idSet.add(uid);
        }
    }
    const users = await findTelegramUsersByIds([...idSet]);
    return {
        usersById: new Map(users.map((user) => [user.userId, user])),
    };
};

export const taskCreatorNameOf = (
    task: Pick<ScheduledTask, 'creatorUserId'>,
    directory: BatchedTaskUserDirectory
): string | null => {
    if (task.creatorUserId === null) return null;
    const user = directory.usersById.get(task.creatorUserId);
    return user === undefined ? `用户 #${task.creatorUserId}` : displayNameOfTelegramUser(user);
};

export const taskTargetUsersOf = (
    task: Pick<ScheduledTask, 'targetUserIds' | 'targetFallbackNames'>,
    directory: BatchedTaskUserDirectory
): readonly ScheduledTaskTargetUserView[] =>
    task.targetUserIds.map((userId) => {
        const user = directory.usersById.get(userId);
        if (user !== undefined) {
            return {
                userId,
                displayName: displayNameOfTelegramUser(user),
                username: user.username,
            };
        }
        const fallback = task.targetFallbackNames[String(userId)];
        return {
            userId,
            displayName: fallback !== undefined && fallback !== '' ? fallback : `用户 #${userId}`,
            username: null,
        };
    });
