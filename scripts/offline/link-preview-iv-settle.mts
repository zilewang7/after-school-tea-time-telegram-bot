/**
 * Link preview two-stage Instant-View readiness (Solutions 1 + 3):
 *
 * - Solution 1: on known Instant-View hosts (fixupx.com / fxtwitter.com / ...),
 *   a first 'ready' frame without cached_page (no full_text / page_photo_*)
 *   waits a short bounded window for Telegram to attach Instant View;
 * - if Instant View never arrives before the settle timeout, the outer card is
 *   cached as ready without stalling indefinitely;
 * - non-IV hosts do not wait beyond the first ready frame;
 * - if the message is deleted mid-settle ('none' on a later poll), the already
 *   captured ready card is preserved;
 * - Solution 3: a ready row on a known IV host missing IV content (e.g. a
 *   historical row or one whose IV arrived after the settle window) gets one
 *   live /preview-url upgrade recheck when buildContext reads it, and stamps
 *   ivRecheckedAt so genuinely non-IV links are never rechecked again;
 * - the panel's dry run never rechecks (no network, no cache write), and on the
 *   reply path a recheck slower than its budget keeps the cached card while
 *   the recheck finishes in the background and upgrades the cache;
 * - runSchemaMigrations idempotently adds ivRecheckedAt to link_preview_cache.
 *
 * luoxu is a local stub; no network. Run:
 * npx tsx scripts/offline/link-preview-iv-settle.mts
 */
import type { Chat, Update, User } from 'grammy/types';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, groupChat, quietly, waitUntil } from './fake-telegram.mts';
import { startLuoxuPreviewStub, type ReadyPreview, type StubMedia } from './support/luoxu-preview-stub.mts';
import type { ModelCapabilities, UnifiedMessage } from '../../src/ai/types.js';

const luoxu = await startLuoxuPreviewStub();

// Fast timers so the offline suite finishes in milliseconds instead of waiting 4-10s.
process.env.LUOXU_PREVIEW_URL = luoxu.url;
process.env.LUOXU_PREVIEW_POLL_INTERVAL_MS = '20';
process.env.LUOXU_PREVIEW_IV_SETTLE_MS = '120';
process.env.LUOXU_PREVIEW_IV_RECHECK_COOLDOWN_MS = '30';
delete process.env.LUOXU_OCR_URL;
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_USER_ID = '7777';
delete process.env.ALLOWED_CHAT_IDS;

await setupOfflineDb();
const { autoSave } = await import('../../src/ingest/auto-save.js');
const { getMessage } = await import('../../src/db/index.js');
const { LinkPreviewCache } = await import('../../src/db/linkPreviewCacheDTO.js');
const { acquireLinkPreview, getLinkPreviewOutcome } = await import(
    '../../src/services/luoxu-preview-service.js'
);
const { buildContext } = await import('../../src/reply/context-builder.js');
const { isAsyncPreviewPending } = await import('../../src/state.js');
const { sequelize } = await import('../../src/db/config.js');
const { runSchemaMigrations } = await import('../../src/db/schema-migrations.js');
const { QueryTypes } = await import('@sequelize/core');

const { bot } = createFakeBot();
autoSave(bot);

const VISION: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: true,
};

const GROUP_CHAT_ID = -1007800000022;
const GROUP = groupChat(GROUP_CHAT_ID);
const FROM: User = { id: 222, is_bot: false, first_name: '测试用户' };
let nextUpdateId = 1;
let sentAt = 1_800_200_000;

const messageUpdateOf = (chat: Chat.SupergroupChat, messageId: number, text: string): Update => ({
    update_id: (nextUpdateId += 1),
    message: { message_id: messageId, date: (sentAt += 10), chat, from: FROM, text },
});

const ingest = async (messageId: number, text: string): Promise<void> => {
    await quietly(async () => {
        await bot.handleUpdate(messageUpdateOf(GROUP, messageId, text));
        await waitUntil(
            `the preview work on message ${messageId} to end`,
            () => !isAsyncPreviewPending(GROUP_CHAT_ID, messageId)
        );
    });
};

const sampleJpeg = (tag: string): Buffer => Buffer.from(`fake-jpeg-${tag}`);

const mediaItem = (which: string, tag: string): StubMedia => ({
    which,
    mime: 'image/jpeg',
    bytes: sampleJpeg(tag),
});

const imagePartsOf = (messages: readonly UnifiedMessage[]): number =>
    messages.reduce(
        (total, message) => total + message.content.filter((part) => part.type === 'image').length,
        0
    );

const allTextOf = (messages: readonly UnifiedMessage[]): string =>
    messages
        .flatMap((message) => message.content)
        .flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
        .join('\n');

