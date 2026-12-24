import './config/load-env.js';
import { installHttpDispatcher } from './shared/http-dispatcher.js';
import { Api, Bot } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import { SocksProxyAgent } from "socks-proxy-agent";
import { cmdLoad } from './cmd/index.js';
import { replyLoad } from './reply/index.js';
import { autoClear, autoSave, autoUpdate, stopAutoClear } from './ingest/index.js';
import { autoReaction } from './db/message-reaction-save.js';
import { closeDatabase, initDatabase } from './db/index.js';
import { sweepExpiredJailbreakSessions } from './services/jailbreak-session-service.js';
import { settledWithin } from './shared/settled-within.js';
import { menuLoad } from './cmd/menu.js';
import { initMcpClients, shutdownMcp } from './ai/mcp/index.js';
import { requireBotToken } from './config/bot-token.js';
import { getBotProxy, getLocalApiRoot } from './config/runtime.js';
import { isTestInstance, getAllowedChatIds, isAllowlistConfigured } from './config/instance.js';
import { getOwnerUserId } from './config/owner.js';
import { POLLING_ALLOWED_UPDATES } from './config/polling-updates.js';
import { registerSenderGate } from './config/sender-gate.js';
import { startCustomEmojiRecovery } from './services/custom-emoji-service.js';
import {
    startBackgroundMediaMigration,
    stopBackgroundMediaMigration,
} from './services/media-externalize-migrator.js';
import { logWidgetReadiness, logWidgetRendererReadiness } from './telegram/widget-readiness.js';
import { reconcileInterruptedResponses } from './services/bot-message-service.js';
import { getGlobalDefaultModel, loadChatSettingsCache } from './services/chat-settings-service.js';
import { loadPromptTemplatesCache } from './services/prompt-templates-cache.js';
import { configurePrivateChatGate, shouldAllowIncomingChat } from './services/private-chat-gate.js';
import { startPanel, stopPanel } from './panel/index.js';
import { panelWidgetSharePort } from './panel/share/widget-share-adapter.js';
import { registerWidgetSharePort } from './services/widget-share-port.js';
import { loadModelPrices } from './services/model-price-service.js';
import { loadModelCatalog } from './services/model-catalog-service.js';
import { startDeletedMessageWatch } from './services/luoxu-deleted-service.js';
import { startHubChannelAuditWatcher, stopHubChannelAuditWatcher } from './services/hub-channel-audit-service.js';
import {
    markPollingFailed,
    markPollingRunning,
    markPollingStarting,
    markPollingStopped,
} from './services/polling-status.js';
import {
    SCHEDULER_STOP_TIMEOUT_MS,
    startScheduler,
    stopScheduler,
} from './services/scheduler-engine.js';
import { createScheduledTaskExecutor } from './reply/scheduled-task-executor.js';

const botToken = requireBotToken();

// Slow-but-healthy large-media requests must not be cut off by fetch defaults.
installHttpDispatcher();

const proxyUrl = getBotProxy();
const localApiRoot = getLocalApiRoot();

// Local Bot API: talk to the in-cluster server over plain HTTP (no proxy needed,
// and it raises the getFile limit to 200MB). Otherwise use the cloud API through
// the SOCKS proxy (undici fetch can't speak SOCKS).
const botConfig = localApiRoot
  ? {
      client: { apiRoot: localApiRoot },
    }
  : proxyUrl
    ? {
        client: {
          baseFetchConfig: {
            agent: new SocksProxyAgent(proxyUrl),
            compress: true,
          },
        },
      }
    : undefined;

const bot = new Bot(botToken, botConfig);

// Private-chat membership lookups (design W2): a separate client without
// autoRetry, so a rate limit fails fast instead of being slept on inside updates
configurePrivateChatGate(new Api(botToken, botConfig?.client));

// Flood-wait safety net: retry any API call on 429 per retry_after.
// Pacing (edit coalescing, per-chat budget) stays in edit-coordinator.
bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }));

// Chat gating (design W2, Fail-Closed): allowlisted groups, explicitly listed
// private users, OWNER_USER_ID, and private chats of whitelisted group members
// pass; every other update is dropped before any DB write or reply.
bot.use(async (ctx, next) => {
    if (!(await shouldAllowIncomingChat(ctx.chat?.id, ctx.chat?.type))) return;
    return next();
});

