/**
 * Model catalog storage and lifecycle (Phase 1.1 Sub-design B: R1 seed sync +
 * owner manual refresh).
 *
 * On startup `loadModelCatalog()` idempotently syncs code seeds (`modelConfigs`
 * menu rows + `capabilitySeedIds()` reference rows) into `model_catalog`:
 * - inserts missing models (`enabled=1` for menu models, `enabled=0` for
 *   reference-only seed models);
 * - never overwrites `enabled` on existing rows and never touches non-seed rows;
 * - merges `capabilities` at field-level provenance + `checkedOn` so fresher
 *   manual-refresh / probe / manual values are preserved, and performs zero DB
 *   writes when the row is already up to date.
 *
 * Manual refreshes write directly via `applyCapabilityUpdates()` inside one
 * transaction with `settings_audit` (`scope='model-catalog'`).
 */
import { createHash } from 'node:crypto';
import { runInTransaction } from '../db/transaction.js';
import { ModelCatalogEntryRow } from '../db/modelCatalogDTO.js';
import { writeSettingsAudit } from '../db/queries/settings-audit.js';
import {
    deriveFieldProvenance,
    emptyModelCapabilities,
    fieldProvenanceOf,
    normalizeModelCapabilities,
    type CapabilityFieldProvenance,
    type CapabilityProvenanceMap,
    type ModelCatalogCapabilities,
    type ModelCatalogModalities,
    type ModelCatalogReasoning,
    type ModelCapabilitySource,
    type PlatformLaneFingerprints,
} from '../config/model-capabilities.js';
import { capabilitySeedOf } from '../config/model-capability-seed.js';
import {
    seedModelCatalogEntries,
    setModelCatalog,
    type ModelCatalogEntry,
} from '../config/model-catalog.js';

export interface LoadModelCatalogOptions {
    /** Override seed entries in tests */
    readonly seedEntries?: readonly ModelCatalogEntry[];
}

export interface CapabilityUpdateInput {
    readonly model: string;
    readonly capabilities: ModelCatalogCapabilities;
}

export interface ApplyCapabilityUpdatesResult {
    readonly applied: number;
    readonly unchanged: number;
    readonly skipped: number;
}

const readRows = async (): Promise<ModelCatalogEntryRow[]> =>
    ModelCatalogEntryRow.findAll({ order: [['id', 'ASC']] });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Structural equality for JSON-shaped capability values (key order irrelevant) */
const deepEqual = (first: unknown, second: unknown): boolean => {
    if (first === second) return true;
    if (Array.isArray(first) || Array.isArray(second)) {
        if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) return false;
        return first.every((item, index) => deepEqual(item, second[index]));
    }
    if (!isRecord(first) || !isRecord(second)) return false;
    const firstKeys = Object.keys(first).filter((key) => first[key] !== undefined);
    const secondKeys = Object.keys(second).filter((key) => second[key] !== undefined);
    if (firstKeys.length !== secondKeys.length) return false;
    return firstKeys.every((key) => Object.hasOwn(second, key) && deepEqual(first[key], second[key]));
};

/** Parse one row's capabilities JSON through the single reader; problems only warn */
const capabilitiesOf = (json: string, modelId: string): ModelCatalogCapabilities => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch (error: unknown) {
        console.warn(
            `[catalog] ${modelId} 的 capabilities JSON 解析失败，按空能力处理：${error instanceof Error ? error.message : String(error)}`
        );
        return emptyModelCapabilities();
    }
    const normalized = normalizeModelCapabilities(parsed);
    if (normalized.warnings.length > 0) {
        console.warn(`[catalog] ${modelId} 的 capabilities 有未知值：${normalized.warnings.join('；')}`);
    }
    return normalized.capabilities;
};

