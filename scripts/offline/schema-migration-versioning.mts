/**
 * Offline cases for PRAGMA user_version migration gating (Phase 1.4 Batch 1, D1):
 * - MIGRATION_STEPS version sequence & uniqueness invariants
 * - First boot on a fresh database sets PRAGMA user_version === CURRENT_SCHEMA_VERSION
 * - Second boot hits the fast-path (2 PRAGMAs only; 0 table_info, 0 sync, 0 backfills)
 * - Contract guard (R5): fresh bootstrap schema equals schema after importing every
 *   src/db/*DTO.ts + extra sequelize.sync(), and unconditionally matches the pinned
 *   v47 baseline (CURRENT_SCHEMA_VERSION === SCHEMA_BASELINE_VERSION)
 * - Fresh DB -> seed (model catalog + prices) -> reboot hits fast-path with intact seeds
 * - Simulated production DB (user_version = 0 + 44 legacy schema_migrations names)
 *   upgrades cleanly without re-running historical backfills
 * - Rollback simulation (user_version = CURRENT + 1) skips safely without downgrading
 * - Incremental upgrade simulation (user_version = CURRENT - 1) runs only the final step
 *
 * Run: pnpm test:offline schema-migration-versioning
 */
import { mkdirSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const dbPath = process.env.DB_PATH ?? '';
mkdirSync(dirname(dbPath), { recursive: true });

// Placeholder credentials so services/config modules can import cleanly without network.
for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}

const { QueryTypes } = await import('@sequelize/core');
const { sequelize } = await import('../../src/db/config.js');
const { runDatabaseBootstrap } = await import('../../src/db/bootstrap.js');
const {
    CURRENT_SCHEMA_VERSION,
    MIGRATION_STEPS,
    loadAppliedMigrationNames,
    readSchemaUserVersion,
    writeSchemaUserVersion,
} = await import('../../src/db/schema-migrations.js');
const { ModelCatalogEntryRow } = await import('../../src/db/modelCatalogDTO.js');
const { ModelPriceEntry } = await import('../../src/db/modelPriceDTO.js');
const { Message } = await import('../../src/db/messageDTO.js');
const { setModelCatalog } = await import('../../src/config/model-catalog.js');
const { setPriceEntries } = await import('../../src/config/model-pricing.js');
const catalogService = await import('../../src/services/model-catalog-service.js');
const priceService = await import('../../src/services/model-price-service.js');

const LEGACY_44_PRODUCTION_MIGRATIONS: readonly string[] = [
    '20260908_custom_emoji_phase1',
    '20261010_media_cache_duration_seconds',
    '20261021_tg_message_link_cache',
    '20261027_animation_media_kind',
    '20261104_harness_issues',
    '20261106_miniapp_panel',
    '20261106_miniapp_panel_backfill',
    '20261107_harness_issue_panel_columns',
    '20261108_chat_settings_tool_overrides',
    '20261109_panel_web_sessions',
    '20261109_share_links',
    '20261111_thinking_links',
    '20261112_chat_settings_gemini_priority',
    '20261112_reply_metrics_resume_priority',
    '20261112_user_access',
    '20261112_workspace_files',
    '20261113_catalog_capabilities',
    '20261113_catalog_labels',
    '20261113_catalog_legacy_cleanup',
    '20261113_catalog_superseded',
    '20261113_model_capability_proposals',
    '20261113_model_prices',
    '20261113_search_links',
    '20261113_thinking_effort_columns',
    '20261114_chat_settings_rich_replies',
    '20261115_message_media',
    '20261116_gpt_image_price',
    '20261116_trial_quota_metrics',
    '20261118_message_deleted_at',
    '20261119_neon_menu_swap',
    '20261119_prompt_templates',
    '20261119_tool_log_pages',
    '20261120_catalog_provenance',
    '20261120_link_preview_url_fallback',
    '20261120_message_reactions',
    '20261120_opus_default_effort',
    '20261120_price_watch_round1',
    '20261120_reply_metrics_capability_columns',
    '20261123_bot_reply_messages',
    '20261123_bot_responses_composite_key',
    '20261123_reaction_parts',
    '20261124_message_kind_columns',
    '20261201_link_preview_media_completeness',
    '20261203_link_preview_iv_rechecked_at',
];

/**
 * Contract guard baseline (R5): table -> sorted column names at schema v47.
 * When a DTO gains/changes tables or columns, add a new MigrationStep (v48+),
 * bump CURRENT_SCHEMA_VERSION, and update SCHEMA_BASELINE_VERSION + this baseline together.
 */
