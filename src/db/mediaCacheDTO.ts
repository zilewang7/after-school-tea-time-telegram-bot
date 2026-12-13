import type {
  InferAttributes,
  InferCreationAttributes,
  CreationOptional,
} from '@sequelize/core';
import {
  DataTypes,
  Model,
} from '@sequelize/core';
import { sequelize } from './config.js';

/**
 * Content-addressed media cache.
 * Keyed by Telegram file_unique_id (stable across re-sends), so the same
 * sticker/image/video sent many times is downloaded/rendered only once.
 */
export class MediaCache extends Model<
  InferAttributes<MediaCache>,
  InferCreationAttributes<MediaCache>
> {
  declare fileUniqueId: string;
  declare mime: string;
  // Inline bytes for small media. Null when bytes live on disk (blobPath) or in GCS (fileUri).
  declare data: Buffer | null;
  // Relative path under MediaBlobStore (e.g. aa/bb/<sha256>.bin). Never stored in fileUri.
  declare blobPath: CreationOptional<string | null>;
  // GCS gs:// reference for large media (> MEDIA_INLINE_MAX_BYTES). Null for inline or local blob.
  declare fileUri: CreationOptional<string | null>;
  // Original file size in bytes (for logging / observability). Null if unknown.
  declare sizeBytes: CreationOptional<number | null>;
  // Video length in seconds as reported by Telegram, driving the model's frame
  // sampling rate. Null for non-videos and for rows cached before this column.
  declare durationSeconds: CreationOptional<number | null>;
  declare kind: string;
  // Until when a GCS object (fileUri) must be kept (audit P2-14): every reuse
  // moves it to max(current, now + 7 days). NULL on rows from before the
  // column, which keep the createdAt-based retention (isGcsMediaExpired).
  declare gcsRetainUntil: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare lastUsedAt: Date;
}

MediaCache.init({
  fileUniqueId: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false,
  },
  mime: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  data: {
    type: DataTypes.BLOB,
    allowNull: true,
  },
  blobPath: {
    type: DataTypes.TEXT,
    allowNull: true,
    defaultValue: null,
  },
  fileUri: {
    type: DataTypes.STRING,
    allowNull: true,
    defaultValue: null,
  },
  sizeBytes: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: null,
  },
  durationSeconds: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: null,
  },
  kind: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  gcsRetainUntil: {
    type: DataTypes.DATE,
    allowNull: true,
    defaultValue: null,
  },
  createdAt: {
    type: DataTypes.DATE,
    defaultValue: DataTypes.NOW,
    allowNull: false,
  },
  lastUsedAt: {
    type: DataTypes.DATE,
    defaultValue: DataTypes.NOW,
    allowNull: false,
  },
}, {
  sequelize,
  tableName: 'media_cache',
  timestamps: false,
  // Both indexes serve the hourly cleanup: LRU eviction by lastUsedAt and the
  // stale-GCS-reference sweep. Unindexed they scan a table holding hundreds of
  // MB of blobs.
  indexes: [
    { fields: ['lastUsedAt'] },
    { fields: ['fileUri', 'createdAt'] },
  ],
});
