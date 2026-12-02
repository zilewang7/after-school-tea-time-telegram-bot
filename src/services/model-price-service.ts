/**
 * Price table storage and lifecycle (Phase 1.1 Sub-design B: R1 seed sync +
 * owner manual refresh).
 *
 * The table lives in SQLite (`model_price_entries`), rows are append-only and
 * carry exclusive UTC windows. On startup `loadModelPrices()` idempotently
 * syncs the code seed (`src/config/model-pricing.ts`) into SQLite without
 * overwriting historical billing windows or fresher manual-refresh rows.
 * On-demand manual refreshes write through `applyPriceEntries()`, keeping
 * windows disjoint and auditing every change in `settings_audit` (scope
 * 'pricing').
 */
import { QueryTypes, type Transaction } from '@sequelize/core';
import { sequelize } from '../db/config.js';
import { ModelPriceEntry, isPriceConfidence, isPriceSource } from '../db/modelPriceDTO.js';
import { writeSettingsAudit } from '../db/queries/settings-audit.js';
import { isJsonObject } from '../shared/json-object.js';
import {
    allPriceEntries,
    findPriceAt,
    priceTableVersion,
    seedPriceEntries,
    setPriceEntries,
    type PriceEntry,
    type PriceSource,
    type PriceTier,
} from '../config/model-pricing.js';

/** One price origin the panel shows, with the newest date it was checked */
export interface PriceSourceMeta {
    readonly kind: PriceSource;
    readonly checkedOn: string;
}

/** A price window that starts (or ends) within the next days */
export interface NextPriceChange {
    readonly model: string;
    readonly tier: PriceTier;
    /** ISO instant of the change */
    readonly at: string;
    /** One line, e.g. `标准价 2.00/0.10/10.00 → 4.00/0.20/20.00` */
    readonly summary: string;
}

/** Metadata the panel and `/pricing status` read */
export interface PriceTableMeta {
    readonly version: string;
    /** The oldest checkedOn in the table; null for an empty table */
    readonly checkedOn: string | null;
    readonly sources: readonly PriceSourceMeta[];
    readonly nextChanges: readonly NextPriceChange[];
    /** Models seen in the last 30 days of replies that still have no row */
    readonly unpricedModels: readonly string[];
}

export interface LoadModelPricesOptions {
    /** Override seed rows in tests */
    readonly seedEntries?: readonly PriceEntry[];
}

export interface ApplyPriceEntriesResult {
    readonly applied: number;
}

const OPEN_END = Number.POSITIVE_INFINITY;

const isoOrNull = (date: Date | null | undefined): string | null =>
    date === undefined || date === null ? null : date.toISOString();

const isSeedOwnedSource = (source: string): boolean => source === 'manual' || source === 'seed';

const entryOfRow = (row: ModelPriceEntry): PriceEntry => ({
    model: row.model,
    tier: row.tier === 'priority' ? 'priority' : 'standard',
    inputPerM: row.inputPerM,
    cachedInputPerM: row.cachedInputPerM,
    outputPerM: row.outputPerM,
    ...(row.cacheWritePerM === null ? {} : { cacheWritePerM: row.cacheWritePerM }),
    ...(row.imageOutputPerM === null ? {} : { imageOutputPerM: row.imageOutputPerM }),
    ...(row.perImageUsd === null ? {} : { perImageUsd: row.perImageUsd }),
    effectiveFrom: row.effectiveFrom,
    ...(row.effectiveTo === null ? {} : { effectiveTo: row.effectiveTo }),
    source: isPriceSource(row.source) ? row.source : 'manual',
    ...(row.sourceUrl === null ? {} : { sourceUrl: row.sourceUrl }),
    checkedOn: row.checkedOn,
    confidence: isPriceConfidence(row.confidence) ? row.confidence : 'low',
    ...(row.note === null ? {} : { note: row.note }),
});

