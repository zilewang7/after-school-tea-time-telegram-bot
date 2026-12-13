/**
 * Offline cases for the schema of Gemini resume and Priority PayGo (design
 * §10): reply_metrics gains roundRetries, tierRequested, the four priority
 * sums, resumedRounds, checkpointRounds and the thinking-effort columns;
 * chat_settings gains the nullable geminiPriority, thinkingEffort and (later)
 * richReplies. A fresh database gets them from the models at sync time and
 * the migrations skip the missing tables; an old database gets them from the
 * migrations, keeps its rows, and takes new rows afterwards. Every other offline file runs on a
 * fresh database, so without these cases a missing migration would only show
 * in production, as metric rows that never write.
 *
 * Run: npx tsx scripts/offline/resume-priority-migrations.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

/** The chat of the chat_settings case; listed, so a stored "on" applies while the global switch is off */
const PRIORITY_CHAT_ID = -1007700000002;
/** The chat of the richReplies case */
const RICH_REPLIES_CHAT_ID = -1007700000003;
// Read once by the tool config, before src is imported
process.env.TOOL_CHAT_IDS = String(PRIORITY_CHAT_ID);

await setupOfflineDb();
const { QueryTypes } = await import('@sequelize/core');
const { sequelize } = await import('../../src/db/config.js');
const { runSchemaMigrations } = await import('../../src/db/schema-migrations.js');
const { backfillGptImagePrice } = await import('../../src/db/schema-migrations.js');
const { findReplyMetricsByReply, insertReplyMetric } = await import('../../src/db/queries/reply-metrics.js');
const service = await import('../../src/services/chat-settings-service.js');

type ReplyMetricInput = import('../../src/db/queries/reply-metrics.js').ReplyMetricInput;

const OWNER = { userId: 4242, isOwner: true };
const MEMBER = { userId: 5151, isOwner: false };

const REPLY_METRICS_COLUMNS = [
    'roundRetries',
    'tierRequested',
    'priorityRounds',
    'priorityPromptTokens',
    'priorityCachedTokens',
    'priorityOutputTokens',
    'resumedRounds',
    'checkpointRounds',
    // Added with the thinking-effort feature in the same migration batch
    'thinkingEffortRequested',
    'thinkingEffortSent',
    'thinkingEffortFallback',
    // Added with image billing (2026-1116-1500)
    'imageGenerationUsage',
    // Added with runtime capability tracking (2026-1120)
    'catalogVersion',
    'capabilityEvents',
    // Added with the per-lane Hub cost split (audit P1-7, 2026-1213)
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
    // Added with the write-time multiplier snapshot and the observability columns (audit P2-4/13/15, v55)
    'laneExcessPromptTokens',
    'laneExcessCachedTokens',
    'laneExcessOutputTokens',
    'laneExcessImageOutputTokens',
    'inputModalityTokens',
    'maxRequestInlineBytes',
];

// In name order, as appliedMigrations reads them
const MIGRATION_NAMES = [
    '20261112_chat_settings_gemini_priority',
    '20261112_reply_metrics_resume_priority',
    '20261114_chat_settings_rich_replies',
    '20261116_trial_quota_metrics',
    '20261119_prompt_templates',
    '20261120_reply_metrics_capability_columns',
    '20261213_p2_observability_columns',
    '20261213_reply_metrics_lane_usage',
];