const SCHEMA_BASELINE_VERSION = 55;
const SCHEMA_BASELINE_TABLES: Readonly<Record<string, readonly string[]>> = {
    bili_danmaku_snapshots: ['capturedAt', 'entries', 'entryCount', 'videoKey'],
    bot_reply_messages: ['canonicalMessageId', 'chatId', 'createdAt', 'id', 'messageId', 'part', 'partIndex'],
    bot_responses: [
        'buttonState',
        'chatId',
        'createdAt',
        'currentVersionIndex',
        'messageId',
        'metadata',
        'updatedAt',
        'userMessageId',
        'versions',
    ],
    chat_members_seen: ['chatId', 'firstSeenAt', 'lastSeenAt', 'messageCount', 'userId'],
    chat_settings: [
        'chatId',
        'geminiPriority',
        'model',
        'notepadReadOnly',
        'paused',
        'promptAddendum',
        'promptTemplateIds',
        'promptTemplatesAuto',
        'richReplies',
        'settingsLocked',
        'thinkingEffort',
        'timezone',
        'toolOverrides',
        'updatedAt',
        'updatedBy',
    ],
    chats: ['chatId', 'firstSeenAt', 'lastSeenAt', 'title', 'type', 'username'],
    context_exclusions: ['chatId', 'createdAt', 'createdBy', 'messageId'],
    conversation_receipts: [
        'baseMessageJson',
        'chatId',
        'expiresAt',
        'messageId',
        'opsJson',
        'replyMarkupJson',
        'rootId',
        'updatedAt',
    ],
    custom_emoji_assets: [
        'customEmojiId',
        'failureReason',
        'fallbackEmoji',
        'fileId',
        'fileUniqueId',
        'kind',
        'lastUsedAt',
        'needsRepainting',
        'previewMediaKey',
        'resolvedAt',
        'sourceMime',
        'status',
    ],
    global_settings: ['key', 'updatedAt', 'updatedBy', 'value'],
    harness_issues: [
        'body',
        'chatId',
        'createdAt',
        'createdBy',
        'id',
        'kind',
        'note',
        'severity',
        'source',
        'status',
        'title',
        'toolName',
        'updatedAt',
    ],
    jailbreak_sessions: ['chatId', 'createdAt', 'createdBy', 'expiresAt', 'model', 'profileId', 'rootMessageId'],
    link_preview_cache: [
        'author',
        'createdAt',
        'description',
        'embedUrl',
        'fullText',
        'ivRecheckedAt',
        'lastAttemptAt',
        'lastUsedAt',
        'mediaExpected',
        'mediaFailed',
        'mediaItems',
        'ocrSourceTimestamp',
        'ocrSourceUpdateId',
        'ocrText',
        'previewType',
        'siteName',
        'source',
        'status',
        'title',
        'url',
    ],
    media_cache: [
        'blobPath',
        'createdAt',
        'data',
        'durationSeconds',
        'fileUniqueId',
        'fileUri',
        'gcsRetainUntil',
        'kind',
        'lastUsedAt',
        'mime',
        'sizeBytes',
    ],
    message_attachments: [
        'chatId',
        'createdAt',
        'customEmojiId',
        'failureReason',
        'fallbackText',
        'id',
        'lengthUtf16',
        'mediaKey',
        'messageId',
        'offsetUtf16',
        'ordinal',
        'role',
        'source',
        'sourceRevision',
        'sourceTimestamp',
        'status',
        'updatedAt',
    ],
    message_links: ['chatId', 'createdAt', 'id', 'linkedMessageId', 'sourceMessageId'],
    message_media: ['caption', 'chatId', 'createdAt', 'id', 'mediaKey', 'messageId', 'mimeType', 'ordinal', 'placement', 'sizeBytes'],
    message_reactions: [
        'actorChatId',
        'chatId',
        'createdAt',
        'customEmojiId',
        'emoji',
        'fromBotSelf',
        'id',
        'kind',
        'messageId',
        'part',
        'partIndex',
        'sourceMessageId',
        'userId',
        'userName',
    ],
    message_revisions: ['chatId', 'id', 'messageId', 'telegramTimestamp', 'updateId', 'updatedAt'],
    model_catalog: [
        'capabilities',
        'catalogKey',
        'checkedOn',
        'confidence',
        'createdAt',
        'enabled',
        'id',
        'label',
        'note',
        'platform',
        'source',
        'sourceUrl',
        'updatedAt',
    ],
    model_price_entries: [
        'cacheWritePerM',
        'cachedInputPerM',
        'checkedOn',
        'confidence',
        'createdAt',
        'effectiveFrom',
        'effectiveTo',
        'id',
        'imageOutputPerM',
        'inputPerM',
        'model',
        'note',
        'outputPerM',
        'perImageUsd',
        'source',
        'sourceUrl',
        'tier',
        'updatedAt',
    ],
    notepad_entries: [
        'chatId',
        'content',
        'createdAt',
        'expiresAt',
        'id',
        'key',
        'lastAccessedAt',
        'pinned',
        'source',
        'sourceMessageId',
        'sourceUserId',
        'tags',
        'title',
        'updatedAt',
        'version',
    ],
    panel_web_sessions: ['createdAt', 'expiresAt', 'ipHint', 'lastSeenAt', 'sessionId', 'tokenHash', 'userAgentSummary', 'userId'],
    prompt_templates: [
        'content',
        'createdAt',
        'createdBy',
        'enabled',
        'id',
        'modelPatterns',
        'name',
        'sortOrder',
        'updatedAt',
        'visibility',
    ],
    reply_metrics: [
        'cacheWriteTokens',
        'cachedTokens',
        'capabilityEvents',
        'catalogVersion',
        'chatId',
        'checkpointRounds',
        'commandType',
        'contextImages',
        'contextMessages',
        'errorKind',
        'errorSummary',
        'finishedAt',
        'firstChunkAt',
        'firstMessageId',
        'hasFile',
        'hasImage',
        'hasSticker',
        'hubCachedTokens',
        'hubImageOutputTokens',
        'hubOutputTokens',
        'hubPromptTokens',
        'hubRounds',
        'hubSecondaryCachedTokens',
        'hubSecondaryImageOutputTokens',
        'hubSecondaryOutputTokens',
        'hubSecondaryPromptTokens',
        'hubSecondaryRounds',
        'id',
        'imageCount',
        'imageGenerationUsage',
        'imageOutputTokens',
        'inputModalityTokens',
        'isRetry',
        'laneExcessCachedTokens',
        'laneExcessImageOutputTokens',
        'laneExcessOutputTokens',
        'laneExcessPromptTokens',
        'maxRequestInlineBytes',
        'model',
        'outcome',
        'outputTokens',
        'platform',
        'priorityCachedTokens',
        'priorityOutputTokens',
        'priorityPromptTokens',
        'priorityRounds',
        'promptTokens',
        'requestStartedAt',
        'resumedRounds',
        'roundRetries',
        'rounds',
        'route',
        'startedAt',
        'textChars',
        'thinkingChars',
        'thinkingEffortFallback',
        'thinkingEffortRequested',
        'thinkingEffortSent',
        'thoughtsTokens',
        'tierRequested',
        'toolCalls',
        'toolFailures',
        'toolUsage',
        'triggerUserId',
        'userMessageId',
        'versionId',
    ],
    schema_migrations: ['appliedAt', 'name'],
    scheduled_tasks: [
        'chatId',
        'contextSnapshot',
        'createdAt',
        'creatorUserId',
        'cronExpr',
        'dedupeKey',
        'expiresAt',
        'id',
        'intervalSeconds',
        'lastError',
        'lastRunAt',
        'lockedAt',
        'maxRetries',
        'maxRuns',
        'misfireGraceMs',
        'misfirePolicy',
        'mode',
        'nextRunAt',
        'payloadText',
        'retryCount',
        'runCount',
        'scheduleKind',
        'sentMessageId',
        'sourceMessageId',
        'sourceRootId',
        'status',
        'targetFallbackNamesJson',
        'targetMessageId',
        'targetThreadId',
        'targetUserIdsJson',
        'timezone',
        'title',
        'updatedAt',
    ],
    search_links: ['chatId', 'createdAt', 'firstMessageId', 'html', 'model', 'token', 'versionId'],
    settings_audit: ['actorId', 'createdAt', 'id', 'key', 'newValue', 'oldValue', 'scope'],
    share_links: [
        'chatId',
        'createdAt',
        'createdBy',
        'firstMessageId',
        'id',
        'kind',
        'lastViewedAt',
        'previewHeight',
        'previewImageBase64',
        'previewSource',
        'previewWidth',
        'revokedAt',
        'rootId',
        'source',
        'token',
        'versionId',
        'viewCount',
    ],
    studio_generations: [
        'chatId',
        'createdAt',
        'creatorUserId',
        'engine',
        'errorMessage',
        'expandedPrompt',
        'finishedAt',
        'id',
        'jobId',
        'kind',
        'mediaRefsJson',
        'negativeOverride',
        'negativePrompt',
        'optionsJson',
        'prompt',
        'referenceMessagesJson',
        'sentMessageId',
        'spoiler',
        'status',
        'workflowId',
        'workflowName',
    ],
    telegram_messages: [
        'chatCommand',
        'chatId',
        'createdAt',
        'date',
        'deletedAt',
        'file',
        'fileMime',
        'fileUniqueId',
        'forwardFromId',
        'forwardOrigin',
        'fromBotSelf',
        'id',
        'mediaHint',
        'messageDetail',
        'messageId',
        'messageKind',
        'modelParts',
        'ocrText',
        'quoteText',
        'replyToId',
        'text',
        'updatedAt',
        'userId',
        'userName',
        'viaBot',
    ],
    telegram_users: ['firstName', 'isBot', 'lastName', 'updatedAt', 'userId', 'username'],
    tg_message_link_cache: [
        'chatId',
        'chatTitle',
        'contextItems',
        'createdAt',
        'lastUsedAt',
        'mediaItems',
        'messageDate',
        'messageId',
        'replyToId',
        'senderName',
        'source',
        'status',
        'text',
        'unavailableReason',
        'url',
    ],
    thinking_links: ['chatId', 'createdAt', 'firstMessageId', 'model', 'token', 'versionId'],
    tool_log_pages: ['chatId', 'createdAt', 'firstMessageId', 'html', 'model', 'token', 'versionId'],
    workspace_files: ['chatId', 'content', 'conversationRootId', 'createdAt', 'id', 'lastUsedAt', 'mimeType', 'path', 'sizeBytes', 'summary', 'updatedAt'],
};

