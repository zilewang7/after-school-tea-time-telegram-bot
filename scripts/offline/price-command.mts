/**
 * Offline cases for the owner's `/pricing` command and `catalog-refresh-service`
 * (Phase 1.1 Sub-design B): owner-only private-chat gate, direct apply of
 * upstream price + capability updates without proposal tables, dry-run preview,
 * two-minute debounce, concurrency lock, `/pricing status` (no fetch), and
 * settings audit logging.
 *
 * Run: npx tsx scripts/offline/price-command.mts
 */
import type { Chat, Update } from 'grammy/types';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, messageUpdate, quietly, userOf } from './fake-telegram.mts';
import type { CatalogFetcher } from '../../src/services/price-catalog-types.js';

process.env.OWNER_USER_ID = '4242';
process.env.OWNER_DISPLAY_NAME = '机主';
process.env.BOT_USER_ID = '7777';
process.env.BOT_NAME = 'K-ON';

const db = await setupOfflineDb();
const { Message } = db;
const pricingConfig = await import('../../src/config/model-pricing.js');
const priceService = await import('../../src/services/model-price-service.js');
const catalogService = await import('../../src/services/model-catalog-service.js');
const refreshService = await import('../../src/services/catalog-refresh-service.js');
const pricingCommand = await import('../../src/cmd/commands/pricing.js');
const { ModelPriceEntry } = await import('../../src/db/modelPriceDTO.js');
const { ModelCatalogEntryRow } = await import('../../src/db/modelCatalogDTO.js');
const { SettingsAudit } = await import('../../src/db/settingsAuditDTO.js');
const { insertReplyMetric } = await import('../../src/db/queries/reply-metrics.js');
const { ReplyMetric } = await import('../../src/db/replyMetricDTO.js');

const OWNER_ID = 4242;
const OUTSIDER_ID = 6262;
const GROUP_ID = -1009004242;

const fetchedUrls: string[] = [];

const emptyCatalogs: CatalogFetcher = async (url) => {
    fetchedUrls.push(url);
    return { status: 200, body: url.endsWith('.toml') ? '' : '{}' };
};

const UPDATED_TOML = `schema = 2

[cost.text.input]
price = 0.25
cache = { read = 0.025 }

[cost.text.output]
price = 1.25

[capabilities]
tools = { supported = true }
reasoning = { supported = true, effort = ["low", "medium"] }
`;

const driftCatalogs: CatalogFetcher = async (url) => {
    fetchedUrls.push(url);
    if (url.endsWith('/openai/models/gpt-6-luna.toml')) {
        return { status: 200, body: UPDATED_TOML };
    }
    return { status: 200, body: url.endsWith('.toml') ? '' : '{}' };
};

refreshService.setCatalogRefreshFetcher(emptyCatalogs);

const { bot, telegram } = createFakeBot();
pricingCommand.registerPricingCommand(bot);

const payloadTextOf = (payload: Readonly<Record<string, unknown>>): string =>
    typeof payload.text === 'string' ? payload.text : '';

const repliesOf = (): readonly string[] =>
    telegram.callsOf('sendMessage').map((call) => payloadTextOf(call.payload));

const privateChatOf = (userId: number): Chat.PrivateChat => ({
    id: userId,
    type: 'private',
    first_name: `user-${userId}`,
});

const privateCommandUpdate = (userId: number, text: string): Update => {
    const command = /^\S+/.exec(text)?.[0] ?? text;
    return {
        update_id: takeMessageId(),
        message: {
            message_id: takeMessageId(),
            date: Math.floor(Date.now() / 1000),
            chat: privateChatOf(userId),
            from: userOf(userId),
            text,
            entities: [{ type: 'bot_command', offset: 0, length: command.length }],
        },
    };
};

const sendPrivateCommand = async (text: string, userId: number = OWNER_ID): Promise<void> => {
    await bot.handleUpdate(privateCommandUpdate(userId, text));
};

const sendGroupCommand = async (text: string, userId: number = OWNER_ID): Promise<void> => {
    await bot.handleUpdate(
        messageUpdate({ chatId: GROUP_ID, messageId: takeMessageId(), userId, text })
    );
};

const resetState = async (): Promise<void> => {
    telegram.reset();
    fetchedUrls.length = 0;
    pricingCommand.resetPricingCommandState();
    refreshService.setCatalogRefreshFetcher(emptyCatalogs);
    await ModelPriceEntry.destroy({ where: {} });
    await ModelCatalogEntryRow.destroy({ where: {} });
    await SettingsAudit.destroy({ where: {} });
    await ReplyMetric.destroy({ where: {} });
    await priceService.loadModelPrices();
    await quietly(() => catalogService.loadModelCatalog());
};