// reply_metrics and chat_settings as they were before this change
const OLD_REPLY_METRICS = `
    CREATE TABLE reply_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT, chatId INTEGER NOT NULL, userMessageId INTEGER NOT NULL,
        firstMessageId INTEGER NOT NULL, versionId INTEGER NOT NULL, triggerUserId INTEGER DEFAULT NULL,
        model TEXT NOT NULL, platform TEXT NOT NULL, route TEXT DEFAULT NULL, commandType TEXT NOT NULL,
        isRetry INTEGER NOT NULL DEFAULT 0, startedAt TEXT NOT NULL, requestStartedAt TEXT DEFAULT NULL,
        firstChunkAt TEXT DEFAULT NULL, finishedAt TEXT NOT NULL, outcome TEXT NOT NULL,
        errorKind TEXT DEFAULT NULL, errorSummary TEXT DEFAULT NULL, rounds INTEGER DEFAULT NULL,
        toolCalls INTEGER NOT NULL DEFAULT 0, toolFailures INTEGER NOT NULL DEFAULT 0, toolUsage TEXT DEFAULT NULL,
        promptTokens INTEGER DEFAULT NULL, cachedTokens INTEGER DEFAULT NULL, cacheWriteTokens INTEGER DEFAULT NULL,
        outputTokens INTEGER DEFAULT NULL, thoughtsTokens INTEGER DEFAULT NULL, imageOutputTokens INTEGER DEFAULT NULL,
        contextMessages INTEGER DEFAULT NULL, contextImages INTEGER DEFAULT NULL, textChars INTEGER DEFAULT NULL,
        thinkingChars INTEGER DEFAULT NULL, hasImage INTEGER NOT NULL DEFAULT 0, imageCount INTEGER NOT NULL DEFAULT 0,
        hasSticker INTEGER NOT NULL DEFAULT 0, hasFile INTEGER NOT NULL DEFAULT 0
    )`;

const OLD_CHAT_SETTINGS = `
    CREATE TABLE chat_settings (
        chatId INTEGER PRIMARY KEY, model TEXT DEFAULT NULL, promptAddendum TEXT DEFAULT NULL,
        paused INTEGER NOT NULL DEFAULT 0, settingsLocked INTEGER NOT NULL DEFAULT 0,
        toolOverrides TEXT DEFAULT NULL, updatedAt TEXT NOT NULL, updatedBy INTEGER DEFAULT NULL
    )`;

// chat_settings as it was just before the rich replies switch: every other column is there
const CHAT_SETTINGS_BEFORE_RICH_REPLIES = `
    CREATE TABLE chat_settings (
        chatId INTEGER PRIMARY KEY, model TEXT DEFAULT NULL, promptAddendum TEXT DEFAULT NULL,
        paused INTEGER NOT NULL DEFAULT 0, settingsLocked INTEGER NOT NULL DEFAULT 0,
        toolOverrides TEXT DEFAULT NULL, geminiPriority INTEGER DEFAULT NULL, thinkingEffort TEXT DEFAULT NULL,
        updatedAt TEXT NOT NULL, updatedBy INTEGER DEFAULT NULL
    )`;

const json = (value: unknown): string => JSON.stringify(value);

const columnsOf = async (table: string): Promise<string[]> => {
    const rows: unknown[] = await sequelize.query(`PRAGMA table_info(${table})`, { type: QueryTypes.SELECT });
    return rows.flatMap((row) => {
        if (typeof row !== 'object' || row === null) return [];
        const name: unknown = Object.fromEntries(Object.entries(row)).name;
        return typeof name === 'string' ? [name] : [];
    });
};

const tableExists = async (table: string): Promise<boolean> => {
    const rows: unknown[] = await sequelize.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = :table",
        { replacements: { table }, type: QueryTypes.SELECT }
    );
    return rows.length > 0;
};

const appliedMigrations = async (): Promise<string[]> => {
    const rows: unknown[] = await sequelize.query(
        // sqlite replacements do not expand arrays: json_each turns the list into rows
        'SELECT name FROM schema_migrations WHERE name IN (SELECT value FROM json_each(:namesJson)) ORDER BY name',
        { replacements: { namesJson: JSON.stringify(MIGRATION_NAMES) }, type: QueryTypes.SELECT }
    );
    return rows.flatMap((row) => {
        if (typeof row !== 'object' || row === null) return [];
        const name: unknown = Object.fromEntries(Object.entries(row)).name;
        return typeof name === 'string' ? [name] : [];
    });
};

const hasEvery = (columns: readonly string[], wanted: readonly string[]): boolean =>
    wanted.every((column) => columns.includes(column));

