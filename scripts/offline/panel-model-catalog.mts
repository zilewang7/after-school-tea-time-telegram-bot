/**
 * Offline cases for the owner's read-only model catalog page backend
 * (thinking-effort design 2026-1113-1742 §5, PR5 optional):
 * `GET /api/model-catalog` as the panel's Hono app sees it — auth, the owner
 * gate, the payload shape, normalized capabilities, disabled rows, the pending
 * proposal count, the catalogVersion = /api/health invariant and the guarantee
 * that no secret is in the answer. The page's pure formatting module is covered
 * by scripts/offline/webapp-model-catalog.mts.
 *
 * Driven through `app.request()` with self-signed initData and the scratch
 * database: no browser, no network, no real file system outside a temp static
 * root.
 *
 * Run: npx tsx scripts/offline/panel-model-catalog.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { signInitData, type InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '42424242:AAFakeOfflineTokenForModelCatalog_012';
const OWNER_ID = 4242;
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };
const OWNER: InitDataUserInput = { id: OWNER_ID, first_name: 'Owner' };

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.BOT_USER_ID = '7777';
process.env.BOT_NAME = 'K-ON';
delete process.env.ALLOWED_CHAT_IDS;

await setupOfflineDb();

const catalogService = await import('../../src/services/model-catalog-service.js');
const refreshService = await import('../../src/services/catalog-refresh-service.js');
const catalogConfig = await import('../../src/config/model-catalog.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { ModelCatalogEntryRow } = await import('../../src/db/modelCatalogDTO.js');
const { ModelPriceEntry } = await import('../../src/db/modelPriceDTO.js');
const priceService = await import('../../src/services/model-price-service.js');
const pricingConfig = await import('../../src/config/model-pricing.js');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type PanelApp = ReturnType<typeof createPanelApp>;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-model-catalog-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
const STATIC_ROOT = join(scratch, 'dist');
mkdirSync(STATIC_ROOT, { recursive: true });
writeFileSync(join(STATIC_ROOT, 'index.html'), '<!doctype html><title>panel</title><div id="root"></div>');

const results: CaseResult[] = [];

/** The catalog route never asks for chat membership; any answer is enough */
const fakeLookup: MembershipLookup = async () => ({ status: 'member' });

const nowMs = Date.now();
const app: PanelApp = createPanelApp({
    botToken: BOT_TOKEN,
    membershipLookup: fakeLookup,
    staticRoot: STATIC_ROOT,
    startedAt: new Date('2026-11-13T00:00:00.000Z'),
    version: 'abc1234',
    now: () => nowMs,
});

const authDate = Math.floor(nowMs / 1000);

const initDataFor = (user: InitDataUserInput): string => signInitData({ botToken: BOT_TOKEN, user, authDate });

const call = async (
    path: string,
    user: InitDataUserInput | null,
    options: { readonly method?: 'GET' | 'POST'; readonly body?: string } = {}
): Promise<Response> => {
    const headers = new Headers();
    if (user !== null) headers.set('X-Init-Data', initDataFor(user));
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    return app.request(path, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
    });
};

const jsonOf = async (response: Response): Promise<Record<string, unknown>> => {
    const parsed: unknown = await response.json();
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? Object.fromEntries(Object.entries(parsed))
        : {};
};

const errorCodeOf = async (response: Response): Promise<string> => {
    const body = await jsonOf(response);
    const error = body['error'];
    return typeof error === 'object' && error !== null && !Array.isArray(error)
        ? String(Object.fromEntries(Object.entries(error))['code'] ?? '-')
        : '-';
};

const catalogOf = async (path = '/api/model-catalog', user: InitDataUserInput | null = OWNER): Promise<Response> =>
    call(path, user);

const modelsOf = (body: Record<string, unknown>): readonly Record<string, unknown>[] => {
    const models = body['models'];
    return Array.isArray(models)
        ? models.map((entry) => (typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry)) : {}))
        : [];
};

const modelById = (body: Record<string, unknown>, id: string): Record<string, unknown> | null =>
    modelsOf(body).find((entry) => entry['id'] === id) ?? null;

/** Put the scratch catalog and prices back to the seeded state */
const reseed = async (): Promise<void> => {
    await ModelCatalogEntryRow.destroy({ where: {} });
    await ModelPriceEntry.destroy({ where: {} });
    await priceService.loadModelPrices();
    await catalogService.loadModelCatalog();
};