const entryOfRow = (row: ModelCatalogEntryRow): ModelCatalogEntry => ({
    id: row.id,
    label: row.label,
    ...(row.platform === null ? {} : { platform: row.platform }),
    ...(row.catalogKey === null ? {} : { catalogKey: row.catalogKey }),
    enabled: row.enabled !== 0,
    capabilities: capabilitiesOf(row.capabilities, row.id),
    source: row.source === 'models-dev' || row.source === 'official' || row.source === 'catalog'
        ? row.source
        : 'manual',
    ...(row.sourceUrl === null ? {} : { sourceUrl: row.sourceUrl }),
    checkedOn: row.checkedOn,
    confidence: row.confidence === 'high' ? 'high' : row.confidence === 'low' ? 'low' : 'medium',
    ...(row.note === null ? {} : { note: row.note }),
});

interface NewCatalogRow {
    readonly id: string;
    readonly label: string;
    readonly platform: string | null;
    readonly catalogKey: string | null;
    readonly enabled: number;
    readonly capabilities: string;
    readonly source: string;
    readonly sourceUrl: string | null;
    readonly checkedOn: string;
    readonly confidence: string;
    readonly note: string | null;
}

const rowValuesOf = (entry: ModelCatalogEntry): NewCatalogRow => ({
    id: entry.id,
    label: entry.label,
    platform: entry.platform ?? null,
    catalogKey: entry.catalogKey ?? null,
    enabled: entry.enabled ? 1 : 0,
    capabilities: JSON.stringify(entry.capabilities),
    source: entry.source,
    sourceUrl: entry.sourceUrl ?? null,
    checkedOn: entry.checkedOn,
    confidence: entry.confidence,
    note: entry.note ?? null,
});

/**
 * The version the panel and /api/health report: a content hash of the rows and
 * their capabilities JSON, not a timestamp, so applying a capability update
 * moves it even on the same day.
 */
const versionOf = (rows: readonly ModelCatalogEntryRow[]): string => {
    if (rows.length === 0) return 'seed';
    const hash = createHash('sha256');
    hash.update(String(rows.length));
    for (const row of [...rows].sort((first, second) => first.id.localeCompare(second.id))) {
        hash.update(`${row.id}:${row.enabled}:${row.capabilities}\n`);
    }
    return `m${hash.digest('hex').slice(0, 12)}-${rows.length}`;
};

const withExplicitProvenance = (capabilities: ModelCatalogCapabilities): ModelCatalogCapabilities =>
    capabilities.provenance !== undefined
        ? capabilities
        : { ...capabilities, provenance: deriveFieldProvenance(capabilities) };

/**
 * Whether a code seed field should replace the database's value:
 * - local-only facts (`toolsMixing`, `nativeTools.*`) sync unless DB is `'manual'`;
 * - other fields update if missing or `'code'`-sourced in DB, or if the seed's
 *   `checkedOn` is strictly newer than the DB field's `checkedOn` and the DB
 *   field is neither `'manual'` nor `'probe'`.
 */
const shouldTakeSeedField = (
    field: string,
    dbField: CapabilityFieldProvenance | undefined,
    seedField: CapabilityFieldProvenance | undefined
): boolean => {
    if (seedField === undefined) return false;
    if (field === 'toolsMixing' || field === 'nativeTools.imageSearchGrounding') {
        return dbField?.source !== 'manual';
    }
    if (dbField === undefined || dbField.source === 'code') return true;
    if (dbField.source === 'manual' || dbField.source === 'probe') return false;
    const seedCheckedOn = seedField.checkedOn ?? '';
    const dbCheckedOn = dbField.checkedOn ?? '';
    return seedCheckedOn > dbCheckedOn;
};

/**
 * Field-level provenance merge of code seed into an existing catalog row's
 * capabilities. Returns `current` unchanged when nothing differs so steady-state
 * restarts execute zero writes.
 */