/** Poll the cache row until `condition` holds; the upgrade lands in the background */
const waitForRow = async (
    url: string,
    condition: (row: InstanceType<typeof LinkPreviewCache> | null) => boolean
): Promise<boolean> => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if (condition(await LinkPreviewCache.findByPk(url))) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
};

/** An IV-host row that is due for its one upgrade recheck, with a full card waiting on the URL path */
const seedDueIvRow = async (messageId: number, url: string, fullText: string): Promise<void> => {
    luoxu.setMessagePreview(messageId, {
        title: 'Outer Card',
        siteName: 'FxTwitter',
        fullText: null,
        media: [mediaItem('photo', `due-photo-${messageId}`)],
    });
    await ingest(messageId, `看 ${url}`);
    const row = await LinkPreviewCache.findByPk(url);
    await row?.update({ lastAttemptAt: new Date(Date.now() - 60_000) });
    luoxu.setUrlPreview(url, {
        title: 'Full Card',
        siteName: 'FxTwitter',
        fullText,
        media: [
            mediaItem('photo', `due-photo-${messageId}`),
            mediaItem('page_photo_0', `due-p0-${messageId}`),
        ],
    });
};

const urlCallsFor = (url: string): number =>
    luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;

const results: CaseResult[] = [];

results.push(
    await runCase('Solution 1: known IV host waits within settle window and captures full Instant View', async () => {
        const messageId = takeMessageId();
        const url = `https://fixupx.com/tester/status/${messageId}`;
        const stage1: ReadyPreview = {
            title: 'FixupX Stage 1',
            siteName: 'FixupX',
            fullText: null,
            media: [mediaItem('photo', `s1-${messageId}`)],
        };
        const stage2: ReadyPreview = {
            title: 'FixupX Stage 2',
            siteName: 'FixupX',
            fullText: '完整推文正文（含第5张图说明）',
            media: [
                mediaItem('photo', `s2-photo-${messageId}`),
                mediaItem('page_photo_0', `s2-p0-${messageId}`),
                mediaItem('page_photo_1', `s2-p1-${messageId}`),
            ],
        };
        luoxu.setMessagePreviewSequence(messageId, ['pending', stage1, stage2]);

        await ingest(messageId, `看这个 ${url}`);

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `status is ready (got ${row?.status})`);
        expect(
            row?.fullText === '完整推文正文（含第5张图说明）',
            `fullText captured from stage 2 (got ${row?.fullText})`
        );
        expect(row?.mediaExpected === 3, `mediaExpected is 3 (got ${row?.mediaExpected})`);
        expect(row?.mediaFailed === 0, `mediaFailed is 0 (got ${row?.mediaFailed})`);
        const stored: unknown = JSON.parse(row?.mediaItems ?? '[]');
        const locators = Array.isArray(stored)
            ? stored.map((item: { which?: string }) => item.which ?? '').join(',')
            : '';
        expect(locators === 'photo,page_photo_0,page_photo_1', `ordered media (got ${locators})`);
    })
);

results.push(
    await runCase('Solution 1: known IV host without IV settles cleanly after timeout', async () => {
        const messageId = takeMessageId();
        const url = `https://fixupx.com/noiv/status/${messageId}`;
        const outerOnly: ReadyPreview = {
            title: 'Outer Only Tweet',
            siteName: 'FixupX',
            fullText: null,
            media: [mediaItem('photo', `noiv-${messageId}`)],
        };
        luoxu.setMessagePreview(messageId, outerOnly);

        const beforePolls = luoxu.askedTo('/preview').filter((entry) => entry.messageId === messageId).length;
        await ingest(messageId, url);
        const afterPolls = luoxu.askedTo('/preview').filter((entry) => entry.messageId === messageId).length;

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `status is ready (got ${row?.status})`);
        expect(row?.fullText === null, `fullText stays null (got ${row?.fullText})`);
        expect(row?.mediaExpected === 1, `mediaExpected is 1 (got ${row?.mediaExpected})`);
        expect(
            afterPolls - beforePolls > 1,
            `polled more than once during IV settle window (got ${afterPolls - beforePolls})`
        );
    })
);

results.push(
    await runCase('Solution 1: non-IV host does not wait extra polls after first ready', async () => {
        const messageId = takeMessageId();
        const url = `https://example.com/post/${messageId}`;
        luoxu.setMessagePreview(messageId, {
            title: 'Normal Site',
            siteName: 'example.com',
            fullText: null,
            media: [mediaItem('photo', `normal-${messageId}`)],
        });

        await ingest(messageId, url);

        const polls = luoxu.askedTo('/preview').filter((entry) => entry.messageId === messageId);
        expect(polls.length === 1, `single /preview poll for non-IV host (got ${polls.length})`);
    })
);

