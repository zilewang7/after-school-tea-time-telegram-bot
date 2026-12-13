import { QueryTypes, TransactionType, type Transaction } from '@sequelize/core';
import type { ModelCapabilitiesNormalization, ModelCatalogCapabilities } from '../config/model-capabilities.js';
import { GPT_IMAGE_CALL_USD } from '../config/model-pricing.js';
import { isJsonObject } from '../shared/json-object.js';
import { sequelize } from './config.js';

interface TableColumn {
  name: string;
}

/** The existing tables a migration adds columns to */
type MigratedTable =
  | 'message_attachments'
  | 'link_preview_cache'
  | 'media_cache'
  | 'harness_issues'
  | 'chat_settings'
  | 'reply_metrics'
  | 'telegram_messages'
  | 'model_catalog'
  | 'message_reactions'
  | 'bot_responses'
  | 'panel_web_sessions'
  | 'share_links'
  | 'studio_generations';

/**
 * Whether the table exists yet. Migrations run before sync, so on a fresh
 * database a table defined by a model does not exist here; sync then creates
 * it with every column, and the migration has nothing to add.
 */
const tableExists = async (tableName: MigratedTable, transaction: Transaction): Promise<boolean> => {
  const tables = await sequelize.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = :tableName",
    { type: QueryTypes.SELECT, replacements: { tableName }, transaction }
  );
  return tables.length > 0;
};

const tableColumns = async (
  tableName: MigratedTable,
  transaction: Transaction
): Promise<Set<string>> => {
  const columns = await sequelize.query<TableColumn>(
    `PRAGMA table_info(${tableName})`,
    { type: QueryTypes.SELECT, transaction }
  );
  return new Set(columns.map((column) => column.name));
};

const ensureColumn = async (
  tableName: MigratedTable,
  columnName: string,
  definition: string,
  transaction: Transaction
): Promise<void> => {
  const columns = await tableColumns(tableName, transaction);
  if (columns.has(columnName)) return;
  await sequelize.query(
    `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`,
    { transaction }
  );
};