const mergeSeedCapabilities = (
    seedRaw: ModelCatalogCapabilities,
    current: ModelCatalogCapabilities
): ModelCatalogCapabilities => {
    const seed = withExplicitProvenance(seedRaw);
    if (current.schema !== 1) return seed;

    const currentProv = current.provenance ?? deriveFieldProvenance(current);
    const seedProv = seed.provenance ?? deriveFieldProvenance(seed);
    const nextProv: Record<string, CapabilityFieldProvenance | undefined> = { ...currentProv };

    const take = (field: string): boolean => {
        if (!shouldTakeSeedField(field, currentProv[field], seedProv[field])) return false;
        nextProv[field] = seedProv[field];
        return true;
    };

    const kind = take('kind') ? seed.kind : current.kind;
    const vision = take('vision') ? seed.vision : current.vision;
    const imageOutput = take('imageOutput') ? seed.imageOutput : current.imageOutput;
    const tools = take('tools') ? seed.tools : current.tools;
    const contextTokens = take('contextTokens') ? seed.contextTokens : current.contextTokens;
    const outputTokens = take('outputTokens') ? seed.outputTokens : current.outputTokens;

    const nextInput = take('modalities.input') ? seed.modalities?.input : current.modalities?.input;
    const nextOutput = take('modalities.output') ? seed.modalities?.output : current.modalities?.output;
    const modalities: ModelCatalogModalities | undefined =
        nextInput === undefined && nextOutput === undefined
            ? undefined
            : {
                  ...(nextInput === undefined ? {} : { input: nextInput }),
                  ...(nextOutput === undefined ? {} : { output: nextOutput }),
              };

    const apis = take('apis') ? seed.apis : current.apis;
    const toolsMixing = take('toolsMixing') ? seed.toolsMixing : current.toolsMixing;
    const nextImageSearchGrounding = take('nativeTools.imageSearchGrounding')
        ? seed.nativeTools?.imageSearchGrounding
        : current.nativeTools?.imageSearchGrounding;
    const nativeTools =
        nextImageSearchGrounding === undefined ? undefined : { imageSearchGrounding: nextImageSearchGrounding };

    let reasoning: ModelCatalogReasoning | undefined = current.reasoning;
    if (seed.reasoning !== undefined) {
        const takeSupported = take('reasoning.supported');
        const takeToggle = take('reasoning.toggle');
        const takeEfforts = take('reasoning.efforts');
        const takeDefaultEffort = take('reasoning.defaultEffort');
        const takeDefaultEnabled = take('reasoning.defaultEnabled');
        const anyReasoningTaken =
            takeSupported || takeToggle || takeEfforts || takeDefaultEffort || takeDefaultEnabled;
        const supported = takeSupported ? seed.reasoning.supported : (current.reasoning?.supported ?? seed.reasoning.supported);
        const toggle = takeToggle ? seed.reasoning.toggle : current.reasoning?.toggle;
        const efforts = supported
            ? (takeEfforts ? seed.reasoning.efforts : current.reasoning?.efforts)
            : [];
        const rawDefaultEffort = supported
            ? (takeDefaultEffort ? (seed.reasoning.defaultEffort ?? null) : (current.reasoning?.defaultEffort ?? null))
            : null;
        const defaultEffort =
            rawDefaultEffort !== null && efforts !== undefined && !efforts.includes(rawDefaultEffort)
                ? null
                : rawDefaultEffort;
        const defaultEnabled = supported
            ? (takeDefaultEnabled ? (seed.reasoning.defaultEnabled ?? null) : (current.reasoning?.defaultEnabled ?? null))
            : null;
        const reasoningMeta =
            anyReasoningTaken && (current.reasoning === undefined || current.reasoning.source === 'code')
                ? {
                      ...(seed.reasoning.source === undefined ? {} : { source: seed.reasoning.source }),
                      ...(seed.reasoning.checkedOn === undefined ? {} : { checkedOn: seed.reasoning.checkedOn }),
                      ...(seed.reasoning.confidence === undefined ? {} : { confidence: seed.reasoning.confidence }),
                  }
                : {
                      ...(current.reasoning?.source === undefined ? {} : { source: current.reasoning.source }),
                      ...(current.reasoning?.checkedOn === undefined ? {} : { checkedOn: current.reasoning.checkedOn }),
                      ...(current.reasoning?.confidence === undefined ? {} : { confidence: current.reasoning.confidence }),
                  };
        reasoning = {
            supported,
            ...(toggle === undefined ? {} : { toggle }),
            ...(efforts === undefined ? {} : { efforts }),
            defaultEffort,
            defaultEnabled,
            ...reasoningMeta,
        };
    }

    const merged: ModelCatalogCapabilities = {
        schema: 1,
        kind,
        vision,
        imageOutput,
        tools,
        reasoningEffort: reasoning?.efforts ?? current.reasoningEffort,
        contextTokens,
        outputTokens,
        ...(modalities === undefined ? {} : { modalities }),
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(apis === undefined ? {} : { apis }),
        ...(toolsMixing === undefined ? {} : { toolsMixing }),
        ...(nativeTools === undefined ? {} : { nativeTools }),
        ...(current.source === undefined
            ? seed.source === undefined
                ? {}
                : { source: seed.source }
            : { source: current.source }),
        ...(current.checkedOn === undefined
            ? seed.checkedOn === undefined
                ? {}
                : { checkedOn: seed.checkedOn }
            : { checkedOn: current.checkedOn }),
        ...(current.confidence === undefined
            ? seed.confidence === undefined
                ? {}
                : { confidence: seed.confidence }
            : { confidence: current.confidence }),
        provenance: nextProv,
        ...(current.laneFingerprints === undefined ? {} : { laneFingerprints: current.laneFingerprints }),
    };

    // Preserve exact provenance shape when existing row omitted explicit map and nothing semantic moved.
    if (current.provenance === undefined) {
        const currentWithDerived: ModelCatalogCapabilities = { ...current, provenance: currentProv };
        if (deepEqual(merged, currentWithDerived)) return current;
    }
    return merged;
};

