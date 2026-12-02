/**
 * Offline cases for the SQLite price table and model catalog (Phase 1.1
 * Sub-design B): R1 startup idempotent seed upsert, non-clobbering coexistence
 * with fresher manual-refresh / probe / manual rows, steady-state zero writes,
 * direct audited `applyPriceEntries` / `applyCapabilityUpdates`, scheduled
 * windows, and one-off historical migration idempotency.
 *
 * Run: npx tsx scripts/offline/price-table.mts
 */
import { setupOfflineDb, expect, reportResults, runCase, type CaseResult } from './harness.mts';

await setupOfflineDb();
const pricing = await import('../../src/config/model-pricing.js');
const service = await import('../../src/services/model-price-service.js');
const { ModelPriceEntry } = await import('../../src/db/modelPriceDTO.js');
const { SettingsAudit } = await import('../../src/db/settingsAuditDTO.js');
const { ModelCatalogEntryRow } = await import('../../src/db/modelCatalogDTO.js');
const {
    backfillCatalogCapabilities,
    backfillCatalogLabels,
    backfillCatalogSeedsOnly,
    backfillCatalogSuperseded,
} = await import('../../src/db/schema-migrations.js');
const { modelCatalogVersion, seedModelCatalogEntries } = await import('../../src/config/model-catalog.js');
const { modelConfigs } = await import('../../src/config/models.js');
const catalogService = await import('../../src/services/model-catalog-service.js');
const { sequelize } = await import('../../src/db/config.js');

const at = (iso: string): Date => new Date(iso);
const results: CaseResult[] = [];

const entry = (
    over: Partial<import('../../src/config/model-pricing.js').PriceEntry> & { model: string }
): import('../../src/config/model-pricing.js').PriceEntry => ({
    tier: 'standard',
    inputPerM: 1,
    cachedInputPerM: 0.1,
    outputPerM: 2,
    effectiveFrom: at('2026-11-13T00:00:00Z'),
    source: 'models-dev',
    sourceUrl: 'https://example.test/pricing',
    checkedOn: '2026-11-13',
    confidence: 'high',
    ...over,
});

results.push(
    await runCase('the one-off cleanup drops models the first catalog watch auto-added', async () => {
        const now = new Date();
        await service.loadModelPrices();
        await catalogService.loadModelCatalog();
        await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261113_catalog_legacy_cleanup'");
        await ModelCatalogEntryRow.create({
            id: 'gpt-4o',
            label: 'gpt-4o',
            enabled: 1,
            capabilities: '{}',
            source: 'models-dev',
            sourceUrl: 'https://example.test/models-dev',
            checkedOn: '2026-11-13',
            confidence: 'medium',
            note: 'auto-added by the price watcher',
            createdAt: now,
            updatedAt: now,
        });
        await ModelPriceEntry.create({
            model: 'gpt-4o',
            tier: 'standard',
            inputPerM: 2.5,
            cachedInputPerM: 1.25,
            cacheWritePerM: null,
            outputPerM: 10,
            imageOutputPerM: null,
            perImageUsd: null,
            effectiveFrom: new Date('2026-11-13T00:00:00Z'),
            effectiveTo: null,
            source: 'models-dev',
            sourceUrl: 'https://example.test/models-dev',
            checkedOn: '2026-11-13',
            confidence: 'medium',
            note: null,
        });
        await backfillCatalogSeedsOnly();
        expect(
            (await ModelCatalogEntryRow.findByPk('gpt-4o')) === null,
            'the auto-added catalog row is gone'
        );
        expect((await ModelPriceEntry.count({ where: { model: 'gpt-4o' } })) === 0, 'the auto-added price row is gone');
        const afterCleanup = await ModelCatalogEntryRow.count();
        expect(
            afterCleanup >= modelConfigs.length,
            `the catalog keeps at least the seeded menu (${afterCleanup} rows, ${modelConfigs.length} menu seeds)`
        );
        // Recorded once: a second pass changes nothing
        await ModelCatalogEntryRow.create({
            id: 'gpt-5.2',
            label: 'gpt-5.2',
            enabled: 1,
            capabilities: '{}',
            source: 'models-dev',
            checkedOn: '2026-11-13',
            confidence: 'medium',
            note: null,
            createdAt: now,
            updatedAt: now,
        });
        await backfillCatalogSeedsOnly();
        expect((await ModelCatalogEntryRow.count()) === afterCleanup + 1, 'the cleanup runs exactly once');
        await ModelCatalogEntryRow.destroy({ where: { id: 'gpt-5.2' } });
    })
);

