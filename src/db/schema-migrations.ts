import { QueryTypes, type Transaction } from '@sequelize/core';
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
  | 'price_watch_runs'
  | 'price_change_proposals'
  | 'model_capability_proposals'
  | 'model_catalog'
  | 'message_reactions'
  | 'bot_responses';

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

const migratePreviewOcrRevision = async (transaction: Transaction): Promise<void> => {
  const tables = await sequelize.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'link_preview_cache'",
    { type: QueryTypes.SELECT, transaction }
  );
  if (tables.length === 0) return;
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
 * Video duration (seconds) for cached media, used to pick the model's frame
 * sampling rate. Nullable and left NULL for non-videos and for every row cached
 * before this column existed — the readers treat NULL as "length unknown".
 * A fresh database needs nothing here: sequelize.sync() creates the table with
 * the column, and this migration runs before that sync.
 */
const migrateMediaCacheDurationSeconds = async (transaction: Transaction): Promise<void> => {
  const tables = await sequelize.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media_cache'",
    { type: QueryTypes.SELECT, transaction }
  );
  if (tables.length === 0) return;
  await ensureColumn('media_cache', 'durationSeconds', 'INTEGER', transaction);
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
  const tables = await sequelize.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'harness_issues'",
    { type: QueryTypes.SELECT, transaction }
  );
  if (tables.length === 0) return;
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
  const tables = await sequelize.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_settings'",
    { type: QueryTypes.SELECT, transaction }
  );
  if (tables.length === 0) return;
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
 * The trial quota's columns of reply_metrics (design 2026-1116-1500): the
 * trigger user's tier and the attempt's image-generation usage. All nullable
 * (NULL/empty = nothing recorded), so old rows need no backfill and the quota
 * only counts rows the feature wrote. A fresh database gets them from the DTO
 * at sync time.
 */
const migrateReplyMetricsTrialQuotaColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('reply_metrics', transaction))) return;
  await ensureColumn('reply_metrics', 'accessTier', 'VARCHAR(255) DEFAULT NULL', transaction);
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

/** Apply additive, idempotent DDL without altering the large message table. */
/**
 * Indexes that Sequelize's sync cannot express (partial unique index): a
 * pending price proposal is unique per (model, tier, effectiveFrom, kind).
 *
 * Runs after sequelize.sync() (the tables are created there), and is
 * idempotent, so a restart is harmless.
 */
/**
 * One-off cleanup of the too-broad auto-add the first catalog watch performed
 * (2026-11-13): a family-prefix match alone also accepted old models (gpt-4o,
 * gpt-5.x, ...). Keeps only the seeded menu ids in model_catalog and drops the
 * price rows the watcher had proposed for those models. Recorded in
 * schema_migrations so it runs exactly once; later auto-adds are untouched.
 */
export const backfillCatalogSeedsOnly = async (): Promise<void> => {
    const { modelConfigs } = await import('../config/models.js');
    const name = '20261113_catalog_legacy_cleanup';
    const applied = await sequelize.query<{ name: string }>(
        'SELECT name FROM schema_migrations WHERE name = :name',
        { type: QueryTypes.SELECT, replacements: { name } }
    );
    if (applied.length > 0) return;
    const seedIds = modelConfigs.map((model) => model.id);
    const placeholders = seedIds.map((_, index) => `:seed${index}`).join(', ');
    const replacements = Object.fromEntries(seedIds.map((id, index) => [`seed${index}`, id]));
    await sequelize.transaction(async (transaction) => {
        await sequelize.query(
            `DELETE FROM model_catalog WHERE id NOT IN (${placeholders})`,
            { replacements, transaction }
        );
        await sequelize.query(
            `DELETE FROM model_price_entries
              WHERE source = 'models-dev' AND model NOT IN (${placeholders})`,
            { replacements, transaction }
        );
        await sequelize.query(
            `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
             VALUES (:name, :appliedAt)`,
            { replacements: { name, appliedAt: new Date().toISOString() }, transaction }
        );
    });
};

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