results.push(
    await runCase('Solution 1: message deleted mid-settle keeps the ready card already captured', async () => {
        const messageId = takeMessageId();
        const url = `https://fxtwitter.com/deleted/status/${messageId}`;
        const stage1: ReadyPreview = {
            title: 'Captured Before Delete',
            siteName: 'FxTwitter',
            fullText: null,
            media: [mediaItem('photo', `del-${messageId}`)],
        };
        luoxu.setMessagePreviewSequence(messageId, [stage1, null]);

        await ingest(messageId, url);

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `still ready after delete mid-settle (got ${row?.status})`);
        expect(row?.title === 'Captured Before Delete', `keeps stage 1 title (got ${row?.title})`);
        expect(row?.mediaExpected === 1, `keeps stage 1 photo (got ${row?.mediaExpected})`);
    })
);

results.push(
    await runCase('Solution 3: buildContext upgrades incomplete IV row once and stamps ivRecheckedAt', async () => {
        const messageId = takeMessageId();
        const url = `https://fxtwitter.com/legacy/status/${messageId}`;
        luoxu.setMessagePreview(messageId, {
            title: 'Legacy Outer Card',
            siteName: 'FxTwitter',
            fullText: null,
            media: [mediaItem('photo', `legacy-photo-${messageId}`)],
        });
        await ingest(messageId, `转发 ${url}`);

        const initialRow = await LinkPreviewCache.findByPk(url);
        expect(initialRow?.ivRecheckedAt === null, 'ivRecheckedAt starts null');
        await initialRow?.update({ lastAttemptAt: new Date(Date.now() - 60_000) });

        luoxu.setUrlPreview(url, {
            title: 'Legacy Full Card',
            siteName: 'FxTwitter',
            fullText: '补齐后的完整推文正文',
            media: [
                mediaItem('photo', `legacy-photo-${messageId}`),
                mediaItem('page_photo_0', `legacy-p0-${messageId}`),
                mediaItem('page_photo_1', `legacy-p1-${messageId}`),
            ],
        });

        const msg = await getMessage(GROUP_CHAT_ID, messageId);
        expect(msg !== null, 'message saved');
        if (msg === null) return;

        const beforeUrlCalls = luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;
        const ctx1 = await quietly(() => buildContext(msg, { capabilities: VISION }));
        const afterFirstUrlCalls = luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;

        expect(
            afterFirstUrlCalls - beforeUrlCalls === 1,
            `one /preview-url upgrade check (got ${afterFirstUrlCalls - beforeUrlCalls})`
        );
        expect(imagePartsOf(ctx1.messages) === 3, `model receives all 3 images (got ${imagePartsOf(ctx1.messages)})`);
        expect(allTextOf(ctx1.messages).includes('补齐后的完整推文正文'), 'model receives upgraded fullText');

        const upgraded = await LinkPreviewCache.findByPk(url);
        expect(upgraded?.ivRecheckedAt !== null, 'ivRecheckedAt stamped');
        expect(upgraded?.fullText === '补齐后的完整推文正文', 'fullText persisted');

        await quietly(() => buildContext(msg, { capabilities: VISION }));
        const afterSecondUrlCalls = luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;
        expect(
            afterSecondUrlCalls === afterFirstUrlCalls,
            `no second /preview-url call (got ${afterSecondUrlCalls - afterFirstUrlCalls})`
        );
    })
);

results.push(
    await runCase('Solution 3: genuinely non-IV link is rechecked at most once', async () => {
        const messageId = takeMessageId();
        const url = `https://fixupx.com/trulynoiv/status/${messageId}`;
        const outerCard: ReadyPreview = {
            title: 'Truly No IV',
            siteName: 'FixupX',
            fullText: null,
            media: [mediaItem('photo', `truly-${messageId}`)],
        };
        luoxu.setMessagePreview(messageId, outerCard);
        luoxu.setUrlPreview(url, outerCard);

        await ingest(messageId, url);
        const row = await LinkPreviewCache.findByPk(url);
        await row?.update({ lastAttemptAt: new Date(Date.now() - 60_000) });

        const msg = await getMessage(GROUP_CHAT_ID, messageId);
        expect(msg !== null, 'message saved');
        if (msg === null) return;

        const beforeCalls = luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;
        await quietly(() => buildContext(msg, { capabilities: VISION }));
        const afterFirst = luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;
        expect(afterFirst - beforeCalls === 1, `rechecked once via /preview-url (got ${afterFirst - beforeCalls})`);

        const stamped = await LinkPreviewCache.findByPk(url);
        expect(stamped?.ivRecheckedAt !== null, 'ivRecheckedAt stamped even without IV');

        await quietly(() => buildContext(msg, { capabilities: VISION }));
        const secondMsgId = takeMessageId();
        await quietly(() => acquireLinkPreview(GROUP_CHAT_ID, secondMsgId, url));
        const afterLater = luoxu.askedTo('/preview-url').filter((entry) => entry.url === url).length;
        expect(afterLater === afterFirst, `never rechecked again (got ${afterLater - afterFirst})`);
    })
);