const snapshotDatabaseSchema = async (): Promise<Record<string, string[]>> => {
    const tables = await sequelize.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        { type: QueryTypes.SELECT }
    );
    const snapshot: Record<string, string[]> = {};
    for (const { name } of tables) {
        const columns = await sequelize.query<{ name: string }>(
            `PRAGMA table_info(${name})`,
            { type: QueryTypes.SELECT }
        );
        snapshot[name] = columns.map((column) => column.name).sort();
    }
    return snapshot;
};

const diffSchemas = (
    expected: Readonly<Record<string, readonly string[]>>,
    actual: Readonly<Record<string, readonly string[]>>
): string[] => {
    const diffs: string[] = [];
    const allTables = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const table of [...allTables].sort()) {
        const expCols = expected[table];
        const actCols = actual[table];
        if (expCols === undefined) {
            diffs.push(`+ table ${table} (${actCols?.join(', ') ?? ''})`);
            continue;
        }
        if (actCols === undefined) {
            diffs.push(`- table ${table}`);
            continue;
        }
        const expSet = new Set(expCols);
        const actSet = new Set(actCols);
        for (const col of actCols) {
            if (!expSet.has(col)) diffs.push(`+ ${table}.${col}`);
        }
        for (const col of expCols) {
            if (!actSet.has(col)) diffs.push(`- ${table}.${col}`);
        }
    }
    return diffs;
};