results.push(
    await runCase('the label backfill renames old seeded labels only', async () => {
        await catalogService.loadModelCatalog();
        await ModelCatalogEntryRow.update({ label: 'gpt-6-sol' }, { where: { id: 'gpt-6-sol' } });
        await ModelCatalogEntryRow.update(
            { label: 'grok-4.20-multi-agent' },
            { where: { id: 'grok-4.20-multi-agent-0309' } }
        );
        await ModelCatalogEntryRow.update({ label: '我的自定义名字' }, { where: { id: 'gemini-4-carbon' } });
        const nameOf = (id: string): string => modelConfigs.find((model) => model.id === id)?.name ?? id;
        await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261113_catalog_labels'");
        await backfillCatalogLabels();
        const renamed = await ModelCatalogEntryRow.findByPk('gpt-6-sol');
        expect(renamed?.label === nameOf('gpt-6-sol'), `the id label becomes the display name (got ${renamed?.label})`);
        expect(nameOf('gpt-6-sol') === 'GPT-6 Sol', 'the seed label is the catalog display name');
        const renamedOldName = await ModelCatalogEntryRow.findByPk('grok-4.20-multi-agent-0309');
        expect(
            renamedOldName?.label === 'Grok 4.20 Multi-Agent',
            `the old non-id label is renamed too (got ${renamedOldName?.label})`
        );
        const edited = await ModelCatalogEntryRow.findByPk('gemini-4-carbon');
        expect(edited?.label === '我的自定义名字', 'an edited label is never overwritten');
        await ModelCatalogEntryRow.update({ label: 'gpt-6-sol' }, { where: { id: 'gpt-6-sol' } });
        await backfillCatalogLabels();
        const kept = await ModelCatalogEntryRow.findByPk('gpt-6-sol');
        expect(kept?.label === 'gpt-6-sol', 'the backfill runs exactly once');
    })
);

results.push(
    await runCase('the superseded cleanup retires older versions once', async () => {
        await catalogService.loadModelCatalog();
        const now = new Date();
        await ModelCatalogEntryRow.create({
            id: 'gpt-6.1-sol',
            label: 'GPT-6.1 Sol',
            enabled: 1,
            capabilities: '{}',
            platform: 'openai',
            catalogKey: 'openai/gpt-6.1-sol',
            source: 'models-dev',
            checkedOn: '2026-11-13',
            confidence: 'medium',
            note: null,
            createdAt: now,
            updatedAt: now,
        });
        await ModelCatalogEntryRow.update({ enabled: 1 }, { where: { id: 'gpt-6-sol' } });
        await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261113_catalog_superseded'");
        await backfillCatalogSuperseded();
        expect((await ModelCatalogEntryRow.findByPk('gpt-6-sol'))?.enabled === 0, 'the older version is retired');
        expect((await ModelCatalogEntryRow.findByPk('gpt-6.1-sol'))?.enabled === 1, 'the newer version stays');
        await ModelCatalogEntryRow.update({ enabled: 1 }, { where: { id: 'gpt-6-sol' } });
        await backfillCatalogSuperseded();
        expect((await ModelCatalogEntryRow.findByPk('gpt-6-sol'))?.enabled === 1, 'the cleanup runs exactly once');
        await ModelCatalogEntryRow.destroy({ where: { id: 'gpt-6.1-sol' } });
    })
);