const migrateCustomEmojiSchema = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chatId INTEGER NOT NULL,
      messageId INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      role VARCHAR(255) NOT NULL,
      source VARCHAR(255) NOT NULL,
      customEmojiId VARCHAR(255) NOT NULL,
      offsetUtf16 INTEGER,
      lengthUtf16 INTEGER,
      fallbackText TEXT NOT NULL,
      mediaKey VARCHAR(255),
      status VARCHAR(255) NOT NULL,
      failureReason TEXT,
      sourceRevision INTEGER NOT NULL,
      sourceTimestamp INTEGER NOT NULL DEFAULT 0,
      createdAt DATETIME NOT NULL,
      updatedAt DATETIME NOT NULL
    )
  `, { transaction });
  await ensureColumn(
    'message_attachments',
    'sourceTimestamp',
    'INTEGER NOT NULL DEFAULT 0',
    transaction
  );
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS message_attachments_chat_id_message_id_role_ordinal_unique ON message_attachments (chatId, messageId, role, ordinal)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_attachments_chat_id_message_id_status ON message_attachments (chatId, messageId, status)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_attachments_role_status_updated_at ON message_attachments (role, status, updatedAt)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_attachments_custom_emoji_id ON message_attachments (customEmojiId)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_attachments_created_at ON message_attachments (createdAt)',
    { transaction }
  );

  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS custom_emoji_assets (
      customEmojiId VARCHAR(255) PRIMARY KEY,
      fileId VARCHAR(255),
      fileUniqueId VARCHAR(255),
      kind VARCHAR(255),
      sourceMime VARCHAR(255),
      previewMediaKey VARCHAR(255),
      fallbackEmoji TEXT,
      needsRepainting INTEGER,
      status VARCHAR(255) NOT NULL,
      failureReason TEXT,
      resolvedAt DATETIME,
      lastUsedAt DATETIME NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS custom_emoji_assets_file_unique_id ON custom_emoji_assets (fileUniqueId)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS custom_emoji_assets_last_used_at ON custom_emoji_assets (lastUsedAt)',
    { transaction }
  );

  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS message_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chatId INTEGER NOT NULL,
      messageId INTEGER NOT NULL,
      updateId INTEGER NOT NULL,
      telegramTimestamp INTEGER NOT NULL,
      updatedAt DATETIME NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS message_revisions_chat_id_message_id_unique ON message_revisions (chatId, messageId)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_revisions_updated_at ON message_revisions (updatedAt)',
    { transaction }
  );
};

/**
 * The pictures of one bot reply (`message_media`, v5 unified media): one row
 * per picture of one message, `ordinal` 1-based in delivery order. The table
 * is new, so raw SQL like `message_attachments`; the DTO registers with sync
 * and finds the table already there.
 */
const migrateMessageMedia = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS message_media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chatId INTEGER NOT NULL,
      messageId INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      mediaKey VARCHAR(255) NOT NULL,
      mimeType VARCHAR(255) NOT NULL,
      sizeBytes INTEGER NOT NULL,
      caption TEXT,
      placement VARCHAR(255) NOT NULL,
      createdAt DATETIME NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS message_media_chat_id_message_id_ordinal_unique ON message_media (chatId, messageId, ordinal)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_media_chat_id_message_id ON message_media (chatId, messageId)',
    { transaction }
  );
};

/**
 * Persistent scheduled tasks (`scheduled_tasks`): created via raw SQL so the
 * SQLite partial unique dedupe index (`WHERE dedupeKey IS NOT NULL AND status IN
 * ('pending', 'running')`) is guaranteed on both fresh and upgraded databases.
 */
const migrateScheduledTasks = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chatId INTEGER NOT NULL,
      creatorUserId INTEGER,
      sourceMessageId INTEGER,
      sourceRootId INTEGER,
      targetMessageId INTEGER,
      targetThreadId INTEGER,
      targetUserIdsJson TEXT,
      targetFallbackNamesJson TEXT,
      scheduleKind VARCHAR(32) NOT NULL DEFAULT 'once',
      nextRunAt DATETIME NOT NULL,
      intervalSeconds INTEGER,
      cronExpr VARCHAR(128),
      timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
      maxRuns INTEGER,
      runCount INTEGER NOT NULL DEFAULT 0,
      expiresAt DATETIME,
      mode VARCHAR(16) NOT NULL DEFAULT 'static',
      title VARCHAR(120) NOT NULL,
      payloadText TEXT NOT NULL,
      contextSnapshot TEXT,
      status VARCHAR(32) NOT NULL DEFAULT 'pending',
      dedupeKey VARCHAR(128),
      misfirePolicy VARCHAR(32) NOT NULL DEFAULT 'grace',
      misfireGraceMs INTEGER NOT NULL DEFAULT 1800000,
      retryCount INTEGER NOT NULL DEFAULT 0,
      maxRetries INTEGER NOT NULL DEFAULT 3,
      lastError TEXT,
      lockedAt DATETIME,
      lastRunAt DATETIME,
      sentMessageId INTEGER,
      createdAt DATETIME NOT NULL,
      updatedAt DATETIME NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS scheduled_tasks_status_next_run_at ON scheduled_tasks (status, nextRunAt)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS scheduled_tasks_chat_status_next_run_at ON scheduled_tasks (chatId, status, nextRunAt)',
    { transaction }
  );
  await sequelize.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS scheduled_tasks_active_dedupe_unique ON scheduled_tasks (chatId, dedupeKey) WHERE dedupeKey IS NOT NULL AND status IN ('pending', 'running')",
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS scheduled_tasks_terminal_cleanup ON scheduled_tasks (status, updatedAt)',
    { transaction }
  );
};

const migratePreviewOcrRevision = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('link_preview_cache', transaction))) return;
  await ensureColumn(
    'link_preview_cache',
    'ocrSourceTimestamp',
    'INTEGER',
    transaction
  );
  await ensureColumn(
    'link_preview_cache',
    'ocrSourceUpdateId',
    'INTEGER',
    transaction
  );
};

/**
 * 'none' is no longer a final answer and temporary failures need a retry
 * marker: lastAttemptAt drives the retry cooldown, source records which luoxu
 * data source (message / URL) produced the row. Both nullable, so old rows and
 * old code are unaffected; NULL lastAttemptAt means "attempt is long past".
 */
const migrateLinkPreviewUrlFallback = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('link_preview_cache', transaction))) return;
  await ensureColumn('link_preview_cache', 'lastAttemptAt', 'DATETIME', transaction);
  await ensureColumn('link_preview_cache', 'source', 'VARCHAR(255)', transaction);
};

/**
 * A preview's media can fail one by one (the message carrying the link was
 * deleted mid-download), so a row must say what it advertised and what it is
 * missing: mediaExpected / mediaFailed drive the repair attempt that a later
 * message carrying the same URL may start. Both nullable; old rows are read as
 * complete.
 */
const migrateLinkPreviewMediaCompleteness = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('link_preview_cache', transaction))) return;
  await ensureColumn('link_preview_cache', 'mediaExpected', 'INTEGER', transaction);
  await ensureColumn('link_preview_cache', 'mediaFailed', 'INTEGER', transaction);
};

/**
 * Telegram can settle a link preview in two stages (outer OG card first,
 * Instant-View cached_page a few seconds later). ivRecheckedAt records the
 * single upgrade recheck for a ready row that arrived without Instant View,
 * preventing repeated rechecks on links that genuinely have no Instant View.
 */
const migrateLinkPreviewIvRecheckedAt = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('link_preview_cache', transaction))) return;
  await ensureColumn('link_preview_cache', 'ivRecheckedAt', 'DATETIME', transaction);
};

/**
 * Video duration (seconds) for cached media, used to pick the model's frame
 * sampling rate. Nullable and left NULL for non-videos and for every row cached
 * before this column existed — the readers treat NULL as "length unknown".
 * A fresh database needs nothing here: sequelize.sync() creates the table with
 * the column, and this migration runs before that sync.
 */
const migrateMediaCacheDurationSeconds = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('media_cache', transaction))) return;
  await ensureColumn('media_cache', 'durationSeconds', 'INTEGER', transaction);
};

/**
 * Relative path under MediaBlobStore for externalized local media bytes.
 * Nullable and left NULL on legacy inline BLOB / GCS rows; never reuses fileUri
 * so rollbacks and GCS paths stay isolated.
 */
const migrateMediaCacheBlobPath = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('media_cache', transaction))) return;
  await ensureColumn('media_cache', 'blobPath', 'TEXT DEFAULT NULL', transaction);
};

/**
 * When Telegram no longer has the message (see Message.deletedAt). The column
 * is nullable and stays NULL on every row the deletion watcher has not proven
 * deleted, so old rows need no backfill; readers treat NULL as "not known
 * deleted". A fresh database gets the column from the DTO at sync time.
 */
const migrateMessageDeletedAt = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('telegram_messages', transaction))) return;
  await ensureColumn('telegram_messages', 'deletedAt', 'DATETIME', transaction);
};

/**
 * Message kind of a non-text message and its model-readable detail (harness
 * issue #16, design §3.2.1). Both nullable and never backfilled: the original
 * update was never stored, so old rows stay NULL and readers fall back to an
 * "unsupported type" annotation. No index — reads are by (chatId, messageId).
 * A fresh database gets the columns from the DTO at sync time.
 */
const migrateMessageKindColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('telegram_messages', transaction))) return;
  await ensureColumn('telegram_messages', 'messageKind', 'VARCHAR(255)', transaction);
  await ensureColumn('telegram_messages', 'messageDetail', 'TEXT', transaction);
};

/**
 * message_reactions gained the source/part columns (design 2026-1123-1610): the
 * actor's state is keyed by the message the user actually reacted to, and a row
 * snapshots which part of a bot reply that message was. Existing rows backfill
 * `sourceMessageId = messageId` and keep `part` NULL (their real source is not
 * recoverable from the old table); readers treat a NULL part as "the canonical
 * message / unknown" and the actor's next update supersedes it.
 */
export const migrateMessageReactionsParts = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('message_reactions', transaction))) return;
  await ensureColumn('message_reactions', 'sourceMessageId', 'INTEGER', transaction);
  await ensureColumn('message_reactions', 'part', 'VARCHAR(255)', transaction);
  await ensureColumn('message_reactions', 'partIndex', 'INTEGER', transaction);
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS message_reactions_chat_id_source_message_id ON message_reactions (chatId, sourceMessageId)',
    { transaction }
  );
  await sequelize.query(
    'UPDATE message_reactions SET sourceMessageId = messageId WHERE sourceMessageId IS NULL',
    { transaction }
  );
};

/** The columns of bot_responses, in DTO order; shared by both rebuild directions */
const BOT_RESPONSES_COLUMNS = [
  'messageId',
  'chatId',
  'userMessageId',
  'currentVersionIndex',
  'versions',
  'buttonState',
  'metadata',
  'createdAt',
  'updatedAt',
] as const;

/** The table's primary key columns, in key order (SQLite's PRAGMA pk column) */
const botResponsesPrimaryKey = async (transaction: Transaction): Promise<string[]> => {
  const columns = await sequelize.query<{ name: string; pk: number }>(
    'PRAGMA table_info(bot_responses)',
    { type: QueryTypes.SELECT, transaction }
  );
  return columns
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name);
};

/**
 * bot_responses' primary key becomes (chatId, messageId) (design 2026-1123-1610
 * §7): a Telegram message id is unique only inside its chat, so the old
 * single-column key let two chats' replies overwrite each other on upsert. The
 * table is small (7 days of replies), so a rebuild during startup is cheap.
 *
 * Runs before sync: on a fresh database the table does not exist yet (sync then
 * creates it from the DTO with the composite key) and this is a no-op.
 */
/** Exported for the migration offline cases; production calls it from runSchemaMigrations */
export const migrateBotResponsesCompositeKey = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('bot_responses', transaction))) return;
  const primaryKey = await botResponsesPrimaryKey(transaction);
  if (primaryKey.includes('chatId') && primaryKey.includes('messageId')) return;

  const columns = BOT_RESPONSES_COLUMNS.join(', ');
  await sequelize.query(`
    CREATE TABLE bot_responses_new (
      messageId INTEGER NOT NULL,
      chatId INTEGER NOT NULL,
      userMessageId INTEGER NOT NULL,
      currentVersionIndex INTEGER NOT NULL DEFAULT 0,
      versions TEXT NOT NULL DEFAULT '"[]"',
      buttonState VARCHAR(255) NOT NULL DEFAULT 'none',
      metadata TEXT NOT NULL DEFAULT '"{}"',
      createdAt DATETIME NOT NULL,
      updatedAt DATETIME NOT NULL,
      PRIMARY KEY (chatId, messageId)
    )
  `, { transaction });
  await sequelize.query(
    `INSERT INTO bot_responses_new (${columns}) SELECT ${columns} FROM bot_responses`,
    { transaction }
  );
  await sequelize.query('DROP TABLE bot_responses', { transaction });
  await sequelize.query('ALTER TABLE bot_responses_new RENAME TO bot_responses', { transaction });
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS bot_responses_chat_id_user_message_id ON bot_responses (chatId, userMessageId)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS bot_responses_created_at ON bot_responses (createdAt)',
    { transaction }
  );
  console.log('[schema] bot_responses rebuilt with the (chatId, messageId) primary key');
};

/**
 * Reverse the composite-key migration, for a rollback of the build that shipped
 * it (old code upserts with a messageId conflict target, which no longer exists
 * on the new schema). Only rows that a single-column key cannot express are
 * dropped: two chats' replies with the same first message id; the newest row
 * wins. Run with the bot stopped (see scripts/deploy/rollback-bot-responses-pk.mts).
 */
export const rollbackBotResponsesCompositeKey = async (): Promise<{
  alreadySingle: boolean;
  rows: number;
  dropped: number;
}> => {
  return sequelize.transaction(async (transaction) => {
    const tables = await sequelize.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_responses'",
      { type: QueryTypes.SELECT, transaction }
    );
    if (tables.length === 0) return { alreadySingle: true, rows: 0, dropped: 0 };
    const primaryKey = await botResponsesPrimaryKey(transaction);
    if (!(primaryKey.includes('chatId') && primaryKey.includes('messageId'))) {
      return { alreadySingle: true, rows: 0, dropped: 0 };
    }
    const counted = await sequelize.query<{ total: number; distinctIds: number }>(
      'SELECT COUNT(*) AS total, COUNT(DISTINCT messageId) AS distinctIds FROM bot_responses',
      { type: QueryTypes.SELECT, transaction }
    );
    const total = Number(counted[0]?.total ?? 0);
    const distinctIds = Number(counted[0]?.distinctIds ?? 0);

    const columns = BOT_RESPONSES_COLUMNS.join(', ');
    await sequelize.query(`
      CREATE TABLE bot_responses_single (
        messageId INTEGER NOT NULL PRIMARY KEY,
        chatId INTEGER NOT NULL,
        userMessageId INTEGER NOT NULL,
        currentVersionIndex INTEGER NOT NULL DEFAULT 0,
        versions TEXT NOT NULL DEFAULT '"[]"',
        buttonState VARCHAR(255) NOT NULL DEFAULT 'none',
        metadata TEXT NOT NULL DEFAULT '"{}"',
        createdAt DATETIME NOT NULL,
        updatedAt DATETIME NOT NULL
      )
    `, { transaction });
    // Oldest first: a NEWER row with the same messageId replaces the older one
    await sequelize.query(
      `INSERT OR REPLACE INTO bot_responses_single (${columns})
       SELECT ${columns} FROM bot_responses ORDER BY createdAt ASC`,
      { transaction }
    );
    await sequelize.query('DROP TABLE bot_responses', { transaction });
    await sequelize.query('ALTER TABLE bot_responses_single RENAME TO bot_responses', { transaction });
    await sequelize.query(
      'CREATE INDEX IF NOT EXISTS bot_responses_chat_id_user_message_id ON bot_responses (chatId, userMessageId)',
      { transaction }
    );
    await sequelize.query(
      'CREATE INDEX IF NOT EXISTS bot_responses_created_at ON bot_responses (createdAt)',
      { transaction }
    );
    return { alreadySingle: false, rows: total, dropped: total - distinctIds };
  });
};

/**
 * The control panel's three harness_issues columns: the owner's handling note,
 * who filed the issue (model | user; every existing row was filed by the
 * model) and the filing person's id. Same shape as the media_cache column
 * above: skipped on a fresh database, where sync creates the table from the
 * DTO with all three; on an existing one each column is added once, so a
 * restart finds them and does nothing.
 */
const migrateHarnessIssuePanelColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('harness_issues', transaction))) return;
  await ensureColumn('harness_issues', 'note', 'TEXT', transaction);
  await ensureColumn('harness_issues', 'source', "VARCHAR(255) NOT NULL DEFAULT 'model'", transaction);
  await ensureColumn('harness_issues', 'createdBy', 'INTEGER', transaction);
};

/**
 * The panel's per-chat tool switches: canonical JSON in a nullable column, so
 * an existing database needs the column added once (a fresh one gets it from
 * the DTO at sync time, which runs after this).
 */
const migrateChatSettingsToolOverrides = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('chat_settings', transaction))) return;
  await ensureColumn('chat_settings', 'toolOverrides', 'TEXT', transaction);
};

/**
 * The Gemini resume and Priority PayGo columns of reply_metrics: automatic
 * round retries, the requested tier and the part served at the priority tier,
 * and the checkpoint facts of a resume. All nullable (NULL = nothing to
 * report), so old rows need no backfill and rolling the code back needs no
 * schema change. A fresh database gets them from the model at sync time.
 */
const migrateReplyMetricsResumeColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('reply_metrics', transaction))) return;
  await ensureColumn('reply_metrics', 'roundRetries', 'INTEGER DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'tierRequested', 'TEXT DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'priorityRounds', 'INTEGER DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'priorityPromptTokens', 'INTEGER DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'priorityCachedTokens', 'INTEGER DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'priorityOutputTokens', 'INTEGER DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'resumedRounds', 'INTEGER DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'checkpointRounds', 'INTEGER DEFAULT NULL', transaction);
};

/**
 * The per-chat Priority PayGo switch: a nullable boolean (NULL = follow the
 * global switch), stored as INTEGER like every sequelize BOOLEAN on sqlite.
 */
const migrateChatSettingsGeminiPriority = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('chat_settings', transaction))) return;
  await ensureColumn('chat_settings', 'geminiPriority', 'INTEGER DEFAULT NULL', transaction);
};

/**
 * The thinking-effort columns (thinking-effort design 2026-1113-1742 §1.2/§1.4):
 * the per-chat selection and the three reply-metric values. All nullable
 * (NULL = follow the vendor default / nothing recorded), so old rows need no
 * backfill and rolling the code back needs no schema change. A fresh database
 * gets them from the DTOs at sync time.
 */
const migrateThinkingEffortColumns = async (transaction: Transaction): Promise<void> => {
  if (await tableExists('chat_settings', transaction)) {
    await ensureColumn('chat_settings', 'thinkingEffort', 'TEXT DEFAULT NULL', transaction);
  }
  if (await tableExists('reply_metrics', transaction)) {
    await ensureColumn('reply_metrics', 'thinkingEffortRequested', 'TEXT DEFAULT NULL', transaction);
    await ensureColumn('reply_metrics', 'thinkingEffortSent', 'TEXT DEFAULT NULL', transaction);
    await ensureColumn('reply_metrics', 'thinkingEffortFallback', 'TEXT DEFAULT NULL', transaction);
  }
};

/**
 * The per-chat rich replies switch: a nullable boolean (NULL = off, the same as
 * a chat without a row), stored as INTEGER like every sequelize BOOLEAN on
 * sqlite. Old rows need no backfill and rolling the code back needs no schema
 * change; a fresh database gets the column from the DTO at sync time.
 */
const migrateRichRepliesColumn = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('chat_settings', transaction))) return;
  await ensureColumn('chat_settings', 'richReplies', 'INTEGER DEFAULT NULL', transaction);
};

/**
 * Per-chat notepad read-only lock column on chat_settings (v48).
 * `notepad_entries` itself is created by sequelize.sync().
 */
const migrateNotepadSchema = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('chat_settings', transaction))) return;
  await ensureColumn('chat_settings', 'notepadReadOnly', 'INTEGER DEFAULT NULL', transaction);
};

/**
 * Per-chat IANA timezone column on chat_settings (v50, Batch 2A).
 * Nullable (NULL = deployment default timezone); never enters static system prompt.
 */
const migrateChatSettingsTimezone = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('chat_settings', transaction))) return;
  await ensureColumn('chat_settings', 'timezone', 'VARCHAR(64) DEFAULT NULL', transaction);
};

/**
 * The prompt-template columns of chat_settings (design 2026-1119-1146 §D14):
 * the manually enabled template ids (canonical JSON, NULL = none) and the
 * per-chat auto-load switch (a boolean that defaults to off, so existing rows
 * load nothing new). A fresh database gets both from the DTO at sync time.
 */
const migrateChatSettingsPromptTemplates = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('chat_settings', transaction))) return;
  await ensureColumn('chat_settings', 'promptTemplateIds', 'TEXT', transaction);
  await ensureColumn('chat_settings', 'promptTemplatesAuto', 'BOOLEAN NOT NULL DEFAULT 0', transaction);
};

/**
 * Image-generation usage column of reply_metrics (design 2026-1116-1500):
 * records each attempt's generate_image calls for billing. Nullable (NULL =
 * drew nothing); a fresh database gets it from the DTO at sync time.
 */
const migrateReplyMetricsImageUsageColumn = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('reply_metrics', transaction))) return;
  await ensureColumn('reply_metrics', 'imageGenerationUsage', 'TEXT DEFAULT NULL', transaction);
};

/**
 * The share links of the control panel (design §6.1): one row per public
 * /s/<token> page. A system share (createdBy 0, source 'system') is the bot's
 * own link fallback in groups; user shares come from the panel.
 *
 * There is no sequelize model for this table on purpose: the panel reads and
 * writes it through raw SQL, so the migration is its only schema definition and
 * sequelize.sync() never rebuilds it.
 */
const migrateShareLinks = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS share_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token VARCHAR(255) NOT NULL UNIQUE,
      kind VARCHAR(255) NOT NULL,
      chatId INTEGER NOT NULL,
      firstMessageId INTEGER,
      rootId INTEGER,
      versionId INTEGER,
      createdBy INTEGER NOT NULL,
      source VARCHAR(255) NOT NULL DEFAULT 'user',
      createdAt DATETIME NOT NULL,
      revokedAt DATETIME,
      previewImageBase64 TEXT,
      previewWidth INTEGER,
      previewHeight INTEGER,
      previewSource VARCHAR(255),
      viewCount INTEGER NOT NULL DEFAULT 0,
      lastViewedAt DATETIME
    )
  `, { transaction });
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS share_links_token ON share_links (token)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS share_links_target ON share_links (kind, chatId, firstMessageId, rootId, versionId, revokedAt)',
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS share_links_created_by ON share_links (createdBy, createdAt)',
    { transaction }
  );
};