interface TracedRun<T> {
    readonly result: T;
    readonly sqls: readonly string[];
    readonly syncCalls: number;
}

/** Trace executed SQL statements (via Sequelize afterQuery hook) and sequelize.sync() calls */
const traceSqlAndSync = async <T,>(work: () => Promise<T>): Promise<TracedRun<T>> => {
    const sqls: string[] = [];
    let syncCalls = 0;
    const unsubscribe = sequelize.hooks.addListener('afterQuery', (_options, query) => {
        if (typeof query.sql === 'string') {
            sqls.push(query.sql.trim());
        }
    });
    const originalSync = sequelize.sync.bind(sequelize);
    sequelize.sync = async (options) => {
        syncCalls += 1;
        return originalSync(options);
    };
    try {
        const result = await work();
        return { result, sqls, syncCalls };
    } finally {
        unsubscribe();
        sequelize.sync = originalSync;
    }
};

const json = (value: unknown): string => JSON.stringify(value);

let freshBootstrapSchema: Record<string, string[]> = {};
const results: CaseResult[] = [];

results.push(
    await runCase('MIGRATION_STEPS has strictly sequential versions 1..CURRENT_SCHEMA_VERSION and unique names', async () => {
        expect(
            CURRENT_SCHEMA_VERSION === MIGRATION_STEPS.length,
            `CURRENT_SCHEMA_VERSION (${CURRENT_SCHEMA_VERSION}) equals MIGRATION_STEPS.length (${MIGRATION_STEPS.length})`
        );
        expect(CURRENT_SCHEMA_VERSION >= 47, `at least 47 migration steps (got ${CURRENT_SCHEMA_VERSION})`);
        const seenNames = new Set<string>();
        for (let index = 0; index < MIGRATION_STEPS.length; index += 1) {
            const step = MIGRATION_STEPS[index];
            expect(step?.version === index + 1, `step ${index} has version ${index + 1} (got ${String(step?.version)})`);
            if (step !== undefined) {
                expect(!seenNames.has(step.name), `duplicate migration name: ${step.name}`);
                seenNames.add(step.name);
            }
        }
        for (const legacyName of LEGACY_44_PRODUCTION_MIGRATIONS) {
            expect(seenNames.has(legacyName), `legacy production migration preserved: ${legacyName}`);
        }
    })
);