results.push(
    await runCase('a fresh database seeds from the built-in rows and loads the registry', async () => {
        await ModelPriceEntry.destroy({ where: {} });
        await service.loadModelPrices();
        const version = pricing.priceTableVersion();
        expect(version.startsWith('p'), `table version is a database version (${version})`);
        const rows = await ModelPriceEntry.count();
        expect(rows > 0, `rows were seeded (${rows})`);
        const hydrogen = pricing.findPriceAt('gemini-4-hydrogen', at('2026-11-13T00:00:00Z'));
        expect(hydrogen?.inputPerM === 1.5 && hydrogen.outputPerM === 7.5, 'hydrogen uses the standard price');
        expect(hydrogen?.cachedInputPerM === 0.075, 'hydrogen cache-hit price');
        expect(hydrogen?.priority?.inputPerM === 2.7 && hydrogen?.priority.outputPerM === 13.5, 'hydrogen priority price');
        const sonnet = pricing.findPriceAt('claude-sonnet-5-5', at('2026-11-13T00:00:00Z'));
        expect(sonnet?.cachedInputPerM === 0.1, 'sonnet-5-5 cache-hit price is half of sonnet-5');
        const gptImage = pricing.findPriceAt('gpt-image-2.5-dev', at('2026-11-16T00:00:00Z'));
        expect(
            gptImage !== null &&
                gptImage.inputPerM === 0 &&
                gptImage.cachedInputPerM === 0 &&
                gptImage.outputPerM === 0 &&
                gptImage.perImageUsd === 0.1048,
            `the call-billed image row is priced per image (got ${JSON.stringify(gptImage)})`
        );
        expect(
            gptImage?.sourceUrl === 'https://api.ephone.ai/api/pricing' && gptImage.checkedOn === '2026-11-16',
            'the manual row names the ephone source and its check date'
        );
        expect(pricing.findPriceAt('no-such-model', at('2026-11-13T00:00:00Z')) === null, 'unknown ids stay unpriced');
    })
);

results.push(
    await runCase('scheduled windows switch on time without a release', async () => {
        const beforeArgon = pricing.findPriceAt('gemini-4-argon', at('2026-11-30T12:00:00Z'));
        expect(beforeArgon?.inputPerM === 2 && beforeArgon.outputPerM === 10, 'argon promo before 12-01');
        const afterArgon = pricing.findPriceAt('gemini-4-argon', at('2026-12-01T00:00:00Z'));
        expect(afterArgon?.inputPerM === 4 && afterArgon.outputPerM === 20, 'argon doubles on 12-01');
        expect(afterArgon?.priority?.inputPerM === 7.2 && afterArgon?.priority.outputPerM === 36, 'argon priority doubles too');
        const afterFlash = pricing.findPriceAt('gemini-3.8-flash', at('2027-01-01T00:00:00Z'));
        expect(afterFlash?.inputPerM === 1.5 && afterFlash.outputPerM === 7.5, '3.8-flash doubles on 2027-01-01');
    })
);

results.push(
    await runCase('the registry exposes the window boundaries inside a range', async () => {
        const instants = pricing
            .priceChangeInstants(at('2026-11-01T00:00:00Z'), at('2027-02-01T00:00:00Z'))
            .map((instant) => instant.toISOString());
        expect(instants.includes('2026-12-01T00:00:00.000Z'), 'argon/carbon boundary is inside');
        expect(instants.includes('2027-01-01T00:00:00.000Z'), '3.8-flash boundary is inside');
        expect(pricing.priceChangeInstants(at('2026-12-02T00:00:00Z'), at('2026-12-03T00:00:00Z')).length === 0, 'no boundary in a quiet range');
    })
);