/**
 * R1 idempotent startup sync:
 * - inserts missing menu models (`seedModelCatalogEntries()`) into `model_catalog`;
 * - for any existing row that has a code seed (menu row or existing reference
 *   row), merges updated seed capabilities without touching `enabled`, non-seed
 *   rows, or fresher manual/probe/manual-refresh fields;
 * - performs zero DB writes at steady state.
 */
export const syncSeedCatalog = async (
    seeds?: readonly ModelCatalogEntry[]
): Promise<number> => {
    const menuSeeds = seeds ?? seedModelCatalogEntries();
    const menuSeedById = new Map(menuSeeds.map((entry) => [entry.id, entry]));
    const existingRows = await readRows();
    const existingById = new Map(existingRows.map((row) => [row.id, row]));

    const toCreate: NewCatalogRow[] = [];
    const toUpdate: { readonly row: ModelCatalogEntryRow; readonly capabilities: string }[] = [];

    for (const seed of menuSeeds) {
        if (!existingById.has(seed.id)) {
            toCreate.push(rowValuesOf(seed));
        }
    }

    for (const existing of existingRows) {
        const seedCaps =
            menuSeedById.get(existing.id)?.capabilities ??
            (seeds === undefined ? capabilitySeedOf(existing.id) : null);
        if (seedCaps === null) continue;
        const current = capabilitiesOf(existing.capabilities, existing.id);
        const merged = mergeSeedCapabilities(seedCaps, current);
        if (deepEqual(merged, current)) continue;
        toUpdate.push({ row: existing, capabilities: JSON.stringify(merged) });
    }

    const totalChanges = toCreate.length + toUpdate.length;
    if (totalChanges === 0) return 0;

    await runInTransaction(async (transaction) => {
        if (toCreate.length > 0) {
            await ModelCatalogEntryRow.bulkCreate(toCreate, { transaction });
        }
        for (const item of toUpdate) {
            await item.row.update({ capabilities: item.capabilities }, { transaction });
        }
    });
    console.log(
        `[catalog] synced seed catalog (+${toCreate.length} inserted, ${toUpdate.length} updated)`
    );
    return totalChanges;
};

/**
 * Load the catalog into the in-memory registry after idempotently syncing seed
 * rows. Never throws: on failure the registry keeps the built-in fallback.
 */
