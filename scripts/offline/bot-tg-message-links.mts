/**
 * Offline behavioral tests for `t.me` message-link injection on k-on-bot's own
 * replies (`fromBotSelf: true`), two-tier user-over-bot budget priority,
 * cross-role deduplication, Markdown query-string link parsing, and background
 * prewarm via `enqueueTgMessageLinkAcquire`.
 *
 * Run: pnpm test:offline bot-tg-message-links
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import { waitUntil } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';
import type { ModelCapabilities, UnifiedContentPart, UnifiedMessage } from '../../src/ai/types.js';

const luoxuStub = await startStubServer();
process.env.LUOXU_PREVIEW_URL = luoxuStub.url;
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.BOT_USER_ID = '7777';
delete process.env.ALLOWED_CHAT_IDS;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { TgMessageLinkCache } = await import('../../src/db/tgMessageLinkCacheDTO.js');
const { extractTelegramMessageLinks } = await import('../../src/shared/telegram-message-link.js');
const {
    enqueueTgMessageLinkAcquire,
    getTgMessageLinkPreviewParts,
    planTgMessageLinkPreviews,
} = await import('../../src/services/tg-message-link-service.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { isAsyncPreviewPending } = await import('../../src/state.js');

const VISION: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
};

const EXTERNAL_CHAT = -1001234567890;
const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_1PX, 'base64');

const distinctBytes = (label: string): Buffer => Buffer.concat([PNG_BYTES, Buffer.from(`-${label}`)]);

const textOfTurn = (turn: UnifiedMessage | undefined): string =>
    (turn?.content ?? [])
        .filter((part): part is UnifiedContentPart & { type: 'text' } => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('\n');

const imagesOfTurn = (turn: UnifiedMessage | undefined): UnifiedContentPart[] =>
    (turn?.content ?? []).filter((part) => part.type === 'image');

interface SeedOptions {
    text?: string | null;
    replyToId?: number | null;
    fromBot?: boolean;
    file?: Buffer | null;
    fileMime?: string | null;
    mediaHint?: string | null;
}

const seedMessage = async (options: SeedOptions = {}): Promise<number> => {
    const messageId = takeMessageId();
    await Message.create({
        chatId: OFFLINE_CHAT_ID,
        messageId,
        fromBotSelf: options.fromBot === true,
        userId: options.fromBot === true ? 7777 : 42,
        date: new Date(messageId * 1000),
        userName: options.fromBot === true ? 'Bot' : 'tester',
        text: 'text' in options ? (options.text ?? null) : `message ${messageId}`,
        quoteText: null,
        file: options.file ?? null,
        fileMime: options.fileMime ?? null,
        fileUniqueId: null,
        replyToId: options.replyToId ?? null,
        chatCommand: null,
        modelParts: null,
        mediaHint: options.mediaHint ?? null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
    return messageId;
};

const seedCachedSnapshot = async (options: {
    url: string;
    messageId: number;
    text: string;
    senderName?: string;
    mediaKey?: string;
    mediaBytes?: Buffer;
}): Promise<void> => {
    const mediaItems =
        options.mediaKey !== undefined && options.mediaBytes !== undefined
            ? [
                  {
                      partType: 'image' as const,
                      mediaKind: 'photo',
                      mime: 'image/png',
                      sizeBytes: options.mediaBytes.length,
                      durationSeconds: null,
                      mediaKey: options.mediaKey,
                  },
              ]
            : null;
    if (options.mediaKey !== undefined && options.mediaBytes !== undefined) {
        await putCachedMedia({
            fileUniqueId: options.mediaKey,
            data: options.mediaBytes,
            sizeBytes: options.mediaBytes.length,
            mime: 'image/png',
            kind: 'photo',
        });
    }
    await TgMessageLinkCache.upsert({
        url: options.url,
        status: 'ready',
        source: 'luoxu',
        chatId: EXTERNAL_CHAT,
        messageId: options.messageId,
        chatTitle: '外链群',
        senderName: options.senderName ?? '原发者',
        messageDate: new Date('2026-11-15T12:00:00Z'),
        text: options.text,
        replyToId: null,
        contextItems: null,
        mediaItems: mediaItems === null ? null : JSON.stringify(mediaItems),
        unavailableReason: null,
        lastUsedAt: new Date(),
    });
};

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('extractTelegramMessageLinks stops before ) and ] in Markdown links with query strings', async () => {
            const links = extractTelegramMessageLinks(
                '参考 [note](https://t.me/c/1415974153/456?single) 和 [reply](https://t.me/c/1415974153/789?thread=9) 以及 [https://t.me/somegroup/42?comment=7]'
            );
            expect(links.length === 3, `expected 3 links, got ${JSON.stringify(links)}`);
            expect(links[0]?.url === 'https://t.me/c/1415974153/456', `first link canonicalized (${links[0]?.url})`);
            expect(links[1]?.url === 'https://t.me/c/1415974153/789', `second link canonicalized (${links[1]?.url})`);
            expect(links[2]?.url === 'https://t.me/somegroup/42', `third link canonicalized (${links[2]?.url})`);
        })
    );

    results.push(
        await runCase('bot reply t.me link with media injects into user-role carrier turn with messageLink origin', async () => {
            const linkUrl = 'https://t.me/c/1234567890/5101';
            const linkBytes = distinctBytes('linked-photo');
            await seedCachedSnapshot({
                url: linkUrl,
                messageId: 5101,
                text: '被机器人引用的原帖内容',
                mediaKey: 'tg-msg-link:test-5101',
                mediaBytes: linkBytes,
            });

            const userAsk = await seedMessage({ text: '帮我找下之前那条消息' });
            const botReply = await seedMessage({
                fromBot: true,
                replyToId: userAsk,
                text: `在这里：[原帖](${linkUrl}?single)`,
            });
            const userFollowUp = await seedMessage({
                replyToId: botReply,
                text: '图里写的是什么？',
            });

            const trigger = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: userFollowUp } });
            expect(trigger !== null, 'trigger message exists');
            if (!trigger) return;

            const built = await buildContext(trigger, { capabilities: VISION, dryRun: true });
            const assistantIndex = built.messages.findIndex(
                (message) => message.role === 'assistant' && textOfTurn(message).includes(linkUrl)
            );
            expect(assistantIndex >= 0, 'assistant turn exists');

            const assistantTurn = built.messages[assistantIndex];
            expect(imagesOfTurn(assistantTurn).length === 0, 'assistant turn never carries inline images');
            expect(
                !textOfTurn(assistantTurn).includes('被机器人引用的原帖内容'),
                'assistant turn does not inline the link preview text'
            );

            const carrierTurn = built.messages[assistantIndex + 1];
            expect(carrierTurn?.role === 'user', 'carrier turn immediately follows assistant turn with user role');
            const carrierText = textOfTurn(carrierTurn);
            expect(
                carrierText.includes('那条回复中引用的消息链接预览。'),
                `carrier turn uses link-only header (got ${carrierText})`
            );
            expect(carrierText.includes('被机器人引用的原帖内容'), 'carrier turn contains snapshot text');
            expect(imagesOfTurn(carrierTurn).length === 1, 'carrier turn carries linked image');
            expect(
                imagesOfTurn(carrierTurn)[0]?.imageData === linkBytes.toString('base64'),
                'carrier turn image bytes match linked snapshot media'
            );
            expect(built.legendKeys.includes('tg-message-link'), 'tg-message-link legend is enabled');

            const botNumber = built.contextNumbering.numberOf.get(botReply);
            expect(botNumber !== undefined, 'bot reply has context number');
            const botEntry = botNumber === undefined ? undefined : built.contextIndex.get(botNumber);
            expect(botEntry?.images.length === 1, `bot contextIndex exposes 1 image (got ${botEntry?.images.length})`);
            expect(
                botEntry?.images[0]?.origin === 'messageLink',
                `image origin is messageLink (got ${botEntry?.images[0]?.origin})`
            );
        })
    );

    results.push(
        await runCase('bot reply with attachment + t.me link merges into one carrier turn and preserves attachment-only header', async () => {
            const linkUrl = 'https://t.me/c/1234567890/5202';
            const linkBytes = distinctBytes('combo-link');
            const attachBytes = distinctBytes('combo-attach');
            await seedCachedSnapshot({
                url: linkUrl,
                messageId: 5202,
                text: '合并测试原帖',
                mediaKey: 'tg-msg-link:test-5202',
                mediaBytes: linkBytes,
            });

            // 1) Attachment + link merged into one carrier turn
            const user1 = await seedMessage({ text: '画一张并附原帖' });
            const botBoth = await seedMessage({
                fromBot: true,
                replyToId: user1,
                text: `见图，来源 ${linkUrl}`,
                file: attachBytes,
                fileMime: 'image/png',
                mediaHint: 'a picture',
            });
            const user2 = await seedMessage({ replyToId: botBoth, text: '两张图对比下' });
            const triggerBoth = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: user2 } });
            expect(triggerBoth !== null, 'triggerBoth exists');
            if (!triggerBoth) return;

            const builtBoth = await buildContext(triggerBoth, { capabilities: VISION, dryRun: true });
            const assistantIdx = builtBoth.messages.findIndex(
                (message) => message.role === 'assistant' && textOfTurn(message).includes(linkUrl)
            );
            expect(assistantIdx >= 0, 'assistant turn found for merged case');
            // Next turn is the single merged carrier; the turn after that is the user follow-up
            const mergedCarrier = builtBoth.messages[assistantIdx + 1];
            const followUpTurn = builtBoth.messages[assistantIdx + 2];
            expect(mergedCarrier?.role === 'user', 'merged carrier is user role');
            expect(
                textOfTurn(mergedCarrier).includes('那条回复里发出的附件与引用的消息链接预览。'),
                `merged header matches spec (got ${textOfTurn(mergedCarrier)})`
            );
            expect(textOfTurn(followUpTurn).includes('两张图对比下'), 'only one carrier turn emitted before user follow-up');

            const mergedImages = imagesOfTurn(mergedCarrier);
            expect(mergedImages.length === 2, `merged carrier has 2 images (got ${mergedImages.length})`);
            expect(mergedImages[0]?.imageData === attachBytes.toString('base64'), 'attachment image comes first');
            expect(mergedImages[1]?.imageData === linkBytes.toString('base64'), 'link preview image comes second');

            const botNum = builtBoth.contextNumbering.numberOf.get(botBoth);
            const entry = botNum === undefined ? undefined : builtBoth.contextIndex.get(botNum);
            expect(entry?.images.length === 2, 'contextIndex exposes both images');
            expect(entry?.images[0]?.origin === 'attachment', 'first contextImage is attachment');
            expect(entry?.images[1]?.origin === 'messageLink', 'second contextImage is messageLink');

            // 2) Attachment-only bot reply keeps exact legacy header wording
            const user3 = await seedMessage({ text: '再发一张纯图' });
            const botAttachOnly = await seedMessage({
                fromBot: true,
                replyToId: user3,
                text: '这是一张普通图片',
                file: attachBytes,
                fileMime: 'image/png',
                mediaHint: 'a picture',
            });
            const user4 = await seedMessage({ replyToId: botAttachOnly, text: '收到了' });
            const triggerAttachOnly = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: user4 } });
            expect(triggerAttachOnly !== null, 'triggerAttachOnly exists');
            if (!triggerAttachOnly) return;

            const builtAttachOnly = await buildContext(triggerAttachOnly, { capabilities: VISION, dryRun: true });
            const attachOnlyAssistantIdx = builtAttachOnly.messages.findIndex(
                (message) => message.role === 'assistant' && textOfTurn(message).includes('这是一张普通图片')
            );
            const attachOnlyCarrier = builtAttachOnly.messages[attachOnlyAssistantIdx + 1];
            expect(
                textOfTurn(attachOnlyCarrier) === `[system] 以下是你在 #${builtAttachOnly.contextNumbering.numberOf.get(botAttachOnly)} 那条回复里发出的附件。`,
                `attachment-only header preserved verbatim (got ${JSON.stringify(textOfTurn(attachOnlyCarrier))})`
            );
        })
    );

    results.push(
        await runCase('budget priority: user links take blocks & media first; bot links use remaining budget', async () => {
            // Case 1: 4 user links exhaust the 4-block / 2-media budget even when bot reply is newer
            const fullPlan = planTgMessageLinkPreviews(OFFLINE_CHAT_ID, [
                { messageId: 1, text: 'https://t.me/c/1234567890/6001', fromBotSelf: false },
                { messageId: 2, text: 'https://t.me/c/1234567890/6002', fromBotSelf: false },
                { messageId: 3, text: 'https://t.me/c/1234567890/6003', fromBotSelf: false },
                { messageId: 4, text: 'https://t.me/c/1234567890/6004', fromBotSelf: false },
                { messageId: 5, text: 'https://t.me/c/1234567890/6005', fromBotSelf: true },
            ]);
            expect(fullPlan.get(5) === undefined, 'newer bot link yields when user links fill 4-block budget');
            expect(fullPlan.get(4)?.[0]?.withMedia === true, 'newest user link gets media slot 1');
            expect(fullPlan.get(3)?.[0]?.withMedia === true, 'second newest user link gets media slot 2');
            expect(fullPlan.get(2)?.[0]?.withMedia === false, 'third user link is text-only');
            expect(fullPlan.get(1)?.[0]?.withMedia === false, 'fourth user link is text-only');

            // Case 2: 1 user link uses 1 block + 1 media; bot links get remaining 3 blocks + 1 media (newest-first)
            const partialPlan = planTgMessageLinkPreviews(OFFLINE_CHAT_ID, [
                { messageId: 10, text: 'https://t.me/c/1234567890/6101', fromBotSelf: true },
                { messageId: 11, text: 'https://t.me/c/1234567890/6102', fromBotSelf: false },
                { messageId: 12, text: 'https://t.me/c/1234567890/6103', fromBotSelf: true },
                { messageId: 13, text: 'https://t.me/c/1234567890/6104', fromBotSelf: true },
                { messageId: 14, text: 'https://t.me/c/1234567890/6105', fromBotSelf: true },
            ]);
            expect(partialPlan.get(11)?.[0]?.withMedia === true, 'user link gets media slot 1');
            expect(partialPlan.get(14)?.[0]?.withMedia === true, 'newest bot link gets remaining media slot 2');
            expect(partialPlan.get(13)?.[0]?.withMedia === false, 'second bot link gets text-only block 3');
            expect(partialPlan.get(12)?.[0]?.withMedia === false, 'third bot link gets text-only block 4');
            expect(partialPlan.get(10) === undefined, 'oldest bot link dropped after budget exhausted');
        })
    );

    results.push(
        await runCase('cross-role deduplication: user owns snapshot, newer bot reply gets duplicate pointer note', async () => {
            const sharedUrl = 'https://t.me/c/1234567890/6201';
            await seedCachedSnapshot({
                url: sharedUrl,
                messageId: 6201,
                text: '跨角色去重原帖',
            });

            const plan = planTgMessageLinkPreviews(OFFLINE_CHAT_ID, [
                { messageId: 21, text: `用户贴的 ${sharedUrl}`, fromBotSelf: false },
                { messageId: 22, text: `机器人回引 ${sharedUrl}`, fromBotSelf: true },
            ]);
            expect(plan.get(21)?.[0]?.duplicateOfMessageId === undefined, 'user message pays for full snapshot');
            expect(plan.get(22)?.[0]?.duplicateOfMessageId === 21, 'bot reply points to user message');

            const contextNumbers = new Map([
                [21, 1],
                [22, 2],
            ]);
            const botParts = await getTgMessageLinkPreviewParts(OFFLINE_CHAT_ID, plan.get(22), contextNumbers);
            const botText = botParts
                .filter((part) => part.type === 'text')
                .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
                .join('\n');
            expect(botText.includes('已在 #1 注入'), `bot pointer cites user #1 (got ${botText})`);
            expect(botText.includes('不重复'), 'bot pointer notes no duplication');

            // Even when 4 user links exhaust the block budget, a bot reply citing one of them still gets a pointer
            const fullWithDup = planTgMessageLinkPreviews(OFFLINE_CHAT_ID, [
                { messageId: 31, text: sharedUrl, fromBotSelf: false },
                { messageId: 32, text: 'https://t.me/c/1234567890/6202', fromBotSelf: false },
                { messageId: 33, text: 'https://t.me/c/1234567890/6203', fromBotSelf: false },
                { messageId: 34, text: 'https://t.me/c/1234567890/6204', fromBotSelf: false },
                { messageId: 35, text: `重复引用 ${sharedUrl}`, fromBotSelf: true },
            ]);
            expect(
                fullWithDup.get(35)?.[0]?.duplicateOfMessageId === 31,
                'bot duplicate pointer is emitted even when full block budget is exhausted'
            );
        })
    );

    results.push(
        await runCase('enqueueTgMessageLinkAcquire prewarms cache via luoxu and clears pending preview task cleanly', async () => {
            const targetId = 6301;
            const targetUrl = `https://t.me/c/1234567890/${targetId}`;
            const botMsgId = takeMessageId();

            // No-op for messages with no links or only self-links
            enqueueTgMessageLinkAcquire(null, {
                chatId: OFFLINE_CHAT_ID,
                chatTitle: null,
                messageId: botMsgId,
                text: '没有链接的普通回复',
            });
            expect(!isAsyncPreviewPending(OFFLINE_CHAT_ID, botMsgId), 'no pending task when text has no links');

            const gate = { resolve: () => {} };
            const responseGate = new Promise<void>((resolve) => {
                gate.resolve = resolve;
            });

            luoxuStub.handle(async (request, response) => {
                const parsed = new URL(request.url ?? '', 'http://localhost');
                if (parsed.pathname === '/messages') {
                    await responseGate;
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            messages: [
                                {
                                    id: targetId,
                                    sender_id: 99,
                                    sender_name: '预热作者',
                                    sender_is_bot: false,
                                    text: '预热缓存正文',
                                    entities: [],
                                    reply_to: null,
                                    date: 1763200000,
                                    media: null,
                                },
                            ],
                        })
                    );
                    return;
                }
                response.writeHead(404);
                response.end();
            });

            try {
                enqueueTgMessageLinkAcquire(null, {
                    chatId: OFFLINE_CHAT_ID,
                    chatTitle: null,
                    messageId: botMsgId,
                    text: `看这条 [消息](${targetUrl}?single)`,
                });

                expect(
                    isAsyncPreviewPending(OFFLINE_CHAT_ID, botMsgId),
                    'async preview task is registered while prewarm is in flight'
                );

                gate.resolve();

                await waitUntil('pending preview task cleared', () => !isAsyncPreviewPending(OFFLINE_CHAT_ID, botMsgId), 3000);

                const cached = await TgMessageLinkCache.findByPk(targetUrl);
                expect(cached !== null, 'snapshot row written to TgMessageLinkCache');
                expect(cached?.status === 'ready', `cached status is ready (got ${cached?.status})`);
                expect(cached?.text === '预热缓存正文', `cached text matches (got ${cached?.text})`);
                expect(cached?.senderName === '预热作者', `cached sender matches (got ${cached?.senderName})`);
            } finally {
                gate.resolve();
                luoxuStub.reset();
            }
        })
    );
} finally {
    await luoxuStub.close();
}

await reportResults(results);