results.push(
    await runCase('applyPriceEntries writes disjoint windows, audits and reloads', async () => {
        await ModelPriceEntry.destroy({ where: {} });
        await service.loadModelPrices();
        const versionBefore = pricing.priceTableVersion();
        const applied = await service.applyPriceEntries(
            [
                entry({
                    model: 'deepseek-flash',
                    inputPerM: 0.4,
                    cachedInputPerM: 0.008,
                    outputPerM: 1.6,
                    effectiveFrom: at('2026-12-15T00:00:00Z'),
                    checkedOn: '2026-12-02',
                }),
            ],
            4242
        );
        expect(applied.applied === 1, 'one entry applied');
        expect(pricing.priceTableVersion() !== versionBefore, 'table version moved');
        expect(pricing.findPriceAt('deepseek-flash', at('2026-12-14T00:00:00Z'))?.inputPerM === 0.3, 'old price before window');
        expect(pricing.findPriceAt('deepseek-flash', at('2026-12-16T00:00:00Z'))?.inputPerM === 0.4, 'new price inside window');
        const rows = (
            await ModelPriceEntry.findAll({ where: { model: 'deepseek-flash', tier: 'standard' } })
        ).sort((first, second) => first.effectiveFrom.getTime() - second.effectiveFrom.getTime());
        expect(rows.length === 2, `the table split into 2 disjoint windows (got ${rows.length})`);
        expect(
            rows[0]?.effectiveTo !== null &&
                rows[1] !== undefined &&
                rows[0]?.effectiveTo.getTime() === rows[1].effectiveFrom.getTime(),
            'window 0 ends where window 1 begins'
        );
        const audits = await SettingsAudit.findAll({ where: { scope: 'pricing' } });
        expect(audits.length >= 1 && audits.at(-1)?.actorId === 4242, 'write is audited under actorId');
    })
);

results.push(
    await runCase('R1 price sync: steady-state is zero writes, updates changed seed without overwriting effectiveTo, preserves fresher refresh', async () => {
        await ModelPriceEntry.destroy({ where: {} });
        await service.loadModelPrices();

        // Steady state: second sync writes nothing
        const steadyChanges = await service.syncSeedPrices();
        expect(steadyChanges === 0, `steady-state price sync writes 0 rows (got ${steadyChanges})`);

        // Simulate a fresher manual refresh closing deepseek-flash at 2026-12-02
        const refreshStart = at('2026-12-02T10:00:00Z');
        await service.applyPriceEntries(
            [
                entry({
                    model: 'deepseek-flash',
                    inputPerM: 0.45,
                    cachedInputPerM: 0.01,
                    outputPerM: 1.8,
                    effectiveFrom: refreshStart,
                    source: 'models-dev',
                    checkedOn: '2026-12-02',
                }),
            ],
            4242
        );

        // Next startup with unchanged code seed: 0 writes and fresher refresh stays active
        expect((await service.syncSeedPrices()) === 0, 'unchanged seed performs 0 writes after manual refresh');
        expect(
            pricing.findPriceAt('deepseek-flash', at('2026-12-03T00:00:00Z'))?.inputPerM === 0.45,
            'fresher manual-refresh price survives startup'
        );

        // Now code seed fixes base seed price (checkedOn bumped to 2026-11-20) AND adds a brand-new model
        const customSeeds = [
            ...pricing.seedPriceEntries().map((item) =>
                item.model === 'deepseek-flash' && item.tier === 'standard'
                    ? { ...item, inputPerM: 0.35, checkedOn: '2026-11-20' }
                    : item
            ),
            {
                model: 'r1-new-seed-model',
                tier: 'standard' as const,
                inputPerM: 1.2,
                cachedInputPerM: 0.12,
                outputPerM: 6,
                effectiveFrom: at('1970-01-01T00:00:00Z'),
                source: 'manual' as const,
                sourceUrl: 'https://example.test/r1',
                checkedOn: '2026-12-02',
                confidence: 'high' as const,
            },
        ];
        const applied = await service.syncSeedPrices(customSeeds);
        expect(applied === 2, `1 seed updated + 1 new model inserted (got ${applied})`);
        await service.loadModelPrices({ seedEntries: customSeeds });

        // Base window updated in place, WITHOUT overwriting effectiveTo (historical split preserved!)
        const deepseekRows = (
            await ModelPriceEntry.findAll({ where: { model: 'deepseek-flash', tier: 'standard' } })
        ).sort((first, second) => first.effectiveFrom.getTime() - second.effectiveFrom.getTime());
        expect(deepseekRows.length === 2, 'still 2 windows');
        expect(deepseekRows[0]?.inputPerM === 0.35, 'base seed row updated in place');
        expect(
            deepseekRows[0]?.effectiveTo?.getTime() === refreshStart.getTime(),
            'base row effectiveTo preserved so historical split stays intact'
        );
        expect(deepseekRows[1]?.inputPerM === 0.45 && deepseekRows[1]?.source === 'models-dev', 'fresher manual refresh row untouched');
        expect(pricing.findPriceAt('r1-new-seed-model', at('2026-12-02T00:00:00Z'))?.inputPerM === 1.2, 'new seed model available');

        // Clean up back to built-in seed
        await ModelPriceEntry.destroy({ where: {} });
        await service.loadModelPrices();
    })
);

