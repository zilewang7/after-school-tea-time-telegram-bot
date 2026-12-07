import { enableWriteAheadLog, sequelize } from './config.js';
// Register every Sequelize model before sequelize.sync() runs
import './biliDanmakuSnapshotDTO.js';
import './botReplyMessageDTO.js';
import './botResponseDTO.js';
import './chatDTO.js';
import './chatMemberSeenDTO.js';
import './chatSettingsDTO.js';
import './contextExclusionDTO.js';
import './customEmojiAssetDTO.js';
import './globalSettingDTO.js';
import './harnessIssueDTO.js';
import './jailbreakSessionDTO.js';
import './linkPreviewCacheDTO.js';
import './mediaCacheDTO.js';
import './messageAttachmentDTO.js';
import './messageDTO.js';
import './messageLinkDTO.js';
import './messageMediaDTO.js';
import './messageReactionDTO.js';
import './messageRevisionDTO.js';
import './modelCatalogDTO.js';
import './modelPriceDTO.js';
import './notepadEntryDTO.js';
import './promptTemplateDTO.js';
import './replyMetricDTO.js';
import './scheduledTaskDTO.js';
import './settingsAuditDTO.js';
import './telegramUserDTO.js';
import './tgMessageLinkCacheDTO.js';
import './workspaceFileDTO.js';
import {
    CURRENT_SCHEMA_VERSION,
    ensureSchemaMigrationsTable,
    loadAppliedMigrationNames,
    readSchemaUserVersion,
    runPostSyncMigrations,
    runPreSyncMigrations,
    writeSchemaUserVersion,
} from './schema-migrations.js';

export type BootstrapSchemaStatus = 'up-to-date' | 'newer-skipped' | 'migrated';

export interface BootstrapResult {
    readonly status: BootstrapSchemaStatus;
    readonly fromVersion: number;
    readonly toVersion: number;
    readonly preSyncRan: readonly string[];
    readonly postSyncRan: readonly string[];
    readonly syncRan: boolean;
}

let readyPromise: Promise<void> | undefined;

/**
 * Execute one startup bootstrap cycle gated by SQLite `PRAGMA user_version`.
 * Exported for offline versioning/restart tests; production calls `initDatabase()`.
 */
export const runDatabaseBootstrap = async (): Promise<BootstrapResult> => {
    // WAL goes first: the sync itself is a long writer, and it is what a restart
    // races against.
    await enableWriteAheadLog();

    const userVersion = await readSchemaUserVersion();
    if (userVersion === CURRENT_SCHEMA_VERSION) {
        console.log(`[db] Schema v${CURRENT_SCHEMA_VERSION} up-to-date (fast-path)`);
        return {
            status: 'up-to-date',
            fromVersion: userVersion,
            toVersion: CURRENT_SCHEMA_VERSION,
            preSyncRan: [],
            postSyncRan: [],
            syncRan: false,
        };
    }

    if (userVersion > CURRENT_SCHEMA_VERSION) {
        console.warn(
            `[db] Database schema v${userVersion} is newer than code v${CURRENT_SCHEMA_VERSION}; skipping migrations`
        );
        return {
            status: 'newer-skipped',
            fromVersion: userVersion,
            toVersion: userVersion,
            preSyncRan: [],
            postSyncRan: [],
            syncRan: false,
        };
    }

    await ensureSchemaMigrationsTable();
    const appliedNames = await loadAppliedMigrationNames();

    const preSyncRan = await runPreSyncMigrations({ userVersion, appliedNames });
    // New schema is additive. Plain sync creates missing tables without rebuilding
    // the multi-GB message table, and runs only when the schema version advances.
    await sequelize.sync();
    const postSyncRan = await runPostSyncMigrations({ userVersion, appliedNames });

    await writeSchemaUserVersion(CURRENT_SCHEMA_VERSION);
    console.log(
        `[db] Schema ready (v${userVersion} -> v${CURRENT_SCHEMA_VERSION}; `
            + `pre-sync=${preSyncRan.length}, post-sync=${postSyncRan.length})`
    );
    return {
        status: 'migrated',
        fromVersion: userVersion,
        toVersion: CURRENT_SCHEMA_VERSION,
        preSyncRan,
        postSyncRan,
        syncRan: true,
    };
};

/**
 * Initialize SQLite WAL mode, schema migrations, model sync and one-off
 * backfills. Idempotent: concurrent and repeated callers share one promise.
 */
export const initDatabase = (): Promise<void> => {
    readyPromise ??= runDatabaseBootstrap()
        .then(() => undefined)
        .catch((error: unknown) => {
            console.error('[db] schema sync failed:', error);
            throw error;
        });
    return readyPromise;
};