/**
 * Browser sessions for the panel's web login (design §6.2): one row per
 * `kob_web` cookie. Only the sha256 of the cookie value is stored, so a
 * database leak is not a set of usable sessions.
 *
 * Raw SQL only, like share_links: no sequelize model, so sync() never rebuilds it.
 */
const migratePanelWebSessions = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS panel_web_sessions (
      tokenHash VARCHAR(255) PRIMARY KEY,
      userId INTEGER NOT NULL,
      createdAt DATETIME NOT NULL,
      lastSeenAt DATETIME NOT NULL,
      expiresAt DATETIME NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS panel_web_sessions_user ON panel_web_sessions (userId, expiresAt)',
    { transaction }
  );
};

/**
 * The long-thinking view links (design §5.1): one row per reply version, whose
 * 24-character token is the only permission the public page and its JSON check.
 * A version that re-renders reuses its row through the unique target index.
 *
 * Raw SQL only, like share_links: no sequelize model, so sync() never rebuilds it.
 */
/**
 * Batch 2B additive schema migration:
 * - composite index on `share_links (chatId, id DESC)` for paginated chat share lists;
 * - multi-device session metadata columns (`sessionId`, `userAgentSummary`, `ipHint`)
 *   and unique `sessionId` index on `panel_web_sessions` (never exposing `tokenHash`).
 */
const migrateSharesIndexAndWebSessionsMeta = async (transaction: Transaction): Promise<void> => {
  if (await tableExists('share_links', transaction)) {
    await sequelize.query(
      'CREATE INDEX IF NOT EXISTS share_links_chat_created ON share_links (chatId, id DESC)',
      { transaction }
    );
  }
  if (await tableExists('panel_web_sessions', transaction)) {
    await ensureColumn('panel_web_sessions', 'sessionId', 'VARCHAR(32)', transaction);
    await ensureColumn('panel_web_sessions', 'userAgentSummary', 'VARCHAR(120)', transaction);
    await ensureColumn('panel_web_sessions', 'ipHint', 'VARCHAR(64)', transaction);
    await sequelize.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS panel_web_sessions_sid ON panel_web_sessions (sessionId)',
      { transaction }
    );
  }
};