results.push(
    await runCase('R1 catalog sync: preserves enabled/non-seed/probe/fresher refresh, updates code/newer seed, steady-state zero writes', async () => {
        await ModelCatalogEntryRow.destroy({ where: {} });
        await catalogService.loadModelCatalog();

        // Steady state: second sync writes nothing
        const versionBefore = modelCatalogVersion();
        expect((await catalogService.syncSeedCatalog()) === 0, 'steady-state catalog sync writes 0 rows');
        await catalogService.loadModelCatalog();
        expect(modelCatalogVersion() === versionBefore, 'catalogVersion stays stable on steady-state reload');

        // Retire gpt-6-sol (enabled=0), add a non-seed model, and apply a fresher models-dev + probe update
        await ModelCatalogEntryRow.update({ enabled: 0 }, { where: { id: 'gpt-6-sol' } });
        const now = new Date();
        await ModelCatalogEntryRow.create({
            id: 'custom-non-seed-model',
            label: 'Custom Model',
            enabled: 1,
            capabilities: JSON.stringify({
                schema: 1,
                kind: 'chat',
                vision: true,
                imageOutput: false,
                tools: true,
                reasoningEffort: ['low'],
                contextTokens: 128_000,
                outputTokens: 16_000,
                source: 'models-dev',
                checkedOn: '2026-12-01',
                confidence: 'medium',
            }),
            platform: 'openai',
            source: 'models-dev',
            checkedOn: '2026-12-01',
            confidence: 'medium',
            createdAt: now,
            updatedAt: now,
        });

        const lunaRow = await catalogService.findCatalogRow('gpt-6-luna');
        if (lunaRow === null) throw new Error('missing gpt-6-luna');
        await catalogService.applyCapabilityUpdates(
            [
                {
                    model: 'gpt-6-luna',
                    capabilities: {
                        ...lunaRow.capabilities,
                        schema: 1,
                        contextTokens: 2_000_000,
                        reasoning: {
                            ...lunaRow.capabilities.reasoning!,
                            efforts: ['low', 'high'],
                            source: 'probe',
                            checkedOn: '2026-12-01',
                        },
                        provenance: {
                            ...lunaRow.capabilities.provenance,
                            contextTokens: { source: 'models-dev', checkedOn: '2026-12-01', confidence: 'medium' },
                            'reasoning.efforts': { source: 'probe', checkedOn: '2026-12-01', confidence: 'high' },
                        },
                    },
                },
            ],
            4242
        );

        // Re-running default seed sync (checkedOn 2026-11-13) must NOT overwrite enabled=0, non-seed, models-dev (12-01), or probe
        expect((await catalogService.syncSeedCatalog()) === 0, 'older seed does not overwrite fresher refresh/probe/retired');
        expect((await ModelCatalogEntryRow.findByPk('gpt-6-sol'))?.enabled === 0, 'retired enabled=0 preserved');
        expect((await ModelCatalogEntryRow.findByPk('custom-non-seed-model')) !== null, 'non-seed row untouched');
        const lunaAfterOlderSeed = await catalogService.findCatalogRow('gpt-6-luna');
        expect(lunaAfterOlderSeed?.capabilities.contextTokens === 2_000_000, 'fresher models-dev field preserved');
        expect(
            JSON.stringify(lunaAfterOlderSeed?.capabilities.reasoning?.efforts) === '["low","high"]',
            'probe reasoning.efforts preserved'
        );

        // Now bump seed checkedOn to 2026-12-05 with new contextTokens (3_000_000) and efforts:
        // models-dev (12-01 < 12-05) updates from seed, while probe stays protected!
        const newerSeeds = seedModelCatalogEntries().map((item) =>
            item.id === 'gpt-6-luna'
                ? {
                      ...item,
                      checkedOn: '2026-12-05',
                      capabilities: {
                          ...item.capabilities,
                          contextTokens: 3_000_000,
                          checkedOn: '2026-12-05',
                          reasoning: {
                              ...item.capabilities.reasoning!,
                              efforts: ['none', 'low', 'medium', 'high'] as const,
                              checkedOn: '2026-12-05',
                          },
                          provenance: undefined,
                      },
                  }
                : item
        );
        const synced = await catalogService.syncSeedCatalog(newerSeeds);
        expect(synced === 1, `newer seed updated gpt-6-luna (got ${synced})`);
        const lunaAfterNewerSeed = await catalogService.findCatalogRow('gpt-6-luna');
        expect(lunaAfterNewerSeed?.capabilities.contextTokens === 3_000_000, 'newer seed replaces older models-dev field');
        expect(
            JSON.stringify(lunaAfterNewerSeed?.capabilities.reasoning?.efforts) === '["low","high"]',
            'probe field remains protected even against newer seed'
        );

        // Clean up back to built-in seed
        await ModelCatalogEntryRow.destroy({ where: {} });
        await catalogService.loadModelCatalog();
    })
);

