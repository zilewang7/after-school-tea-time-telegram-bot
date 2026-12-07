import type {
    CreationOptional,
    InferAttributes,
    InferCreationAttributes,
} from '@sequelize/core';
import { DataTypes, Model } from '@sequelize/core';
import {
    SCHEDULE_DEFAULT_MAX_RETRIES,
    SCHEDULE_DEFAULT_MISFIRE_GRACE_MS,
    type ScheduleKind,
    type ScheduleMisfirePolicy,
    type ScheduleMode,
    type ScheduleStatus,
} from '../shared/contracts/scheduled-tasks.js';
import { sequelize } from './config.js';

/**
 * Persistent scheduled task row (one-off reminder, delayed reply or recurring job).
 *
 * The table and its partial unique dedupe index are created by the pre-sync raw SQL
 * migration (`migrateScheduledTasks` in schema-migrations.ts); sequelize.sync()
 * finds the table already in place.
 */
export class ScheduledTaskRecord extends Model<
    InferAttributes<ScheduledTaskRecord>,
    InferCreationAttributes<ScheduledTaskRecord>
> {
    declare id: CreationOptional<number>;
    declare chatId: number;
    declare creatorUserId: CreationOptional<number | null>;
    declare sourceMessageId: CreationOptional<number | null>;
    declare sourceRootId: CreationOptional<number | null>;
    declare targetMessageId: CreationOptional<number | null>;
    declare targetThreadId: CreationOptional<number | null>;
    /** JSON array of Telegram user IDs to mention when firing */
    declare targetUserIdsJson: CreationOptional<string | null>;
    /** JSON map of userId -> fallback display name when telegram_users lacks the row */
    declare targetFallbackNamesJson: CreationOptional<string | null>;
    declare scheduleKind: CreationOptional<ScheduleKind>;
    /** Next UTC firing timestamp */
    declare nextRunAt: Date;
    declare intervalSeconds: CreationOptional<number | null>;
    declare cronExpr: CreationOptional<string | null>;
    declare timezone: CreationOptional<string>;
    declare maxRuns: CreationOptional<number | null>;
    declare runCount: CreationOptional<number>;
    declare expiresAt: CreationOptional<Date | null>;
    declare mode: CreationOptional<ScheduleMode>;
    declare title: string;
    declare payloadText: string;
    /** Brief context summary captured at creation so tasks outliving 7-day message cleanup stay intelligible */
    declare contextSnapshot: CreationOptional<string | null>;
    declare status: CreationOptional<ScheduleStatus>;
    declare dedupeKey: CreationOptional<string | null>;
    declare misfirePolicy: CreationOptional<ScheduleMisfirePolicy>;
    declare misfireGraceMs: CreationOptional<number>;
    declare retryCount: CreationOptional<number>;
    declare maxRetries: CreationOptional<number>;
    declare lastError: CreationOptional<string | null>;
    declare lockedAt: CreationOptional<Date | null>;
    declare lastRunAt: CreationOptional<Date | null>;
    /** First Telegram message_id sent for the latest firing; prevents crash-recovery double sends */
    declare sentMessageId: CreationOptional<number | null>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
}

ScheduledTaskRecord.init(
    {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true,
        },
        chatId: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        creatorUserId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        sourceMessageId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        sourceRootId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        targetMessageId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        targetThreadId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        targetUserIdsJson: {
            type: DataTypes.TEXT,
            allowNull: true,
            defaultValue: null,
        },
        targetFallbackNamesJson: {
            type: DataTypes.TEXT,
            allowNull: true,
            defaultValue: null,
        },
        scheduleKind: {
            type: DataTypes.STRING(32),
            allowNull: false,
            defaultValue: 'once',
        },
        nextRunAt: {
            type: DataTypes.DATE,
            allowNull: false,
        },
        intervalSeconds: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        cronExpr: {
            type: DataTypes.STRING(128),
            allowNull: true,
            defaultValue: null,
        },
        timezone: {
            type: DataTypes.STRING(64),
            allowNull: false,
            defaultValue: 'Asia/Shanghai',
        },
        maxRuns: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        runCount: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 0,
        },
        expiresAt: {
            type: DataTypes.DATE,
            allowNull: true,
            defaultValue: null,
        },
        mode: {
            type: DataTypes.STRING(16),
            allowNull: false,
            defaultValue: 'static',
        },
        title: {
            type: DataTypes.STRING(120),
            allowNull: false,
        },
        payloadText: {
            type: DataTypes.TEXT,
            allowNull: false,
        },
        contextSnapshot: {
            type: DataTypes.TEXT,
            allowNull: true,
            defaultValue: null,
        },
        status: {
            type: DataTypes.STRING(32),
            allowNull: false,
            defaultValue: 'pending',
        },
        dedupeKey: {
            type: DataTypes.STRING(128),
            allowNull: true,
            defaultValue: null,
        },
        misfirePolicy: {
            type: DataTypes.STRING(32),
            allowNull: false,
            defaultValue: 'grace',
        },
        misfireGraceMs: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: SCHEDULE_DEFAULT_MISFIRE_GRACE_MS,
        },
        retryCount: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 0,
        },
        maxRetries: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: SCHEDULE_DEFAULT_MAX_RETRIES,
        },
        lastError: {
            type: DataTypes.TEXT,
            allowNull: true,
            defaultValue: null,
        },
        lockedAt: {
            type: DataTypes.DATE,
            allowNull: true,
            defaultValue: null,
        },
        lastRunAt: {
            type: DataTypes.DATE,
            allowNull: true,
            defaultValue: null,
        },
        sentMessageId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        createdAt: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW,
        },
        updatedAt: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW,
        },
    },
    {
        sequelize,
        tableName: 'scheduled_tasks',
        timestamps: true,
    }
);