/**
 * Phase 3 Slice 3B/3C tables:
 * - `studio_generations`: 30-day visual studio job & gallery metadata (large
 *   binaries live in `MediaBlobStore` via `media_cache` keys, never inline here).
 * - `conversation_receipts`: 7-day persisted `/panel` receipt mappings so
 *   restarts do not drop in-chat operation receipt edits.
 *
 * Raw SQL only (no Sequelize model) so `sequelize.sync()` never rebuilds them,
 * and strictly additive `CREATE TABLE IF NOT EXISTS` for rollback safety.
 */
const migrateStudioAndConversationReceipts = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS studio_generations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jobId VARCHAR(128) NOT NULL UNIQUE,
      chatId INTEGER NOT NULL,
      creatorUserId INTEGER NOT NULL,
      kind VARCHAR(16) NOT NULL,
      engine VARCHAR(32) NOT NULL,
      workflowId VARCHAR(128) NOT NULL,
      workflowName VARCHAR(255) NOT NULL,
      prompt TEXT NOT NULL,
      expandedPrompt TEXT,
      negativePrompt TEXT,
      negativeOverride INTEGER NOT NULL DEFAULT 0,
      referenceMessagesJson TEXT,
      optionsJson TEXT NOT NULL,
      spoiler INTEGER NOT NULL DEFAULT 1,
      status VARCHAR(16) NOT NULL,
      errorMessage TEXT,
      sentMessageId INTEGER,
      mediaRefsJson TEXT,
      createdAt DATETIME NOT NULL,
      finishedAt DATETIME
    )
  `, { transaction });
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS studio_generations_chat_created ON studio_generations (chatId, id DESC)',
    { transaction }
  );

  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS conversation_receipts (
      chatId INTEGER NOT NULL,
      rootId INTEGER NOT NULL,
      messageId INTEGER NOT NULL,
      baseMessageJson TEXT NOT NULL,
      replyMarkupJson TEXT NOT NULL,
      opsJson TEXT NOT NULL,
      updatedAt DATETIME NOT NULL,
      expiresAt DATETIME NOT NULL,
      PRIMARY KEY (chatId, rootId)
    )
  `, { transaction });
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS conversation_receipts_expires ON conversation_receipts (expiresAt)',
    { transaction }
  );
};

/**
 * Persist Studio `referenceMessages` metadata alongside `studio_generations`
 * so gallery "Reuse params" / "Same-seed tweak" can faithfully restore
 * referenced chat messages (additive nullable column, rollback-safe).
 */
const migrateStudioReferenceMessages = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('studio_generations', transaction))) return;
  await ensureColumn('studio_generations', 'referenceMessagesJson', 'TEXT', transaction);
};

/** The per-lane token sums of reply_metrics, in the DTO's order */
const REPLY_METRICS_LANE_COLUMNS: readonly string[] = [
  'hubRounds',
  'hubPromptTokens',
  'hubCachedTokens',
  'hubOutputTokens',
  'hubImageOutputTokens',
  'hubSecondaryRounds',
  'hubSecondaryPromptTokens',
  'hubSecondaryCachedTokens',
  'hubSecondaryOutputTokens',
  'hubSecondaryImageOutputTokens',
];

/**
 * The token part the Hub lanes served (audit P1-7), so a reply that moved
 * between the Hub and own Vertex is priced per lane. Nullable with no
 * backfill: NULL marks a row from before the split and is priced at list
 * price; new rows write 0 for a class without rounds. Additive, so rolling
 * the code back needs no schema change.
 */
const migrateReplyMetricsLaneColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('reply_metrics', transaction))) return;
  for (const column of REPLY_METRICS_LANE_COLUMNS) {
    await ensureColumn('reply_metrics', column, 'INTEGER DEFAULT NULL', transaction);
  }
};

/** The observability columns v55 adds to reply_metrics, with their column definitions */
const REPLY_METRICS_P2_COLUMNS: readonly (readonly [column: string, definition: string])[] = [
  // Σ (multiplier − 1) × lane part, frozen at write time (audit P2-4)
  ['laneExcessPromptTokens', 'REAL DEFAULT NULL'],
  ['laneExcessCachedTokens', 'REAL DEFAULT NULL'],
  ['laneExcessOutputTokens', 'REAL DEFAULT NULL'],
  ['laneExcessImageOutputTokens', 'REAL DEFAULT NULL'],
  // JSON input tokens per modality (audit P2-13)
  ['inputModalityTokens', 'TEXT DEFAULT NULL'],
  // Largest decoded inline payload of one request (audit P2-15)
  ['maxRequestInlineBytes', 'INTEGER DEFAULT NULL'],
];

/**
 * One step for the audit P2 batch: reply_metrics gains the write-time lane
 * excess (P2-4), the input split per modality (P2-13) and the largest inline
 * payload (P2-15); media_cache gains gcsRetainUntil (P2-14). Every column is
 * nullable with no backfill and no index: NULL marks a row from before the
 * step (lane excess NULL = priced from hub* at the env multiplier, as v54
 * rows were). Additive, so an older image runs unchanged on the new schema.
 */
const migrateP2ObservabilityColumns = async (transaction: Transaction): Promise<void> => {
  if (await tableExists('reply_metrics', transaction)) {
    for (const [column, definition] of REPLY_METRICS_P2_COLUMNS) {
      await ensureColumn('reply_metrics', column, definition, transaction);
    }
  }
  if (await tableExists('media_cache', transaction)) {
    await ensureColumn('media_cache', 'gcsRetainUntil', 'DATETIME DEFAULT NULL', transaction);
  }
};

const migrateThinkingLinks = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS thinking_links (
      token TEXT PRIMARY KEY,
      chatId INTEGER NOT NULL,
      firstMessageId INTEGER NOT NULL,
      versionId INTEGER NOT NULL,
      model TEXT,
      createdAt DATETIME NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS thinking_links_target ON thinking_links (chatId, firstMessageId, versionId)',
    { transaction }
  );
};

/**
 * The public Google-search pages (design 2026-1113-1831 §3.6): one row per
 * reply version whose GoogleSearch footer could not fit one message. The page
 * is rendered once at delivery time and stored whole (`html`), because
 * Telegram's preview crawler fetches once and never refreshes the card: the
 * first request must already see the final page, and later requests serve the
 * same bytes. A version that re-renders finds its row and keeps that page.
 *
 * Raw SQL only, like thinking_links: no sequelize model, so sync() never
 * rebuilds it.
 */
const migrateSearchLinks = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS search_links (
      token TEXT PRIMARY KEY,
      chatId INTEGER NOT NULL,
      firstMessageId INTEGER NOT NULL,
      versionId INTEGER NOT NULL,
      model TEXT,
      createdAt DATETIME NOT NULL,
      html TEXT NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS search_links_target ON search_links (chatId, firstMessageId, versionId)',
    { transaction }
  );
};

/**
 * The public tool-call log pages (design 2026-1119-1835 §13.2): one row per
 * reply version whose Tools block could not fit one message. The page is
 * rendered once at delivery time and stored whole (`html`), because Telegram's
 * preview crawler fetches once and never refreshes the card: the first request
 * must already see the final page, and later requests serve the same bytes. A
 * version that re-renders finds its row and keeps that page.
 *
 * Raw SQL only, like search_links: no sequelize model, so sync() never
 * rebuilds it.
 */