results.push(
    await runCase('the panel metadata reads the table, the sources and the next changes', async () => {
        const now = at('2026-11-13T00:00:00Z');
        const meta = await service.loadPriceTableMeta(now);
        expect(meta.version === pricing.priceTableVersion(), 'version matches the registry');
        expect(meta.checkedOn !== null, 'the oldest checkedOn is reported');
        expect(meta.sources.some((source) => source.kind === 'manual'), 'the seeded source is listed');
        expect(
            meta.nextChanges.some((change) => change.model === 'gemini-4-argon' && change.at.startsWith('2026-12-01')),
            'the argon change is in the next 30 days'
        );
        expect(Array.isArray(meta.unpricedModels), 'unpriced models is a list');
    })
);

const nodeOf = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const capabilitiesOfRow = async (id: string): Promise<Record<string, unknown>> => {
    const row = await ModelCatalogEntryRow.findByPk(id);
    if (row === null) return {};
    const parsed: unknown = JSON.parse(row.capabilities);
    return nodeOf(parsed);
};

results.push(
    await runCase('the seeded catalog rows are already schema 1', async () => {
        await catalogService.loadModelCatalog();
        const hydrogen = await capabilitiesOfRow('gemini-4-hydrogen');
        expect(hydrogen.schema === 1, `the seed writes schema 1 (got ${String(hydrogen.schema)})`);
        expect(typeof hydrogen.source === 'string', 'the seed carries a per-field source');
        const reasoning = nodeOf(hydrogen.reasoning);
        expect(reasoning.supported === true, 'the seed reasoning section is written');
    })
);