/** The values a row stores for one entry, in the DTO's shape */
interface NewPriceRow {
    readonly model: string;
    readonly tier: string;
    readonly inputPerM: number;
    readonly cachedInputPerM: number;
    readonly cacheWritePerM: number | null;
    readonly outputPerM: number;
    readonly imageOutputPerM: number | null;
    readonly perImageUsd: number | null;
    readonly effectiveFrom: Date;
    readonly effectiveTo: Date | null;
    readonly source: string;
    readonly sourceUrl: string | null;
    readonly checkedOn: string;
    readonly confidence: string;
    readonly note: string | null;
}

const rowValuesOf = (entry: PriceEntry): NewPriceRow => ({
    model: entry.model,
    tier: entry.tier,
    inputPerM: entry.inputPerM,
    cachedInputPerM: entry.cachedInputPerM,
    cacheWritePerM: entry.cacheWritePerM ?? null,
    outputPerM: entry.outputPerM,
    imageOutputPerM: entry.imageOutputPerM ?? null,
    perImageUsd: entry.perImageUsd ?? null,
    effectiveFrom: entry.effectiveFrom,
    effectiveTo: entry.effectiveTo ?? null,
    source: entry.source,
    sourceUrl: entry.sourceUrl ?? null,
    checkedOn: entry.checkedOn,
    confidence: entry.confidence,
    note: entry.note ?? null,
});

const serializeEntry = (entry: PriceEntry): string =>
    JSON.stringify({
        ...entry,
        effectiveFrom: entry.effectiveFrom.toISOString(),
        effectiveTo: isoOrNull(entry.effectiveTo),
    });

/** pYYYYMMDD-<rows>: stable enough to show, changes whenever the table does */
const versionOf = (rows: readonly ModelPriceEntry[]): string => {
    if (rows.length === 0) return 'seed';
    const newest = rows.reduce(
        (latest, row) => (row.updatedAt.getTime() > latest.getTime() ? row.updatedAt : latest),
        rows[0]!.updatedAt
    );
    const stamp = newest.toISOString().slice(0, 10).replace(/-/g, '');
    return `p${stamp}-${rows.length}`;
};

let loadedSources: readonly PriceSourceMeta[] = [];

const sourcesOf = (entries: readonly PriceEntry[]): readonly PriceSourceMeta[] => {
    const newest = new Map<PriceSource, string>();
    for (const entry of entries) {
        const current = newest.get(entry.source);
        if (current === undefined || entry.checkedOn > current) newest.set(entry.source, entry.checkedOn);
    }
    return [...newest.entries()]
        .map(([kind, checkedOn]) => ({ kind, checkedOn }))
        .sort((first, second) => first.kind.localeCompare(second.kind));
};

const readRows = async (): Promise<ModelPriceEntry[]> =>
    ModelPriceEntry.findAll({
        order: [
            ['model', 'ASC'],
            ['tier', 'ASC'],
            ['effectiveFrom', 'ASC'],
        ],
    });

/**
 * Write one row into the table, keeping the windows disjoint:
 * a row starting before it is closed at its start, rows covered by it are
 * removed, a row with the same start is replaced. Runs inside the caller's
 * transaction.
 */
const applyEntry = async (entry: PriceEntry, transaction: Transaction): Promise<void> => {
    const existing = await ModelPriceEntry.findAll({
        where: { model: entry.model, tier: entry.tier },
        order: [['effectiveFrom', 'ASC']],
        transaction,
    });
    const newFrom = entry.effectiveFrom.getTime();
    const newTo = entry.effectiveTo?.getTime() ?? OPEN_END;
    for (const row of existing) {
        const rowFrom = row.effectiveFrom.getTime();
        const rowTo = row.effectiveTo?.getTime() ?? OPEN_END;
        if (!(rowFrom < newTo && newFrom < rowTo)) continue;
        if (rowFrom === newFrom) {
            if (rowTo > newTo && entry.effectiveTo !== undefined) {
                await ModelPriceEntry.create(
                    { ...rowValuesOf(entryOfRow(row)), effectiveFrom: entry.effectiveTo, effectiveTo: row.effectiveTo },
                    { transaction }
                );
            }
            await row.update(rowValuesOf(entry), { transaction });
            return;
        }
        if (rowFrom < newFrom) {
            await row.update({ effectiveTo: entry.effectiveFrom }, { transaction });
            if (rowTo > newTo && entry.effectiveTo !== undefined) {
                await ModelPriceEntry.create(
                    {
                        ...rowValuesOf(entryOfRow(row)),
                        effectiveFrom: entry.effectiveTo,
                        effectiveTo: row.effectiveTo,
                    },
                    { transaction }
                );
            }
            continue;
        }
        if (rowTo <= newTo) {
            await row.destroy({ transaction });
            continue;
        }
        // Row starts inside the new window but outlives it: keep its tail only.
        if (entry.effectiveTo === undefined) {
            await row.destroy({ transaction });
        } else {
            await row.update({ effectiveFrom: entry.effectiveTo }, { transaction });
        }
    }
    await ModelPriceEntry.create(rowValuesOf(entry), { transaction });
};

