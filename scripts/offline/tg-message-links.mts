/**
 * Offline cases for history backfill and `t.me` message-link preview
 * extraction, caching, degradation, and database fallback.
 *
 * Run: pnpm test:offline tg-message-links
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import { seedMessage as seedMessageWithDb, type SeedMessageOptions } from './support/seed-message.mts';
import { startStubServer } from './support/stub-server.mts';

// The backfill and link-preview services snapshot LUOXU_PREVIEW_URL at module load
const backfillStub = await startStubServer();
process.env.LUOXU_PREVIEW_URL = backfillStub.url;

const db: OfflineDb = await setupOfflineDb();
const { Message, queries } = db;
const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        // The hole this repairs is exactly the one that made a reply to 1074051
        // arrive with no context at all.
        name: 'a reply target that was never stored is recovered from history',
        body: async () => {
            const requestedIds: string[] = [];
            const lostMessageId = takeMessageId();
            backfillStub.handle((request, response) => {
                const query = new URL(request.url ?? '', 'http://localhost').searchParams;
                const ids = query.get('ids') ?? '';
                requestedIds.push(ids);
                const messages = ids.split(',').includes(String(lostMessageId))
                    ? [{
                        id: lostMessageId,
                        sender_id: 777,
                        sender_name: 'ghost writer',
                        sender_is_bot: false,
                        text: 'the message that fell out of the database',
                        entities: [{ type: 'bold', offset: 4, length: 7 }],
                        reply_to: null,
                        date: lostMessageId,
                        media: { type: 'photo', mime: 'image/jpeg' },
                    }]
                    : [];
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ messages }));
            });

            try {
                // A reply whose target has no row — the pre-backfill dead end
                const replyId = await seedMessage({ replyToId: lostMessageId, text: 'what is this' });

                const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, replyId);
                const historyIds = history.map((message) => message.messageId);
                expect(
                    historyIds.includes(lostMessageId),
                    `the lost message is back in the context (got ${JSON.stringify(historyIds)})`
                );

                const recovered = await Message.findOne({
                    where: { chatId: OFFLINE_CHAT_ID, messageId: lostMessageId },
                });
                expect(recovered !== null, 'and it is stored, not just returned once');
                expect(
                    recovered?.text === 'the **message** that fell out of the database',
                    `its formatting entities became markdown (got ${JSON.stringify(recovered?.text)})`
                );
                expect(
                    (recovered?.mediaHint ?? '').includes('no longer available'),
                    `the model is told the picture itself is gone (got ${JSON.stringify(recovered?.mediaHint)})`
                );
                expect(recovered?.userName === 'ghost writer', 'the original sender is preserved');

                const callsAfterRecovery = requestedIds.length;
                await queries.getRepliesHistory(OFFLINE_CHAT_ID, replyId);
                expect(
                    requestedIds.length === callsAfterRecovery,
                    'a second context build does not ask again for a message it now has'
                );

                // A permanently deleted target: asked once, then negative-cached
                const deletedId = takeMessageId();
                const orphanId = await seedMessage({ replyToId: deletedId });
                await queries.getRepliesHistory(OFFLINE_CHAT_ID, orphanId);
                const callsAfterFirstMiss = requestedIds.length;
                await queries.getRepliesHistory(OFFLINE_CHAT_ID, orphanId);
                expect(
                    requestedIds.length === callsAfterFirstMiss,
                    'an id that history no longer has is not asked for twice'
                );
            } finally {
                backfillStub.reset();
            }
        },
    },
    {
        // Every spelling of a message link must collapse to one cache key, and
        // links that are not messages (t.me/s/… previews) must stay out.
        name: 't.me message links are extracted and canonicalized',
        body: async () => {
            const { extractTelegramMessageLinks } = await import(
                '../../src/reply/commands/telegram-message-link.js'
            );

            const links = extractTelegramMessageLinks(
                '看这条 https://t.me/c/1415974153/1090259?single 和 ' +
                '[这个](https://www.t.me/SomeChannel/42)，' +
                '还有 https://t.me/s/SomeChannel/7 以及 https://t.me/c/1415974153/1090259'
            );
            expect(links.length === 2, `only message links survive (got ${JSON.stringify(links)})`);
            expect(
                links[0]?.url === 'https://t.me/c/1415974153/1090259',
                `internal links are canonicalized (got ${links[0]?.url})`
            );
            expect(
                links[1]?.url === 'https://t.me/somechannel/42',
                `public links are lowercased and kept (got ${links[1]?.url})`
            );
            expect(
                links[0]?.link.chatRef.type === 'internal' &&
                    links[0].link.chatRef.chatId === -1001415974153,
                'the internal id becomes a -100… chat id'
            );

            // Chinese text glued to the link must not become part of the URL
            const glued = extractTelegramMessageLinks(
                'https://t.me/c/1415974153/1090259看这个（https://t.me/AppDoDo/981）'
            );
            expect(
                glued.length === 2 &&
                    glued[0]?.url === 'https://t.me/c/1415974153/1090259' &&
                    glued[1]?.url === 'https://t.me/appdodo/981',
                `links glued to Chinese text still parse (got ${JSON.stringify(glued)})`
            );

            const dotted = extractTelegramMessageLinks('https://telegram.me/c/1415974153/9/77');
            expect(
                dotted.length === 1 &&
                    dotted[0]?.url === 'https://t.me/c/1415974153/77',
                `telegram.me and topic links collapse to one URL (got ${JSON.stringify(dotted)})`
            );

            // The per-context budget walks newest-first: 4 blocks, only the
            // newest 2 carrying media.
            const { planTgMessageLinkPreviews } = await import(
                '../../src/services/tg-message-link-service.js'
            );
            const plan = planTgMessageLinkPreviews(OFFLINE_CHAT_ID, [
                { messageId: 1, text: 'https://t.me/c/1415974153/1 https://t.me/c/1415974153/2' },
                { messageId: 2, text: 'https://t.me/c/1415974153/3 https://t.me/c/1415974153/4' },
                { messageId: 3, text: 'https://t.me/c/1415974153/5 https://t.me/c/1415974153/6' },
            ]);
            const planned = [...plan.values()].flat();
            expect(planned.length === 4, `the block budget caps at 4 (got ${planned.length})`);
            expect(
                planned.filter((entry) => entry.withMedia).length === 2,
                'only the newest two blocks keep their media'
            );
            expect(
                plan.get(3)?.length === 2 && plan.get(2)?.length === 2,
                'the newest messages win the budget'
            );
        },
    },
    {
        // The luoxu path: target + the message it replies to + its photo are
        // stored once and rendered as one quoted block.
        name: 'a linked message is fetched once and injected as a quoted block',
        body: async () => {
            const { acquireTgMessageLinkPreviews, getTgMessageLinkPreviewParts } = await import(
                '../../src/services/tg-message-link-service.js'
            );
            const { extractTelegramMessageLinks } = await import(
                '../../src/reply/commands/telegram-message-link.js'
            );

            const targetId = 700001;
            const replyId = 700000;
            const url = `https://t.me/c/8888888888/${targetId}`;
            const calls: string[] = [];
            backfillStub.handle((request, response) => {
                const parsed = new URL(request.url ?? '', 'http://localhost');
                calls.push(parsed.pathname);
                if (parsed.pathname === '/message-media') {
                    response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                    response.end(Buffer.from('JPEG'));
                    return;
                }
                const ids = (parsed.searchParams.get('ids') ?? '').split(',');
                const messages = ids.includes(String(targetId))
                    ? [{
                        id: targetId,
                        sender_id: 123,
                        sender_name: '远处的人',
                        sender_is_bot: false,
                        text: '被链接的正文加粗',
                        entities: [{ type: 'bold', offset: 6, length: 2 }],
                        reply_to: replyId,
                        date: 1792000000,
                        media: { type: 'photo', mime: 'image/jpeg', size: 4 },
                    }]
                    : ids.includes(String(replyId))
                        ? [{
                            id: replyId,
                            sender_id: 456,
                            sender_name: '楼主',
                            sender_is_bot: false,
                            text: '原帖正文',
                            entities: [],
                            reply_to: null,
                            date: 1791999000,
                            media: null,
                        }]
                        : [];
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ messages }));
            });

            try {
                const context = {
                    chatId: OFFLINE_CHAT_ID,
                    chatTitle: '测试群',
                    messageId: 900001,
                    text: `看这条 ${url}`,
                };
                await acquireTgMessageLinkPreviews(null, context);
                const callsAfterFirst = calls.length;

                const parsed = extractTelegramMessageLinks(context.text)[0];
                if (!parsed) throw new Error('link not parsed');

                const parts = await getTgMessageLinkPreviewParts(
                    OFFLINE_CHAT_ID,
                    [{ parsed, withMedia: true }],
                    new Map()
                );
                const texts = parts.filter((part) => part.type === 'text').map((part) => part.text ?? '');
                expect(
                    texts.some((text) => text.includes('消息链接预览') && text.includes(url)),
                    `the block names the link (got ${JSON.stringify(texts)})`
                );
                expect(
                    texts.some((text) => text.includes('被链接的正文**加粗**')),
                    'the target text is rendered with its entities'
                );
                expect(
                    texts.some((text) => text.includes('它回复的消息') && text.includes('原帖正文')),
                    'the replied-to message rides along'
                );
                expect(
                    parts.some((part) => part.type === 'image' && part.mimeType === 'image/jpeg'),
                    'the target photo is attached'
                );

                await acquireTgMessageLinkPreviews(null, context);
                expect(
                    calls.length === callsAfterFirst,
                    `a second acquisition reuses the snapshot (calls: ${calls.join(',')})`
                );
            } finally {
                backfillStub.reset();
            }
        },
    },
    {
        // A link to a message in this very context is answered with its #N, so
        // the linked text is not repeated in the prompt.
        name: 'an in-context linked message is referenced by number, not repeated',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const targetId = await seedMessage({ text: '被引用的独特正文XYZ' });
            const internalId = -OFFLINE_CHAT_ID - 1_000_000_000_000;
            const messageId = await seedMessage({
                text: `看这条 https://t.me/c/${internalId}/${targetId}`,
                replyToId: targetId,
            });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId },
            });
            if (!row) throw new Error('seeded message not found');

            const { messages } = await buildContext(row, {
                supportsImageInput: true,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                supportsThinking: false,
                supportsMediaInput: false,
            });
            const texts = messages.flatMap((message) =>
                message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '')
            );
            expect(
                texts.some((text) => text.includes('已在本次上下文中，见 #')),
                `the block points at the context number (got ${JSON.stringify(texts)})`
            );
            expect(
                texts.filter((text) => text.includes('被引用的独特正文XYZ')).length === 1,
                'the linked text appears exactly once (its own turn)'
            );
        },
    },
    {
        // Unreachable targets are recorded as such: the model is told it cannot
        // read the link instead of inventing content.
        name: 'an unreachable link degrades to a note',
        body: async () => {
            const { acquireTgMessageLinkPreviews, getTgMessageLinkPreviewParts } = await import(
                '../../src/services/tg-message-link-service.js'
            );
            const { extractTelegramMessageLinks } = await import(
                '../../src/reply/commands/telegram-message-link.js'
            );

            backfillStub.handle((_request, response) => {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ messages: [] }));
            });

            try {
                const text = '看 https://t.me/c/8888888888/799999';
                await acquireTgMessageLinkPreviews(null, {
                    chatId: OFFLINE_CHAT_ID,
                    chatTitle: '测试群',
                    messageId: 900002,
                    text,
                });
                const parsed = extractTelegramMessageLinks(text)[0];
                if (!parsed) throw new Error('link not parsed');

                const parts = await getTgMessageLinkPreviewParts(
                    OFFLINE_CHAT_ID,
                    [{ parsed, withMedia: false }],
                    new Map()
                );
                const texts = parts.filter((part) => part.type === 'text').map((part) => part.text ?? '');
                expect(
                    texts.some((part) => part.includes('读不到') && part.includes('消息不存在或已删除')),
                    `the block explains the failure (got ${JSON.stringify(texts)})`
                );
            } finally {
                backfillStub.reset();
            }
        },
    },
    {
        // An older luoxu has no /message-media: the snapshot still works, just
        // without attachments.
        name: 'a missing media endpoint degrades to text only',
        body: async () => {
            const { acquireTgMessageLinkPreviews, getTgMessageLinkPreviewParts } = await import(
                '../../src/services/tg-message-link-service.js'
            );
            const { extractTelegramMessageLinks } = await import(
                '../../src/reply/commands/telegram-message-link.js'
            );

            const targetId = 700002;
            backfillStub.handle((request, response) => {
                const parsed = new URL(request.url ?? '', 'http://localhost');
                if (parsed.pathname === '/message-media') {
                    response.writeHead(404);
                    response.end();
                    return;
                }
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({
                    messages: [{
                        id: targetId,
                        sender_id: 123,
                        sender_name: '远处的人',
                        sender_is_bot: false,
                        text: '只有文字',
                        entities: [],
                        reply_to: null,
                        date: 1792000000,
                        media: { type: 'photo', mime: 'image/jpeg', size: 4 },
                    }],
                }));
            });

            try {
                const text = `看 https://t.me/c/8888888888/${targetId}`;
                await acquireTgMessageLinkPreviews(null, {
                    chatId: OFFLINE_CHAT_ID,
                    chatTitle: '测试群',
                    messageId: 900003,
                    text,
                });
                const parsed = extractTelegramMessageLinks(text)[0];
                if (!parsed) throw new Error('link not parsed');

                const parts = await getTgMessageLinkPreviewParts(
                    OFFLINE_CHAT_ID,
                    [{ parsed, withMedia: true }],
                    new Map()
                );
                expect(
                    parts.some((part) => part.type === 'text' && (part.text ?? '').includes('只有文字')),
                    'the text block survives'
                );
                expect(
                    parts.every((part) => part.type === 'text'),
                    'no media part is produced when the bytes are unavailable'
                );
            } finally {
                backfillStub.reset();
            }
        },
    },
    {
        // Links saved before this feature existed have no snapshot row; the
        // builder must still render them out of our own database.
        name: 'a link saved without a snapshot renders from our own database',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const targetId = await seedMessage({ text: '库里的旧消息' });
            const internalId = -OFFLINE_CHAT_ID - 1_000_000_000_000;
            const messageId = await seedMessage({
                text: `看 https://t.me/c/${internalId}/${targetId}`,
            });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId },
            });
            if (!row) throw new Error('seeded message not found');

            const { messages } = await buildContext(row, {
                supportsImageInput: true,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                supportsThinking: false,
                supportsMediaInput: false,
            });
            const texts = messages.flatMap((message) =>
                message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '')
            );
            expect(
                texts.some((text) => text.includes('消息链接预览') && text.includes('库里的旧消息')),
                `the stored target is rendered without a snapshot row (got ${JSON.stringify(texts)})`
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
await backfillStub.close();
reportResults(results);