const migrateToolLogPages = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS tool_log_pages (
      token TEXT PRIMARY KEY,
      chatId INTEGER NOT NULL,
      firstMessageId INTEGER NOT NULL,
      versionId INTEGER NOT NULL,
      model TEXT,
      createdAt DATETIME NOT NULL,
      html TEXT NOT NULL
    )
  `, { transaction });
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS tool_log_pages_target ON tool_log_pages (chatId, firstMessageId, versionId)',
    { transaction }
  );
};

const recordMigrationApplied = async (
  name: string,
  appliedAt: string,
  transaction: Transaction
): Promise<void> => {
  await sequelize.query(
    `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
     VALUES (:name, :appliedAt)`,
    { replacements: { name, appliedAt }, transaction }
  );
};

const runStandaloneBackfill = async (
  name: string,
  action: (transaction: Transaction) => Promise<boolean | void>
): Promise<void> => {
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;
  await sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
    const outcome = await action(transaction);
    if (outcome !== false) {
      await recordMigrationApplied(name, new Date().toISOString(), transaction);
    }
  });
};

/**
 * One-off cleanup of the too-broad auto-add the first catalog watch performed
 * (2026-11-13): a family-prefix match alone also accepted old models (gpt-4o,
 * gpt-5.x, ...). Keeps only the seeded menu ids in model_catalog and drops the
 * price rows the watcher had proposed for those models. Recorded in
 * schema_migrations so it runs exactly once; later auto-adds are untouched.
 */
const backfillCatalogSeedsOnlyCore = async (transaction: Transaction): Promise<void> => {
  const { modelConfigs } = await import('../config/models.js');
  const seedIds = modelConfigs.map((model) => model.id);
  const placeholders = seedIds.map((_, index) => `:seed${index}`).join(', ');
  const replacements = Object.fromEntries(seedIds.map((id, index) => [`seed${index}`, id]));
  await sequelize.query(
    `DELETE FROM model_catalog WHERE id NOT IN (${placeholders})`,
    { replacements, transaction }
  );
  await sequelize.query(
    `DELETE FROM model_price_entries
      WHERE source = 'models-dev' AND model NOT IN (${placeholders})`,
    { replacements, transaction }
  );
};

export const backfillCatalogSeedsOnly = async (): Promise<void> =>
  runStandaloneBackfill('20261113_catalog_legacy_cleanup', backfillCatalogSeedsOnlyCore);

/**
 * Menu labels of the seeded models (2026-11-13): the first seed stored the id
 * as the label while models the watcher adds carry the catalog's display name,
 * so the menu showed both forms. A row is renamed only while it still carries
 * its old default, so a label the owner edits later is never overwritten.
 *
 * Recorded in schema_migrations: the old defaults exist only once.
 */
const OLD_SEED_LABELS: Readonly<Record<string, string>> = {
  'grok-4.20-multi-agent-0309': 'grok-4.20-multi-agent',
};

const backfillCatalogLabelsCore = async (transaction: Transaction): Promise<void> => {
  const { modelConfigs } = await import('../config/models.js');
  const updatedAt = new Date().toISOString();
  for (const model of modelConfigs) {
    await sequelize.query(
      `UPDATE model_catalog SET label = :label, updatedAt = :updatedAt
        WHERE id = :id AND label = :oldLabel`,
      {
        replacements: {
          id: model.id,
          label: model.name,
          oldLabel: OLD_SEED_LABELS[model.id] ?? model.id,
          updatedAt,
        },
        transaction,
      }
    );
  }
};

export const backfillCatalogLabels = async (): Promise<void> =>
  runStandaloneBackfill('20261113_catalog_labels', backfillCatalogLabelsCore);

/**
 * The menu after the first "a newer version replaces the old one" watch run
 * (2026-11-13): a model whose product line already has a newer version leaves
 * the menu (gpt-6-sol is superseded by gpt-6.1-sol). Runs once; later
 * replacements happen when the watcher adds the newer model.
 */
const backfillCatalogSupersededCore = async (transaction: Transaction): Promise<void> => {
  const { isNewerVersionOfSameLine } = await import('../shared/model-line.js');
  const enabled = await sequelize.query<{ id: string }>(
    'SELECT id FROM model_catalog WHERE enabled = 1',
    { type: QueryTypes.SELECT, transaction }
  );
  const ids = enabled.map((row) => row.id);
  const superseded = ids.filter((id) => ids.some((other) => isNewerVersionOfSameLine(other, id)));
  const updatedAt = new Date().toISOString();
  for (const id of superseded) {
    await sequelize.query(
      'UPDATE model_catalog SET enabled = 0, updatedAt = :updatedAt WHERE id = :id',
      { replacements: { id, updatedAt }, transaction }
    );
  }
};

export const backfillCatalogSuperseded = async (): Promise<void> =>
  runStandaloneBackfill('20261113_catalog_superseded', backfillCatalogSupersededCore);

/**
 * The relay-only GPT image id had no price row until the image-billing design
 * (2026-1116-1500): an existing database has no seed row for it after startup
 * (seedIfEmpty only fills a fresh one), so insert the manual per-call row here.
 * A fresh database is left alone: seedIfEmpty() then seeds every row including
 * this one (SEED_SPECS), so the table is never half-seeded by this backfill.
 * Runs after sync (model_price_entries exists) and before loadModelPrices()
 * reads the table; recorded in schema_migrations so it happens once.
 */
const backfillGptImagePriceCore = async (transaction: Transaction): Promise<boolean> => {
  const counts = await sequelize.query<{ count: number }>(
    'SELECT COUNT(*) AS count FROM model_price_entries',
    { type: QueryTypes.SELECT, transaction }
  );
  // seedIfEmpty() (loadModelPrices) fills a fresh table from SEED_SPECS, gpt row included
  if ((counts[0]?.count ?? 0) === 0) return false;
  const now = new Date().toISOString();
  await sequelize.query(
    `INSERT INTO model_price_entries
       (model, tier, inputPerM, cachedInputPerM, cacheWritePerM, outputPerM,
        imageOutputPerM, perImageUsd, effectiveFrom, effectiveTo, source,
        sourceUrl, checkedOn, confidence, note, createdAt, updatedAt)
     SELECT 'gpt-image-2.5-dev', 'standard', 0, 0, NULL, 0, NULL, :perImageUsd,
            '1970-01-01T00:00:00.000Z', NULL, 'manual',
            'https://api.ephone.ai/api/pricing', '2026-11-16', 'low',
            'relay bills per call (CNY 0.7 on 2026-11-16); list-price estimate',
            :now, :now
     WHERE NOT EXISTS (SELECT 1 FROM model_price_entries WHERE model = 'gpt-image-2.5-dev')`,
    { replacements: { perImageUsd: GPT_IMAGE_CALL_USD, now }, transaction }
  );
  return true;
};

export const backfillGptImagePrice = async (): Promise<void> =>
  runStandaloneBackfill('20261116_gpt_image_price', backfillGptImagePriceCore);

/**
 * The menu's Gemini 4 swap (2026-11-19): gemini-4-neon replaced gemini-4-argon
 * the day after Neon's GA. An existing database still has the argon menu row
 * and no neon row (a fresh one gets both from the code seeds), so this inserts
 * neon with the shipped capabilities, drops the argon menu row and adds neon's
 * two price rows. History stays: argon's price rows and capability seed are
 * kept for replies made before the switch, only the menu changes.
 *
 * Recorded in schema_migrations so it runs once; runs after sequelize.sync().
 */
const backfillNeonMenuSwapCore = async (transaction: Transaction): Promise<boolean> => {
  const counts = await sequelize.query<{ count: number }>(
    'SELECT COUNT(*) AS count FROM model_catalog',
    { type: QueryTypes.SELECT, transaction }
  );
  // A fresh database has no rows yet: loadModelCatalog() seeds it with neon
  if ((counts[0]?.count ?? 0) === 0) return false;
  const { capabilitySeedOf } = await import('../config/model-capability-seed.js');
  const capabilities = capabilitySeedOf('gemini-4-neon');
  if (capabilities === null) {
    throw new Error('backfillNeonMenuSwap: the code seed has no gemini-4-neon');
  }
  const now = new Date().toISOString();
  const priceRows = [
    { tier: 'standard', inputPerM: 3, cachedInputPerM: 0.15, outputPerM: 15 },
    { tier: 'priority', inputPerM: 5.4, cachedInputPerM: 0.27, outputPerM: 27 },
  ] as const;
  await sequelize.query(
    `INSERT INTO model_catalog
       (id, label, enabled, capabilities, platform, catalogKey, source, sourceUrl,
        checkedOn, confidence, note, createdAt, updatedAt)
     VALUES ('gemini-4-neon', 'Gemini 4 Neon', 1, :capabilities, 'gemini', NULL, 'manual', NULL,
             '2026-11-19', 'high', NULL, :now, :now)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       enabled = 1,
       capabilities = excluded.capabilities,
       platform = excluded.platform,
       source = excluded.source,
       sourceUrl = excluded.sourceUrl,
       checkedOn = excluded.checkedOn,
       confidence = excluded.confidence,
       updatedAt = excluded.updatedAt`,
    { replacements: { capabilities: JSON.stringify(capabilities), now }, transaction }
  );
  await sequelize.query("DELETE FROM model_catalog WHERE id = 'gemini-4-argon'", { transaction });
  for (const row of priceRows) {
    await sequelize.query(
      `INSERT INTO model_price_entries
         (model, tier, inputPerM, cachedInputPerM, cacheWritePerM, outputPerM,
          imageOutputPerM, perImageUsd, effectiveFrom, effectiveTo, source,
          sourceUrl, checkedOn, confidence, note, createdAt, updatedAt)
       SELECT 'gemini-4-neon', :tier, :inputPerM, :cachedInputPerM, NULL, :outputPerM,
              NULL, NULL, '1970-01-01T00:00:00.000Z', NULL, 'manual',
              'https://cloud.google.com/vertex-ai/generative-ai/pricing', '2026-11-19', 'high',
              NULL, :now, :now
       WHERE NOT EXISTS (
         SELECT 1 FROM model_price_entries WHERE model = 'gemini-4-neon' AND tier = :tier
       )`,
      { replacements: { ...row, now }, transaction }
    );
  }
  return true;
};

export const backfillNeonMenuSwap = async (): Promise<void> =>
  runStandaloneBackfill('20261119_neon_menu_swap', backfillNeonMenuSwapCore);

/** The capability source a legacy catalog row's source maps to */
const capabilitySourceOfRowSource = (source: string): string | undefined => {
  if (source === 'manual') return 'manual';
  if (source === 'official') return 'official';
  if (source === 'models-dev' || source === 'catalog') return 'models-dev';
  return undefined;
};

/** The old seven-field shape with nothing meaningful set (a placeholder row) */
const isEmptyLegacyCapabilities = (capabilities: {
  readonly kind: string;
  readonly vision: boolean;
  readonly imageOutput: boolean;
  readonly tools: boolean;
  readonly reasoningEffort: readonly string[];
  readonly contextTokens: number | null;
  readonly outputTokens: number | null;
}): boolean =>
  capabilities.kind === 'chat' &&
  capabilities.vision === false &&
  capabilities.imageOutput === false &&
  capabilities.tools === true &&
  capabilities.reasoningEffort.length === 0 &&
  capabilities.contextTokens === null &&
  capabilities.outputTokens === null;

/**
 * Wrap a legacy (schema-less) capability row as schema 1: keep the seven fields,
 * derive the reasoning section from the old effort list (`supported` only when
 * the list has entries) and inherit the row's provenance. Run through the
 * normalizer so the written JSON follows the same rules as every other row.
 */
const wrapLegacyCapabilities = (
  legacy: {
    readonly kind: string;
    readonly vision: boolean;
    readonly imageOutput: boolean;
    readonly tools: boolean;
    readonly reasoningEffort: readonly string[];
    readonly contextTokens: number | null;
    readonly outputTokens: number | null;
  },
  row: { readonly id: string; readonly source: string; readonly checkedOn: string; readonly confidence: string },
  normalize: (raw: unknown) => ModelCapabilitiesNormalization
): ModelCatalogCapabilities | null => {
  if (isEmptyLegacyCapabilities(legacy)) return null;
  const reasoning = {
    supported: legacy.reasoningEffort.length > 0,
    ...(legacy.reasoningEffort.length > 0 ? { efforts: legacy.reasoningEffort } : {}),
  };
  const source = capabilitySourceOfRowSource(row.source);
  const raw = {
    schema: 1,
    kind: legacy.kind,
    vision: legacy.vision,
    imageOutput: legacy.imageOutput,
    tools: legacy.tools,
    reasoningEffort: legacy.reasoningEffort,
    contextTokens: legacy.contextTokens,
    outputTokens: legacy.outputTokens,
    reasoning,
    ...(source === undefined ? {} : { source }),
    checkedOn: row.checkedOn,
    confidence: row.confidence,
  };
  const normalized = normalize(raw);
  if (normalized.warnings.length > 0) {
    console.warn(`[catalog] ${row.id} 的 capabilities backfill 有未知值：${normalized.warnings.join('；')}`);
  }
  return normalized.capabilities;
};

/**
 * One-off backfill of `model_catalog.capabilities` to schema 1 (thinking-effort
 * design §1.5): rows already at schema 1 are skipped, a row the code seed knows
 * gets the seed, any other row with real (non-placeholder) data is wrapped as
 * schema 1 inheriting the row's source/checkedOn/confidence, and a placeholder
 * row without a seed is left alone with a warning.
 *
 * The goal is that the first real capability watch run is (nearly) proposal
 * free: the seed is the 2026-11-13 snapshot the watcher compares against.
 * Recorded in schema_migrations; runs after sequelize.sync().
 */
const backfillCatalogCapabilitiesCore = async (transaction: Transaction): Promise<void> => {
  const { capabilitySeedOf } = await import('../config/model-capability-seed.js');
  const { normalizeModelCapabilities } = await import('../config/model-capabilities.js');
  const rows = await sequelize.query<{
    id: string;
    capabilities: string;
    source: string;
    checkedOn: string;
    confidence: string;
  }>(
    'SELECT id, capabilities, source, checkedOn, confidence FROM model_catalog',
    { type: QueryTypes.SELECT, transaction }
  );
  const updatedAt = new Date().toISOString();
  let upgraded = 0;
  let skipped = 0;
  const writeCapabilities = async (
    id: string,
    capabilities: ModelCatalogCapabilities
  ): Promise<void> => {
    await sequelize.query(
      'UPDATE model_catalog SET capabilities = :capabilities, updatedAt = :updatedAt WHERE id = :id',
      { replacements: { id, capabilities: JSON.stringify(capabilities), updatedAt }, transaction }
    );
    upgraded += 1;
  };
  for (const row of rows) {
    const seed = capabilitySeedOf(row.id);
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.capabilities);
    } catch {
      if (seed === null) {
        console.warn(`[catalog] ${row.id} 的 capabilities 不是合法 JSON 且没有 seed，backfill 跳过`);
        skipped += 1;
        continue;
      }
      // Design §1.5: a row the code seed knows gets the seed, even from bad JSON
      console.warn(`[catalog] ${row.id} 的 capabilities 不是合法 JSON，backfill 写入 seed`);
      await writeCapabilities(row.id, normalizeModelCapabilities(seed).capabilities);
      continue;
    }
    if (isJsonObject(parsed) && parsed.schema !== undefined && parsed.schema !== 1) {
      // Design §1.1-5: a future schema's JSON is preserved untouched
      console.warn(`[catalog] ${row.id} 的 capabilities.schema 是 ${String(parsed.schema)}，backfill 保留原 JSON`);
      skipped += 1;
      continue;
    }
    const legacy = normalizeModelCapabilities(parsed).capabilities;
    if (legacy.schema === 1) continue;
    const wrapped = seed ?? wrapLegacyCapabilities(legacy, row, normalizeModelCapabilities);
    if (wrapped === null) {
      console.warn(`[catalog] ${row.id} 的 capabilities 是占位值且没有 seed，backfill 保持不变`);
      skipped += 1;
      continue;
    }
    await writeCapabilities(row.id, wrapped);
  }
  if (upgraded > 0 || skipped > 0) {
    console.log(`[catalog] capabilities backfill: ${upgraded} 行升级为 schema 1, ${skipped} 行保持原样`);
  }
};

export const backfillCatalogCapabilities = async (): Promise<void> =>
  runStandaloneBackfill('20261113_catalog_capabilities', backfillCatalogCapabilitiesCore);

const migrateReplyMetricsCapabilityColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('reply_metrics', transaction))) return;
  await ensureColumn('reply_metrics', 'catalogVersion', 'TEXT DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'capabilityEvents', 'TEXT DEFAULT NULL', transaction);
};

/**
 * Correct `claude-opus-5-5` default effort from `high` to `medium` (design
 * 2026-1114-0510 §3.1 #6): probe imported the seed fallback `high` before the
 * official doc value (`medium`) was checked. Owner manual edits stay untouched.
 */
const migrateOpusDefaultEffortCore = async (transaction: Transaction): Promise<boolean> => {
  if (!(await tableExists('model_catalog', transaction))) return false;
  const rows = await sequelize.query<{ id: string; capabilities: string }>(
    "SELECT id, capabilities FROM model_catalog WHERE id = 'claude-opus-5-5'",
    { type: QueryTypes.SELECT, transaction }
  );
  const now = new Date().toISOString();
  const row = rows[0];
  if (row !== undefined) {
    try {
      const parsed: unknown = JSON.parse(row.capabilities);
      if (isJsonObject(parsed) && parsed.schema === 1 && isJsonObject(parsed.reasoning)) {
        const reasoning = parsed.reasoning;
        if (reasoning.defaultEffort === 'high' && reasoning.source !== 'manual') {
          const next = {
            ...parsed,
            reasoning: {
              ...reasoning,
              defaultEffort: 'medium',
            },
          };
          await sequelize.query(
            'UPDATE model_catalog SET capabilities = :capabilities, updatedAt = :updatedAt WHERE id = :id',
            {
              replacements: { id: 'claude-opus-5-5', capabilities: JSON.stringify(next), updatedAt: now },
              transaction,
            }
          );
        }
      }
    } catch {
      // Leave malformed JSON untouched
    }
  }
  return true;
};

export const migrateOpusDefaultEffort = async (transaction: Transaction): Promise<void> => {
  const name = '20261120_opus_default_effort';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name }, transaction }
  );
  if (applied.length > 0) return;
  const ran = await migrateOpusDefaultEffortCore(transaction);
  if (ran) {
    await recordMigrationApplied(name, new Date().toISOString(), transaction);
  }
};

/**
 * Reply-tree jailbreak sessions (design 2026-1128-0045): one row per tree that
 * runs under a policy template, with the expiry the read path enforces.
 *
 * The Sequelize model in jailbreakSessionDTO.ts carries the same shape; this
 * migration exists so a database whose schema sync happened before the service
 * was imported still gets the table (the offline cases rely on it).
 */
const migrateJailbreakSessions = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(
    `CREATE TABLE IF NOT EXISTS jailbreak_sessions (
      chatId INTEGER NOT NULL,
      rootMessageId INTEGER NOT NULL,
      profileId INTEGER NOT NULL,
      model VARCHAR(255),
      createdBy INTEGER NOT NULL,
      createdAt DATETIME NOT NULL,
      expiresAt DATETIME NOT NULL,
      PRIMARY KEY (chatId, rootMessageId)
    )`,
    { transaction }
  );
  await sequelize.query(
    'CREATE INDEX IF NOT EXISTS jailbreak_sessions_expires ON jailbreak_sessions (expiresAt)',
    { transaction }
  );
};

/**
 * Upgrade existing `model_catalog` schema-1 rows to carry explicit field-level
 * `provenance` (design 2026-1114-0510 §3.2): reasoning fields inherit
 * `reasoning.source` (with `defaultEffort` marked `code` when derived from the
 * seed), and other asserted fields inherit the row-level `source`.
 */
const backfillCatalogProvenanceCore = async (transaction: Transaction): Promise<boolean> => {
  if (!(await tableExists('model_catalog', transaction))) return false;
  const { deriveFieldProvenance, normalizeModelCapabilities } = await import('../config/model-capabilities.js');
  const now = new Date().toISOString();
  const rows = await sequelize.query<{ id: string; capabilities: string }>(
    'SELECT id, capabilities FROM model_catalog',
    { type: QueryTypes.SELECT, transaction }
  );
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.capabilities);
    } catch {
      continue;
    }
    if (!isJsonObject(parsed) || parsed.schema !== 1 || parsed.provenance !== undefined) continue;
    const normalized = normalizeModelCapabilities(parsed).capabilities;
    const provenance = deriveFieldProvenance(normalized);
    const next = { ...normalized, provenance };
    await sequelize.query(
      'UPDATE model_catalog SET capabilities = :capabilities, updatedAt = :updatedAt WHERE id = :id',
      { replacements: { id: row.id, capabilities: JSON.stringify(next), updatedAt: now }, transaction }
    );
  }
  return true;
};

export const backfillCatalogProvenance = async (): Promise<void> =>
  runStandaloneBackfill('20261120_catalog_provenance', backfillCatalogProvenanceCore);

/**
 * Historical GIFs were captured as documents (the animation branch is newer):
 * their hint names a converted .gif.mp4 and their cache row is kind=document.
 * Rewrite both so the first-frame path can find them.
 *
 * Runs after sequelize.sync() — the table does not exist on a fresh database
 * when runSchemaMigrations executes. Recorded so the LIKE scan over the large
 * message table happens once; the statements themselves are idempotent.
 */
const backfillAnimationMediaKindCore = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(
    `UPDATE telegram_messages
        SET mediaHint = 'an animation'
      WHERE fileMime LIKE 'video/%'
        AND mediaHint LIKE 'a file: %.gif.mp4%'`,
    { transaction }
  );
  await sequelize.query(
    `UPDATE media_cache
        SET kind = 'animation'
      WHERE mime = 'video/mp4'
        AND kind = 'document'
        AND fileUniqueId IN (
            SELECT DISTINCT fileUniqueId FROM telegram_messages WHERE mediaHint = 'an animation'
        )`,
    { transaction }
  );
};

export const backfillAnimationMediaKind = async (): Promise<void> =>
  runStandaloneBackfill('20261027_animation_media_kind', backfillAnimationMediaKindCore);

/**
 * Seed the panel's chat registry from the messages already stored, once.
 *
 * Without it, a chat with no new message since the panel shipped could not be
 * opened by anyone (the owner included), and old group members would start with
 * an empty chat list. Only the last 7 days of messages exist, so only chats and
 * speakers active in that window are seeded; titles stay NULL until the chat's
 * next message. Chats that only have bot rows are covered through
 * bot_responses. Senders that are not people are skipped: luoxu backfill (0),
 * the Telegram service account (777000), GroupAnonymousBot (1087968824) and
 * every account the roster knows to be a bot.
 *
 * Runs after sequelize.sync() (the tables are new); INSERT OR IGNORE keeps it
 * from touching rows autoSave already wrote.
 */
const backfillPanelRegistryCore = async (transaction: Transaction): Promise<void> => {
  await sequelize.query(
    `INSERT OR IGNORE INTO chats (chatId, type, title, username, firstSeenAt, lastSeenAt)
     SELECT chatId,
            CASE WHEN chatId > 0 THEN 'private'
                 WHEN chatId <= -1000000000000 THEN 'supergroup'
                 ELSE 'group' END,
            NULL, NULL, MIN(seenAt), MAX(seenAt)
       FROM (SELECT chatId, date AS seenAt FROM telegram_messages
             UNION ALL
             SELECT chatId, createdAt AS seenAt FROM bot_responses)
      GROUP BY chatId`,
    { transaction }
  );
  await sequelize.query(
    `INSERT OR IGNORE INTO chat_members_seen (chatId, userId, firstSeenAt, lastSeenAt, messageCount)
     SELECT m.chatId, m.userId, MIN(m.date), MAX(m.date), COUNT(*)
       FROM telegram_messages m
       LEFT JOIN telegram_users u ON u.userId = m.userId
      WHERE m.chatId < 0 AND m.fromBotSelf = 0 AND m.userId IS NOT NULL
        AND m.userId NOT IN (0, 777000, 1087968824)
        AND COALESCE(u.isBot, 0) = 0
      GROUP BY m.chatId, m.userId`,
    { transaction }
  );
};

export const backfillPanelRegistry = async (): Promise<void> =>
  runStandaloneBackfill('20261106_miniapp_panel_backfill', backfillPanelRegistryCore);

export type MigrationPhase = 'pre-sync' | 'post-sync';

export interface MigrationStep {
  readonly version: number;
  readonly name: string;
  readonly phase: MigrationPhase;
  /**
   * Idempotent migration step. Returning `false` signals that the step skipped
   * intentionally (for example on an empty fresh table) and must not be
   * recorded in `schema_migrations`.
   */
  readonly up: (transaction: Transaction) => Promise<boolean | void>;
}

const noopMigration = async (): Promise<void> => {};

/**
 * Ordered schema migration registry gated by SQLite `PRAGMA user_version`.
 *
 * Versions 1..46 capture the complete historical ledger (44 existing production
 * names plus 2 previously unrecorded idempotent checks). Any future schema
 * change appends a new step with `version: CURRENT_SCHEMA_VERSION + 1`.
 */
export const MIGRATION_STEPS: readonly MigrationStep[] = [
  { version: 1, name: '20260908_custom_emoji_phase1', phase: 'pre-sync', up: migrateCustomEmojiSchema },
  { version: 2, name: '20260909_preview_ocr_revision', phase: 'pre-sync', up: migratePreviewOcrRevision },
  { version: 3, name: '20261010_media_cache_duration_seconds', phase: 'pre-sync', up: migrateMediaCacheDurationSeconds },
  // tg_message_link_cache is created by sequelize.sync()
  { version: 4, name: '20261021_tg_message_link_cache', phase: 'pre-sync', up: noopMigration },
  { version: 5, name: '20261027_animation_media_kind', phase: 'post-sync', up: backfillAnimationMediaKindCore },
  // harness_issues is created by sequelize.sync()
  { version: 6, name: '20261104_harness_issues', phase: 'pre-sync', up: noopMigration },
  // Panel tables (chats, chat_members_seen, chat_settings, global_settings, settings_audit) are created by sequelize.sync()
  { version: 7, name: '20261106_miniapp_panel', phase: 'pre-sync', up: noopMigration },
  { version: 8, name: '20261106_miniapp_panel_backfill', phase: 'post-sync', up: backfillPanelRegistryCore },
  { version: 9, name: '20261107_harness_issue_panel_columns', phase: 'pre-sync', up: migrateHarnessIssuePanelColumns },
  { version: 10, name: '20261108_chat_settings_tool_overrides', phase: 'pre-sync', up: migrateChatSettingsToolOverrides },
  { version: 11, name: '20261109_share_links', phase: 'pre-sync', up: migrateShareLinks },
  { version: 12, name: '20261109_panel_web_sessions', phase: 'pre-sync', up: migratePanelWebSessions },
  { version: 13, name: '20261111_thinking_links', phase: 'pre-sync', up: migrateThinkingLinks },
  // workspace_files is created by sequelize.sync()
  { version: 14, name: '20261112_workspace_files', phase: 'pre-sync', up: noopMigration },
  // Historical feature ledger marker (tables retired in Phase 1.1)
  { version: 15, name: '20261112_user_access', phase: 'pre-sync', up: noopMigration },
  { version: 16, name: '20261112_reply_metrics_resume_priority', phase: 'pre-sync', up: migrateReplyMetricsResumeColumns },
  { version: 17, name: '20261112_chat_settings_gemini_priority', phase: 'pre-sync', up: migrateChatSettingsGeminiPriority },
  // model_price_entries and model_catalog are created by sequelize.sync()
  { version: 18, name: '20261113_model_prices', phase: 'pre-sync', up: noopMigration },
  { version: 19, name: '20261113_thinking_effort_columns', phase: 'pre-sync', up: migrateThinkingEffortColumns },
  // Historical feature ledger marker (table retired in Phase 1.1)
  { version: 20, name: '20261113_model_capability_proposals', phase: 'pre-sync', up: noopMigration },
  { version: 21, name: '20261113_search_links', phase: 'pre-sync', up: migrateSearchLinks },
  { version: 22, name: '20261113_catalog_legacy_cleanup', phase: 'post-sync', up: backfillCatalogSeedsOnlyCore },
  { version: 23, name: '20261113_catalog_labels', phase: 'post-sync', up: backfillCatalogLabelsCore },
  { version: 24, name: '20261113_catalog_superseded', phase: 'post-sync', up: backfillCatalogSupersededCore },
  { version: 25, name: '20261113_catalog_capabilities', phase: 'post-sync', up: backfillCatalogCapabilitiesCore },
  { version: 26, name: '20261114_chat_settings_rich_replies', phase: 'pre-sync', up: migrateRichRepliesColumn },
  { version: 27, name: '20261115_message_media', phase: 'pre-sync', up: migrateMessageMedia },
  { version: 28, name: '20261116_trial_quota_metrics', phase: 'pre-sync', up: migrateReplyMetricsImageUsageColumn },
  { version: 29, name: '20261116_gpt_image_price', phase: 'post-sync', up: backfillGptImagePriceCore },
  { version: 30, name: '20261118_message_deleted_at', phase: 'pre-sync', up: migrateMessageDeletedAt },
  { version: 31, name: '20261119_tool_log_pages', phase: 'pre-sync', up: migrateToolLogPages },
  { version: 32, name: '20261119_prompt_templates', phase: 'pre-sync', up: migrateChatSettingsPromptTemplates },
  { version: 33, name: '20261119_neon_menu_swap', phase: 'post-sync', up: backfillNeonMenuSwapCore },
  // Historical feature ledger marker (tables retired in Phase 1.1)
  { version: 34, name: '20261120_price_watch_round1', phase: 'pre-sync', up: noopMigration },
  { version: 35, name: '20261120_reply_metrics_capability_columns', phase: 'pre-sync', up: migrateReplyMetricsCapabilityColumns },
  // message_reactions is created by sequelize.sync()
  { version: 36, name: '20261120_message_reactions', phase: 'pre-sync', up: noopMigration },
  { version: 37, name: '20261120_link_preview_url_fallback', phase: 'pre-sync', up: migrateLinkPreviewUrlFallback },
  { version: 38, name: '20261120_opus_default_effort', phase: 'pre-sync', up: migrateOpusDefaultEffortCore },
  { version: 39, name: '20261120_catalog_provenance', phase: 'post-sync', up: backfillCatalogProvenanceCore },
  { version: 40, name: '20261123_reaction_parts', phase: 'pre-sync', up: migrateMessageReactionsParts },
  { version: 41, name: '20261123_bot_responses_composite_key', phase: 'pre-sync', up: migrateBotResponsesCompositeKey },
  // bot_reply_messages is created by sequelize.sync()
  { version: 42, name: '20261123_bot_reply_messages', phase: 'pre-sync', up: noopMigration },
  { version: 43, name: '20261124_message_kind_columns', phase: 'pre-sync', up: migrateMessageKindColumns },
  { version: 44, name: '20261128_jailbreak_sessions', phase: 'pre-sync', up: migrateJailbreakSessions },
  { version: 45, name: '20261201_link_preview_media_completeness', phase: 'pre-sync', up: migrateLinkPreviewMediaCompleteness },
  { version: 46, name: '20261203_link_preview_iv_rechecked_at', phase: 'pre-sync', up: migrateLinkPreviewIvRecheckedAt },
  { version: 47, name: '20261204_media_cache_blob_path', phase: 'pre-sync', up: migrateMediaCacheBlobPath },
  // notepad_entries is created by sequelize.sync(); adds chat_settings.notepadReadOnly
  { version: 48, name: '20261207_notepad_entries', phase: 'pre-sync', up: migrateNotepadSchema },
  { version: 49, name: '20261207_scheduled_tasks', phase: 'pre-sync', up: migrateScheduledTasks },
  { version: 50, name: '20261208_chat_settings_timezone', phase: 'pre-sync', up: migrateChatSettingsTimezone },
  {
    version: 51,
    name: '20261208_shares_index_and_web_sessions_meta',
    phase: 'pre-sync',
    up: migrateSharesIndexAndWebSessionsMeta,
  },
  {
    version: 52,
    name: '20261209_studio_and_conversation_receipts',
    phase: 'pre-sync',
    up: migrateStudioAndConversationReceipts,
  },
  {
    version: 53,
    name: '20261209_studio_reference_messages',
    phase: 'pre-sync',
    up: migrateStudioReferenceMessages,
  },
  { version: 54, name: '20261213_reply_metrics_lane_usage', phase: 'pre-sync', up: migrateReplyMetricsLaneColumns },
  { version: 55, name: '20261213_p2_observability_columns', phase: 'pre-sync', up: migrateP2ObservabilityColumns },
];

export const CURRENT_SCHEMA_VERSION = MIGRATION_STEPS.length;

export const ensureSchemaMigrationsTable = async (): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY,
      appliedAt DATETIME NOT NULL
    )
  `);
};

