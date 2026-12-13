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
 * One row per reply attempt (a retry is its own row, on the same
 * firstMessageId with the next versionId). No blobs. Kept forever: the
 * hourly cleanup never touches this table.
 *
 * Token columns follow the normalized meaning of src/ai/usage (prompt includes
 * cache hits and writes, output includes reasoning); NULL = not reported.
 */
export class ReplyMetric extends Model<
  InferAttributes<ReplyMetric>,
  InferCreationAttributes<ReplyMetric>
> {
  declare id: CreationOptional<number>;
  declare chatId: number;
  declare userMessageId: number;
  // The bot reply's first message
  declare firstMessageId: number;
  // The version this finalize wrote; a retry shares firstMessageId
  declare versionId: number;
  // Never returned to observers
  declare triggerUserId: number | null;
  // The model actually passed to sendMessage
  declare model: string;
  declare platform: string;
  // Gemini lane of the last served round (hub | vertex-fallback | large-media | image-hub | image-endpoint | ...);
  // NULL elsewhere. One label per reply: per-lane cost comes from the laneExcess* columns (hub* on older rows)
  declare route: string | null;
  // chat | picbanana | picgpt | picgrok
  declare commandType: string;
  declare isRetry: boolean;
  // Session created (placeholder sent); includes context building
  declare startedAt: Date;
  // Right before sendMessage; NULL when the reply failed before it
  declare requestStartedAt: Date | null;
  // First non-empty text / thinking chunk
  declare firstChunkAt: Date | null;
  declare finishedAt: Date;
  // ok | error | stopped | empty
  declare outcome: string;
  // rate_limit | timeout | network | upstream | content_filter | pre_request | other
  declare errorKind: string | null;
  // <= 200 chars
  declare errorSummary: string | null;
  // Model rounds reported (tool loop rounds; 1 without tools)
  declare rounds: number | null;
  declare toolCalls: number;
  declare toolFailures: number;
  // JSON [{ name, count, failed }]; NULL when no tool ran
  declare toolUsage: string | null;
  declare promptTokens: number | null;
  declare cachedTokens: number | null;
  declare cacheWriteTokens: number | null;
  declare outputTokens: number | null;
  declare thoughtsTokens: number | null;
  declare imageOutputTokens: number | null;
  declare contextMessages: number | null;
  declare contextImages: number | null;
  declare textChars: number | null;
  declare thinkingChars: number | null;
  declare hasImage: boolean;
  // session.images.length; per-image pricing uses it
  declare imageCount: number;
  declare hasSticker: boolean;
  declare hasFile: boolean;
  // Failed round attempts retried automatically inside the reply; NULL = none
  declare roundRetries: number | null;
  // 'priority' when the Priority PayGo header went out; NULL = standard request
  declare tierRequested: string | null;
  // The part actually served at the priority tier (Vertex trafficType); all NULL when none was
  declare priorityRounds: number | null;
  declare priorityPromptTokens: number | null;
  declare priorityCachedTokens: number | null;
  declare priorityOutputTokens: number | null;
  // The token part the primary Hub lanes (hub, image-hub, large-media) and the
  // secondary Hub key served; 0 when none was, NULL on rows from before the split.
  // Priced at the multiplier in force only while laneExcess* is NULL
  declare hubRounds: number | null;
  declare hubPromptTokens: number | null;
  declare hubCachedTokens: number | null;
  declare hubOutputTokens: number | null;
  declare hubImageOutputTokens: number | null;
  declare hubSecondaryRounds: number | null;
  declare hubSecondaryPromptTokens: number | null;
  declare hubSecondaryCachedTokens: number | null;
  declare hubSecondaryOutputTokens: number | null;
  declare hubSecondaryImageOutputTokens: number | null;
  // Σ (multiplier − 1) × the part of each discounted lane class, frozen when the
  // row was written (audit P2-4); fractional, negative for a discount. NULL on
  // rows from before the snapshot: those are priced from hub* at the env multiplier
  declare laneExcessPromptTokens: number | null;
  declare laneExcessCachedTokens: number | null;
  declare laneExcessOutputTokens: number | null;
  declare laneExcessImageOutputTokens: number | null;
  // JSON { prompt: { TEXT: n, IMAGE: n, ... }, cached: { ... } } summed over the
  // rounds (audit P2-13, observation only); NULL when no round reported a breakdown
  declare inputModalityTokens: string | null;
  // The largest decoded inline payload one request of the attempt carried (bytes,
  // audit P2-15); NULL when the platform does not measure it
  declare maxRequestInlineBytes: number | null;
  // Rounds carried over from a checkpoint; NULL = not a resumed attempt
  declare resumedRounds: number | null;
  // Rounds a checkpoint saved when this attempt failed or stopped; NULL = none saved
  declare checkpointRounds: number | null;
  // The chat's thinking level when the attempt started; NULL = the model default
  declare thinkingEffortRequested: string | null;
  // The level actually sent to the platform after clamping/fallback; NULL = nothing explicit
  declare thinkingEffortSent: string | null;
  // The degradation chain, e.g. 'xhigh->high'; NULL = none
  declare thinkingEffortFallback: string | null;
  // JSON [{ model, generations, generationsWithUsage, promptTokens, ... }] of
  // this attempt's successful generate_image calls; NULL when it drew nothing
  declare imageGenerationUsage: string | null;
  // Catalog content version active when the attempt resolved its traits; NULL on older rows
  declare catalogVersion: string | null;
  // JSON CapabilityEvent[] recorded during the attempt; NULL when none occurred
  declare capabilityEvents: string | null;
}

