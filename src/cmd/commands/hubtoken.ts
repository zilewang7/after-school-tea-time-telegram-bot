import type { Bot, Context } from 'grammy';
import { isOwnerUser } from '../../config/owner.js';
import { sendBotNotice } from '../../services/bot-notice-service.js';
import {
    formatHubAuditReport,
    getHubAuditStatus,
    runHubChannelAudit,
    setHubAccessToken,
    type HubAuditDeps,
} from '../../services/hub-channel-audit-service.js';

const USAGE_TEXT = [
    '用法（仅机主私聊）：',
    '/hubtoken <axonhub_access_token> — 更新 Token（立即删除原消息）并触发一次四维指纹巡检',
    '/hubtoken status — 查看当前 Token 剩余有效期与上次巡检结果',
    '/hubtoken scan — 使用现有有效 Token 立即巡检并更新排除列表',
    '/hubtoken dry — 仅预览四维指纹巡检结果，不写入排除列表',
].join('\n');

const formatDuration = (ms: number): string => {
    const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
};

const formatStatusText = (deps?: HubAuditDeps): string => {
    const status = getHubAuditStatus(deps);
    const tokenLine = status.tokenValid
        ? `Token：有效（剩余 ${formatDuration(status.remainingMs)}，过期于 ${status.expMs ? new Date(status.expMs).toISOString() : '-'}）`
        : status.hasToken
            ? 'Token：已过期（巡检静默待机）'
            : 'Token：未配置';
    const scanLine = status.lastScanAtMs !== null
        ? `上次巡检：${new Date(status.lastScanAtMs).toISOString()}，${status.lastScanSummary ?? '-'}`
        : '上次巡检：暂无记录';
    return [
        `Hub 自动巡检状态（目标 Key #${status.targetApiKeyId}，模型 ${status.modelId}）`,
        tokenLine,
        scanLine,
        `近期 Vertex 回落计数：${status.recentFallbackCount}`,
    ].join('\n');
};

export const handleHubTokenCommand = async (ctx: Context, deps?: HubAuditDeps): Promise<void> => {
    const userId = ctx.from?.id;
    if (userId === undefined || !isOwnerUser(userId)) return;
    if (ctx.chat?.type !== 'private') return;

    const rawArg = typeof ctx.match === 'string' ? ctx.match.trim() : '';
    if (rawArg === '') {
        await sendBotNotice(ctx, USAGE_TEXT);
        return;
    }

    const lower = rawArg.toLowerCase();
    if (lower === 'status') {
        await sendBotNotice(ctx, formatStatusText(deps));
        return;
    }
    if (lower === 'scan' || lower === 'dry') {
        const dryRun = lower === 'dry';
        await sendBotNotice(ctx, dryRun ? '开始预览 Hub 渠道四维指纹巡检…' : '开始执行 Hub 渠道四维指纹巡检…');
        const report = await runHubChannelAudit({ dryRun }, deps);
        await sendBotNotice(ctx, formatHubAuditReport(report));
        return;
    }

    // Delete the incoming message containing the JWT before replying
    await ctx.deleteMessage().catch(() => undefined);

    const updated = await setHubAccessToken(rawArg, deps);
    if (!updated.ok) {
        await sendBotNotice(ctx, `Token 更新失败：${updated.reason}`);
        return;
    }

    const ttlText = formatDuration(updated.expMs - (deps?.now ? deps.now() : Date.now()));
    const balanceText = updated.walletBalanceUsd !== null ? `，钱包余额 $${updated.walletBalanceUsd.toFixed(2)}` : '';
    await sendBotNotice(ctx, `Token 已更新并删除原消息（有效期剩余 ${ttlText}${balanceText}），正在执行四维指纹巡检…`);

    const report = await runHubChannelAudit({ dryRun: false }, deps);
    await sendBotNotice(ctx, formatHubAuditReport(report));
};

export const registerHubTokenCommand = (bot: Bot): void => {
    bot.command('hubtoken', (ctx) => handleHubTokenCommand(ctx));
};
