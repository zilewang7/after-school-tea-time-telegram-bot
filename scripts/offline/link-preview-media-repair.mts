/**
 * Link preview media completeness: what one acquisition does when a media item
 * cannot be downloaded (design 2026-1201-1254, sections 4.2–4.5).
 *
 * - a media item the message path lost is repaired through the message-free URL
 *   path, and only the missing `which` is downloaded again;
 * - when both paths fail the row is still ready (text and pictures are real)
 *   but records `mediaExpected` / `mediaFailed`, and the model context says how
 *   much is missing while the panel view stays clean;
 * - a partial row is not re-fetched before its cooldown, and a new message
 *   carrying the same URL completes it afterwards;
 * - media keep the card's order whatever order the downloads finish in;
 * - an old luoxu without /preview-url keeps the partial row instead of failing;
 * - the completeness columns come from a repeated schema migration.
 *
 * luoxu is a local stub; no network. Run:
 * npx tsx scripts/offline/link-preview-media-repair.mts
 */
import { createHash } from 'node:crypto';
import type { Chat, Update, User } from 'grammy/types';
import { expect, reportResults, runCase, setupOfflineDb, takeMessageId, type CaseResult } from './harness.mts';
import { createFakeBot, groupChat, quietly, waitUntil } from './fake-telegram.mts';
import { startLuoxuPreviewStub, type ReadyPreview, type StubMedia } from './support/luoxu-preview-stub.mts';
import type { ModelCapabilities, UnifiedMessage } from '../../src/ai/types.js';

const luoxu = await startLuoxuPreviewStub();

// Read at import by the preview service and autoSave; the OCR service stays off.
process.env.LUOXU_PREVIEW_URL = luoxu.url;
delete process.env.LUOXU_OCR_URL;
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_USER_ID = '7777';
delete process.env.ALLOWED_CHAT_IDS;

await setupOfflineDb();
const { autoSave } = await import('../../src/ingest/auto-save.js');
const { getMessage } = await import('../../src/db/index.js');
const { LinkPreviewCache } = await import('../../src/db/linkPreviewCacheDTO.js');
const { getLinkPreviewParts } = await import('../../src/services/luoxu-preview-service.js');
const { putCachedMedia } = await import('../../src/services/media-cache-service.js');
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

/** A supergroup, so luoxu can address it by channel id */
const GROUP_CHAT_ID = -1007800000011;
const GROUP = groupChat(GROUP_CHAT_ID);

const FROM: User = { id: 211, is_bot: false, first_name: '测试用户' };
let nextUpdateId = 1;
let sentAt = 1_800_100_000;

const messageUpdateOf = (chat: Chat.SupergroupChat, messageId: number, text: string): Update => ({
    update_id: (nextUpdateId += 1),
    message: { message_id: messageId, date: (sentAt += 10), chat, from: FROM, text },
});

/** Feed an update and wait until its preview work is done */
const ingest = async (messageId: number, text: string): Promise<void> => {
    await quietly(async () => {
        await bot.handleUpdate(messageUpdateOf(GROUP, messageId, text));
        await waitUntil(
            `the preview work on message ${messageId} to end`,
            () => !isAsyncPreviewPending(GROUP_CHAT_ID, messageId)
        );
    });
    if ((await getMessage(GROUP_CHAT_ID, messageId)) === null) {
        throw new Error(`message ${messageId} of chat ${GROUP_CHAT_ID} was not stored`);
    }
};

const contextOf = async (messageId: number): Promise<UnifiedMessage[]> => {
    const row = await getMessage(GROUP_CHAT_ID, messageId);
    if (row === null) throw new Error(`message ${messageId} not found`);
    const { messages } = await buildContext(row, { capabilities: VISION, model: 'gemini-3.8-flash' });
    return messages;
};

const textPartsOf = (messages: readonly UnifiedMessage[]): string[] =>
    messages.flatMap((message) =>
        message.content.flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
    );

const imagePartsOf = (messages: readonly UnifiedMessage[]): number =>
    messages.reduce(
        (count, message) => count + message.content.filter((part) => part.type === 'image').length,
        0
    );