// 保存消息
autoSave(bot);
// 更新编辑的消息
autoUpdate(bot);
// 记录用户的消息 reaction（Telegram 只对管理员 bot 推送；不过回复路径）
autoReaction(bot);
// 自动清除一周前的消息
autoClear();
// 监测用户编辑消息，为 bot 消息添加重试按钮

// 其他 bot 的消息到此为止：上面已经落库(仍可作为上下文)，下面的响应路径一概不走
registerSenderGate(bot);

// 加载菜单
menuLoad(bot);
// 使用命令
cmdLoad(bot);
// 使用回复
replyLoad(bot);

// catch error
bot.catch((error) => {
    console.log(error)
})

// Last-resort guards: never let a single detached async error crash the bot process.
process.on('unhandledRejection', (reason) => {
    console.error('[process] Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (error) => {
    console.error('[process] Uncaught exception:', error);
});

// 设置简介(测试实例跳过,避免测试 bot 顶着正式简介出现在主群)
if (!isTestInstance()) {
    bot.api.setMyShortDescription("A large language model chatbot optimized for group chat\nhttps://github.com/zilewang7/after-school-tea-time-telegram-bot");
    bot.api.setMyShortDescription("为群组内聊天优化的大语言模型聊天机器人\nhttps://github.com/zilewang7/after-school-tea-time-telegram-bot", {
        language_code: "zh"
    });
    bot.api.setMyDescription("Send a message in private chat, or @mention / reply to me in a group to chat with reply-tree context. Send /help for more.");
    bot.api.setMyDescription("私聊直接发消息、群内 @我 或回复我的消息即可按回复链上下文对话，发送 /help 查看详细说明。", {
        language_code: "zh"
    });
}

/**
 * How long the shutdown waits for bot.stop(), which confirms the last update
 * with one more getUpdates round trip through the proxy. pm2 kills the process
 * 15s after the signal (scripts/deploy/pm2.config.cjs): the panel (3s), this,
 * MCP transport cleanup (1s) and the database (5s) have to fit into that.
 */
const BOT_STOP_TIMEOUT_MS = 6_000;
const MCP_STOP_TIMEOUT_MS = 1_000;

// Graceful shutdown: the test instance clears its server-side command list so
// members of shared groups never see stale test-bot commands after it exits.
let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[process] ${signal} received, shutting down...`);
    // Stop scheduler & background sweeps before draining so write locks clear
    const schedulerStopped = await stopScheduler(SCHEDULER_STOP_TIMEOUT_MS);
    if (!schedulerStopped) console.log('[process] scheduler did not drain in time');
    stopHubChannelAuditWatcher();
    stopBackgroundMediaMigration();
    stopAutoClear();
    if (isTestInstance()) {
        const allowed = getAllowedChatIds();
        await bot.api.deleteMyCommands().catch(() => undefined);
        for (const chatId of allowed) {
            await bot.api
                .deleteMyCommands({ scope: { type: 'chat', chat_id: chatId } })
                .catch(() => undefined);
        }
        console.log('[process] Test-instance command cleanup done');
    }
    await stopPanel();
    // Bounded, so that a proxy that hangs cannot use up the time the database needs
    const stopped = await settledWithin(bot.stop(), BOT_STOP_TIMEOUT_MS);
    if (!stopped) console.log('[process] the bot did not stop in time');
    // Close MCP client connections after handlers settle, bounded so a stuck
    // MCP server cannot block closeDatabase() or WAL checkpointing.
    try {
        const mcpStopped = await settledWithin(shutdownMcp(), MCP_STOP_TIMEOUT_MS);
        if (!mcpStopped) console.log('[process] MCP clients did not stop in time');
    } catch (error) {
        console.error('[process] MCP shutdown failed:', error);
    }
    // Last, after everything that may still write. See closeDatabase for why
    // the write-ahead log must not outlive the process.
    const closed = await closeDatabase();
    console.log(closed ? '[process] database closed' : '[process] database did not close in time');
    process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

// 启动
async function main() {
    // Wait for additive schema creation before taking updates. Startup never
    // alters the multi-GB message table; writes still must not race DDL.
    await initDatabase();
    console.log('[db] Schema ready');
    // Unconditional wiring (independent of WEBAPP_PORT) so version switches
    // keep creating SQLite share rows for group widget links.
    registerWidgetSharePort(panelWidgetSharePort);
    // Expired `/jb` trees are already ignored by the read path; removing them
    // keeps the table small and `/jb list` honest
    await sweepExpiredJailbreakSessions().catch((error: unknown) => {
        console.error('[startup] Failed to sweep expired jailbreak sessions:', error);
    });
    // Deleted messages are only visible to luoxu's MTProto account; this polls
    // its deletion list and marks rows, so the model can see `[deleted]`.
    // No-op without LUOXU_PREVIEW_URL; never on the reply path.
    startDeletedMessageWatch();
    // Price table and model catalog live in SQLite; both loaders fall back to the
    // built-in seed on failure, so a broken row never blocks startup.
    await loadModelPrices();
    await loadModelCatalog();
    // Per-chat and global settings are read synchronously from memory by the
    // reply path, so they must be loaded before the first update
    await loadChatSettingsCache();
    // The prompt templates chat settings may name load right after them: both
    // caches are read synchronously by the reply path
    await loadPromptTemplatesCache();
    console.log(`Initial model: ${getGlobalDefaultModel()}`);
    if (!isAllowlistConfigured()) {
        const ownerId = getOwnerUserId();
        console.warn(
            ownerId !== null
                ? `[config] WARNING: ALLOWED_CHAT_IDS is unset/empty — fail-closed mode: only OWNER_USER_ID (${ownerId}) private chat is allowed.`
                : '[config] WARNING: ALLOWED_CHAT_IDS and OWNER_USER_ID are both unset — fail-closed mode: all incoming chats will be ignored.'
        );
    }
    // No session survives a restart: replies still marked as streaming were cut
    // off, so they get their stop button replaced by a retry that works
    await reconcileInterruptedResponses(bot.api).catch((error: unknown) => {
        console.error('[startup] Failed to reconcile interrupted responses:', error);
    });
    startCustomEmojiRecovery(bot);
    startBackgroundMediaMigration();
    // Phase 0 trigger visibility: log whether the widget methods exist on the
    // configured Bot API roots and whether the card renderer answers. Both are
    // fire-and-forget; a missing renderer only warns and never delays startup.
    void logWidgetReadiness();
    void logWidgetRendererReadiness();
    await initMcpClients();
    console.log('[mcp] Initialization complete');
    // Listening before "Bot started" is logged: e2e treats that line as ready
    await startPanel({ api: bot.api, clientConfig: botConfig?.client });
    // Persistent scheduled tasks: starts after interrupted-response reconciliation,
    // MCP initialization, and panel startup so due `agent` tasks have full tool
    // and link readiness and never race startup reconciliation.
    await startScheduler({
        executor: createScheduledTaskExecutor({ api: bot.api }),
    });
    startHubChannelAuditWatcher(bot.api);
    // Test instance: never react to updates queued while it was offline
    // (it shares a group with the production bot)
    // onStart fires when long polling actually begins; the promise bot.start()
    // returns only settles when the bot STOPS, so the old `.then()` here logged
    // "Bot started" on shutdown — and anything waiting for that line (the e2e
    // wrapper) waited forever.
    // The reaction updates are only delivered when listed explicitly (see
    // config/polling-updates.ts); the bot must also be a chat administrator.
    // /api/health reports each edge (deploy:check --wait waits for `running`).
    // A rejection is grammY giving up (401 revoked token, 409 another poller):
    // the process stays up for the panel, and health says `error`.
    markPollingStarting();
    bot.start({
        allowed_updates: POLLING_ALLOWED_UPDATES,
        drop_pending_updates: isTestInstance(),
        onStart: (me) => {
            markPollingRunning();
            console.log(`Bot started as @${me.username}`);
        },
    }).then(
        () => markPollingStopped(),
        (error: unknown) => {
            markPollingFailed(error);
            console.error('[polling] long polling ended with an error:', error);
        }
    );
}

main().catch((error: unknown) => {
    // Polling never began: say so instead of `starting` forever, if the panel is up
    markPollingFailed(error);
    console.error(error);
});