results.push(
    await runCase('first boot on fresh DB migrates from v0 and sets PRAGMA user_version === CURRENT_SCHEMA_VERSION', async () => {
        const versionBefore = await readSchemaUserVersion();
        expect(versionBefore === 0, `fresh DB starts at user_version 0 (got ${versionBefore})`);

        const boot = await runDatabaseBootstrap();
        expect(boot.status === 'migrated', `first boot migrated (got ${boot.status})`);
        expect(boot.fromVersion === 0 && boot.toVersion === CURRENT_SCHEMA_VERSION, 'version moved from 0 to CURRENT');
        expect(boot.syncRan === true, 'sequelize.sync() ran on first boot');
        expect(
            (await readSchemaUserVersion()) === CURRENT_SCHEMA_VERSION,
            `PRAGMA user_version is now ${CURRENT_SCHEMA_VERSION}`
        );

        const applied = await loadAppliedMigrationNames();
        expect(applied.has('20260909_preview_ocr_revision'), 'newly-named preview OCR check recorded');
        expect(applied.has('20261128_jailbreak_sessions'), 'newly-named jailbreak_sessions check recorded');
        // Empty-table seed patches intentionally defer recording on a fresh DB
        expect(!applied.has('20261120_opus_default_effort'), 'opus default effort left unrecorded on empty DB');
        expect(!applied.has('20261116_gpt_image_price'), 'gpt image price backfill left unrecorded on empty DB');
        expect(!applied.has('20261119_neon_menu_swap'), 'neon menu swap backfill left unrecorded on empty DB');

        freshBootstrapSchema = await snapshotDatabaseSchema();
    })
);

results.push(
    await runCase('second boot hits fast-path: 2 PRAGMAs only, 0 table_info, 0 sync, 0 backfills', async () => {
        const traced = await traceSqlAndSync(() => runDatabaseBootstrap());
        expect(traced.result.status === 'up-to-date', `second boot hit fast-path (got ${traced.result.status})`);
        expect(traced.result.syncRan === false, 'result reports syncRan=false');
        expect(traced.result.preSyncRan.length === 0, '0 pre-sync steps ran');
        expect(traced.result.postSyncRan.length === 0, '0 post-sync steps ran');
        expect(traced.syncCalls === 0, `sequelize.sync() never called (got ${traced.syncCalls})`);
        expect(
            traced.sqls.length === 2,
            `exactly 2 PRAGMA queries on fast-path (got ${traced.sqls.length}: ${json(traced.sqls)})`
        );
        expect(
            traced.sqls[0]?.toUpperCase().includes('PRAGMA JOURNAL_MODE = WAL') === true,
            `query 1 is WAL PRAGMA (got ${String(traced.sqls[0])})`
        );
        expect(
            traced.sqls[1]?.toUpperCase().includes('PRAGMA USER_VERSION') === true,
            `query 2 is user_version PRAGMA (got ${String(traced.sqls[1])})`
        );
        expect(
            !traced.sqls.some((sql) => sql.toUpperCase().includes('TABLE_INFO')),
            '0 PRAGMA table_info queries'
        );
        expect(
            !traced.sqls.some((sql) => sql.toUpperCase().includes('SCHEMA_MIGRATIONS')),
            '0 schema_migrations queries'
        );
    })
);