const PHOTO: StubMedia = { which: 'photo', mime: 'image/jpeg', bytes: Buffer.from('cover-bytes') };
const IV_0: StubMedia = { which: 'page_photo_0', mime: 'image/jpeg', bytes: Buffer.from('iv-0-bytes') };
const IV_1: StubMedia = { which: 'page_photo_1', mime: 'image/jpeg', bytes: Buffer.from('iv-1-bytes') };
const IV_2: StubMedia = { which: 'page_photo_2', mime: 'image/jpeg', bytes: Buffer.from('iv-2-bytes') };

const card = (title: string, media: readonly StubMedia[]): ReadyPreview => ({ title, media });

const whichListOf = (serialized: string | null): string[] => {
    if (serialized === null) return [];
    const parsed: unknown = JSON.parse(serialized);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) =>
        typeof item === 'object' && item !== null && 'which' in item && typeof item.which === 'string'
            ? [item.which]
            : []
    );
};

/** Same key shape as the service, so a seeded descriptor points at a real row */
const previewMediaKeyOf = (url: string, which: string): string =>
    `luoxu-preview:${createHash('sha256').update(url).digest('hex').slice(0, 24)}:${which}`;

const columnNamesOf = async (tableName: string): Promise<Set<string>> => {
    const rows = await sequelize.query<{ name: string }>(`PRAGMA table_info(${tableName})`, {
        type: QueryTypes.SELECT,
    });
    return new Set(rows.map((row) => row.name));
};

const results: CaseResult[] = [];

results.push(
    await runCase('the completeness columns come from a repeated schema migration', async () => {
        // The fresh setup created the table from the DTO with the columns; drop
        // them (and the ledger entry) so the real ALTER TABLE path runs.
        await sequelize.query('ALTER TABLE link_preview_cache DROP COLUMN mediaExpected');
        await sequelize.query('ALTER TABLE link_preview_cache DROP COLUMN mediaFailed');
        await sequelize.query(
            "DELETE FROM schema_migrations WHERE name = '20261201_link_preview_media_completeness'"
        );

        await runSchemaMigrations({ force: true });
        await runSchemaMigrations({ force: true });

        const columns = await columnNamesOf('link_preview_cache');
        expect(columns.has('mediaExpected'), 'mediaExpected exists after the migration');
        expect(columns.has('mediaFailed'), 'mediaFailed exists after the migration');
        const records = await sequelize.query<{ name: string }>(
            "SELECT name FROM schema_migrations WHERE name = '20261201_link_preview_media_completeness'",
            { type: QueryTypes.SELECT }
        );
        expect(records.length === 1, `the migration is recorded once (got ${records.length})`);
    })
);

results.push(
    await runCase('a media item lost on the message path is repaired through the URL path', async () => {
        const url = 'https://example.com/tweet-with-a-video';
        const messageId = takeMessageId();
        luoxu.setMessagePreview(messageId, card('消息卡片', [PHOTO, IV_0, IV_1]));
        luoxu.failMessageMedia(messageId, 'page_photo_1');
        luoxu.setUrlPreview(url, card('URL 卡片', [PHOTO, IV_0, IV_1]));

        await ingest(messageId, `看看这条 ${url}`);

        expect(
            luoxu.askedTo('/preview-url').some((entry) => entry.url === url),
            'the URL path is asked to repair the gap'
        );
        const repaired = luoxu.askedTo('/preview-url-media').filter((entry) => entry.url === url);
        expect(
            repaired.length === 1 && repaired[0]?.which === 'page_photo_1',
            `only the missing item is downloaded (${JSON.stringify(repaired.map((entry) => entry.which))})`
        );

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `the row is ready (${row?.status})`);
        expect(row?.mediaExpected === 3, `it advertises 3 items (${row?.mediaExpected})`);
        expect(row?.mediaFailed === 0, `nothing is missing any more (${row?.mediaFailed})`);
        expect(
            whichListOf(row?.mediaItems ?? null).join(',') === 'photo,page_photo_0,page_photo_1',
            `the media keep the card's order (${whichListOf(row?.mediaItems ?? null)})`
        );

        const messages = await contextOf(messageId);
        expect(imagePartsOf(messages) === 3, `all three pictures reach the context (${imagePartsOf(messages)})`);
        expect(
            !textPartsOf(messages).some((text) => text.includes('其余抓取失败')),
            'a complete preview carries no media status line'
        );
    })
);

