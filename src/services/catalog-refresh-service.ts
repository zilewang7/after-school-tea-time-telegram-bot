/**
 * Owner on-demand refresh of upstream prices and model capabilities (Phase 1.1
 * Sub-design B, M1 architecture).
 *
 * Fetches the high-fidelity catalog sources (models.dev provider + canonical
 * lab TOMLs, official Vertex pricing HTML, ephone JSON, LiteLLM JSON, and
 * models.dev `api.json`), compiles and diffs against the current SQLite tables,
 * and applies valid changes directly inside audited transactions — no daily
 * timer, no proposal tables, no Telegram approval menus, and no automatic
 * addition of unknown models to the chat menu.
 */
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { isJsonObject } from '../shared/json-object.js';
import { allPriceEntries, priceTableVersion, type PriceTier } from '../config/model-pricing.js';
import { listAllModelCatalog, modelCatalogVersion } from '../config/model-catalog.js';
import { boldText, codeText, plainText } from '../telegram/formatters/entity-text.js';
import { renderExpandableBlock } from '../telegram/markdown-message.js';
import { applyPriceEntries, loadPriceTableMeta } from './model-price-service.js';
import { applyCapabilityUpdates } from './model-catalog-service.js';
import { compilePriceCandidates, diffPriceCandidates } from './price-catalog-compile.js';
import { compileCapabilityObservations, diffCapabilityCandidates } from './capability-catalog-compile.js';
import { catalogModelRefs, fetchPriceCatalogs } from './price-catalog-fetch.js';
import type { CatalogFetcher } from './price-catalog-types.js';

export type CatalogRefreshOutcome = 'ok' | 'failed' | 'busy';

export interface PriceChangeSummary {
    readonly model: string;
    readonly tier: PriceTier;
    readonly summary: string;
}

export interface CapabilityChangeSummary {
    readonly model: string;
    readonly summary: string;
    readonly fields: readonly string[];
}

export interface CatalogRefreshResult {
    readonly outcome: CatalogRefreshOutcome;
    readonly dryRun: boolean;
    readonly priceTableVersion: string;
    readonly catalogVersion: string;
    readonly pricesApplied: number;
    readonly pricesSkipped: number;
    readonly capabilitiesApplied: number;
    readonly capabilitiesSkipped: number;
    readonly priceChanges: readonly PriceChangeSummary[];
    readonly capabilityChanges: readonly CapabilityChangeSummary[];
    readonly warnings: readonly string[];
    readonly errors: readonly string[];
}

export interface RefreshCatalogOptions {
    readonly dryRun?: boolean;
    readonly now?: Date;
    readonly timeoutMs?: number;
}

const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const MAX_SUMMARY_ITEMS = 6;
const MAX_SUMMARY_WARNINGS = 5;

let running = false;
let fetcherOverride: CatalogFetcher | null = null;

/** Offline tests inject a stub fetcher; production uses the network */
export const setCatalogRefreshFetcher = (fetcher: CatalogFetcher | null): void => {
    fetcherOverride = fetcher;
};

const networkFetcher = (timeoutMs: number): CatalogFetcher => async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { status: response.status, body: await response.text() };
};

const parseApiJsonRoot = (body: string | null): Readonly<Record<string, unknown>> | null => {
    if (body === null) return null;
    try {
        const parsed: unknown = JSON.parse(body);
        return isJsonObject(parsed) ? parsed : null;
    } catch {
        return null;
    }
};

const busyResult = (dryRun: boolean): CatalogRefreshResult => ({
    outcome: 'busy',
    dryRun,
    priceTableVersion: priceTableVersion(),
    catalogVersion: modelCatalogVersion(),
    pricesApplied: 0,
    pricesSkipped: 0,
    capabilitiesApplied: 0,
    capabilitiesSkipped: 0,
    priceChanges: [],
    capabilityChanges: [],
    warnings: [],
    errors: [],
});

/**
 * Fetch upstream prices and capabilities, diff against the in-memory tables,
 * and directly apply valid updates (unless `dryRun: true`). Guarded by a
 * single-process concurrency lock.
 */