/** Compare stored values against a seed entry without looking at `effectiveTo` */
const rowDiffersFromSeed = (row: ModelPriceEntry, seed: PriceEntry): boolean => {
    const target = rowValuesOf(seed);
    return (
        row.inputPerM !== target.inputPerM ||
        row.cachedInputPerM !== target.cachedInputPerM ||
        row.cacheWritePerM !== target.cacheWritePerM ||
        row.outputPerM !== target.outputPerM ||
        row.imageOutputPerM !== target.imageOutputPerM ||
        row.perImageUsd !== target.perImageUsd ||
        row.source !== target.source ||
        row.sourceUrl !== target.sourceUrl ||
        row.checkedOn !== target.checkedOn ||
        row.confidence !== target.confidence ||
        row.note !== target.note
    );
};

/** True when a fresher manual-refresh row already covers or supersedes `seed` */
const shadowedByFresherRefresh = (existingRows: readonly ModelPriceEntry[], seed: PriceEntry): boolean => {
    const seedFrom = seed.effectiveFrom.getTime();
    const seedTo = seed.effectiveTo?.getTime() ?? OPEN_END;
    return existingRows.some((row) => {
        if (isSeedOwnedSource(row.source)) return false;
        if (row.checkedOn <= seed.checkedOn) return false;
        const rowFrom = row.effectiveFrom.getTime();
        const rowTo = row.effectiveTo?.getTime() ?? OPEN_END;
        return rowFrom >= seedFrom || (rowFrom < seedTo && seedFrom < rowTo);
    });
};

interface SeedPricePlan {
    readonly bulkInsert: NewPriceRow[];
    readonly inPlaceUpdates: { readonly row: ModelPriceEntry; readonly seed: PriceEntry }[];
    readonly applyWindows: PriceEntry[];
}

const planSeedPriceSync = (
    seeds: readonly PriceEntry[],
    existing: readonly ModelPriceEntry[]
): SeedPricePlan => {
    const existingByKey = new Map<string, ModelPriceEntry[]>();
    for (const row of existing) {
        const key = `${row.model}|${row.tier}`;
        const list = existingByKey.get(key) ?? [];
        list.push(row);
        existingByKey.set(key, list);
    }
    const seedsByKey = new Map<string, PriceEntry[]>();
    for (const entry of seeds) {
        const key = `${entry.model}|${entry.tier}`;
        const list = seedsByKey.get(key) ?? [];
        list.push(entry);
        seedsByKey.set(key, list);
    }

    const bulkInsert: NewPriceRow[] = [];
    const inPlaceUpdates: { readonly row: ModelPriceEntry; readonly seed: PriceEntry }[] = [];
    const applyWindows: PriceEntry[] = [];

    for (const [key, seedGroup] of seedsByKey) {
        const sortedSeeds = [...seedGroup].sort(
            (first, second) => first.effectiveFrom.getTime() - second.effectiveFrom.getTime()
        );
        const existingGroup = existingByKey.get(key) ?? [];
        if (existingGroup.length === 0) {
            for (const entry of sortedSeeds) bulkInsert.push(rowValuesOf(entry));
            continue;
        }
        for (const seed of sortedSeeds) {
            const exact = existingGroup.find(
                (row) => row.effectiveFrom.getTime() === seed.effectiveFrom.getTime()
            );
            if (exact !== undefined) {
                if (isSeedOwnedSource(exact.source)) {
                    if (seed.checkedOn >= exact.checkedOn && rowDiffersFromSeed(exact, seed)) {
                        inPlaceUpdates.push({ row: exact, seed });
                    }
                } else if (seed.checkedOn > exact.checkedOn && rowDiffersFromSeed(exact, seed)) {
                    inPlaceUpdates.push({ row: exact, seed });
                }
                continue;
            }
            if (!shadowedByFresherRefresh(existingGroup, seed)) {
                applyWindows.push(seed);
            }
        }
    }
    return { bulkInsert, inPlaceUpdates, applyWindows };
};