results.push(
    await runCase('the capabilities backfill upgrades legacy rows to schema 1', async () => {
        await catalogService.loadModelCatalog();
        const now = new Date();
        await ModelCatalogEntryRow.update(
            {
                capabilities: JSON.stringify({
                    kind: 'chat',
                    vision: false,
                    imageOutput: false,
                    tools: true,
                    reasoningEffort: [],
                    contextTokens: null,
                    outputTokens: null,
                }),
            },
            { where: { id: 'gemini-4-hydrogen' } }
        );
        await ModelCatalogEntryRow.create({
            id: 'gpt-6.2-sol',
            label: 'GPT-6.2 Sol',
            enabled: 1,
            capabilities: JSON.stringify({
                kind: 'chat',
                vision: true,
                imageOutput: false,
                tools: true,
                reasoningEffort: ['low', 'medium', 'high', 'xhigh', 'max'],
                contextTokens: 1_050_000,
                outputTokens: 128_000,
            }),
            platform: 'openai',
            source: 'models-dev',
            sourceUrl: 'https://example.test/catalog',
            checkedOn: '2026-11-13',
            confidence: 'medium',
            note: 'auto-added by the price watcher',
            createdAt: now,
            updatedAt: now,
        });
        await ModelCatalogEntryRow.create({
            id: 'manual-placeholder',
            label: 'Manual Placeholder',
            enabled: 1,
            capabilities: '{}',
            source: 'manual',
            checkedOn: '2026-11-13',
            confidence: 'high',
            createdAt: now,
            updatedAt: now,
        });
        await ModelCatalogEntryRow.create({
            id: 'future-schema-row',
            label: 'Future Schema Row',
            enabled: 1,
            capabilities: JSON.stringify({
                schema: 2,
                kind: 'chat',
                vision: true,
                tools: true,
                reasoningEffort: ['low'],
                contextTokens: 1_000,
                outputTokens: 100,
            }),
            platform: 'openai',
            source: 'models-dev',
            sourceUrl: null,
            checkedOn: '2026-11-13',
            confidence: 'medium',
            note: 'a future writer',
            createdAt: now,
            updatedAt: now,
        });
        await ModelCatalogEntryRow.update({ capabilities: 'not json' }, { where: { id: 'gemini-4-carbon' } });
        await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261113_catalog_capabilities'");
        const versionBefore = modelCatalogVersion();
        await backfillCatalogCapabilities();

        const hydrogen = await capabilitiesOfRow('gemini-4-hydrogen');
        const hydrogenReasoning = nodeOf(hydrogen.reasoning);
        expect(hydrogen.schema === 1, `a seeded row is schema 1 (got ${String(hydrogen.schema)})`);
        expect(JSON.stringify(hydrogen.reasoningEffort) === '["low","medium","high","xhigh"]', 'the seed effort list is written');
        expect(hydrogenReasoning.supported === true, 'the seed reasoning is written');
        expect(JSON.stringify(hydrogenReasoning.efforts) === '["low","medium","high","xhigh"]', 'efforts come from the seed');
        expect(hydrogenReasoning.defaultEffort === 'high', 'the vendor default comes from the seed');
        expect(hydrogen.source === 'code' && hydrogen.confidence === 'high', 'the seed provenance is written');

        const autoAdded = await capabilitiesOfRow('gpt-6.2-sol');
        const autoAddedReasoning = nodeOf(autoAdded.reasoning);
        expect(autoAdded.schema === 1, 'an auto-added row is wrapped as schema 1');
        expect(autoAddedReasoning.supported === true, 'a non-empty old effort list means reasoning is supported');
        expect(
            JSON.stringify(autoAddedReasoning.efforts) === '["low","medium","high","xhigh","max"]',
            `the old effort list becomes reasoning.efforts (got ${JSON.stringify(autoAddedReasoning.efforts)})`
        );
        expect(
            JSON.stringify(autoAdded.reasoningEffort) === JSON.stringify(autoAddedReasoning.efforts),
            'the legacy mirror stays consistent with reasoning.efforts'
        );
        expect(autoAdded.source === 'models-dev', 'the row source is inherited');
        expect(autoAdded.checkedOn === '2026-11-13' && autoAdded.confidence === 'medium', 'date and confidence are inherited');
        expect(autoAdded.contextTokens === 1_050_000 && autoAdded.outputTokens === 128_000, 'the limits survive the wrap');

        const placeholder = await capabilitiesOfRow('manual-placeholder');
        expect(Object.keys(placeholder).length === 0, 'a placeholder row without a seed is not touched');

        const future = await capabilitiesOfRow('future-schema-row');
        expect(future.schema === 2, `a future schema row is not downgraded (got ${String(future.schema)})`);
        expect(future.reasoning === undefined, 'no reasoning section is added to a future schema row');

        const corrupted = await capabilitiesOfRow('gemini-4-carbon');
        expect(corrupted.schema === 1, 'a broken row the seed knows gets the seed');
        expect(corrupted.source === 'code', 'the seed provenance is written');
        expect(nodeOf(corrupted.reasoning).supported === true, 'the seed reasoning is written');

        await catalogService.loadModelCatalog();
        expect(modelCatalogVersion() !== versionBefore, 'the catalog version moves with the capabilities content');

        await ModelCatalogEntryRow.update({ capabilities: '{}' }, { where: { id: 'gemini-4-carbon' } });
        await backfillCatalogCapabilities();
        expect((await capabilitiesOfRow('gemini-4-carbon')).schema === undefined, 'the backfill runs exactly once');

        await ModelCatalogEntryRow.destroy({ where: { id: 'gpt-6.2-sol' } });
        await ModelCatalogEntryRow.destroy({ where: { id: 'manual-placeholder' } });
        await ModelCatalogEntryRow.destroy({ where: { id: 'future-schema-row' } });
        await catalogService.loadModelCatalog();
    })
);