export const loadModelCatalog = async (options: LoadModelCatalogOptions = {}): Promise<void> => {
    try {
        await syncSeedCatalog(options.seedEntries);
        const rows = await readRows();
        setModelCatalog(rows.map(entryOfRow), versionOf(rows));
        console.log(`[catalog] loaded ${rows.length} models`);
    } catch (error: unknown) {
        console.error('[catalog] loading the model catalog failed, using the built-in menu:', error);
    }
};

/** Every row, enabled or not (the panel's inventory list) */
export const listCatalogRows = async (): Promise<readonly ModelCatalogEntry[]> =>
    (await readRows()).map(entryOfRow);

export const findCatalogRow = async (id: string): Promise<ModelCatalogEntry | null> => {
    const row = await ModelCatalogEntryRow.findByPk(id);
    return row === null ? null : entryOfRow(row);
};

// ---------------------------------------------------------------------------
// Direct manual-refresh capability updates (provenance-guarded, audited)
// ---------------------------------------------------------------------------

/** Locally maintained sources that upstream manual refreshes must not overwrite */
const isProtectedLocalSource = (source: ModelCapabilitySource | undefined): boolean =>
    source === 'manual' || source === 'official' || source === 'probe';

const mergedFieldProvenance = (
    incoming: ModelCatalogCapabilities,
    current: ModelCatalogCapabilities
): CapabilityProvenanceMap | undefined => {
    if (incoming.provenance === undefined && current.provenance === undefined) return undefined;
    const base = current.provenance ?? deriveFieldProvenance(current);
    const next: Record<string, CapabilityFieldProvenance | undefined> = { ...base };
    for (const [field, entry] of Object.entries(incoming.provenance ?? {})) {
        if (entry === undefined) continue;
        if (isProtectedLocalSource(base[field]?.source) && !isProtectedLocalSource(entry.source)) {
            continue;
        }
        next[field] = entry;
    }
    return next;
};

const mergedLaneFingerprints = (
    incoming: ModelCatalogCapabilities,
    current: ModelCatalogCapabilities
): PlatformLaneFingerprints | undefined => {
    if (incoming.laneFingerprints === undefined && current.laneFingerprints === undefined) return undefined;
    return {
        ...current.laneFingerprints,
        ...incoming.laneFingerprints,
    };
};

/**
 * Merge a compiled upstream capability update onto the current row while
 * preserving locally maintained fields (`manual`/`official`/`probe`) and
 * seed-only local facts (`toolsMixing`, `nativeTools`).
 */
const mergeUpdatedCapabilities = (
    incoming: ModelCatalogCapabilities,
    current: ModelCatalogCapabilities
): ModelCatalogCapabilities => {
    const provenance = mergedFieldProvenance(incoming, current);
    const laneFingerprints = mergedLaneFingerprints(incoming, current);
    const isReasoningProtected =
        current.provenance === undefined
            ? isProtectedLocalSource(current.reasoning?.source)
            : isProtectedLocalSource(fieldProvenanceOf(current, 'reasoning.efforts')?.source);
    const reasoning = isReasoningProtected ? current.reasoning : (incoming.reasoning ?? current.reasoning);
    if (isProtectedLocalSource(current.source) && current.provenance === undefined) {
        const keptEfforts = reasoning?.efforts ?? current.reasoningEffort;
        return {
            ...current,
            schema: 1,
            reasoningEffort: keptEfforts,
            ...(reasoning === undefined ? {} : { reasoning }),
            ...(provenance === undefined ? {} : { provenance }),
            ...(laneFingerprints === undefined ? {} : { laneFingerprints }),
        };
    }
    const toolsMixing = current.toolsMixing ?? incoming.toolsMixing;
    const nativeTools = current.nativeTools ?? incoming.nativeTools;
    return {
        ...incoming,
        schema: 1,
        ...(toolsMixing === undefined ? {} : { toolsMixing }),
        ...(nativeTools === undefined ? {} : { nativeTools }),
        ...(reasoning === undefined ? {} : { reasoning }),
        reasoningEffort: reasoning?.efforts ?? incoming.reasoningEffort,
        ...(provenance === undefined ? {} : { provenance }),
        ...(laneFingerprints === undefined ? {} : { laneFingerprints }),
    };
};