results.push(
    await runCase('Solution 3: the panel dry run never rechecks and leaves ivRecheckedAt null', async () => {
        const messageId = takeMessageId();
        const url = `https://fxtwitter.com/dryrun/status/${messageId}`;
        await seedDueIvRow(messageId, url, '只有真实回复才会补齐的正文');
        const msg = await getMessage(GROUP_CHAT_ID, messageId);
        expect(msg !== null, 'message saved');
        if (msg === null) return;

        const beforeCalls = urlCallsFor(url);
        const dryContext = await quietly(() => buildContext(msg, { capabilities: VISION, dryRun: true }));
        expect(urlCallsFor(url) === beforeCalls, `no /preview-url call in a dry run (got ${urlCallsFor(url) - beforeCalls})`);
        const untouched = await LinkPreviewCache.findByPk(url);
        expect(untouched?.ivRecheckedAt === null, 'ivRecheckedAt stays null after a dry run');
        expect(untouched?.fullText === null, 'the cached card is not rewritten by a dry run');
        expect(!allTextOf(dryContext.messages).includes('只有真实回复才会补齐的正文'), 'the dry run shows the cached card');

        // The row really was due: the reply path rechecks it
        await quietly(() => buildContext(msg, { capabilities: VISION }));
        expect(urlCallsFor(url) === beforeCalls + 1, 'the reply path rechecks the same row once');
    })
);

results.push(
    await runCase('Solution 3: a recheck slower than its budget keeps the cached card and upgrades in the background', async () => {
        const messageId = takeMessageId();
        const url = `https://fxtwitter.com/slow/status/${messageId}`;
        await seedDueIvRow(messageId, url, '慢速补齐后的完整正文');
        luoxu.setUrlResponseDelay(400);
        try {
            const startedAt = Date.now();
            const outcome = await quietly(() =>
                getLinkPreviewOutcome(`看 ${url}`, {
                    includeMediaStatus: true,
                    refreshIncompleteIv: true,
                    ivRecheckBudgetMs: 50,
                })
            );
            const waitedMs = Date.now() - startedAt;
            expect(outcome.kind === 'ready', `the cached card is served (got ${outcome.kind})`);
            const servedText = outcome.kind === 'ready'
                ? outcome.content.parts.map((part) => part.text ?? '').join('\n')
                : '';
            expect(servedText.includes('Outer Card'), 'the served card is the cached one');
            expect(!servedText.includes('慢速补齐后的完整正文'), 'the slow upgrade is not waited for');
            expect(waitedMs < 400, `the build waited about the budget, not the recheck (${waitedMs}ms)`);

            const upgraded = await waitForRow(
                url,
                (row) => row?.fullText === '慢速补齐后的完整正文' && row.ivRecheckedAt !== null
            );
            expect(upgraded, 'the background recheck upgrades the cache and stamps ivRecheckedAt');
        } finally {
            luoxu.setUrlResponseDelay(0);
        }

        const next = await quietly(() =>
            getLinkPreviewOutcome(`看 ${url}`, { includeMediaStatus: true, refreshIncompleteIv: true })
        );
        const nextText = next.kind === 'ready' ? next.content.parts.map((part) => part.text ?? '').join('\n') : '';
        expect(nextText.includes('慢速补齐后的完整正文'), 'the next build reads the upgraded card');
        expect(urlCallsFor(url) === 1, `one recheck in total (got ${urlCallsFor(url)})`);
    })
);

results.push(
    await runCase('Schema migration: runSchemaMigrations idempotently adds ivRecheckedAt', async () => {
        await sequelize.query('ALTER TABLE link_preview_cache DROP COLUMN ivRecheckedAt');
        await sequelize.query(
            "DELETE FROM schema_migrations WHERE name = '20261203_link_preview_iv_rechecked_at'"
        );

        await runSchemaMigrations({ force: true });
        await runSchemaMigrations({ force: true });

        const columns = await sequelize.query<{ name: string }>(
            'PRAGMA table_info(link_preview_cache)',
            { type: QueryTypes.SELECT }
        );
        expect(columns.some((col) => col.name === 'ivRecheckedAt'), 'ivRecheckedAt column exists');
    })
);

await luoxu.close();
reportResults(results);