export const backfillCatalogLabels = async (): Promise<void> => {
    const name = '20261113_catalog_labels';
    const applied = await sequelize.query<{ name: string }>(
        'SELECT name FROM schema_migrations WHERE name = :name',
        { type: QueryTypes.SELECT, replacements: { name } }
    );
    if (applied.length > 0) return;
    const { modelConfigs } = await import('../config/models.js');
    const updatedAt = new Date().toISOString();
    await sequelize.transaction(async (transaction) => {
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
        await sequelize.query(
            `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
             VALUES (:name, :appliedAt)`,
            { replacements: { name, appliedAt: updatedAt }, transaction }
        );
    });
};

/**
 * The menu after the first "a newer version replaces the old one" watch run
 * (2026-11-13): a model whose product line already has a newer version leaves
 * the menu (gpt-6-sol is superseded by gpt-6.1-sol). Runs once; later
 * replacements happen when the watcher adds the newer model.
 */
export const backfillCatalogSuperseded = async (): Promise<void> => {
    const name = '20261113_catalog_superseded';
    const applied = await sequelize.query<{ name: string }>(
        'SELECT name FROM schema_migrations WHERE name = :name',
        { type: QueryTypes.SELECT, replacements: { name } }
    );
    if (applied.length > 0) return;
    const { isNewerVersionOfSameLine } = await import('../shared/model-line.js');
    const enabled = await sequelize.query<{ id: string }>(
        'SELECT id FROM model_catalog WHERE enabled = 1',
        { type: QueryTypes.SELECT }
    );
    const ids = enabled.map((row) => row.id);
    const superseded = ids.filter((id) => ids.some((other) => isNewerVersionOfSameLine(other, id)));
    const updatedAt = new Date().toISOString();
    await sequelize.transaction(async (transaction) => {
        for (const id of superseded) {
            await sequelize.query(
                'UPDATE model_catalog SET enabled = 0, updatedAt = :updatedAt WHERE id = :id',
                { replacements: { id, updatedAt }, transaction }
            );
        }
        await sequelize.query(
            `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
             VALUES (:name, :appliedAt)`,
            { replacements: { name, appliedAt: updatedAt }, transaction }
        );
    });
};

export const ensureModelPriceIndexes = async (): Promise<void> => {
  await sequelize.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS price_change_proposals_pending_key
       ON price_change_proposals(model, tier, effectiveFrom, kind)
     WHERE status = 'pending'`
  );
};

/**
 * The pending capability proposal is unique per model (the newest payload
 * replaces an older pending one). Runs after sequelize.sync(), idempotent.
 */
export const ensureCapabilityProposalIndexes = async (): Promise<void> => {
  await sequelize.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS model_capability_proposals_pending_model
       ON model_capability_proposals(model)
     WHERE status = 'pending'`
  );
};

/**
 * The trial quota's lookup index. sequelize.sync() does not add an index to a
 * table that already exists, so an existing database needs this statement; on
 * a fresh one the DTO created the same index and this is a no-op. Runs after
 * sequelize.sync(), idempotent.
 */
export const ensureReplyMetricUserIndex = async (): Promise<void> => {
  await sequelize.query(
    `CREATE INDEX IF NOT EXISTS reply_metrics_trigger_user
       ON reply_metrics (triggerUserId, accessTier, startedAt)`
  );
};

/**
 * The relay-only GPT image id had no price row until the image-billing design
 * (2026-1116-1500): an existing database has no seed row for it after startup
 * (seedIfEmpty only fills a fresh one), so insert the manual per-call row here.
 * A fresh database is left alone: seedIfEmpty() then seeds every row including
 * this one (SEED_SPECS), so the table is never half-seeded by this backfill.
 * Runs after sync (model_price_entries exists) and before loadModelPrices()
 * reads the table; recorded in schema_migrations so it happens once.
 */