/**
 * R1 idempotent startup sync: insert new seed windows, update changed seed rows
 * in place without touching `effectiveTo` (preserves historical billing splits),
 * and apply newly added seed windows without clobbering fresher manual-refresh
 * rows. Performs zero writes when the database is already in sync.
 */
export const syncSeedPrices = async (
    seeds: readonly PriceEntry[] = seedPriceEntries()
): Promise<number> => {
    const existing = await readRows();
    const plan = planSeedPriceSync(seeds, existing);
    const totalChanges =
        plan.bulkInsert.length + plan.inPlaceUpdates.length + plan.applyWindows.length;
    if (totalChanges === 0) return 0;

    await sequelize.transaction(async (transaction) => {
        if (plan.bulkInsert.length > 0) {
            await ModelPriceEntry.bulkCreate(plan.bulkInsert, { transaction });
        }
        for (const { row, seed } of plan.inPlaceUpdates) {
            const target = rowValuesOf(seed);
            // Never overwrite `effectiveTo`: a later window may have closed this row.
            await row.update(
                {
                    inputPerM: target.inputPerM,
                    cachedInputPerM: target.cachedInputPerM,
                    cacheWritePerM: target.cacheWritePerM,
                    outputPerM: target.outputPerM,
                    imageOutputPerM: target.imageOutputPerM,
                    perImageUsd: target.perImageUsd,
                    source: target.source,
                    sourceUrl: target.sourceUrl,
                    checkedOn: target.checkedOn,
                    confidence: target.confidence,
                    note: target.note,
                },
                { transaction }
            );
        }
        for (const entry of plan.applyWindows) {
            await applyEntry(entry, transaction);
        }
    });
    console.log(
        `[pricing] synced seed prices (+${plan.bulkInsert.length} inserted, ${plan.inPlaceUpdates.length} updated, ${plan.applyWindows.length} windows applied)`
    );
    return totalChanges;
};

/**
 * Load the table into the in-memory registry after idempotently syncing seed
 * rows. Never throws: on a failure the registry keeps the built-in seed.
 */
export const loadModelPrices = async (options: LoadModelPricesOptions = {}): Promise<void> => {
    try {
        await syncSeedPrices(options.seedEntries);
        const rows = await readRows();
        const entries = rows.map(entryOfRow);
        setPriceEntries(entries, versionOf(rows));
        loadedSources = sourcesOf(entries);
        console.log(`[pricing] loaded ${entries.length} rows (${priceTableVersion()})`);
    } catch (error: unknown) {
        console.error('[pricing] loading the price table failed, using the built-in rows:', error);
    }
};

/** Every row in force, oldest window first */
export const currentPriceRows = async (): Promise<readonly PriceEntry[]> => (await readRows()).map(entryOfRow);

const formatPrice = (price: { inputPerM: number; cachedInputPerM: number; outputPerM: number }): string =>
    `${price.inputPerM}/${price.cachedInputPerM}/${price.outputPerM}`;

const tierLabel = (tier: PriceTier): string => (tier === 'priority' ? 'priority' : '标准价');