/** Startup as initDatabase() runs it: forced migrations (simulating old schema), then a plain sync */
const startUp = async (): Promise<void> => {
    await runSchemaMigrations({ force: true });
    await sequelize.sync();
};

const metricInput = (fields: Partial<ReplyMetricInput>): ReplyMetricInput => ({
    chatId: -1007700000001,
    userMessageId: 10,
    firstMessageId: 11,
    versionId: 1,
    triggerUserId: null,
    model: 'gemini-4-argon',
    platform: 'gemini',
    route: null,
    commandType: 'chat',
    isRetry: false,
    startedAt: new Date(Date.now() - 60_000),
    requestStartedAt: null,
    firstChunkAt: null,
    finishedAt: new Date(),
    outcome: 'ok',
    errorKind: null,
    errorSummary: null,
    rounds: 2,
    toolCalls: 0,
    toolFailures: 0,
    toolUsage: [],
    promptTokens: 2000,
    cachedTokens: 500,
    cacheWriteTokens: null,
    outputTokens: 120,
    thoughtsTokens: null,
    imageOutputTokens: null,
    contextMessages: 2,
    contextImages: 0,
    textChars: 5,
    thinkingChars: 0,
    hasImage: false,
    imageCount: 0,
    hasSticker: false,
    hasFile: false,
    roundRetries: null,
    tierRequested: null,
    priorityRounds: null,
    priorityPromptTokens: null,
    priorityCachedTokens: null,
    priorityOutputTokens: null,
    resumedRounds: null,
    checkpointRounds: null,
    ...fields,
});

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'a fresh database starts with every new column, and the migrations skip tables that do not exist yet',
        body: async () => {
            expect(hasEvery(await columnsOf('reply_metrics'), REPLY_METRICS_COLUMNS), 'reply_metrics has the new columns');
            expect((await columnsOf('chat_settings')).includes('geminiPriority'), 'chat_settings has geminiPriority');
            expect((await columnsOf('chat_settings')).includes('thinkingEffort'), 'and thinkingEffort');
            expect((await columnsOf('chat_settings')).includes('richReplies'), 'and richReplies');
            expect(json(await appliedMigrations()) === json(MIGRATION_NAMES), 'every migration is recorded');

            await sequelize.query('DROP TABLE reply_metrics');
            await sequelize.query('DROP TABLE chat_settings');
            await runSchemaMigrations({ force: true });
            expect(
                !(await tableExists('reply_metrics')) && !(await tableExists('chat_settings')),
                'the migrations neither fail nor create the tables themselves'
            );
            await sequelize.sync();
            expect(hasEvery(await columnsOf('reply_metrics'), REPLY_METRICS_COLUMNS), 'sync creates reply_metrics with them');
            expect((await columnsOf('chat_settings')).includes('geminiPriority'), 'and chat_settings with geminiPriority');
            expect((await columnsOf('chat_settings')).includes('thinkingEffort'), 'and with thinkingEffort');
            expect((await columnsOf('chat_settings')).includes('richReplies'), 'and with richReplies');
        },
    },
    {
        name: 'an old reply_metrics table gains the columns, keeps its rows as NULL, and takes a new row',
        body: async () => {
            await sequelize.query('DROP TABLE reply_metrics');
            await sequelize.query(OLD_REPLY_METRICS);
            await sequelize.query(
                `INSERT INTO reply_metrics (chatId, userMessageId, firstMessageId, versionId, model, platform,
                                            commandType, startedAt, finishedAt, outcome, rounds)
                 VALUES (-1007700000001, 10, 11, 1, 'gemini-4-argon', 'gemini', 'chat',
                         '2026-11-10 10:00:00.000 +00:00', '2026-11-10 10:01:00.000 +00:00', 'error', 3)`
            );
            const before = await columnsOf('reply_metrics');
            expect(!REPLY_METRICS_COLUMNS.some((column) => before.includes(column)), 'the old table has none of them');

            await startUp();
            const after = await columnsOf('reply_metrics');
            expect(hasEvery(after, REPLY_METRICS_COLUMNS), `the migration adds all of them (got ${json(after)})`);
            expect(after.length === before.length + REPLY_METRICS_COLUMNS.length, 'and nothing else');

            const [old] = await findReplyMetricsByReply(-1007700000001, 11);
            expect(
                old?.outcome === 'error' &&
                    old.rounds === 3 &&
                    old.roundRetries === null &&
                    old.tierRequested === null &&
                    old.priorityRounds === null &&
                    old.resumedRounds === null &&
                    old.checkpointRounds === null &&
                    old.catalogVersion === null &&
                    old.capabilityEvents.length === 0,
                `the old row reads back with every new column NULL (got ${json(old)})`
            );

            await insertReplyMetric(
                metricInput({
                    versionId: 2,
                    isRetry: true,
                    roundRetries: 2,
                    tierRequested: 'priority',
                    priorityRounds: 1,
                    priorityPromptTokens: 900,
                    priorityCachedTokens: 300,
                    priorityOutputTokens: 60,
                    resumedRounds: 3,
                    checkpointRounds: 4,
                    catalogVersion: 'm-migrated-v1',
                    capabilityEvents: [{ kind: 'effort_rejected', effort: 'xhigh', fallback: 'high' }],
                })
            );
            const [, written] = await findReplyMetricsByReply(-1007700000001, 11);
            expect(
                written?.versionId === 2 &&
                    written.roundRetries === 2 &&
                    written.tierRequested === 'priority' &&
                    written.priorityRounds === 1 &&
                    written.priorityPromptTokens === 900 &&
                    written.priorityCachedTokens === 300 &&
                    written.priorityOutputTokens === 60 &&
                    written.resumedRounds === 3 &&
                    written.checkpointRounds === 4 &&
                    written.catalogVersion === 'm-migrated-v1' &&
                    written.capabilityEvents.length === 1 &&
                    written.capabilityEvents[0]?.kind === 'effort_rejected',
                `a metric row written after the migration keeps every value (got ${json(written)})`
            );
            expect(
                old !== undefined &&
                    old.laneExcessPromptTokens === null &&
                    old.inputModalityTokens === null &&
                    old.maxRequestInlineBytes === null &&
                    written !== undefined &&
                    written.laneExcessPromptTokens === null &&
                    written.laneExcessImageOutputTokens === null &&
                    written.inputModalityTokens === null &&
                    written.maxRequestInlineBytes === null,
                'the v55 columns read back NULL on the old row and on a row written without them'
            );

            // A second start finds the columns and changes nothing
            await startUp();
            expect((await columnsOf('reply_metrics')).length === after.length, 'a restart adds no column');
            expect(json(await appliedMigrations()) === json(MIGRATION_NAMES), 'each migration is recorded once');

            // The image-billing column: the old row carries empty image usage, a new row keeps image generations
            expect(
                old !== undefined && old.imageGenerationUsage.length === 0,
                `the old row has empty image usage (got ${json(old)})`
            );
            const imageGenerationUsage = [
                {
                    model: 'gemini-nano-banana-2.1',
                    generations: 1,
                    generationsWithUsage: 1,
                    promptTokens: 39,
                    cachedTokens: null,
                    cacheWriteTokens: null,
                    outputTokens: 1813,
                    thoughtsTokens: 654,
                    imageOutputTokens: 1120,
                },
            ];
            await insertReplyMetric(
                metricInput({
                    versionId: 3,
                    triggerUserId: 9911,
                    imageGenerationUsage,
                })
            );
            const writtenImage = (await findReplyMetricsByReply(-1007700000001, 11)).find(
                (metricRow) => metricRow.versionId === 3
            );
            expect(
                writtenImage !== undefined && json(writtenImage.imageGenerationUsage) === json(imageGenerationUsage),
                `a row written after the migration keeps its image usage (got ${json(writtenImage)})`
            );
        },
    },
    {
        name: 'the GPT image price backfill leaves a fresh table to the seed and inserts the row once into a populated one',
        body: async () => {
            await sequelize.query('DROP TABLE model_price_entries');
            await sequelize.query(`
                CREATE TABLE model_price_entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, model TEXT NOT NULL, tier TEXT NOT NULL,
                    inputPerM REAL NOT NULL, cachedInputPerM REAL NOT NULL, cacheWritePerM REAL DEFAULT NULL,
                    outputPerM REAL NOT NULL, imageOutputPerM REAL DEFAULT NULL, perImageUsd REAL DEFAULT NULL,
                    effectiveFrom TEXT NOT NULL, effectiveTo TEXT DEFAULT NULL, source TEXT NOT NULL,
                    sourceUrl TEXT DEFAULT NULL, checkedOn TEXT NOT NULL, confidence TEXT NOT NULL,
                    note TEXT DEFAULT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
                )
            `);
            // A fresh (empty) table: loadModelPrices seeds every row, this row included
            await backfillGptImagePrice();
            const empty: unknown[] = await sequelize.query('SELECT COUNT(*) AS count FROM model_price_entries', {
                type: QueryTypes.SELECT,
            });
            expect(json(empty) === json([{ count: 0 }]), `nothing is inserted into an empty table (got ${json(empty)})`);

            // A populated database: the manual row appears once, priced per call
            await sequelize.query(
                `INSERT INTO model_price_entries (model, tier, inputPerM, cachedInputPerM, outputPerM, effectiveFrom,
                                                  source, checkedOn, confidence, createdAt, updatedAt)
                 VALUES ('gemini-4-argon', 'standard', 2, 0.1, 10, '1970-01-01T00:00:00.000Z',
                         'manual', '2026-11-13', 'high', :now, :now)`,
                { replacements: { now: new Date().toISOString() } }
            );
            await backfillGptImagePrice();
            await backfillGptImagePrice();
            const rows: unknown[] = await sequelize.query(
                `SELECT model, perImageUsd FROM model_price_entries WHERE model = 'gpt-image-2.5-dev'`,
                { type: QueryTypes.SELECT }
            );
            expect(
                json(rows) === json([{ model: 'gpt-image-2.5-dev', perImageUsd: 0.1048 }]),
                `the call-billed picture row is inserted once (got ${json(rows)})`
            );

            // Put the real table back for the cases behind this one
            await sequelize.query('DROP TABLE model_price_entries');
            await sequelize.sync();
        },
    },
    {
        name: 'an old chat_settings table gains geminiPriority; its rows read as unset and take the switch afterwards, off and on',
        body: async () => {
            const chatId = PRIORITY_CHAT_ID;
            await sequelize.query('DROP TABLE chat_settings');
            await sequelize.query(OLD_CHAT_SETTINGS);
            await sequelize.query(
                `INSERT INTO chat_settings (chatId, model, paused, settingsLocked, updatedAt, updatedBy)
                 VALUES (${chatId}, 'old-model', 1, 0, '2026-11-10 10:00:00.000 +00:00', 4242)`
            );
            expect(!(await columnsOf('chat_settings')).includes('geminiPriority'), 'the old table has no geminiPriority');

            await startUp();
            expect((await columnsOf('chat_settings')).includes('geminiPriority'), 'the migration adds it');
            expect((await columnsOf('chat_settings')).includes('thinkingEffort'), 'and the thinking level');
            await service.loadChatSettingsCache();
            const old = service.getChatSettings(chatId);
            expect(
                old?.model === 'old-model' && old.paused && old.geminiPriority === null && old.thinkingEffort === null,
                `the old row keeps its values and reads as "follow the global switch" (got ${json(old)})`
            );

            const { settings } = await service.updateChatSettings({ chatId, patch: { geminiPriority: false }, actor: OWNER });
            expect(settings.geminiPriority === false && settings.model === 'old-model', 'the owner switches it off');
            await service.loadChatSettingsCache();
            expect(service.getChatSettings(chatId)?.geminiPriority === false, 'and the value survives a reload');

            // SQLite keeps the flag as the number 1; the reload must still read a boolean true
            await service.updateChatSettings({ chatId, patch: { geminiPriority: true }, actor: OWNER });
            const stored: unknown[] = await sequelize.query('SELECT geminiPriority FROM chat_settings WHERE chatId = :chatId', {
                replacements: { chatId },
                type: QueryTypes.SELECT,
            });
            expect(json(stored) === json([{ geminiPriority: 1 }]), `the migrated INTEGER column holds 1 (got ${json(stored)})`);
            await service.loadChatSettingsCache();
            const reloaded = service.getChatSettings(chatId)?.geminiPriority;
            expect(reloaded === true, `a stored "on" reads back as true after a reload (got ${json(reloaded)})`);
            expect(
                !service.getGlobalGeminiPriority() && service.resolveGeminiPriority(chatId),
                'and resolves to on for this listed chat while the global switch is off'
            );

            await startUp();
            expect(
                (await columnsOf('chat_settings')).filter((column) => column === 'geminiPriority').length === 1,
                'a restart adds nothing'
            );
        },
    },
    {
        name: 'an old chat_settings table gains richReplies; its rows read as off and take the switch afterwards',
        body: async () => {
            const chatId = RICH_REPLIES_CHAT_ID;
            const storedSwitch = async (): Promise<unknown[]> =>
                sequelize.query('SELECT richReplies FROM chat_settings WHERE chatId = :chatId', {
                    replacements: { chatId },
                    type: QueryTypes.SELECT,
                });
            await sequelize.query('DROP TABLE chat_settings');
            await sequelize.query(CHAT_SETTINGS_BEFORE_RICH_REPLIES);
            await sequelize.query(
                `INSERT INTO chat_settings (chatId, model, paused, settingsLocked, thinkingEffort, updatedAt, updatedBy)
                 VALUES (${chatId}, 'old-model', 0, 0, 'high', '2026-11-13 10:00:00.000 +00:00', 4242)`
            );
            const before = await columnsOf('chat_settings');
            expect(!before.includes('richReplies'), 'the old table has no richReplies');

            await startUp();
            const after = await columnsOf('chat_settings');
            expect(
                after.includes('richReplies') &&
                    after.includes('notepadReadOnly') &&
                    after.includes('timezone') &&
                    after.length === before.length + 5,
                `this migration, the prompt-template columns, notepadReadOnly, and timezone are added, nothing else (got ${json(after)})`
            );
            expect(json(await storedSwitch()) === json([{ richReplies: null }]), 'the old row is not backfilled: NULL');
            await service.loadChatSettingsCache();
            const old = service.getChatSettings(chatId);
            expect(
                old?.richReplies === false && old.model === 'old-model' && old.thinkingEffort === 'high',
                `the old row reads as off and keeps its values (got ${json(old)})`
            );
            expect(!service.snapshotReplySettings(chatId).richReplies, 'so its replies start with them off');

            // Not owner-only: a member switches them on
            const { settings } = await service.updateChatSettings({ chatId, patch: { richReplies: true }, actor: MEMBER });
            expect(settings.richReplies && settings.thinkingEffort === 'high', 'a member switches them on');
            const stored = await storedSwitch();
            expect(json(stored) === json([{ richReplies: 1 }]), `the migrated INTEGER column holds 1 (got ${json(stored)})`);
            await service.loadChatSettingsCache();
            const reloaded = service.getChatSettings(chatId)?.richReplies;
            expect(reloaded === true, `a stored "on" reads back as true after a reload (got ${json(reloaded)})`);
            expect(service.snapshotReplySettings(chatId).richReplies, 'and the reply snapshot carries it');

            await startUp();
            expect((await columnsOf('chat_settings')).length === after.length, 'a restart adds nothing');
            expect(json(await appliedMigrations()) === json(MIGRATION_NAMES), 'each migration is recorded once');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