export const backfillGptImagePrice = async (): Promise<void> => {
  const name = '20261116_gpt_image_price';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;
  const counts = await sequelize.query<{ count: number }>(
    'SELECT COUNT(*) AS count FROM model_price_entries',
    { type: QueryTypes.SELECT }
  );
  // seedIfEmpty() (loadModelPrices) fills a fresh table from SEED_SPECS, gpt row included
  if ((counts[0]?.count ?? 0) === 0) return;
  const now = new Date().toISOString();
  await sequelize.transaction(async (transaction) => {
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
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES (:name, :appliedAt)`,
      { replacements: { name, appliedAt: now }, transaction }
    );
  });
};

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
export const backfillNeonMenuSwap = async (): Promise<void> => {
  const name = '20261119_neon_menu_swap';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;
  const counts = await sequelize.query<{ count: number }>(
    'SELECT COUNT(*) AS count FROM model_catalog',
    { type: QueryTypes.SELECT }
  );
  // A fresh database has no rows yet: loadModelCatalog() seeds it with neon
  if ((counts[0]?.count ?? 0) === 0) return;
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
  await sequelize.transaction(async (transaction) => {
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
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES (:name, :appliedAt)`,
      { replacements: { name, appliedAt: now }, transaction }
    );
  });
};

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
export const backfillCatalogCapabilities = async (): Promise<void> => {
  const name = '20261113_catalog_capabilities';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;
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
    { type: QueryTypes.SELECT }
  );
  const updatedAt = new Date().toISOString();
  let upgraded = 0;
  let skipped = 0;
  const writeCapabilities = async (
    transaction: Transaction,
    id: string,
    capabilities: ModelCatalogCapabilities
  ): Promise<void> => {
    await sequelize.query(
      'UPDATE model_catalog SET capabilities = :capabilities, updatedAt = :updatedAt WHERE id = :id',
      { replacements: { id, capabilities: JSON.stringify(capabilities), updatedAt }, transaction }
    );
    upgraded += 1;
  };
  await sequelize.transaction(async (transaction) => {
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
        await writeCapabilities(transaction, row.id, normalizeModelCapabilities(seed).capabilities);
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
      await writeCapabilities(transaction, row.id, wrapped);
    }
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES (:name, :appliedAt)`,
      { replacements: { name, appliedAt: updatedAt }, transaction }
    );
  });
  if (upgraded > 0 || skipped > 0) {
    console.log(`[catalog] capabilities backfill: ${upgraded} 行升级为 schema 1, ${skipped} 行保持原样`);
  }
};

const migrateReplyMetricsCapabilityColumns = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('reply_metrics', transaction))) return;
  await ensureColumn('reply_metrics', 'catalogVersion', 'TEXT DEFAULT NULL', transaction);
  await ensureColumn('reply_metrics', 'capabilityEvents', 'TEXT DEFAULT NULL', transaction);
};

/**
 * Watch run diagnostics and proposal reminder columns (design 2026-1114-0510 §3.1):
 * `price_watch_runs` keeps per-run warnings and capability proposal counts;
 * proposal tables track `lastNotifiedAt` so unchanged rows are not spammed daily.
 */
const migratePriceWatchRound1Columns = async (transaction: Transaction): Promise<void> => {
  if (await tableExists('price_watch_runs', transaction)) {
    await ensureColumn('price_watch_runs', 'capabilityProposals', 'INTEGER NOT NULL DEFAULT 0', transaction);
    await ensureColumn('price_watch_runs', 'warnings', 'TEXT DEFAULT NULL', transaction);
  }
  if (await tableExists('price_change_proposals', transaction)) {
    await ensureColumn('price_change_proposals', 'lastNotifiedAt', 'DATETIME DEFAULT NULL', transaction);
  }
  if (await tableExists('model_capability_proposals', transaction)) {
    await ensureColumn('model_capability_proposals', 'lastNotifiedAt', 'DATETIME DEFAULT NULL', transaction);
  }
};

/**
 * Correct `claude-opus-5-5` default effort from `high` to `medium` (design
 * 2026-1114-0510 §3.1 #6): probe imported the seed fallback `high` before the
 * official doc value (`medium`) was checked. Owner manual edits stay untouched.
 */
export const migrateOpusDefaultEffort = async (transaction: Transaction): Promise<void> => {
  if (!(await tableExists('model_catalog', transaction))) return;
  const name = '20261120_opus_default_effort';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name }, transaction }
  );
  if (applied.length > 0) return;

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
  await sequelize.query(
    `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
     VALUES (:name, :appliedAt)`,
    { replacements: { name, appliedAt: now }, transaction }
  );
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

export const runSchemaMigrations = async (): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY,
      appliedAt DATETIME NOT NULL
    )
  `);

  await sequelize.transaction(async (transaction) => {
    await migrateCustomEmojiSchema(transaction);
    await migrateMessageMedia(transaction);
    await migratePreviewOcrRevision(transaction);
    await migrateLinkPreviewUrlFallback(transaction);
    await migrateLinkPreviewMediaCompleteness(transaction);
    await migrateMediaCacheDurationSeconds(transaction);
    await migrateHarnessIssuePanelColumns(transaction);
    await migrateChatSettingsToolOverrides(transaction);
    await migrateShareLinks(transaction);
    await migratePanelWebSessions(transaction);
    await migrateThinkingLinks(transaction);
    await migrateSearchLinks(transaction);
    await migrateToolLogPages(transaction);
    await migrateReplyMetricsResumeColumns(transaction);
    await migrateChatSettingsGeminiPriority(transaction);
    await migrateThinkingEffortColumns(transaction);
    await migrateRichRepliesColumn(transaction);
    await migrateChatSettingsPromptTemplates(transaction);
    await migrateJailbreakSessions(transaction);
    await migrateReplyMetricsTrialQuotaColumns(transaction);
    await migrateReplyMetricsCapabilityColumns(transaction);
    await migrateMessageDeletedAt(transaction);
    await migrateMessageKindColumns(transaction);
    await migrateMessageReactionsParts(transaction);
    await migrateBotResponsesCompositeKey(transaction);
    await migratePriceWatchRound1Columns(transaction);
    await migrateOpusDefaultEffort(transaction);
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20260908_custom_emoji_phase1', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261010_media_cache_duration_seconds', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // tg_message_link_cache is a brand-new table: sequelize.sync() below creates
    // it, this row only records that the feature's schema has been applied.
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261021_tg_message_link_cache', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // harness_issues is also new: the DTO creates the table at sync time, this
    // row records the feature. Only people change its status column.
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261104_harness_issues', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // The control panel's tables (chats, chat_members_seen, chat_settings,
    // global_settings, settings_audit) are new: sync creates them from their
    // DTOs, this row records the feature. Their first rows come from
    // backfillPanelRegistry below.
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261106_miniapp_panel', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // harness_issues gained note / source / createdBy (migrateHarnessIssuePanelColumns)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261107_harness_issue_panel_columns', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // chat_settings gained toolOverrides (migrateChatSettingsToolOverrides)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261108_chat_settings_tool_overrides', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // message_media is a brand-new table, created by migrateMessageMedia above
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261115_message_media', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // telegram_messages gained deletedAt (migrateMessageDeletedAt)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261118_message_deleted_at', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // telegram_messages gained messageKind / messageDetail (migrateMessageKindColumns)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261124_message_kind_columns', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // share_links is a brand-new table, created by migrateShareLinks above
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261109_share_links', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // panel_web_sessions is a brand-new table, created by migratePanelWebSessions above
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261109_panel_web_sessions', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // thinking_links is a brand-new table, created by migrateThinkingLinks above
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261111_thinking_links', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // workspace_files is also new: the DTO creates the table at sync time, this
    // row records the feature (its rows are LRU-cleaned by clearExpiredData).
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261112_workspace_files', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // access_applications / user_access are new tables too: their DTOs create
    // them at sync time, this row only records the feature.
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261112_user_access', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // reply_metrics gained the resume and Priority PayGo columns (migrateReplyMetricsResumeColumns)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261112_reply_metrics_resume_priority', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // chat_settings gained geminiPriority (migrateChatSettingsGeminiPriority)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261112_chat_settings_gemini_priority', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // model_price_entries / price_change_proposals / price_watch_runs /
    // model_catalog are new tables: their DTOs create them at sync time, the
    // partial unique index comes from ensureModelPriceIndexes.
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261113_model_prices', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // chat_settings and reply_metrics gained the thinking-effort columns
    // (migrateThinkingEffortColumns)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261113_thinking_effort_columns', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // model_capability_proposals is a new table: its DTO creates it at sync
    // time, the pending unique index comes from ensureCapabilityProposalIndexes.
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261113_model_capability_proposals', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // search_links is a brand-new table, created by migrateSearchLinks above
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261113_search_links', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // tool_log_pages is a brand-new table, created by migrateToolLogPages above
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261119_tool_log_pages', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // chat_settings gained richReplies (migrateRichRepliesColumn)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261114_chat_settings_rich_replies', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // reply_metrics gained the trial-quota columns (migrateReplyMetricsTrialQuotaColumns)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261116_trial_quota_metrics', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // chat_settings gained the prompt-template columns (migrateChatSettingsPromptTemplates)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261119_prompt_templates', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // price_watch_runs warnings/capabilityProposals + proposal lastNotifiedAt
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261120_price_watch_round1', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // reply_metrics gained catalogVersion and capabilityEvents
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261120_reply_metrics_capability_columns', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // message_reactions is a brand-new table: its DTO creates it at sync time,
    // this row only records the feature (the hourly cleanup deletes rows with
    // their message, see deleteStaleMessagesInChunks).
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261120_message_reactions', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // link_preview_cache gained lastAttemptAt and source (migrateLinkPreviewUrlFallback)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261120_link_preview_url_fallback', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // link_preview_cache gained mediaExpected and mediaFailed
    // (migrateLinkPreviewMediaCompleteness)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261201_link_preview_media_completeness', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // message_reactions gained source/part columns (migrateMessageReactionsParts)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261123_reaction_parts', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // bot_responses primary key became (chatId, messageId) (migrateBotResponsesCompositeKey)
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261123_bot_responses_composite_key', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
    // bot_reply_messages is a brand-new table: its DTO creates it at sync time
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES ('20261123_bot_reply_messages', :appliedAt)`,
      { replacements: { appliedAt: new Date().toISOString() }, transaction }
    );
  });
};

/**
 * Upgrade existing `model_catalog` schema-1 rows to carry explicit field-level
 * `provenance` (design 2026-1114-0510 §3.2): reasoning fields inherit
 * `reasoning.source` (with `defaultEffort` marked `code` when derived from the
 * seed), and other asserted fields inherit the row-level `source`.
 */
export const backfillCatalogProvenance = async (): Promise<void> => {
  const name = '20261120_catalog_provenance';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;

  const { deriveFieldProvenance, normalizeModelCapabilities } = await import('../config/model-capabilities.js');
  const now = new Date().toISOString();
  await sequelize.transaction(async (transaction) => {
    if (!(await tableExists('model_catalog', transaction))) return;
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
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES (:name, :appliedAt)`,
      { replacements: { name, appliedAt: now }, transaction }
    );
  });
};