results.push(
    await runCase('contract guard (R5): fresh bootstrap matches all DTOs + extra sequelize.sync() and v47 baseline', async () => {
        const dbDirUrl = new URL('../../src/db/', import.meta.url);
        const dtoFiles = readdirSync(dbDirUrl)
            .filter((entry) => entry.endsWith('DTO.ts'))
            .sort();
        expect(dtoFiles.length >= 27, `discovered all DTO files (got ${dtoFiles.length})`);
        for (const dtoFile of dtoFiles) {
            const importPath = `../../src/db/${dtoFile.replace(/\.ts$/, '.js')}`;
            await import(importPath);
        }
        await sequelize.sync();
        const schemaAfterExtraSync = await snapshotDatabaseSchema();
        const syncDiffs = diffSchemas(freshBootstrapSchema, schemaAfterExtraSync);
        expect(
            syncDiffs.length === 0,
            `fresh bootstrap schema differs from all-DTOs + extra sequelize.sync(): ${syncDiffs.join('; ')}`
        );

        expect(
            CURRENT_SCHEMA_VERSION === SCHEMA_BASELINE_VERSION,
            `SCHEMA_BASELINE_VERSION (${SCHEMA_BASELINE_VERSION}) is out of sync with CURRENT_SCHEMA_VERSION (${CURRENT_SCHEMA_VERSION}); `
                + 'update SCHEMA_BASELINE_VERSION and SCHEMA_BASELINE_TABLES together with the MigrationStep'
        );
        const baselineDiffs = diffSchemas(SCHEMA_BASELINE_TABLES, schemaAfterExtraSync);
        expect(
            baselineDiffs.length === 0,
            `DTO schema differs from SCHEMA_BASELINE_TABLES at schema v${CURRENT_SCHEMA_VERSION} `
                + `(add a MigrationStep + bump CURRENT_SCHEMA_VERSION + update baseline): ${baselineDiffs.join('; ')}`
        );
    })
);

results.push(
    await runCase('fresh DB -> seed catalog & prices -> reboot hits fast-path with intact seed data', async () => {
        await catalogService.loadModelCatalog();
        await priceService.loadModelPrices();

        const neonBefore = await ModelCatalogEntryRow.findByPk('gemini-4-neon');
        const gptPriceBefore = await ModelPriceEntry.findOne({ where: { model: 'gpt-image-2.5-dev' } });
        const opusBefore = await ModelCatalogEntryRow.findByPk('claude-opus-5-5');
        expect(neonBefore !== null && neonBefore.enabled === 1, 'fresh seed includes gemini-4-neon');
        expect(gptPriceBefore !== null && gptPriceBefore.perImageUsd !== null, 'fresh seed includes gpt-image-2.5-dev price');
        expect(opusBefore !== null && opusBefore.capabilities.includes('"defaultEffort":"medium"'), 'fresh seed opus defaultEffort is medium');

        const traced = await traceSqlAndSync(() => runDatabaseBootstrap());
        expect(traced.result.status === 'up-to-date' && traced.syncCalls === 0, 'reboot after seed hits fast-path');
        expect(traced.sqls.length === 2, `fast-path stays at 2 PRAGMAs after seeding (got ${traced.sqls.length})`);

        const neonAfter = await ModelCatalogEntryRow.findByPk('gemini-4-neon');
        const gptPriceAfter = await ModelPriceEntry.findOne({ where: { model: 'gpt-image-2.5-dev' } });
        const opusAfter = await ModelCatalogEntryRow.findByPk('claude-opus-5-5');
        expect(neonAfter?.label === neonBefore?.label, 'neon seed intact after reboot');
        expect(gptPriceAfter?.perImageUsd === gptPriceBefore?.perImageUsd, 'gpt image price intact after reboot');
        expect(opusAfter?.capabilities === opusBefore?.capabilities, 'opus capabilities intact after reboot');
    })
);