export const refreshCatalogAndPrices = async (
    actorId: number,
    options: RefreshCatalogOptions = {}
): Promise<CatalogRefreshResult> => {
    const dryRun = options.dryRun === true;
    if (running) return busyResult(dryRun);
    running = true;

    const now = options.now ?? new Date();
    const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const fetcher = fetcherOverride ?? networkFetcher(timeoutMs);
    const warnings: string[] = [];
    const errors: string[] = [];

    try {
        const refs = catalogModelRefs();
        const catalogs = await fetchPriceCatalogs(fetcher, refs, { includeApiJson: true });
        warnings.push(...catalogs.warnings);
        errors.push(...catalogs.errors);

        const priceCompiled = compilePriceCandidates(catalogs, { now, refs });
        warnings.push(...priceCompiled.warnings);
        const priceDiff = diffPriceCandidates(priceCompiled.candidates, allPriceEntries(), { now });
        warnings.push(...priceDiff.warnings);

        const apiJsonBody = catalogs.documents.apiJson ?? null;
        const apiJsonRoot = parseApiJsonRoot(apiJsonBody);
        if (apiJsonBody !== null && apiJsonRoot === null) {
            warnings.push('models.dev api.json 解析失败或格式无效，已忽略');
        }

        const capabilityCompiled = compileCapabilityObservations(catalogs.documents, {
            now,
            refs,
            apiJsonRoot,
        });
        warnings.push(...capabilityCompiled.warnings);
        const capabilityDiff = diffCapabilityCandidates(
            capabilityCompiled.candidates,
            listAllModelCatalog(),
            { now }
        );
        warnings.push(...capabilityDiff.warnings);

        const priceChanges: PriceChangeSummary[] = priceDiff.changes.map((change) => ({
            model: change.model,
            tier: change.tier,
            summary: change.note,
        }));
        const capabilityChanges: CapabilityChangeSummary[] = capabilityDiff.changes.map((change) => ({
            model: change.model,
            summary: change.note,
            fields: change.changes.map((fieldChange) => fieldChange.field),
        }));

        let pricesApplied = 0;
        let pricesSkipped = 0;
        let capabilitiesApplied = 0;
        let capabilitiesSkipped = 0;

        if (!dryRun) {
            if (priceDiff.changes.length > 0) {
                const priceResult = await applyPriceEntries(
                    priceDiff.changes.map((change) => change.entry),
                    actorId
                );
                pricesApplied = priceResult.applied;
                pricesSkipped = Math.max(0, priceDiff.changes.length - priceResult.applied);
            }
            if (capabilityDiff.changes.length > 0) {
                const capabilityResult = await applyCapabilityUpdates(
                    capabilityDiff.changes.map((change) => ({
                        model: change.model,
                        capabilities: change.payload,
                    })),
                    actorId
                );
                capabilitiesApplied = capabilityResult.applied;
                capabilitiesSkipped = capabilityResult.unchanged + capabilityResult.skipped;
            }
        }

        const uniqueWarnings = [...new Set(warnings)];
        for (const warning of uniqueWarnings) {
            console.warn(`[pricing] refresh warning: ${warning}`);
        }
        const result: CatalogRefreshResult = {
            outcome: 'ok',
            dryRun,
            priceTableVersion: priceTableVersion(),
            catalogVersion: modelCatalogVersion(),
            pricesApplied,
            pricesSkipped,
            capabilitiesApplied,
            capabilitiesSkipped,
            priceChanges,
            capabilityChanges,
            warnings: uniqueWarnings,
            errors,
        };
        console.log(
            `[pricing] manual refresh${dryRun ? ' (dry-run)' : ''}: ` +
                `prices=${pricesApplied}/${priceChanges.length}, ` +
                `capabilities=${capabilitiesApplied}/${capabilityChanges.length}, ` +
                `warnings=${uniqueWarnings.length}, errors=${errors.length}`
        );
        return result;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(message);
        console.error('[pricing] manual refresh failed:', error);
        return {
            outcome: 'failed',
            dryRun,
            priceTableVersion: priceTableVersion(),
            catalogVersion: modelCatalogVersion(),
            pricesApplied: 0,
            pricesSkipped: 0,
            capabilitiesApplied: 0,
            capabilitiesSkipped: 0,
            priceChanges: [],
            capabilityChanges: [],
            warnings: [...new Set(warnings)],
            errors,
        };
    } finally {
        running = false;
    }
};

const joinRenderedLines = (lines: readonly RenderedMessage[]): RenderedMessage =>
    concatMessages(...lines.flatMap((line, index) => (index > 0 ? ['\n', line] : [line])));

const joinCodeList = (items: readonly string[], separator: string): RenderedMessage =>
    concatMessages(
        ...items.flatMap((item, index) => (index > 0 ? [plainText(separator), codeText(item)] : [codeText(item)]))
    );

