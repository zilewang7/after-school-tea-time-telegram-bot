/**
 * GET /api/health: liveness without auth and without touching the database.
 * Everything here is public, so it reports states and counts only: no host,
 * no key, no error text.
 */
import type { Hono } from 'hono';
import { peekGeminiHubCircuits } from '../../ai/platform-factory.js';
import { modelCatalogVersion } from '../../config/model-catalog.js';
import { priceTableVersion } from '../../config/model-pricing.js';
import { isChatSettingsCacheLoaded } from '../../services/chat-settings-service.js';
import { getPollingStatus } from '../../services/polling-status.js';
import type { HealthResponse } from '../../shared/contracts/core/index.js';
import { countResumableReplies } from '../../state.js';
import type { PanelEnv } from '../context.js';

export interface HealthInfo {
    startedAt: Date;
    /** Short commit hash read at startup; null without git */
    version: string | null;
}

const healthOf = (info: HealthInfo): HealthResponse => {
    const polling = getPollingStatus();
    return {
        ok: true,
        startedAt: info.startedAt.toISOString(),
        version: info.version,
        // The in-memory price table the estimate uses; never read the DB here
        priceTableVersion: priceTableVersion(),
        // The in-memory catalog content hash; moves when capabilities change
        catalogVersion: modelCatalogVersion(),
        settingsLoaded: isChatSettingsCacheLoaded(),
        // Kept checkpoints live in memory: a restart drops them (design D3)
        resumableReplies: countResumableReplies(),
        // The panel answers before polling begins: deploy:check --wait waits for `running`
        polling: polling.state,
        pollingSince: polling.since,
        pollingErrorClass: polling.lastErrorClass,
        // Lane names and breaker states only; never builds the platform
        hubCircuits: peekGeminiHubCircuits(),
    };
};

export const registerHealthRoute = (app: Hono<PanelEnv>, info: HealthInfo): void => {
    app.get('/api/health', (context) => context.json(healthOf(info)));
};