results.push(
    await runCase('simulated production DB (user_version=0 + 44 legacy names) upgrades without re-running backfills', async () => {
        // Seed all 44 legacy production rows and remove the 2 newly-named checks
        await sequelize.query('DELETE FROM schema_migrations');
        const appliedAt = '2026-12-03T12:00:00.000Z';
        for (const name of LEGACY_44_PRODUCTION_MIGRATIONS) {
            await sequelize.query(
                'INSERT INTO schema_migrations (name, appliedAt) VALUES (:name, :appliedAt)',
                { replacements: { name, appliedAt } }
            );
        }
        await writeSchemaUserVersion(0);

        // Plant sentinels that historical backfills would mutate if they mistakenly re-ran
        const now = new Date();
        await ModelCatalogEntryRow.update(
            { label: 'Owner Custom Neon' },
            { where: { id: 'gemini-4-neon' } }
        );
        await ModelCatalogEntryRow.create({
            id: 'custom-watched-model',
            label: 'Custom Watched Model',
            enabled: 1,
            capabilities: JSON.stringify({ schema: 1, kind: 'chat', vision: false, imageOutput: false, tools: true, reasoningEffort: [], contextTokens: null, outputTokens: null }),
            platform: 'gemini',
            catalogKey: null,
            source: 'models-dev',
            sourceUrl: null,
            checkedOn: '2026-12-01',
            confidence: 'high',
            note: null,
            createdAt: now,
            updatedAt: now,
        });
        await Message.create({
            chatId: -1008880001,
            messageId: 5001,
            userId: 101,
            date: now,
            userName: 'sentinel',
            text: '',
            fileMime: 'video/mp4',
            mediaHint: 'a file: legacy.gif.mp4',
            fromBotSelf: false,
        });

        const boot = await runDatabaseBootstrap();
        expect(boot.status === 'migrated', `legacy production DB migrated (got ${boot.status})`);
        expect(boot.fromVersion === 0 && boot.toVersion === CURRENT_SCHEMA_VERSION, 'user_version upgraded 0 -> CURRENT');
        expect(
            json(boot.preSyncRan) === json([
                '20260909_preview_ocr_revision',
                '20261128_jailbreak_sessions',
                '20261204_media_cache_blob_path',
                '20261207_notepad_entries',
                '20261207_scheduled_tasks',
                '20261208_chat_settings_timezone',
                '20261208_shares_index_and_web_sessions_meta',
                '20261209_studio_and_conversation_receipts',
                '20261209_studio_reference_messages',
                '20261213_reply_metrics_lane_usage',
                '20261213_p2_observability_columns',
            ]),
            `only the 11 previously unrecorded/new idempotent checks ran (got ${json(boot.preSyncRan)})`
        );
        expect(
            boot.postSyncRan.length === 0,
            `0 historical post-sync backfills re-ran (got ${json(boot.postSyncRan)})`
        );
        expect(
            (await readSchemaUserVersion()) === CURRENT_SCHEMA_VERSION,
            'PRAGMA user_version bumped to CURRENT_SCHEMA_VERSION'
        );

        const applied = await loadAppliedMigrationNames();
        expect(applied.size === 55, `all 55 migration names now recorded (got ${applied.size})`);
        expect(applied.has('20260909_preview_ocr_revision'), 'preview OCR revision check recorded');
        expect(applied.has('20261128_jailbreak_sessions'), 'jailbreak_sessions check recorded');
        expect(applied.has('20261204_media_cache_blob_path'), 'media_cache blobPath migration recorded');
        expect(applied.has('20261207_notepad_entries'), 'notepad_entries migration recorded');
        expect(applied.has('20261207_scheduled_tasks'), 'scheduled_tasks migration recorded');
        expect(applied.has('20261208_chat_settings_timezone'), 'chat_settings timezone migration recorded');
        expect(applied.has('20261208_shares_index_and_web_sessions_meta'), 'shares index & web sessions meta recorded');
        expect(applied.has('20261209_studio_and_conversation_receipts'), 'studio & conversation receipts migration recorded');
        expect(applied.has('20261209_studio_reference_messages'), 'studio reference messages migration recorded');
        expect(applied.has('20261213_reply_metrics_lane_usage'), 'reply_metrics lane usage migration recorded');
        expect(applied.has('20261213_p2_observability_columns'), 'P2 observability columns migration recorded');

        // Verify none of the sentinels were touched
        expect(
            (await ModelCatalogEntryRow.findByPk('custom-watched-model')) !== null,
            'custom-watched-model survived (backfillCatalogSeedsOnly did not re-run)'
        );
        expect(
            (await ModelCatalogEntryRow.findByPk('gemini-4-neon'))?.label === 'Owner Custom Neon',
            'owner-edited label survived (backfillCatalogLabels / backfillNeonMenuSwap did not re-run)'
        );
        const sentinelMessage = await Message.findOne({ where: { chatId: -1008880001, messageId: 5001 } });
        expect(
            sentinelMessage?.mediaHint === 'a file: legacy.gif.mp4',
            'legacy gif hint untouched (backfillAnimationMediaKind did not re-run)'
        );

        // Next boot hits fast-path
        const nextBoot = await traceSqlAndSync(() => runDatabaseBootstrap());
        expect(nextBoot.result.status === 'up-to-date' && nextBoot.syncCalls === 0, 'next boot hits fast-path');

        // Clean up sentinels
        await ModelCatalogEntryRow.destroy({ where: { id: 'custom-watched-model' } });
        await Message.destroy({ where: { chatId: -1008880001, messageId: 5001 } });
    })
);