/**
 * Apply manual-refresh capability updates directly to `model_catalog`, keeping
 * protected local provenance and local-only facts intact, writing one
 * `settings_audit` entry per changed row, and reloading the in-memory catalog.
 */
export const applyCapabilityUpdates = async (
    updates: readonly CapabilityUpdateInput[],
    actorId: number
): Promise<ApplyCapabilityUpdatesResult> => {
    if (updates.length === 0) return { applied: 0, unchanged: 0, skipped: 0 };
    let applied = 0;
    let unchanged = 0;
    let skipped = 0;

    await runInTransaction(async (transaction) => {
        for (const update of updates) {
            if (update.capabilities.schema !== 1) {
                throw new Error(`capability update for ${update.model} payload is not schema-1 JSON`);
            }
            const catalogRow = await ModelCatalogEntryRow.findByPk(update.model, { transaction });
            if (catalogRow === null) {
                skipped += 1;
                continue;
            }
            const oldValue = catalogRow.capabilities;
            const current = capabilitiesOf(oldValue, catalogRow.id);
            const merged = mergeUpdatedCapabilities(update.capabilities, current);
            if (deepEqual(merged, current)) {
                unchanged += 1;
                continue;
            }
            const newValue = JSON.stringify(merged);
            await catalogRow.update({ capabilities: newValue }, { transaction });
            await writeSettingsAudit(
                {
                    actorId,
                    scope: 'model-catalog',
                    key: `${catalogRow.id}:capabilities`,
                    oldValue,
                    newValue,
                },
                { transaction }
            );
            applied += 1;
        }
    });

    if (applied > 0) await loadModelCatalog();
    return { applied, unchanged, skipped };
};

export interface PatchCatalogEntryInput {
    readonly id: string;
    readonly actorId: number;
    readonly enabled?: boolean;
    readonly note?: string | null;
}

/**
 * Owner manual override on one `model_catalog` row (`enabled` toggle and/or
 * optional `note`), audited in `settings_audit` (`scope='model-catalog'`) and
 * immediately reloaded into the in-memory catalog. Returns `null` when the id
 * does not exist.
 */
export const patchCatalogEntry = async (
    input: PatchCatalogEntryInput
): Promise<ModelCatalogEntry | null> => {
    let changed = false;
    let updated: ModelCatalogEntry | null = null;

    await runInTransaction(async (transaction) => {
        const row = await ModelCatalogEntryRow.findByPk(input.id, { transaction });
        if (row === null) return;

        const updates: { enabled?: number; note?: string | null } = {};
        if (input.enabled !== undefined) {
            const nextEnabled = input.enabled ? 1 : 0;
            if (row.enabled !== nextEnabled) {
                updates.enabled = nextEnabled;
                await writeSettingsAudit(
                    {
                        actorId: input.actorId,
                        scope: 'model-catalog',
                        key: `${row.id}:enabled`,
                        oldValue: String(row.enabled !== 0),
                        newValue: String(input.enabled),
                    },
                    { transaction }
                );
                changed = true;
            }
        }
        if (input.note !== undefined) {
            const nextNote = input.note === null || input.note.trim() === '' ? null : input.note.trim();
            if (row.note !== nextNote) {
                updates.note = nextNote;
                await writeSettingsAudit(
                    {
                        actorId: input.actorId,
                        scope: 'model-catalog',
                        key: `${row.id}:note`,
                        oldValue: row.note,
                        newValue: nextNote,
                    },
                    { transaction }
                );
                changed = true;
            }
        }

        if (changed) {
            await row.update(updates, { transaction });
        }
        updated = entryOfRow(row);
    });

    if (changed) {
        await loadModelCatalog();
    }
    return updated;
};