const results: CaseResult[] = [];

results.push(
    await runCase('access: non-owner and group chats get silence and trigger no fetch', async () => {
        await resetState();
        await sendPrivateCommand('/pricing', OUTSIDER_ID);
        await sendGroupCommand('/pricing', OWNER_ID);
        await sendGroupCommand('/pricing status', OWNER_ID);
        expect(repliesOf().length === 0, `no reply sent (got ${repliesOf().length})`);
        expect(fetchedUrls.length === 0, `no fetch attempted (got ${fetchedUrls.length})`);
    })
);

results.push(
    await runCase('manual /pricing fetches and reports no changes when catalogs are empty', async () => {
        await resetState();
        await quietly(() => sendPrivateCommand('/pricing'));
        const replies = repliesOf();
        expect(replies.length === 1, `one reply sent (got ${replies.length})`);
        expect(replies[0]?.includes('均无变更') === true, `no-change summary (got ${String(replies[0])})`);
        expect(fetchedUrls.length > 0, 'fetcher was invoked');
        const stored = await Message.findAll({ where: { chatId: OWNER_ID, fromBotSelf: true } });
        expect(stored.length >= 1, 'reply was persisted as a bot notice');
    })
);

results.push(
    await runCase('manual /pricing dry previews without mutating DB; /pricing applies directly and audits', async () => {
        await resetState();
        refreshService.setCatalogRefreshFetcher(driftCatalogs);

        await quietly(() => sendPrivateCommand('/pricing dry'));
        const dryCall = telegram.callsOf('sendMessage').at(-1);
        const dryReply = repliesOf().at(-1) ?? '';
        const dryEntities = Array.isArray(dryCall?.payload.entities) ? dryCall.payload.entities : [];
        expect(dryCall?.payload.parse_mode === undefined, 'dry-run uses entities, not parse_mode');
        expect(
            dryEntities.some(
                (entity) =>
                    typeof entity === 'object' &&
                    entity !== null &&
                    'type' in entity &&
                    entity.type === 'expandable_blockquote'
            ),
            'dry-run folds diff details into expandable_blockquote'
        );
        expect(dryReply.includes('预览结果（未写入）'), `dry-run reply header (got ${dryReply})`);
        expect(dryReply.includes('预计更新价格 1 条') && dryReply.includes('预计更新能力 1 个模型'), `dry-run counts (got ${dryReply})`);
        expect(pricingConfig.findModelPrice('gpt-6-luna')?.inputPerM === 0.1, 'dry-run did not mutate prices');

        // dry-run does not trip the 2-minute debounce for a real refresh
        await quietly(() => sendPrivateCommand('/pricing'));
        const applyReply = repliesOf().at(-1) ?? '';
        expect(applyReply.includes('刷新完成'), `apply reply header (got ${applyReply})`);
        expect(applyReply.includes('已更新价格 1 条') && applyReply.includes('已更新能力 1 个模型'), `apply counts (got ${applyReply})`);
        expect(pricingConfig.findModelPrice('gpt-6-luna')?.inputPerM === 0.25, 'price applied directly to registry');
        const luna = await catalogService.findCatalogRow('gpt-6-luna');
        expect(
            JSON.stringify(luna?.capabilities.reasoning?.efforts) === '["low","medium"]',
            `capability applied directly to catalog (got ${JSON.stringify(luna?.capabilities.reasoning?.efforts)})`
        );

        const priceAudits = await SettingsAudit.count({ where: { scope: 'pricing' } });
        const catalogAudits = await SettingsAudit.count({ where: { scope: 'model-catalog' } });
        expect(priceAudits === 1 && catalogAudits === 1, `both writes audited (price=${priceAudits}, catalog=${catalogAudits})`);

        // Second immediate /pricing hits the 2-minute debounce without fetching
        const fetchCountBeforeDebounce = fetchedUrls.length;
        await quietly(() => sendPrivateCommand('/pricing'));
        const debouncedReply = repliesOf().at(-1) ?? '';
        expect(debouncedReply.includes('刚刚已经刷新过'), `debounce notice (got ${debouncedReply})`);
        expect(fetchedUrls.length === fetchCountBeforeDebounce, 'debounced call did not fetch');
    })
);

