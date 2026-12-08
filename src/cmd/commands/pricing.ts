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
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { match } from 'ts-pattern';
import { reconcileCatalogTraits, type CatalogTraitsReconciliation } from '../../ai/model-traits.js';
import { isOwnerUser } from '../../config/owner.js';
import { sendBotNotice, sendMarkdownNotice } from '../../services/bot-notice-service.js';
import {
    formatPricingStatusMessage,
    formatRefreshSummaryMessage,
    refreshCatalogAndPrices,
} from '../../services/catalog-refresh-service.js';
import { codeText, plainText } from '../../telegram/formatters/entity-text.js';
import { renderExpandableBlock } from '../../telegram/markdown-message.js';

/** Two manual runs closer together than this would only repeat the fetch */
const MANUAL_RUN_DEBOUNCE_MS = 2 * 60 * 1000;

const USAGE_MARKDOWN = [
    '**用法：**',
    '- /pricing — 拉取并刷新价格与能力',
    '- `/pricing dry` — 仅预览上游变更（不写入）',
    '- `/pricing status` — 查看版本、时效与对账状态',
].join('\n');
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
        await sendMarkdownNotice(ctx, formatRefreshSummaryMessage(result));
    } catch (error: unknown) {
        if (!dryRun) lastManualRunAt = previous;
        console.error('[pricing] manual refresh failed:', error);
        await reply(ctx, RUN_FAILED_TEXT);
    }
};

const MAX_RECONCILIATION_LINES = 5;

const joinRenderedLines = (lines: readonly RenderedMessage[]): RenderedMessage =>
    concatMessages(...lines.flatMap((line, index) => (index > 0 ? ['\n', line] : [line])));

/** Rich reconciliation summary for `/pricing status`, folding per-model diffs into an expandable quote */
export const formatReconciliationSummaryMessage = (
    reconciliation: CatalogTraitsReconciliation
): RenderedMessage => {
    if (reconciliation.totalDiffs === 0) {
        return concatMessages(
            plainText('对账表（'),
            codeText(reconciliation.catalogVersion),
            plainText(`）：${reconciliation.rows.length} 个模型目录与代码完全一致（0 项差异）`)
        );
    }
    const differing = reconciliation.rows.filter((row) => row.diffCount > 0);
    const detailLines: RenderedMessage[] = differing
        .slice(0, MAX_RECONCILIATION_LINES)
        .map((row) => {
            const fields = row.entries.filter((entry) => entry.differs).map((entry) => entry.field);
            return concatMessages(plainText('· '), codeText(row.model), plainText(`：${fields.join('、')}`));
        });
    if (differing.length > detailLines.length) {
        detailLines.push(plainText(`…还有 ${differing.length - detailLines.length} 个模型存在差异`));
    }
    return concatMessages(
        plainText('对账表（'),
        codeText(reconciliation.catalogVersion),
        plainText(`）：${differing.length} 个模型共 ${reconciliation.totalDiffs} 项差异`),
        '\n',
        renderExpandableBlock(joinRenderedLines(detailLines), '对账差异明细')
    );
};

/** One concise summary of the code-vs-data reconciliation table for `/pricing status` */
export const formatReconciliationSummary = (reconciliation: CatalogTraitsReconciliation): string =>
    formatReconciliationSummaryMessage(reconciliation).text;

const showStatus = async (ctx: Context): Promise<void> => {
    try {
        const baseStatus = await formatPricingStatusMessage();
        const reconciliation = formatReconciliationSummaryMessage(reconcileCatalogTraits());
        await sendMarkdownNotice(ctx, concatMessages(baseStatus, '\n', reconciliation));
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
        .otherwise(() => sendMarkdownNotice(ctx, USAGE_MARKDOWN));
};

/** Registered as a handler only: the command stays out of `setMyCommands` */
export const registerPricingCommand = (bot: Bot): void => {
    bot.command('pricing', (ctx) => handlePricing(ctx));
};