results.push(
    await runCase('both paths fail: the row is partial and the context says so', async () => {
        const url = 'https://example.com/lost-everything';
        const messageId = takeMessageId();
        luoxu.setMessagePreview(messageId, card('残缺卡片', [PHOTO, IV_0, IV_1]));
        luoxu.failMessageMedia(messageId, 'photo');
        luoxu.failMessageMedia(messageId, 'page_photo_0');
        luoxu.failMessageMedia(messageId, 'page_photo_1');
        luoxu.setUrlFailure(url, 'http500');

        await ingest(messageId, `全丢了的链接 ${url}`);

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `the row keeps what it has (${row?.status})`);
        expect(row?.mediaExpected === 3, `it advertises 3 items (${row?.mediaExpected})`);
        expect(row?.mediaFailed === 3, `it records the 3 missing items (${row?.mediaFailed})`);

        const contexts = await contextOf(messageId);
        expect(imagePartsOf(contexts) === 0, `no picture reaches the context (${imagePartsOf(contexts)})`);
        expect(
            textPartsOf(contexts).some((text) => text.includes('媒体: 0/3（其余抓取失败）')),
            `the context says how much is missing (${JSON.stringify(textPartsOf(contexts))})`
        );

        // The panel and the share pages read the same row without the model-only line
        const panelParts = await getLinkPreviewParts(`全丢了的链接 ${url}`, { withMedia: false });
        const panelText = panelParts.flatMap((part) => (part.type === 'text' && part.text ? [part.text] : [])).join('\n');
        expect(!panelText.includes('其余抓取失败'), `the panel view stays clean (${panelText})`);
        expect(panelText.includes('标题: 残缺卡片'), 'the panel still shows the card');
    })
);

results.push(
    await runCase('a partial row waits for its cooldown, then a new message completes it', async () => {
        const url = 'https://example.com/partial-cooldown';
        const seeded = await LinkPreviewCache.create({
            url,
            status: 'ready',
            title: '旧的残缺',
            mediaItems: JSON.stringify([
                { which: 'photo', kind: 'photo', mime: 'image/jpeg', mediaKey: `luoxu-preview:seeded:photo`, sizeBytes: 11 },
            ]),
            mediaExpected: 2,
            mediaFailed: 1,
            source: 'message',
            lastAttemptAt: new Date(),
            lastUsedAt: new Date(),
        });

        const firstId = takeMessageId();
        await ingest(firstId, `冷却中的链接 ${url}`);
        expect(
            !luoxu.askedTo('/preview').some((entry) => entry.messageId === firstId),
            'a partial row inside its cooldown is not fetched again'
        );

        const coolId = takeMessageId();
        seeded.lastAttemptAt = new Date(Date.now() - 11 * 60 * 1000);
        await seeded.save();
        luoxu.setMessagePreview(coolId, card('补全的卡片', [PHOTO, IV_0]));
        await ingest(coolId, `冷却已过 ${url}`);

        expect(
            luoxu.askedTo('/preview').some((entry) => entry.messageId === coolId),
            'an expired cooldown lets a new message try again'
        );
        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.mediaExpected === 2, `the repaired row advertises 2 items (${row?.mediaExpected})`);
        expect(row?.mediaFailed === 0, `it is complete now (${row?.mediaFailed})`);
        expect(
            whichListOf(row?.mediaItems ?? null).join(',') === 'photo,page_photo_0',
            `both items are stored (${whichListOf(row?.mediaItems ?? null)})`
        );
    })
);

