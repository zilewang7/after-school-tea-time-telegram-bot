/**
 * Owner-only model catalog management routes:
 * - GET   /api/model-catalog?includeDisabled=1
 * - POST  /api/model-catalog/refresh           (upstream refresh / dryRun preview)
 * - PATCH /api/model-catalog/:id               (Phase 3 Slice 3D: toggle `enabled`, `note`, & manual price overrides)
 */
import type { Hono } from 'hono';
import {
    reconcileCatalogTraits,
    resolveRuntimeTraits,
} from '../../ai/model-traits.js';
import { modelCatalogVersion } from '../../config/model-catalog.js';
import {
    findPriceEntriesAt,
    priceTableVersion,
    type PriceEntry,
    type PriceTier,
} from '../../config/model-pricing.js';
import { refreshCatalogAndPrices } from '../../services/catalog-refresh-service.js';
import {
    findCatalogRow,
    listCatalogRows,
    patchCatalogEntry,
} from '../../services/model-catalog-service.js';
import { applyPriceEntries } from '../../services/model-price-service.js';
import {
    emitOpsStatusEvent,
    panelEventBus,
    type PanelEventBus,
} from '../../services/panel-event-bus.js';
import type {
    ModelCatalogEntryView,
    ModelCatalogPatchRequest,
    ModelCatalogPatchResponse,
    ModelCatalogPriceOverrideInput,
    ModelCatalogPricingView,
    ModelCatalogRefreshResponse,
    ModelCatalogResponse,
    ModelCatalogTierPriceView,
    ModelTraitsOrigin,
} from '../../shared/contracts/model-catalog.js';
import { requireAuth, requireOwner, type PanelContext, type PanelEnv } from '../context.js';
import { PANEL_MESSAGES, PanelError } from '../errors.js';
import { isJsonRecord, parseJson } from '../json.js';
import { checkBodyKeys, invalid, readJsonObject } from '../request.js';

export type {
    ModelCatalogEntryView,
    ModelCatalogPatchRequest,
    ModelCatalogPatchResponse,
    ModelCatalogRefreshResponse,
    ModelCatalogResponse,
    ModelTraitsOrigin,
};

const REFRESH_BODY_KEYS: ReadonlySet<string> = new Set(['dryRun']);
const PATCH_BODY_KEYS: ReadonlySet<string> = new Set(['enabled', 'note', 'priceOverride']);
const PRICE_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
    'tier',
    'inputPerM',
    'cachedInputPerM',
    'cacheWritePerM',
    'outputPerM',
    'imageOutputPerM',
    'perImageUsd',
    'note',
]);
const MAX_NOTE_LENGTH = 500;
const MAX_MODEL_ID_LENGTH = 128;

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

const parseNonNegativeNumber = (value: unknown, name: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw invalid(`${name} 必须是非负数字`);
    }
    return value;
};

const parseOptionalNonNegativeNullable = (value: unknown, name: string): number | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return parseNonNegativeNumber(value, name);
};