// Fresh option objects per column: Sequelize normalizes attribute definitions in place
const requiredInteger = () => ({ type: DataTypes.INTEGER, allowNull: false });
const nullableInteger = () => ({ type: DataTypes.INTEGER, allowNull: true, defaultValue: null });
const nullableDate = () => ({ type: DataTypes.DATE, allowNull: true, defaultValue: null });
const nullableReal = () => ({ type: DataTypes.DOUBLE, allowNull: true, defaultValue: null });
const flag = () => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false });
const counter = () => ({ type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 });

ReplyMetric.init({
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
  },
  // SQLite INTEGER is 64-bit; the sqlite dialect has no BIGINT type
  chatId: requiredInteger(),
  userMessageId: requiredInteger(),
  firstMessageId: requiredInteger(),
  versionId: requiredInteger(),
  triggerUserId: nullableInteger(),
  model: { type: DataTypes.STRING, allowNull: false },
  platform: { type: DataTypes.STRING, allowNull: false },
  route: { type: DataTypes.STRING, allowNull: true, defaultValue: null },
  commandType: { type: DataTypes.STRING, allowNull: false },
  isRetry: flag(),
  startedAt: { type: DataTypes.DATE, allowNull: false },
  requestStartedAt: nullableDate(),
  firstChunkAt: nullableDate(),
  finishedAt: { type: DataTypes.DATE, allowNull: false },
  outcome: { type: DataTypes.STRING, allowNull: false },
  errorKind: { type: DataTypes.STRING, allowNull: true, defaultValue: null },
  errorSummary: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  rounds: nullableInteger(),
  toolCalls: counter(),
  toolFailures: counter(),
  toolUsage: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  promptTokens: nullableInteger(),
  cachedTokens: nullableInteger(),
  cacheWriteTokens: nullableInteger(),
  outputTokens: nullableInteger(),
  thoughtsTokens: nullableInteger(),
  imageOutputTokens: nullableInteger(),
  contextMessages: nullableInteger(),
  contextImages: nullableInteger(),
  textChars: nullableInteger(),
  thinkingChars: nullableInteger(),
  hasImage: flag(),
  imageCount: counter(),
  hasSticker: flag(),
  hasFile: flag(),
  // Added after the table shipped: schema-migrations.ts adds them to an existing table
  roundRetries: nullableInteger(),
  tierRequested: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  priorityRounds: nullableInteger(),
  priorityPromptTokens: nullableInteger(),
  priorityCachedTokens: nullableInteger(),
  priorityOutputTokens: nullableInteger(),
  // Added with the per-lane cost split (audit P1-7)
  hubRounds: nullableInteger(),
  hubPromptTokens: nullableInteger(),
  hubCachedTokens: nullableInteger(),
  hubOutputTokens: nullableInteger(),
  hubImageOutputTokens: nullableInteger(),
  hubSecondaryRounds: nullableInteger(),
  hubSecondaryPromptTokens: nullableInteger(),
  hubSecondaryCachedTokens: nullableInteger(),
  hubSecondaryOutputTokens: nullableInteger(),
  hubSecondaryImageOutputTokens: nullableInteger(),
  // Added with the write-time multiplier snapshot and the observability columns (audit P2-4, P2-13, P2-15)
  laneExcessPromptTokens: nullableReal(),
  laneExcessCachedTokens: nullableReal(),
  laneExcessOutputTokens: nullableReal(),
  laneExcessImageOutputTokens: nullableReal(),
  inputModalityTokens: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  maxRequestInlineBytes: nullableInteger(),
  resumedRounds: nullableInteger(),
  checkpointRounds: nullableInteger(),
  // Added with the thinking-effort feature; all NULL on rows from before it
  thinkingEffortRequested: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  thinkingEffortSent: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  thinkingEffortFallback: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  // Image-generation usage JSON for generate_image billing
  imageGenerationUsage: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
  // Added with runtime capability tracking; NULL on older rows
  catalogVersion: { type: DataTypes.STRING, allowNull: true, defaultValue: null },
  capabilityEvents: { type: DataTypes.TEXT, allowNull: true, defaultValue: null },
}, {
  sequelize,
  tableName: 'reply_metrics',
  timestamps: false,
  indexes: [
    { name: 'reply_metrics_chat_time', fields: ['chatId', 'startedAt'] },
    { name: 'reply_metrics_time', fields: ['startedAt'] },
    // Reply detail: every attempt of one reply
    { name: 'reply_metrics_chat_first', fields: ['chatId', 'firstMessageId'] },
  ],
});