export const readSchemaUserVersion = async (): Promise<number> => {
  const rows = await sequelize.query<{ user_version?: number }>(
    'PRAGMA user_version',
    { type: QueryTypes.SELECT }
  );
  const version = rows[0]?.user_version;
  return typeof version === 'number' && Number.isInteger(version) && version >= 0 ? version : 0;
};

export const writeSchemaUserVersion = async (version: number): Promise<void> => {
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`Invalid schema user_version: ${String(version)}`);
  }
  await sequelize.query(`PRAGMA user_version = ${version}`);
};

export const loadAppliedMigrationNames = async (): Promise<Set<string>> => {
  const rows = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations',
    { type: QueryTypes.SELECT }
  );
  return new Set(rows.map((row) => row.name));
};

export interface RunSchemaMigrationsOptions {
  /** Re-run all steps regardless of PRAGMA user_version and schema_migrations */
  readonly force?: boolean;
  /** Pre-read user_version supplied by bootstrap to avoid duplicate PRAGMAs */
  readonly userVersion?: number;
  /** Pre-loaded applied migration names shared across pre-sync and post-sync */
  readonly appliedNames?: Set<string>;
}

const selectPendingSteps = (
  phase: MigrationPhase,
  userVersion: number,
  appliedNames: ReadonlySet<string>,
  force: boolean
): readonly MigrationStep[] =>
  MIGRATION_STEPS.filter((step) => {
    if (step.phase !== phase) return false;
    if (force) return true;
    return step.version > userVersion && !appliedNames.has(step.name);
  });