/** Replace one row's capabilities JSON (used to test normalization) */
const writeCapabilities = async (model: string, capabilities: unknown): Promise<void> => {
    await ModelCatalogEntryRow.update({ capabilities: JSON.stringify(capabilities) }, { where: { id: model } });
    await catalogService.loadModelCatalog();
};

const capabilitiesOfModel = async (model: string): Promise<Record<string, unknown>> => {
    const entry = await catalogService.findCatalogRow(model);
    if (entry === null) throw new Error(`catalog row ${model} is missing`);
    return Object.fromEntries(Object.entries(entry.capabilities));
};

// ---------------------------------------------------------------------------
// 1. Auth and the owner gate
// ---------------------------------------------------------------------------

const runAuthCases = async (): Promise<void> => {
    results.push(await runCase('auth: without initData the route answers 401', async () => {
        const response = await catalogOf('/api/model-catalog', null);
        expect(response.status === 401, `401 (got ${response.status})`);
        expect((await errorCodeOf(response)) === 'unauthorized', 'error code unauthorized');
    }));

    results.push(await runCase('auth: a verified non-owner answers 403, even with includeDisabled', async () => {
        const response = await catalogOf('/api/model-catalog?includeDisabled=1', ALICE);
        expect(response.status === 403, `403 (got ${response.status})`);
        const body = await jsonOf(response);
        const error = body['error'];
        expect(typeof error === 'object' && error !== null && !Array.isArray(error), 'error envelope present');
        if (typeof error !== 'object' || error === null || Array.isArray(error)) return;
        const errorRecord = Object.fromEntries(Object.entries(error));
        expect(errorRecord['code'] === 'forbidden', 'error code forbidden');
        expect(String(errorRecord['message']).includes('机主'), 'the message says owner only');
    }));
};

// ---------------------------------------------------------------------------
// 2. Shape, normalization and no secrets
// ---------------------------------------------------------------------------