/** Rich Telegram summary for `/pricing` and `/pricing dry`, folding long diffs and warnings */
export const formatRefreshSummaryMessage = (result: CatalogRefreshResult): RenderedMessage => {
    if (result.outcome === 'busy') return plainText('价格与能力刷新正在进行中，请稍候');
    if (result.outcome === 'failed') return plainText(`刷新失败：${result.errors[0] ?? '详见日志'}`);

    const prefix = result.dryRun ? '预览结果（未写入）' : '刷新完成';
    const priceCount = result.dryRun ? result.priceChanges.length : result.pricesApplied;
    const capabilityCount = result.dryRun ? result.capabilityChanges.length : result.capabilitiesApplied;

    const headline =
        priceCount === 0 && capabilityCount === 0
            ? concatMessages(boldText(prefix), plainText('：价格与能力均无变更'))
            : concatMessages(
                  boldText(prefix),
                  plainText(
                      `：${[
                          ...(priceCount > 0 ? [`${result.dryRun ? '预计更新' : '已更新'}价格 ${priceCount} 条`] : []),
                          ...(capabilityCount > 0
                              ? [`${result.dryRun ? '预计更新' : '已更新'}能力 ${capabilityCount} 个模型`]
                              : []),
                      ].join('，')}`
                  )
              );

    const sections: RenderedMessage[] = [
        headline,
        concatMessages(
            plainText('版本：价目 '),
            codeText(result.priceTableVersion),
            plainText(' / 目录 '),
            codeText(result.catalogVersion)
        ),
    ];

    const changeLines: RenderedMessage[] = [];
    if (result.priceChanges.length > 0) {
        for (const item of result.priceChanges.slice(0, MAX_SUMMARY_ITEMS)) {
            changeLines.push(plainText(`· ${item.summary}`));
        }
        if (result.priceChanges.length > MAX_SUMMARY_ITEMS) {
            changeLines.push(plainText(`…另有 ${result.priceChanges.length - MAX_SUMMARY_ITEMS} 条价格变更`));
        }
    }
    if (result.capabilityChanges.length > 0) {
        for (const item of result.capabilityChanges.slice(0, MAX_SUMMARY_ITEMS)) {
            changeLines.push(concatMessages(plainText('· '), codeText(item.model), plainText(`：${item.summary}`)));
        }
        if (result.capabilityChanges.length > MAX_SUMMARY_ITEMS) {
            changeLines.push(
                plainText(`…另有 ${result.capabilityChanges.length - MAX_SUMMARY_ITEMS} 个模型能力变更`)
            );
        }
    }
    if (changeLines.length > 0) {
        sections.push(renderExpandableBlock(joinRenderedLines(changeLines), '变更明细'));
    }

    if (result.errors.length > 0) {
        sections.push(plainText(`上游错误（${result.errors.length} 条）：${result.errors.slice(0, 3).join('；')}`));
    }

    if (result.warnings.length > 0) {
        const shown = result.warnings.slice(0, MAX_SUMMARY_WARNINGS);
        const warningLines: RenderedMessage[] = shown.map((warning) => plainText(`· ${warning}`));
        if (result.warnings.length > shown.length) {
            warningLines.push(plainText(`…还有 ${result.warnings.length - shown.length} 条`));
        }
        sections.push(renderExpandableBlock(joinRenderedLines(warningLines), `警告（${result.warnings.length} 条）`));
    }

    return joinRenderedLines(sections);
};

/** Concise Chinese summary for the owner's `/pricing` reply */
export const formatRefreshSummaryText = (result: CatalogRefreshResult): string =>
    formatRefreshSummaryMessage(result).text;

const MAX_INLINE_UNPRICED = 5;

/** Rich status message for `/pricing status`: versions, freshness, next changes, unpriced models */
export const formatPricingStatusMessage = async (now: Date = new Date()): Promise<RenderedMessage> => {
    const meta = await loadPriceTableMeta(now);
    const sourcesText = meta.sources.map((source) => `${source.kind} ${source.checkedOn}`).join('、') || '无';
    const sections: RenderedMessage[] = [
        boldText('价目与目录状态'),
        concatMessages(plainText('价目版本：'), codeText(meta.version)),
        concatMessages(plainText('目录版本：'), codeText(modelCatalogVersion())),
        plainText(`最近核对：${meta.checkedOn ?? '未知'}（来源 ${sourcesText}）`),
        meta.nextChanges.length === 0
            ? plainText('未来 30 天没有已知调价')
            : plainText(
                  `未来 30 天调价：${meta.nextChanges
                      .slice(0, 3)
                      .map((change) => `${change.model} ${change.at.slice(0, 10)} ${change.summary}`)
                      .join('；')}`
              ),
    ];

    if (meta.unpricedModels.length === 0) {
        sections.push(plainText('没有未定价模型'));
    } else if (meta.unpricedModels.length <= MAX_INLINE_UNPRICED) {
        sections.push(concatMessages(plainText('未定价模型：'), joinCodeList(meta.unpricedModels, '、')));
    } else {
        sections.push(plainText(`未定价模型（${meta.unpricedModels.length} 个）：`));
        sections.push(
            renderExpandableBlock(
                joinRenderedLines(meta.unpricedModels.map((model) => concatMessages(plainText('· '), codeText(model)))),
                '未定价模型列表'
            )
        );
    }

    return joinRenderedLines(sections);
};

/** Status text for `/pricing status`: versions, freshness, next changes, unpriced models */
export const formatPricingStatusText = async (now: Date = new Date()): Promise<string> =>
    (await formatPricingStatusMessage(now)).text;