/**
 * Run pending pre-sync schema migrations inside a single transaction.
 * Skips immediately when `userVersion >= CURRENT_SCHEMA_VERSION` unless forced.
 */
export const runPreSyncMigrations = async (
  options: RunSchemaMigrationsOptions = {}
): Promise<string[]> => {
  const force = options.force === true;
  const userVersion = force ? 0 : (options.userVersion ?? (await readSchemaUserVersion()));
  if (!force && userVersion >= CURRENT_SCHEMA_VERSION) {
    return [];
  }

  if (options.appliedNames === undefined) {
    await ensureSchemaMigrationsTable();
  }
  const appliedNames = force
    ? new Set<string>()
    : (options.appliedNames ?? (await loadAppliedMigrationNames()));
  const pending = selectPendingSteps('pre-sync', userVersion, appliedNames, force);
  if (pending.length === 0) {
    return [];
  }

  const executed: string[] = [];
  await sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
    for (const step of pending) {
      const outcome = await step.up(transaction);
      if (outcome !== false) {
        await recordMigrationApplied(step.name, new Date().toISOString(), transaction);
        appliedNames.add(step.name);
      }
      executed.push(step.name);
    }
  });
  return executed;
};

/**
 * Run pending post-sync data backfills after `sequelize.sync()`.
 * Each step runs in its own transaction, preserving historical isolation.
 */