results.push(
    await runCase('media keep the order of the card whatever order the downloads finish in', async () => {
        const url = 'https://example.com/order';
        const messageId = takeMessageId();
        // Declared out of order: the context must still index them as the card does
        luoxu.setMessagePreview(messageId, card('顺序卡片', [IV_1, PHOTO, IV_0, IV_2]));

        await ingest(messageId, `顺序 ${url}`);

        const row = await LinkPreviewCache.findByPk(url);
        expect(
            whichListOf(row?.mediaItems ?? null).join(',') === 'photo,page_photo_0,page_photo_1,page_photo_2',
            `the stored order is canonical (${whichListOf(row?.mediaItems ?? null)})`
        );
        expect(row?.mediaFailed === 0, `the preview is complete (${row?.mediaFailed})`);
    })
);

results.push(
    await runCase('a repair that finds nothing better keeps the pictures the row already had', async () => {
        const url = 'https://example.com/repair-must-not-shrink';
        const mediaKey = previewMediaKeyOf(url, 'photo');
        const bytes = Buffer.from('kept-cover-bytes');
        await putCachedMedia({
            fileUniqueId: mediaKey,
            data: bytes,
            sizeBytes: bytes.length,
            mime: 'image/jpeg',
            kind: 'photo',
        });
        await LinkPreviewCache.create({
            url,
            status: 'ready',
            title: '已有一张封面',
            mediaItems: JSON.stringify([
                { which: 'photo', kind: 'photo', mime: 'image/jpeg', mediaKey, sizeBytes: bytes.length },
            ]),
            mediaExpected: 2,
            mediaFailed: 1,
            source: 'message',
            lastAttemptAt: new Date(Date.now() - 11 * 60 * 1000),
            lastUsedAt: new Date(),
        });

        const messageId = takeMessageId();
        luoxu.setMessagePreview(messageId, card('更差的卡片', [PHOTO, IV_0]));
        luoxu.failMessageMedia(messageId, 'photo');
        luoxu.failMessageMedia(messageId, 'page_photo_0');
        luoxu.setUrlFailure(url, 'http500');

        await ingest(messageId, `补抓失败 ${url}`);

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `the row stays ready (${row?.status})`);
        expect(
            whichListOf(row?.mediaItems ?? null).join(',') === 'photo',
            `the stored picture survives the failed repair (${whichListOf(row?.mediaItems ?? null)})`
        );
        expect(row?.mediaExpected === 2, `the bar is not lowered (${row?.mediaExpected})`);
        expect(row?.mediaFailed === 1, `it still records the gap (${row?.mediaFailed})`);

        const contexts = await contextOf(messageId);
        expect(imagePartsOf(contexts) === 1, `the kept picture reaches the context (${imagePartsOf(contexts)})`);
    })
);

// Last: it marks the URL endpoint as missing for the rest of the process.
results.push(
    await runCase('an old luoxu without /preview-url keeps the partial row', async () => {
        const url = 'https://example.com/old-luoxu-partial';
        const messageId = takeMessageId();
        luoxu.setMessagePreview(messageId, card('老 luoxu 卡片', [PHOTO, IV_0]));
        luoxu.failMessageMedia(messageId, 'page_photo_0');
        luoxu.setUrlFailure(url, 'http404');

        await ingest(messageId, `旧 luoxu ${url}`);

        const row = await LinkPreviewCache.findByPk(url);
        expect(row?.status === 'ready', `the card is kept (${row?.status})`);
        expect(row?.mediaExpected === 2, `it advertises 2 items (${row?.mediaExpected})`);
        expect(row?.mediaFailed === 1, `the lost item is recorded (${row?.mediaFailed})`);
        expect(
            whichListOf(row?.mediaItems ?? null).join(',') === 'photo',
            `the stored item is kept (${whichListOf(row?.mediaItems ?? null)})`
        );

        const contexts = await contextOf(messageId);
        expect(
            textPartsOf(contexts).some((text) => text.includes('媒体: 1/2（其余抓取失败）')),
            `the context still says what is missing (${JSON.stringify(textPartsOf(contexts))})`
        );
    })
);

await luoxu.close();
reportResults(results);