const parsePriceOverride = (raw: unknown): ModelCatalogPriceOverrideInput => {
    if (!isJsonRecord(raw)) throw invalid('priceOverride 必须是对象');
    checkBodyKeys(raw, PRICE_OVERRIDE_KEYS, ['inputPerM', 'outputPerM']);
    let tier: PriceTier = 'standard';
    if (raw.tier !== undefined) {
        if (raw.tier !== 'standard' && raw.tier !== 'priority') {
            throw invalid('priceOverride.tier 只能是 standard 或 priority');
        }
        tier = raw.tier;
    }
    const inputPerM = parseNonNegativeNumber(raw.inputPerM, 'priceOverride.inputPerM');
    const outputPerM = parseNonNegativeNumber(raw.outputPerM, 'priceOverride.outputPerM');
    const cachedInputPerM =
        raw.cachedInputPerM === undefined
            ? undefined
            : parseNonNegativeNumber(raw.cachedInputPerM, 'priceOverride.cachedInputPerM');
    const cacheWritePerM = parseOptionalNonNegativeNullable(raw.cacheWritePerM, 'priceOverride.cacheWritePerM');
    const imageOutputPerM = parseOptionalNonNegativeNullable(raw.imageOutputPerM, 'priceOverride.imageOutputPerM');
    const perImageUsd = parseOptionalNonNegativeNullable(raw.perImageUsd, 'priceOverride.perImageUsd');
    let note: string | null | undefined;
    if (raw.note !== undefined) {
        if (raw.note !== null && typeof raw.note !== 'string') {
            throw invalid('priceOverride.note 必须是字符串或 null');
        }
        if (typeof raw.note === 'string' && raw.note.length > MAX_NOTE_LENGTH) {
            throw invalid(`priceOverride.note 不能超过 ${MAX_NOTE_LENGTH} 字`);
        }
        note = raw.note;
    }

    return {
        tier,
        inputPerM,
        ...(cachedInputPerM === undefined ? {} : { cachedInputPerM }),
        ...(cacheWritePerM === undefined ? {} : { cacheWritePerM }),
        outputPerM,
        ...(imageOutputPerM === undefined ? {} : { imageOutputPerM }),
        ...(perImageUsd === undefined ? {} : { perImageUsd }),
        ...(note === undefined ? {} : { note }),
    };
};

const parseCatalogPatchBody = (body: Record<string, unknown>): ModelCatalogPatchRequest => {
    checkBodyKeys(body, PATCH_BODY_KEYS, ['enabled', 'note', 'priceOverride']);
    let enabled: boolean | undefined;
    if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw invalid('enabled 必须是布尔值');
        enabled = body.enabled;
    }
    let note: string | null | undefined;
    if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== 'string') {
            throw invalid('note 必须是字符串或 null');
        }
        if (typeof body.note === 'string' && body.note.length > MAX_NOTE_LENGTH) {
            throw invalid(`note 不能超过 ${MAX_NOTE_LENGTH} 字`);
        }
        note = body.note;
    }
    const priceOverride = body.priceOverride === undefined ? undefined : parsePriceOverride(body.priceOverride);
    return {
        ...(enabled === undefined ? {} : { enabled }),
        ...(note === undefined ? {} : { note }),
        ...(priceOverride === undefined ? {} : { priceOverride }),
    };
};

const toTierPriceView = (entry: PriceEntry | null): ModelCatalogTierPriceView | null => {
    if (entry === null) return null;
    const isManualOverride =
        entry.source === 'manual' && (entry.sourceUrl === undefined || entry.sourceUrl.trim() === '');
    return {
        inputPerM: entry.inputPerM,
        cachedInputPerM: entry.cachedInputPerM,
        outputPerM: entry.outputPerM,
        ...(entry.cacheWritePerM === undefined ? {} : { cacheWritePerM: entry.cacheWritePerM }),
        ...(entry.imageOutputPerM === undefined ? {} : { imageOutputPerM: entry.imageOutputPerM }),
        ...(entry.perImageUsd === undefined ? {} : { perImageUsd: entry.perImageUsd }),
        source: entry.source,
        checkedOn: entry.checkedOn,
        isManualOverride,
        ...(entry.note === undefined ? {} : { note: entry.note }),
    };
};

const pricingViewOf = (modelId: string, at: Date): ModelCatalogPricingView | null => {
    const entries = findPriceEntriesAt(modelId, at);
    const standard = toTierPriceView(entries.standard);
    const priority = toTierPriceView(entries.priority);
    if (standard === null && priority === null) return null;
    return { standard, priority };
};

const toEntryView = (
    row: Awaited<ReturnType<typeof listCatalogRows>>[number],
    at: Date
): ModelCatalogEntryView => ({
    id: row.id,
    label: row.label,
    platform: row.platform ?? null,
    enabled: row.enabled,
    source: row.source,
    checkedOn: row.checkedOn,
    confidence: row.confidence,
    traitsOrigin: resolveRuntimeTraits(row.id).origin,
    capabilities: row.capabilities,
    note: row.note ?? null,
    pricing: pricingViewOf(row.id, at),
});

