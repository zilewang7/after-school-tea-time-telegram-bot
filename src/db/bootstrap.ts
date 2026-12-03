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
import './promptTemplateDTO.js';
import './replyMetricDTO.js';
import './settingsAuditDTO.js';
import './telegramUserDTO.js';
import './tgMessageLinkCacheDTO.js';
import './workspaceFileDTO.js';
import {
    backfillAnimationMediaKind,
    backfillCatalogCapabilities,
    backfillCatalogLabels,
    backfillCatalogProvenance,
    backfillCatalogSeedsOnly,
    backfillCatalogSuperseded,
    backfillGptImagePrice,
    backfillNeonMenuSwap,
    backfillPanelRegistry,
    runSchemaMigrations,
} from './schema-migrations.js';

let readyPromise: Promise<void> | undefined;

const runDatabaseBootstrap = async (): Promise<void> => {
    // WAL goes first: the sync itself is a long writer, and it is what a restart
    // races against.
    await enableWriteAheadLog();
    await runSchemaMigrations();
    // New schema is additive. Plain sync creates missing tables without rebuilding
    // the multi-GB message table on every restart.
    await sequelize.sync();
    // The relay-only GPT image price row: existing databases have no seed row for it
    await backfillGptImagePrice();
    // One-off: the first catalog watch auto-added old models; keep the seeded menu
    await backfillCatalogSeedsOnly();
    // One-off: the first catalog seed stored ids as labels; use display names
    await backfillCatalogLabels();
    // One-off: rows a newer version of the same product line already replaces
    await backfillCatalogSuperseded();
    // One-off: old capability JSON becomes schema 1 (seeded snapshot / wrapped legacy)
    await backfillCatalogCapabilities();
    // One-off: gemini-4-neon replaces gemini-4-argon in the menu (2026-11-19)
    await backfillNeonMenuSwap();
    // One-off: upgrade existing schema-1 rows with field-level provenance (§3.2)
    await backfillCatalogProvenance();
    // Data fixes need the tables, so they run after sync (a fresh database has
    // no rows for them, an existing one is scanned once)
    await backfillAnimationMediaKind();
    await backfillPanelRegistry();
};

/**
 * Initialize SQLite WAL mode, schema migrations, model sync and one-off
 * backfills. Idempotent: concurrent and repeated callers share one promise.
 */
export const initDatabase = (): Promise<void> => {
    readyPromise ??= runDatabaseBootstrap().catch((error: unknown) => {
        console.error('[db] schema sync failed:', error);
        throw error;
    });
    return readyPromise;
};