/** Windows starting (or ending) within `days`, with the change in one line */
export const nextPriceChangesOf = (now: Date, days = 30): readonly NextPriceChange[] => {
    const until = new Date(now.getTime() + days * 24 * 3600 * 1000);
    return allCurrentEntries()
        .flatMap((entry) => {
            const from = entry.effectiveFrom.getTime();
            if (from <= now.getTime() || from > until.getTime()) return [];
            const previous = findPriceAt(entry.model, new Date(from - 1));
            const before = previous === null ? '未定价' : formatPrice(previous);
            return [
                {
                    model: entry.model,
                    tier: entry.tier,
                    at: entry.effectiveFrom.toISOString(),
                    summary: `${tierLabel(entry.tier)} ${before} → ${formatPrice(entry)}`,
                },
            ];
        })
        .sort((first, second) => first.at.localeCompare(second.at));
};

/** Every row of the registry */
export const allCurrentEntries = (): readonly PriceEntry[] => allPriceEntries();

const unpricedModelsSince = async (since: Date): Promise<readonly string[]> => {
    const rows: unknown[] = await sequelize.query(
        'SELECT DISTINCT model FROM reply_metrics WHERE startedAt >= :since',
        { replacements: { since }, type: QueryTypes.SELECT }
    );
    const seen = rows.flatMap((row) => {
        const model = isJsonObject(row) ? row.model : undefined;
        return typeof model === 'string' ? [model] : [];
    });
    const now = new Date();
    return seen
        .filter((model) => findPriceAt(model, now) === null)
        .sort((first, second) => first.localeCompare(second));
};

/** Everything the panel's pricing block shows (one DB round trip for unpriced) */
export const loadPriceTableMeta = async (now: Date): Promise<PriceTableMeta> => {
    const entries = allCurrentEntries();
    const checkedOn =
        entries.length === 0
            ? null
            : entries.reduce(
                  (oldest, entry) => (entry.checkedOn < oldest ? entry.checkedOn : oldest),
                  entries[0]!.checkedOn
              );
    const unpricedModels = await unpricedModelsSince(new Date(now.getTime() - 30 * 24 * 3600 * 1000));
    return {
        version: priceTableVersion(),
        checkedOn,
        sources: loadedSources.length === 0 ? sourcesOf(entries) : loadedSources,
        nextChanges: nextPriceChangesOf(now),
        unpricedModels,
    };
};

const baselineEntryFor = (
    rows: readonly PriceEntry[],
    model: string,
    tier: PriceTier,
    at: Date
): PriceEntry | null => {
    const instant = at.getTime();
    let found: PriceEntry | null = null;
    for (const row of rows) {
        if (row.model !== model || row.tier !== tier) continue;
        if (row.effectiveFrom.getTime() > instant) continue;
        if (row.effectiveTo !== undefined && row.effectiveTo.getTime() <= instant) continue;
        if (found === null || row.effectiveFrom.getTime() > found.effectiveFrom.getTime()) found = row;
    }
    return found;
};

/**
 * Apply manual-refresh price entries directly into `model_price_entries`: keeps
 * windows disjoint via `applyEntry`, records each change in `settings_audit`
 * (`scope='pricing'`), and reloads the in-memory registry.
 */
export const applyPriceEntries = async (
    entries: readonly PriceEntry[],
    actorId: number
): Promise<ApplyPriceEntriesResult> => {
    if (entries.length === 0) return { applied: 0 };
    const snapshot = allCurrentEntries();
    await sequelize.transaction(async (transaction) => {
        for (const entry of entries) {
            const baseline = baselineEntryFor(snapshot, entry.model, entry.tier, entry.effectiveFrom);
            await applyEntry(entry, transaction);
            await writeSettingsAudit(
                {
                    actorId,
                    scope: 'pricing',
                    key: `${entry.model}:${entry.tier}`,
                    oldValue: baseline === null ? null : serializeEntry(baseline),
                    newValue: serializeEntry(entry),
                },
                { transaction }
            );
        }
    });
    await loadModelPrices();
    return { applied: entries.length };
};
