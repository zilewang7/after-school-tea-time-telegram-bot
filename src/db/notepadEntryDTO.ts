import type {
    InferAttributes,
    InferCreationAttributes,
    CreationOptional,
} from '@sequelize/core';
import { DataTypes, Model } from '@sequelize/core';
import { sequelize } from './config.js';

/**
 * One long-term notepad entry belonging to a single chat (group or private).
 *
 * Strictly scoped by `chatId` across all conversations of that chat.
 * `key` is unique per chat so model updates stay idempotent; `version` is an
 * optimistic concurrency counter for panel edits and versioned tool upserts.
 */
export class NotepadEntry extends Model<
    InferAttributes<NotepadEntry>,
    InferCreationAttributes<NotepadEntry>
> {
    declare id: CreationOptional<number>;
    declare chatId: number;
    declare key: string;
    declare title: string;
    declare content: string;
    /** Canonical JSON string[] of tags */
    declare tags: CreationOptional<string>;
    declare pinned: CreationOptional<boolean>;
    /** 'model' | 'user' */
    declare source: CreationOptional<string>;
    /** Trigger message id when recorded by the model; null for manual panel notes */
    declare sourceMessageId: CreationOptional<number | null>;
    /** Telegram user id of the requester or panel editor */
    declare sourceUserId: CreationOptional<number | null>;
    /** Monotonic optimistic-concurrency version */
    declare version: CreationOptional<number>;
    /** Optional expiration for temporary reminders; null = permanent */
    declare expiresAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
    /** Throttled read/write clock for LRU eviction hints */
    declare lastAccessedAt: CreationOptional<Date>;
}

NotepadEntry.init(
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
        key: {
            type: DataTypes.STRING(64),
            allowNull: false,
        },
        title: {
            type: DataTypes.STRING(128),
            allowNull: false,
        },
        content: {
            type: DataTypes.TEXT,
            allowNull: false,
        },
        tags: {
            type: DataTypes.TEXT,
            allowNull: false,
            defaultValue: '[]',
        },
        pinned: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: false,
        },
        source: {
            type: DataTypes.STRING(16),
            allowNull: false,
            defaultValue: 'model',
        },
        sourceMessageId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        sourceUserId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
        },
        version: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 1,
        },
        expiresAt: {
            type: DataTypes.DATE,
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
        lastAccessedAt: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW,
        },
    },
    {
        sequelize,
        tableName: 'notepad_entries',
        timestamps: false,
        indexes: [
            { name: 'notepad_entries_chat_key_unique', unique: true, fields: ['chatId', 'key'] },
            { name: 'notepad_entries_chat_pinned_updated', fields: ['chatId', 'pinned', 'updatedAt'] },
            { name: 'notepad_entries_chat_expires', fields: ['chatId', 'expiresAt'] },
        ],
    }
);