results.push(
    await runCase('concurrency lock rejects an overlapping refresh with busy', async () => {
        await resetState();
        let releaseFetch!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseFetch = resolve;
        });
        refreshService.setCatalogRefreshFetcher(async (url) => {
            await gate;
            return { status: 200, body: url.endsWith('.toml') ? '' : '{}' };
        });

        const firstPromise = quietly(() => refreshService.refreshCatalogAndPrices(OWNER_ID));
        // Let the first run enter the fetcher
        await Promise.resolve();
        const second = await refreshService.refreshCatalogAndPrices(OWNER_ID);
        expect(second.outcome === 'busy', `overlapping refresh gets busy (got ${second.outcome})`);
        releaseFetch();
        const first = await firstPromise;
        expect(first.outcome === 'ok', `first refresh completes ok (got ${first.outcome})`);
    })
);

results.push(
    await runCase('/pricing status never fetches and reports versions, unpriced models and reconciliation', async () => {
        await resetState();
        const recent = new Date();
        await insertReplyMetric({
            chatId: GROUP_ID,
            userMessageId: takeMessageId(),
            firstMessageId: takeMessageId(),
            versionId: 1,
            triggerUserId: OWNER_ID,
            model: 'unpriced-custom-model',
            platform: 'openai',
            route: null,
            commandType: 'chat',
            isRetry: false,
            startedAt: recent,
            requestStartedAt: recent,
            firstChunkAt: recent,
            finishedAt: recent,
            outcome: 'ok',
            errorKind: null,
            errorSummary: null,
            rounds: 1,
            toolCalls: 0,
            toolFailures: 0,
            toolUsage: [],
            promptTokens: 100,
            cachedTokens: 0,
            cacheWriteTokens: null,
            outputTokens: 20,
            thoughtsTokens: null,
            imageOutputTokens: null,
            contextMessages: 1,
            contextImages: 0,
            textChars: 2,
            thinkingChars: 0,
            hasImage: false,
            imageCount: 0,
            hasSticker: false,
            hasFile: false,
            roundRetries: null,
            tierRequested: null,
            priorityRounds: null,
            priorityPromptTokens: null,
            priorityCachedTokens: null,
            priorityOutputTokens: null,
            resumedRounds: null,
            checkpointRounds: null,
            thinkingEffortRequested: null,
            thinkingEffortSent: null,
            catalogVersion: null,
        });

        await quietly(() => sendPrivateCommand('/pricing status'));
        expect(fetchedUrls.length === 0, 'status never touches the network');
        const statusCall = telegram.callsOf('sendMessage').at(-1);
        const reply = repliesOf().at(-1) ?? '';
        expect(statusCall?.payload.parse_mode === undefined, '/pricing status uses entities');
        expect(
            Array.isArray(statusCall?.payload.entities) && statusCall.payload.entities.length > 0,
            '/pricing status carries entity formatting'
        );
        expect(reply.includes('价目版本：'), `includes price version (got ${reply})`);
        expect(reply.includes('目录版本：'), `includes catalog version (got ${reply})`);
        expect(reply.includes('unpriced-custom-model'), `lists unpriced model (got ${reply})`);
        expect(reply.includes('对账表'), `includes reconciliation summary (got ${reply})`);
        expect(!reply.includes('提案'), 'no mention of removed proposals');
    })
);

results.push(
    await runCase('unknown /pricing subcommand answers with usage and does not fetch', async () => {
        await resetState();
        await sendPrivateCommand('/pricing bogus');
        expect(fetchedUrls.length === 0, 'unknown subcommand does not fetch');
        const usageCall = telegram.callsOf('sendMessage').at(-1);
        expect(usageCall?.payload.parse_mode === undefined, 'usage uses entities');
        expect(
            Array.isArray(usageCall?.payload.entities) && usageCall.payload.entities.length > 0,
            'usage carries bold/code entities'
        );
        expect((repliesOf().at(-1) ?? '').includes('用法：'), 'usage text returned');

        // Warnings in refresh summary fold into expandable_blockquote
        const withWarnings = refreshService.formatRefreshSummaryMessage({
            outcome: 'ok',
            dryRun: true,
            priceTableVersion: 'v1',
            catalogVersion: 'v1',
            pricesApplied: 0,
            pricesSkipped: 0,
            capabilitiesApplied: 0,
            capabilitiesSkipped: 0,
            priceChanges: [],
            capabilityChanges: [],
            warnings: ['上游字段缺失 A', '上游字段缺失 B'],
            errors: [],
        });
        expect(
            withWarnings.entities.some((entity) => entity.type === 'expandable_blockquote'),
            'refresh warnings fold into expandable_blockquote'
        );
    })
);

refreshService.setCatalogRefreshFetcher(null);
reportResults(results);