export const runPostSyncMigrations = async (
  options: RunSchemaMigrationsOptions = {}
): Promise<string[]> => {
  const force = options.force === true;
  const userVersion = force ? 0 : (options.userVersion ?? (await readSchemaUserVersion()));
  if (!force && userVersion >= CURRENT_SCHEMA_VERSION) {
    return [];
  }

  if (options.appliedNames === undefined) {
    await ensureSchemaMigrationsTable();
  }
  const appliedNames = force
    ? new Set<string>()
    : (options.appliedNames ?? (await loadAppliedMigrationNames()));
  const pending = selectPendingSteps('post-sync', userVersion, appliedNames, force);
  if (pending.length === 0) {
    return [];
  }

  const executed: string[] = [];
  for (const step of pending) {
    await sequelize.transaction({ type: TransactionType.IMMEDIATE }, async (transaction) => {
      const outcome = await step.up(transaction);
      if (outcome !== false) {
        await recordMigrationApplied(step.name, new Date().toISOString(), transaction);
        appliedNames.add(step.name);
      }
    });
    executed.push(step.name);
  }
  return executed;
};

/**
 * Run pre-sync schema migrations. Pass `{ force: true }` in offline schema
 * regression tests to re-run all additive DDL even on a current database.
 */
export const runSchemaMigrations = async (
  options?: RunSchemaMigrationsOptions
): Promise<void> => {
  await runPreSyncMigrations(options);
};