export interface ModelCatalogRouteDeps {
    readonly now?: () => number;
    readonly bus?: PanelEventBus;
}

export const registerModelCatalogRoute = (app: Hono<PanelEnv>, deps: ModelCatalogRouteDeps = {}): void => {
    const now = deps.now ?? Date.now;
    const bus = deps.bus ?? panelEventBus;

    app.get('/api/model-catalog', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);
        const includeDisabled = includeDisabledOf(context.req.query('includeDisabled'));
        const rows = await listCatalogRows();
        const at = new Date(now());
        const models: ModelCatalogEntryView[] = rows
            .filter((row) => includeDisabled || row.enabled)
            .map((row) => toEntryView(row, at));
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
        if (!dryRun && result.outcome === 'ok') {
            emitOpsStatusEvent(
                {
                    kind: 'catalog',
                    summary: `refreshed prices=${result.pricesApplied} capabilities=${result.capabilitiesApplied}`,
                },
                bus
            );
        }
        return context.json(result);
    });

    app.patch('/api/model-catalog/:id', async (context) => {
        const auth = requireAuth(context);
        requireOwner(auth);

        const id = decodeURIComponent(context.req.param('id')).trim();
        if (id === '' || id.length > MAX_MODEL_ID_LENGTH) {
            throw invalid('模型 ID 不合法');
        }

        const body = await readJsonObject(context);
        const patch = parseCatalogPatchBody(body);

        const existing = await findCatalogRow(id);
        if (existing === null) {
            throw new PanelError('not_found', '模型目录中找不到该模型');
        }

        let updatedModel = existing;
        if (patch.enabled !== undefined || patch.note !== undefined) {
            const patched = await patchCatalogEntry({
                id,
                actorId: auth.user.id,
                ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
                ...(patch.note === undefined ? {} : { note: patch.note }),
            });
            if (patched === null) {
                throw new PanelError('not_found', '模型目录中找不到该模型');
            }
            updatedModel = patched;
        }

        let priceUpdated = false;
        if (patch.priceOverride !== undefined) {
            const override = patch.priceOverride;
            const nowDate = new Date(now());
            const entry: PriceEntry = {
                model: id,
                tier: override.tier ?? 'standard',
                inputPerM: override.inputPerM,
                cachedInputPerM: override.cachedInputPerM ?? override.inputPerM,
                outputPerM: override.outputPerM,
                ...(override.cacheWritePerM !== undefined && override.cacheWritePerM !== null
                    ? { cacheWritePerM: override.cacheWritePerM }
                    : {}),
                ...(override.imageOutputPerM !== undefined && override.imageOutputPerM !== null
                    ? { imageOutputPerM: override.imageOutputPerM }
                    : {}),
                ...(override.perImageUsd !== undefined && override.perImageUsd !== null
                    ? { perImageUsd: override.perImageUsd }
                    : {}),
                effectiveFrom: nowDate,
                source: 'manual',
                checkedOn: nowDate.toISOString().slice(0, 10),
                confidence: 'high',
                ...(override.note !== undefined && override.note !== null && override.note.trim() !== ''
                    ? { note: override.note.trim() }
                    : {}),
            };
            await applyPriceEntries([entry], auth.user.id);
            priceUpdated = true;
        }

        const at = new Date(now());
        emitOpsStatusEvent(
            {
                kind: 'catalog',
                summary: `patched ${id}${priceUpdated ? ' (price)' : ''}`,
            },
            bus
        );

        const response: ModelCatalogPatchResponse = {
            catalogVersion: modelCatalogVersion(),
            priceTableVersion: priceTableVersion(),
            model: toEntryView(updatedModel, at),
            priceUpdated,
        };
        return context.json(response);
    });
};