results.push(
    await runCase('migrateOpusDefaultEffort updates high -> medium once and preserves manual overrides', async () => {
        const { migrateOpusDefaultEffort } = await import('../../src/db/schema-migrations.js');
        await catalogService.loadModelCatalog();

        expect(
            nodeOf((await capabilitiesOfRow('claude-opus-5-5')).reasoning).defaultEffort === 'medium',
            'fresh seed has claude-opus-5-5 defaultEffort=medium'
        );

        const preFix = await capabilitiesOfRow('claude-opus-5-5');
        await ModelCatalogEntryRow.update(
            {
                capabilities: JSON.stringify({
                    ...preFix,
                    reasoning: { ...nodeOf(preFix.reasoning), defaultEffort: 'high', source: 'probe' },
                }),
            },
            { where: { id: 'claude-opus-5-5' } }
        );
        await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261120_opus_default_effort'");
        await sequelize.transaction((tx) => migrateOpusDefaultEffort(tx));
        const migrated = await capabilitiesOfRow('claude-opus-5-5');
        expect(nodeOf(migrated.reasoning).defaultEffort === 'medium', 'existing probe/code high is corrected to medium');

        await ModelCatalogEntryRow.update(
            {
                capabilities: JSON.stringify({
                    ...migrated,
                    reasoning: { ...nodeOf(migrated.reasoning), defaultEffort: 'high', source: 'manual' },
                }),
            },
            { where: { id: 'claude-opus-5-5' } }
        );
        await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261120_opus_default_effort'");
        await sequelize.transaction((tx) => migrateOpusDefaultEffort(tx));
        expect(
            nodeOf((await capabilitiesOfRow('claude-opus-5-5')).reasoning).defaultEffort === 'high',
            'manual override stays untouched'
        );

        await ModelCatalogEntryRow.destroy({ where: {} });
        await catalogService.loadModelCatalog();
    })
);

results.push(
    await runCase('modelCatalogVersion moves when row.enabled toggles', async () => {
        await catalogService.loadModelCatalog();
        const before = modelCatalogVersion();
        await ModelCatalogEntryRow.update({ enabled: 0 }, { where: { id: 'gpt-6-sol' } });
        await catalogService.loadModelCatalog();
        const after = modelCatalogVersion();
        expect(after !== before, `version changed on enabled toggle (${before} -> ${after})`);
        await ModelCatalogEntryRow.update({ enabled: 1 }, { where: { id: 'gpt-6-sol' } });
        await catalogService.loadModelCatalog();
    })
);

reportResults(results);