/**
 * Historical GIFs were captured as documents (the animation branch is newer):
 * their hint names a converted .gif.mp4 and their cache row is kind=document.
 * Rewrite both so the first-frame path can find them.
 *
 * Runs after sequelize.sync() — the table does not exist on a fresh database
 * when runSchemaMigrations executes. Recorded so the LIKE scan over the large
 * message table happens once; the statements themselves are idempotent.
 */
export const backfillAnimationMediaKind = async (): Promise<void> => {
  const name = '20261027_animation_media_kind';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;

  await sequelize.transaction(async (transaction) => {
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
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES (:name, :appliedAt)`,
      { replacements: { name, appliedAt: new Date().toISOString() }, transaction }
    );
  });
};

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
export const backfillPanelRegistry = async (): Promise<void> => {
  const name = '20261106_miniapp_panel_backfill';
  const applied = await sequelize.query<{ name: string }>(
    'SELECT name FROM schema_migrations WHERE name = :name',
    { type: QueryTypes.SELECT, replacements: { name } }
  );
  if (applied.length > 0) return;

  await sequelize.transaction(async (transaction) => {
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
    await sequelize.query(
      `INSERT OR IGNORE INTO schema_migrations (name, appliedAt)
       VALUES (:name, :appliedAt)`,
      { replacements: { name, appliedAt: new Date().toISOString() }, transaction }
    );
  });
};