const runShapeCases = async (): Promise<void> => {
    results.push(await runCase('shape: the owner gets the catalog version and every enabled row', async () => {
        await reseed();
        const response = await catalogOf();
        expect(response.status === 200, `200 (got ${response.status})`);
        const body = await jsonOf(response);
        expect(typeof body['catalogVersion'] === 'string' && String(body['catalogVersion']) !== '', 'catalogVersion is a non-empty string');
        expect(!('pendingProposals' in body), 'pendingProposals removed');
        const rows = await catalogService.listCatalogRows();
        const enabled = rows.filter((row) => row.enabled);
        expect(modelsOf(body).length === enabled.length, `every enabled row (got ${modelsOf(body).length}, expected ${enabled.length})`);
        expect(modelsOf(body).every((entry) => entry['enabled'] === true), 'the default view has no disabled row');
        expect(new Set(modelsOf(body).map((entry) => String(entry['id']))).size === modelsOf(body).length, 'ids are unique');
        expect(body['catalogVersion'] === catalogConfig.modelCatalogVersion(), 'catalogVersion is the in-memory content hash');
    }));

    results.push(await runCase('shape: a row carries the documented fields and normalized capabilities', async () => {
        await reseed();
        const body = await jsonOf(await catalogOf());
        const hydrogen = modelById(body, 'gemini-4-hydrogen');
        expect(hydrogen !== null, 'hydrogen is listed');
        if (hydrogen === null) return;
        for (const field of ['id', 'label', 'platform', 'enabled', 'source', 'checkedOn', 'confidence', 'traitsOrigin', 'capabilities']) {
            expect(field in hydrogen, `row has ${field}`);
        }
        expect(hydrogen['label'] === 'Gemini 4 Hydrogen', 'label from the catalog row');
        expect(hydrogen['platform'] === 'gemini', 'platform from the catalog row');
        expect(hydrogen['source'] === 'manual', 'row source is the catalog row source');
        expect(hydrogen['traitsOrigin'] === 'catalog', 'traits come from the catalog row after load');
        const capabilities = hydrogen['capabilities'];
        expect(typeof capabilities === 'object' && capabilities !== null, 'capabilities is an object');
        if (typeof capabilities !== 'object' || capabilities === null) return;
        const stats = Object.fromEntries(Object.entries(capabilities));
        expect(stats['schema'] === 1, 'schema 1');
        expect(stats['kind'] === 'chat', 'kind chat');
        expect(stats['contextTokens'] === 1_048_576, 'contextTokens kept');
        const reasoning = stats['reasoning'];
        expect(typeof reasoning === 'object' && reasoning !== null, 'reasoning block present');
        if (typeof reasoning !== 'object' || reasoning === null) return;
        const reasoningRecord = Object.fromEntries(Object.entries(reasoning));
        expect(JSON.stringify(reasoningRecord['efforts']) === JSON.stringify(['low', 'medium', 'high', 'xhigh']), 'efforts normalized and ordered');
        expect(reasoningRecord['defaultEffort'] === 'high', 'default effort kept');
        expect(reasoningRecord['toggle'] === false, 'toggle kept');
        expect(JSON.stringify(stats['reasoningEffort']) === JSON.stringify(['low', 'medium', 'high', 'xhigh']), 'legacy mirror kept');
    }));

    results.push(await runCase('normalization: a schema-less row is answered in the normalized legacy shape', async () => {
        await reseed();
        const now = new Date();
        await ModelCatalogEntryRow.create({
            id: 'legacy-custom-model',
            label: 'Legacy Custom Model',
            enabled: 1,
            capabilities: JSON.stringify({
                kind: 'chat',
                vision: true,
                imageOutput: false,
                tools: true,
                reasoningEffort: ['low', 'bogus', 'high'],
                contextTokens: 4096,
                outputTokens: null,
                apiKey: 'must-not-leak',
            }),
            platform: 'openai',
            source: 'models-dev',
            checkedOn: '2026-11-13',
            confidence: 'medium',
            createdAt: now,
            updatedAt: now,
        });
        await catalogService.loadModelCatalog();
        const body = await jsonOf(await catalogOf());
        const custom = modelById(body, 'legacy-custom-model');
        expect(custom !== null, 'legacy custom row is listed');
        if (custom === null) return;
        const capabilities = custom['capabilities'];
        expect(typeof capabilities === 'object' && capabilities !== null, 'capabilities present');
        if (typeof capabilities !== 'object' || capabilities === null) return;
        const stats = Object.fromEntries(Object.entries(capabilities));
        expect(stats['kind'] === 'chat' && stats['contextTokens'] === 4096, 'legacy fields normalized');
        expect(!('reasoning' in stats), 'legacy rows have no reasoning block');
        expect(Array.isArray(stats['reasoningEffort']), 'legacy mirror is an array');
        expect(!('apiKey' in stats), 'unknown keys are not echoed');
        const raw = JSON.stringify(body);
        expect(!raw.includes('must-not-leak'), 'unknown raw values never leave the server');
    }));

    results.push(await runCase('normalization: an unknown effort value inside schema 1 is dropped', async () => {
        await reseed();
        const current = await capabilitiesOfModel('gemini-4-hydrogen');
        const reasoning = current['reasoning'];
        const nextReasoning =
            typeof reasoning === 'object' && reasoning !== null
                ? { ...Object.fromEntries(Object.entries(reasoning)), efforts: ['low', 'bogus', 'high'], source: 'manual' }
                : { supported: true, efforts: ['low', 'bogus', 'high'], source: 'manual' };
        await writeCapabilities('gemini-4-hydrogen', {
            ...current,
            reasoning: nextReasoning,
            provenance: { 'reasoning.efforts': { source: 'manual', checkedOn: '2026-12-01' } },
        });
        const body = await jsonOf(await catalogOf());
        const hydrogen = modelById(body, 'gemini-4-hydrogen');
        const capabilities = hydrogen?.['capabilities'];
        expect(typeof capabilities === 'object' && capabilities !== null, 'capabilities present');
        if (typeof capabilities !== 'object' || capabilities === null) return;
        const stats = Object.fromEntries(Object.entries(capabilities));
        const reasoningStats = stats['reasoning'];
        expect(typeof reasoningStats === 'object' && reasoningStats !== null, 'reasoning present');
        if (typeof reasoningStats !== 'object' || reasoningStats === null) return;
        expect(JSON.stringify(Object.fromEntries(Object.entries(reasoningStats))['efforts']) === JSON.stringify(['low', 'high']), 'the unknown value was dropped');
    }));

    results.push(await runCase('no secrets: the answer never contains the bot token', async () => {
        await reseed();
        const response = await catalogOf();
        const text = await response.text();
        expect(!text.includes(BOT_TOKEN), 'the bot token is not in the payload');
    }));
};