results.push(
    await runCase('rollback simulation (user_version = CURRENT + 1) skips safely without downgrading user_version', async () => {
        const futureVersion = CURRENT_SCHEMA_VERSION + 1;
        await writeSchemaUserVersion(futureVersion);

        const traced = await traceSqlAndSync(() => runDatabaseBootstrap());
        expect(
            traced.result.status === 'newer-skipped',
            `newer schema skipped safely (got ${traced.result.status})`
        );
        expect(
            traced.result.fromVersion === futureVersion && traced.result.toVersion === futureVersion,
            'reported version stays at futureVersion'
        );
        expect(traced.result.syncRan === false && traced.syncCalls === 0, 'sequelize.sync() skipped on rollback');
        expect(traced.result.preSyncRan.length === 0 && traced.result.postSyncRan.length === 0, '0 steps ran');
        expect(traced.sqls.length === 2, `only 2 PRAGMAs ran on rollback (got ${traced.sqls.length})`);
        expect(
            (await readSchemaUserVersion()) === futureVersion,
            `PRAGMA user_version not downgraded (got ${await readSchemaUserVersion()})`
        );

        await writeSchemaUserVersion(CURRENT_SCHEMA_VERSION);
    })
);

results.push(
    await runCase('future incremental migration simulation (user_version = CURRENT - 1) runs only the final step', async () => {
        const finalStep = MIGRATION_STEPS[MIGRATION_STEPS.length - 1];
        expect(
            finalStep?.name === '20261213_p2_observability_columns',
            `final step is 20261213_p2_observability_columns (got ${String(finalStep?.name)})`
        );

        await sequelize.query(
            "DELETE FROM schema_migrations WHERE name = '20261213_p2_observability_columns'"
        );
        // Also delete an older migration ledger entry to prove version > userVersion gates it out
        await sequelize.query(
            "DELETE FROM schema_migrations WHERE name = '20261113_catalog_legacy_cleanup'"
        );
        await writeSchemaUserVersion(CURRENT_SCHEMA_VERSION - 1);

        const boot = await runDatabaseBootstrap();
        expect(boot.status === 'migrated', `incremental upgrade migrated (got ${boot.status})`);
        expect(
            boot.fromVersion === CURRENT_SCHEMA_VERSION - 1 && boot.toVersion === CURRENT_SCHEMA_VERSION,
            'version moved from CURRENT - 1 to CURRENT'
        );
        expect(
            json(boot.preSyncRan) === json(['20261213_p2_observability_columns']),
            `only the final step ran (got ${json(boot.preSyncRan)})`
        );
        expect(
            boot.postSyncRan.length === 0,
            `earlier post-sync step (v22) skipped by version gate (got ${json(boot.postSyncRan)})`
        );
        expect(
            (await readSchemaUserVersion()) === CURRENT_SCHEMA_VERSION,
            'PRAGMA user_version advanced to CURRENT_SCHEMA_VERSION'
        );

        const replyMetricColumns = await sequelize.query<{ name: string }>(
            'PRAGMA table_info(reply_metrics)',
            { type: QueryTypes.SELECT }
        );
        expect(
            ['laneExcessPromptTokens', 'inputModalityTokens', 'maxRequestInlineBytes'].every((name) =>
                replyMetricColumns.some((column) => column.name === name)
            ),
            'reply_metrics observability columns present after final step'
        );
        const mediaCacheColumns = await sequelize.query<{ name: string }>(
            'PRAGMA table_info(media_cache)',
            { type: QueryTypes.SELECT }
        );
        expect(
            mediaCacheColumns.some((column) => column.name === 'gcsRetainUntil'),
            'media_cache gcsRetainUntil present after final step'
        );
        const applied = await loadAppliedMigrationNames();
        expect(applied.has('20261213_p2_observability_columns'), 'final step recorded in schema_migrations');
    })
);

setModelCatalog([]);
setPriceEntries([]);

reportResults(results);
