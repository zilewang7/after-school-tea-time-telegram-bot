/**
 * `/pricing`: the owner's manual trigger to fetch and refresh prices and model
 * capabilities on demand (Phase 1.1 Sub-design B).
 *
 * Hidden from the public command menu and silent for everybody else: only the
 * owner in a private chat gets an answer. Supports:
 * - `/pricing` — fetch upstream catalogs and apply changes directly
 * - `/pricing dry` — preview upstream diffs without writing to SQLite
 * - `/pricing status` — show table/catalog versions, freshness, next changes,
 *   unpriced models, and code-vs-data reconciliation summary
 */
import type { Bot, Context } from 'grammy';
import { match } from 'ts-pattern';
import { reconcileCatalogTraits, type CatalogTraitsReconciliation } from '../../ai/model-traits.js';
import { isOwnerUser } from '../../config/owner.js';
import { sendBotNotice } from '../../services/bot-notice-service.js';
import {
    formatPricingStatusText,
    formatRefreshSummaryText,
    refreshCatalogAndPrices,
} from '../../services/catalog-refresh-service.js';

/** Two manual runs closer together than this would only repeat the fetch */
const MANUAL_RUN_DEBOUNCE_MS = 2 * 60 * 1000;

const USAGE_TEXT = '用法：/pricing 拉取并刷新价格与能力；/pricing dry 仅预览变更；/pricing status 查看状态';
const RUN_FAILED_TEXT = '刷新失败，详见日志。';
const STATUS_FAILED_TEXT = '读取价目状态失败，见日志。';

/** When the owner last triggered a refresh by hand; null before the first one */
let lastManualRunAt: number | null = null;

/** Only for tests: forget the debounce clock so cases do not depend on each other */
export const resetPricingCommandState = (): void => {
    lastManualRunAt = null;
};

const utcHourMinute = (timestamp: number): string =>
    new Date(timestamp).toISOString().slice(11, 16);

const reply = async (ctx: Context, text: string): Promise<void> => {
    await sendBotNotice(ctx, text);
};

const runRefresh = async (ctx: Context, actorId: number, dryRun: boolean): Promise<void> => {
    const now = Date.now();
    const previous = lastManualRunAt;
    if (!dryRun && previous !== null && now - previous < MANUAL_RUN_DEBOUNCE_MS) {
        await reply(ctx, `刚刚已经刷新过（上次 ${utcHourMinute(previous)} UTC）`);
        return;
    }
    if (!dryRun) lastManualRunAt = now;
    try {
        const result = await refreshCatalogAndPrices(actorId, { dryRun });
        if (!dryRun && (result.outcome === 'busy' || result.outcome === 'failed')) {
            lastManualRunAt = previous;
        }
        await reply(ctx, formatRefreshSummaryText(result));
    } catch (error: unknown) {
        if (!dryRun) lastManualRunAt = previous;
        console.error('[pricing] manual refresh failed:', error);
        await reply(ctx, RUN_FAILED_TEXT);
    }
};

const MAX_RECONCILIATION_LINES = 5;

/** One concise summary of the code-vs-data reconciliation table for `/pricing status` */
export const formatReconciliationSummary = (reconciliation: CatalogTraitsReconciliation): string => {
    if (reconciliation.totalDiffs === 0) {
        return `对账表（${reconciliation.catalogVersion}）：${reconciliation.rows.length} 个模型目录与代码完全一致（0 项差异）`;
    }
    const differing = reconciliation.rows.filter((row) => row.diffCount > 0);
    const details = differing
        .slice(0, MAX_RECONCILIATION_LINES)
        .map((row) => {
            const fields = row.entries.filter((entry) => entry.differs).map((entry) => entry.field);
            return `· ${row.model}：${fields.join('、')}`;
        });
    const more =
        differing.length > details.length ? `\n…还有 ${differing.length - details.length} 个模型存在差异` : '';
    return (
        `对账表（${reconciliation.catalogVersion}）：${differing.length} 个模型共 ${reconciliation.totalDiffs} 项差异：\n` +
        `${details.join('\n')}${more}`
    );
};

const showStatus = async (ctx: Context): Promise<void> => {
    try {
        const baseStatus = await formatPricingStatusText();
        const reconciliationText = formatReconciliationSummary(reconcileCatalogTraits());
        await reply(ctx, `${baseStatus}\n${reconciliationText}`);
    } catch (error: unknown) {
        console.error('[pricing] reading the price status failed:', error);
        await reply(ctx, STATUS_FAILED_TEXT);
    }
};

/** The text after `/pricing`; a non-text context has none */
const argumentOf = (ctx: Context): string => (typeof ctx.match === 'string' ? ctx.match.trim() : '');

/** Owner, private chat, known argument; everything else is ignored silently */
const handlePricing = async (ctx: Context): Promise<void> => {
    if (ctx.chat?.type !== 'private') return;
    const userId = ctx.from?.id;
    if (userId === undefined || !isOwnerUser(userId)) return;
    await match(argumentOf(ctx))
        .with('', () => runRefresh(ctx, userId, false))
        .with('dry', () => runRefresh(ctx, userId, true))
        .with('status', () => showStatus(ctx))
        .otherwise(() => reply(ctx, USAGE_TEXT));
};

/** Registered as a handler only: the command stays out of `setMyCommands` */
export const registerPricingCommand = (bot: Bot): void => {
    bot.command('pricing', (ctx) => handlePricing(ctx));
};