// ---------------------------------------------------------------------------
// 3. includeDisabled and catalogVersion
// ---------------------------------------------------------------------------

const runVisibilityCases = async (): Promise<void> => {
    results.push(await runCase('includeDisabled: a retired row is hidden by default and shown on request', async () => {
        await reseed();
        await ModelCatalogEntryRow.update({ enabled: 0 }, { where: { id: 'gemini-4-carbon' } });
        await catalogService.loadModelCatalog();
        const hidden = await jsonOf(await catalogOf());
        expect(modelById(hidden, 'gemini-4-carbon') === null, 'the disabled row is hidden by default');
        expect(modelById(hidden, 'gemini-4-hydrogen') !== null, 'the enabled rows stay');
        const shown = await jsonOf(await catalogOf('/api/model-catalog?includeDisabled=1'));
        const carbon = modelById(shown, 'gemini-4-carbon');
        expect(carbon !== null, 'includeDisabled=1 shows the retired row');
        expect(carbon?.['enabled'] === false, 'it is marked disabled');
        const truthy = await jsonOf(await catalogOf('/api/model-catalog?includeDisabled=true'));
        expect(modelById(truthy, 'gemini-4-carbon') !== null, 'includeDisabled=true works too');
        const zero = await jsonOf(await catalogOf('/api/model-catalog?includeDisabled=0'));
        expect(modelById(zero, 'gemini-4-carbon') === null, 'includeDisabled=0 keeps the default');
    }));

    results.push(await runCase('catalogVersion: equals /api/health and moves when capabilities change', async () => {
        await reseed();
        const first = await jsonOf(await catalogOf());
        const health = await jsonOf(await call('/api/health', null));
        expect(health['catalogVersion'] === first['catalogVersion'], `health and catalog agree (${String(health['catalogVersion'])} vs ${String(first['catalogVersion'])})`);
        const current = await capabilitiesOfModel('gemini-4-carbon');
        const reasoning = current['reasoning'];
        const nextReasoning =
            typeof reasoning === 'object' && reasoning !== null
                ? { ...Object.fromEntries(Object.entries(reasoning)), defaultEffort: 'high' }
                : { supported: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
        await writeCapabilities('gemini-4-carbon', { ...current, reasoning: nextReasoning });
        const second = await jsonOf(await catalogOf());
        expect(second['catalogVersion'] !== first['catalogVersion'], 'the version moved with the content');
        const healthAfter = await jsonOf(await call('/api/health', null));
        expect(healthAfter['catalogVersion'] === second['catalogVersion'], 'health agrees again after the change');
    }));
};

// ---------------------------------------------------------------------------
// 4. Manual refresh (POST /api/model-catalog/refresh) and reconciliation
// ---------------------------------------------------------------------------

const runRefreshAndReconciliationCases = async (): Promise<void> => {
    results.push(await runCase('refresh: unauthenticated gets 401 and non-owner gets 403', async () => {
        const anon = await call('/api/model-catalog/refresh', null, { method: 'POST', body: '{}' });
        expect(anon.status === 401, `401 (got ${anon.status})`);
        const nonOwner = await call('/api/model-catalog/refresh', ALICE, { method: 'POST', body: '{}' });
        expect(nonOwner.status === 403, `403 (got ${nonOwner.status})`);
        expect((await errorCodeOf(nonOwner)) === 'forbidden', 'forbidden for non-owner');
        const badBody = await call('/api/model-catalog/refresh', OWNER, {
            method: 'POST',
            body: JSON.stringify({ dryRun: 'yes' }),
        });
        expect(badBody.status === 400, `400 on invalid dryRun (got ${badBody.status})`);
    }));

    results.push(await runCase('refresh: owner dryRun previews and direct apply updates price and capability', async () => {
        await reseed();
        const updatedToml = `schema = 2

[cost.text.input]
price = 0.25
cache = { read = 0.025 }

[cost.text.output]
price = 1.25

[capabilities]
tools = { supported = true }
reasoning = { supported = true, effort = ["low", "medium"] }
`;
        refreshService.setCatalogRefreshFetcher(async (url) => {
            if (url.endsWith('/openai/models/gpt-6-luna.toml')) {
                return { status: 200, body: updatedToml };
            }
            return { status: 200, body: url.endsWith('.toml') ? '' : '{}' };
        });
        try {
            const dryResp = await call('/api/model-catalog/refresh', OWNER, {
                method: 'POST',
                body: JSON.stringify({ dryRun: true }),
            });
            expect(dryResp.status === 200, `dryRun 200 (got ${dryResp.status})`);
            const dry = await jsonOf(dryResp);
            expect(dry['outcome'] === 'ok' && dry['dryRun'] === true, 'dryRun ok');
            expect(dry['pricesApplied'] === 0 && dry['capabilitiesApplied'] === 0, 'dryRun writes nothing');
            expect(Array.isArray(dry['priceChanges']) && dry['priceChanges'].length === 1, 'dryRun previews 1 price change');
            expect(Array.isArray(dry['capabilityChanges']) && dry['capabilityChanges'].length === 1, 'dryRun previews 1 capability change');
            expect(pricingConfig.findModelPrice('gpt-6-luna')?.inputPerM === 0.1, 'dryRun leaves price untouched');

            const applyResp = await call('/api/model-catalog/refresh', OWNER, {
                method: 'POST',
                body: '{}',
            });
            expect(applyResp.status === 200, `apply 200 (got ${applyResp.status})`);
            const applied = await jsonOf(applyResp);
            expect(applied['outcome'] === 'ok' && applied['dryRun'] === false, 'apply ok');
            expect(applied['pricesApplied'] === 1, `1 price applied (got ${String(applied['pricesApplied'])})`);
            expect(applied['capabilitiesApplied'] === 1, `1 capability applied (got ${String(applied['capabilitiesApplied'])})`);
            expect(pricingConfig.findModelPrice('gpt-6-luna')?.inputPerM === 0.25, 'price updated in memory');
            const luna = await catalogService.findCatalogRow('gpt-6-luna');
            expect(
                JSON.stringify(luna?.capabilities.reasoning?.efforts) === JSON.stringify(['low', 'medium']),
                `capability updated in DB (got ${JSON.stringify(luna?.capabilities.reasoning?.efforts)})`
            );
        } finally {
            refreshService.setCatalogRefreshFetcher(null);
        }
    }));

    results.push(await runCase('reconciliation table and field-level provenance are returned in /api/model-catalog', async () => {
        await reseed();
        const current = await capabilitiesOfModel('gemini-4-hydrogen');
        await writeCapabilities('gemini-4-hydrogen', {
            ...current,
            provenance: { 'reasoning.efforts': { source: 'probe', checkedOn: '2026-11-13', lane: 'vertex@live' } },
            laneFingerprints: { gemini: 'vertex@live' },
        });
        const body = await jsonOf(await catalogOf());
        const reconciliation = body['reconciliation'];
        expect(typeof reconciliation === 'object' && reconciliation !== null, 'reconciliation object present');
        if (typeof reconciliation === 'object' && reconciliation !== null) {
            const recRecord = Object.fromEntries(Object.entries(reconciliation));
            expect(recRecord['catalogVersion'] === body['catalogVersion'], 'reconciliation carries matching catalogVersion');
            expect(Array.isArray(recRecord['rows']) && recRecord['rows'].length >= 13, 'reconciliation covers catalog + seed models');
            expect(typeof recRecord['totalDiffs'] === 'number', 'totalDiffs is a number');
        }
        const hydrogen = modelById(body, 'gemini-4-hydrogen');
        const capabilities = hydrogen?.['capabilities'];
        if (typeof capabilities !== 'object' || capabilities === null) throw new Error('missing capabilities');
        const capRecord = Object.fromEntries(Object.entries(capabilities));
        expect(typeof capRecord['provenance'] === 'object' && capRecord['provenance'] !== null, 'field provenance exposed');
        expect(typeof capRecord['laneFingerprints'] === 'object' && capRecord['laneFingerprints'] !== null, 'laneFingerprints exposed');
    }));
};

// ---------------------------------------------------------------------------

await runAuthCases();
await runShapeCases();
await runVisibilityCases();
await runRefreshAndReconciliationCases();

await reseed();
reportResults(results);
