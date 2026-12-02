/**
 * GET /api/model-catalog?includeDisabled=1 & POST /api/model-catalog/refresh:
 * owner-only model catalog view and on-demand upstream refresh (Phase 1.1
 * Sub-design B).
 *
 * GET returns one row per catalog model with the normalized capabilities JSON
 * the runtime reads, its provenance, `traitsOrigin`, and the code-vs-data
 * reconciliation table.
 * POST /api/model-catalog/refresh fetches upstream prices and capabilities
 * (models.dev TOMLs + Vertex official pricing + ephone + LiteLLM + api.json)
 * and applies valid changes directly (or previews when `{ dryRun: true }`).
 */
import type { Hono } from 'hono';
import {
    reconcileCatalogTraits,
    resolveRuntimeTraits,
    type CatalogTraitsReconciliation,
} from '../../ai/model-traits.js';
import { modelCatalogVersion, type ModelCatalogCapabilities } from '../../config/model-catalog.js';
import {
    refreshCatalogAndPrices,
    type CatalogRefreshResult,
} from '../../services/catalog-refresh-service.js';
import { listCatalogRows } from '../../services/model-catalog-service.js';
import { requireAuth, requireOwner, type PanelContext, type PanelEnv } from '../context.js';
import { PANEL_MESSAGES, PanelError } from '../errors.js';
import { isJsonRecord, parseJson } from '../json.js';
import { checkBodyKeys, invalid } from '../request.js';

/** Where the runtime resolves a model's traits from right now */
export type ModelTraitsOrigin = 'catalog' | 'seed' | 'code';

export interface ModelCatalogEntryView {
    readonly id: string;
    readonly label: string;
    /** The prefix routing's platform; null when the catalog row has none */
    readonly platform: string | null;
    readonly enabled: boolean;
    readonly source: string;
    /** YYYY-MM-DD the row was last checked */
    readonly checkedOn: string;
    readonly confidence: string;
    /** catalog = the row's capabilities drive the runtime; seed/code = fallback */
    readonly traitsOrigin: ModelTraitsOrigin;
    /** Normalized capabilities; the same object shape the runtime reads */
    readonly capabilities: ModelCatalogCapabilities;
}

export interface ModelCatalogResponse {
    /** The in-memory catalog content hash (same value /api/health reports) */
    readonly catalogVersion: string;
    /** Deterministic code-vs-data reconciliation table across catalog and seed models */
    readonly reconciliation: CatalogTraitsReconciliation;
    readonly models: readonly ModelCatalogEntryView[];
}

export type ModelCatalogRefreshResponse = CatalogRefreshResult;

const REFRESH_BODY_KEYS: ReadonlySet<string> = new Set(['dryRun']);

/** `1`/`true` shows retired/reference rows too; anything else keeps the default (enabled only) */
const includeDisabledOf = (raw: string | undefined): boolean => raw === '1' || raw === 'true';

/** Empty body defaults to `{ dryRun: false }`; invalid JSON or non-boolean `dryRun` is 400 */
const parseRefreshOptions = async (context: PanelContext): Promise<{ readonly dryRun: boolean }> => {
    const text = (await context.req.text()).trim();
    if (text === '') return { dryRun: false };
    const parsed = parseJson(text);
    if (!isJsonRecord(parsed)) throw invalid(PANEL_MESSAGES.invalidJson);
    checkBodyKeys(parsed, REFRESH_BODY_KEYS);
    if (parsed.dryRun !== undefined && typeof parsed.dryRun !== 'boolean') {
        throw invalid('dryRun 必须是布尔值');
    }
    return { dryRun: parsed.dryRun === true };
};

export const registerModelCatalogRoute = (app: Hono<PanelEnv>): void => {
    app.get('/api/model-catalog', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);
        const includeDisabled = includeDisabledOf(context.req.query('includeDisabled'));
        const rows = await listCatalogRows();
        const models: ModelCatalogEntryView[] = rows
            .filter((row) => includeDisabled || row.enabled)
            .map((row) => ({
                id: row.id,
                label: row.label,
                platform: row.platform ?? null,
                enabled: row.enabled,
                source: row.source,
                checkedOn: row.checkedOn,
                confidence: row.confidence,
                traitsOrigin: resolveRuntimeTraits(row.id).origin,
                capabilities: row.capabilities,
            }));
        const response: ModelCatalogResponse = {
            catalogVersion: modelCatalogVersion(),
            reconciliation: reconcileCatalogTraits(),
            models,
        };
        return context.json(response);
    });

    app.post('/api/model-catalog/refresh', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);
        const { dryRun } = await parseRefreshOptions(context);
        const result = await refreshCatalogAndPrices(auth.user.id, { dryRun });
        if (result.outcome === 'busy') {
            throw new PanelError('conflict', '价格与能力刷新正在进行中，请稍候');
        }
        return context.json(result);
    });
};
