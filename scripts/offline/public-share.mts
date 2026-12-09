/**
 * Offline cases for the public share JSON (design §5.6/§5.7): the view the
 * Mini App reads behind `?startapp=s<token>` — its shape, the uniform 404, the
 * no-store/noindex headers, the per-IP limit, the `s<token>` start_param and
 * start target, and the share page's Mini App button.
 *
 * The render sidecar is off: this suite is about the public read path, not
 * about preview cards.
 *
 * Run: npx tsx scripts/offline/public-share.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { GrammyError } from 'grammy';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import type { InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForPanelTests_0123';
const OWNER_ID = 4242;
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };
const BOB: InitDataUserInput = { id: 5002, first_name: 'Bob' };
const GROUP = -1001000000001;
const BOT_USER_ID = 9999;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.WIDGET_RENDER_URL = '';
process.env.BOT_USER_ID = String(BOT_USER_ID);
// The captured web preview reads only the cache, never the network
process.env.LUOXU_PREVIEW_URL = 'http://luoxu.test';
process.env.ALLOWED_CHAT_IDS = String(GROUP);

const offlineDb = await setupOfflineDb();
const registry = await import('../../src/db/queries/panel-registry.js');
const db = await import('../../src/db/index.js');
const service = await import('../../src/panel/share/share-link-service.js');
const store = await import('../../src/panel/share/share-store.js');
const publicApi = await import('../../src/panel/share/public-api.js');
const exclusions = await import('../../src/db/queries/context-exclusions.js');
const shareUrls = await import('../../src/panel/share/share-urls.js');
const reactionQueries = await import('../../src/db/queries/reaction-queries.js');
const startParam = await import('../../src/panel/auth/start-param.js');
const { createWebAuthRuntime } = await import('../../src/panel/auth/web-auth-runtime.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { signInitData } = await import('../lib/init-data.mts');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type PanelApp = ReturnType<typeof createPanelApp>;
type PanelEnv = import('../../src/panel/context.js').PanelEnv;
type ResponseVersion = import('../../src/db/index.js').ResponseVersion;
type ShareLinkRecord = import('../../src/panel/share/share-types.js').ShareLinkRecord;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-public-share-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
const STATIC_ROOT = join(scratch, 'dist');
mkdirSync(join(STATIC_ROOT, 'assets'), { recursive: true });
writeFileSync(join(STATIC_ROOT, 'index.html'), '<!doctype html><title>panel</title>');

const grammyError = (code: number, description: string): GrammyError =>
    new GrammyError(`(${code}: ${description})`, { ok: false, error_code: code, description }, 'getChatMember', {});

const fakeLookup: MembershipLookup = async (chatId, userId) => {
    if (chatId === GROUP && userId === ALICE.id) return { status: 'member' };
    throw grammyError(400, 'Bad Request: user not found');
};

let clockMs = Date.now();
const makeApp = (shareEnabled: boolean): PanelApp =>
    createPanelApp({
        botToken: BOT_TOKEN,
        membershipLookup: fakeLookup,
        staticRoot: STATIC_ROOT,
        startedAt: new Date('2026-11-09T00:00:00.000Z'),
        version: 'abc1234',
        now: () => clockMs,
        shareEnabled,
    });

const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const versionOf = (versionId: number, overrides: Partial<ResponseVersion> = {}): ResponseVersion => ({
    versionId,
    createdAt: '2026-11-09T12:00:00.000Z',
    messageIds: [800 + versionId],
    currentMessageId: 800 + versionId,
    text: `第 ${versionId} 版正文`,
    wasStoppedByUser: false,
    ...overrides,
});

const makeReply = async (
    chatId: number,
    messageId: number,
    versions: ResponseVersion[],
    userMessageId = 400
): Promise<import('../../src/db/index.js').BotResponse> => {
    const response = await db.createBotResponse(chatId, messageId, userMessageId, {
        model: 'offline-model',
        hasImage: false,
    });
    response.setVersions(versions);
    response.currentVersionIndex = 0;
    await response.save();
    return response;
};

const saveMessage = async (
    chatId: number,
    messageId: number,
    userId: number,
    text: string,
    options: { replyToId?: number; file?: Buffer; fileMime?: string; quoteText?: string } = {}
): Promise<void> => {
    await db.saveMessage({
        chatId,
        messageId,
        userId,
        date: new Date('2026-11-09T12:00:00.000Z'),
        userName: userId === BOT_USER_ID ? 'k-on-bot' : 'Alice',
        message: text,
        ...(options.replyToId === undefined ? {} : { replyToId: options.replyToId }),
        ...(options.file === undefined ? {} : { fileBuffer: options.file }),
        ...(options.fileMime === undefined ? {} : { fileMime: options.fileMime }),
        ...(options.quoteText === undefined ? {} : { quoteText: options.quoteText }),
    });
};

const replyShare = async (
    chatId: number,
    messageId: number,
    versions: ResponseVersion[]
): Promise<ShareLinkRecord> => {
    await makeReply(chatId, messageId, versions);
    const created = await service.createUserShare({
        kind: 'reply',
        chatId,
        firstMessageId: messageId,
        createdBy: ALICE.id,
    });
    if (!created.ok) throw new Error(`could not create the share: ${created.reason}`);
    return created.share;
};

let nextMessageId = 6000;
const takeMessageId = (): number => (nextMessageId += 1);

await registry.upsertChatNow({ id: GROUP, type: 'supergroup', title: '主群' });

const app = makeApp(true);
const disabledApp = makeApp(false);

const initDataFor = (user: InitDataUserInput, startParamValue?: string): string =>
    signInitData({
        botToken: BOT_TOKEN,
        user,
        authDate: Math.floor(clockMs / 1000),
        ...(startParamValue === undefined ? {} : { startParam: startParamValue }),
    });

const jsonOf = async (response: Response): Promise<Record<string, unknown>> =>
    JSON.parse(await response.text()) as Record<string, unknown>;

const react = async (
    chatId: number,
    messageId: number,
    userId: number,
    userName: string,
    emoji: string
): Promise<void> => {
    await reactionQueries.applyUserReactionUpdate({
        chatId,
        messageId,
        actor: { userId, actorChatId: null, userName },
        reactions: [{ kind: 'emoji', emoji, customEmojiId: null }],
    });
};

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

/** The bubbles of a public conversation share view */
const bubblesOf = (shareView: Record<string, unknown>): Record<string, unknown>[] => {
    const bubbles = asRecord(shareView['conversation'])['bubbles'];
    return Array.isArray(bubbles) ? bubbles.map(asRecord) : [];
};

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'the public API answers a reply share without initData',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [
                versionOf(1, {
                    model: 'gemini-4-argon',
                    text: '一段**加粗**的正文',
                    imageBase64: PNG_1PX,
                    widget: { mode: 'a2ui', html: '<div>不应外发的 HTML</div>', htmlBytes: 30, zlibBytes: 40, caption: '卡片说明' },
                    file: { name: 'report.md', mimeType: 'text/markdown', sizeBytes: 128 },
                }),
            ]);
            await store.updateSharePreview(share.token, {
                base64: Buffer.from('preview-bytes').toString('base64'),
                width: 1200,
                height: 630,
                source: 'text',
            });

            // No X-Init-Data: the token alone is the permission
            const response = await app.request(`/api/public/shares/${share.token}`);
            expect(response.status === 200, `200 without initData (got ${response.status})`);
            expect(response.headers.get('Cache-Control') === 'no-store', 'Cache-Control no-store');
            expect(response.headers.get('X-Robots-Tag') === 'noindex, nofollow', 'noindex');
            expect(response.headers.get('Content-Type')?.startsWith('application/json') === true, 'JSON content type');

            const raw = await response.text();
            const shareView = asRecord(asRecord(JSON.parse(raw)).share);
            expect(shareView.token === share.token, 'the token');
            expect(shareView.kind === 'reply', 'kind reply');
            expect(shareView.chatId === GROUP && shareView.chatTitle === '主群', 'chat identity');
            expect(shareView.createdAt === share.createdAt, 'the share creation time');
            expect(shareView.conversation === undefined, 'no conversation key on a reply share');

            const reply = asRecord(shareView.reply);
            expect(reply.firstMessageId === messageId, 'firstMessageId');
            expect(reply.versionId === 1 && reply.versionNumber === 1, 'version identity');
            expect(reply.createdAt === '2026-11-09T12:00:00.000Z', 'version time');
            expect(reply.model === 'gemini-4-argon', 'model');
            expect(reply.text === '一段**加粗**的正文', 'the raw markdown text');
            expect(asRecord(reply.widget).caption === '卡片说明', 'the widget caption only');
            const mediaList = Array.isArray(reply.media) ? reply.media.map(asRecord) : [];
            expect(mediaList.length === 1 && !Array.isArray(mediaList[0]), 'a legacy reply share lists one attachment');
            const media = asRecord(mediaList[0]);
            expect(media.kind === 'image', 'the image attachment');
            expect(media.mimeType === 'image/png', 'the sniffed image mime');
            expect(media.fileName === null, 'visual media has no file name');
            expect(!Object.hasOwn(media, 'messageId'), 'a reply attachment names no message of its own');

            // Server-side only facts never leave the process
            expect(!raw.includes('不应外发的 HTML'), 'no widget HTML');
            expect(!raw.includes(PNG_1PX), 'no image bytes');
            expect(!raw.includes('preview-bytes'), 'no preview card bytes');
            expect(!raw.includes('"preview"'), 'no preview snapshot');
        },
    },
    {
        name: 'the public API lists every picture of a multi-picture reply',
        body: async () => {
            const messageId = takeMessageId();
            const keys = [`public-multi-${messageId}-1`, `public-multi-${messageId}-2`];
            for (const key of keys) {
                await db.MediaCache.upsert({
                    fileUniqueId: key,
                    data: Buffer.from(PNG_1PX, 'base64'),
                    fileUri: null,
                    sizeBytes: Buffer.from(PNG_1PX, 'base64').length,
                    durationSeconds: null,
                    mime: 'image/png',
                    kind: 'photo',
                    lastUsedAt: new Date(),
                });
            }
            const share = await replyShare(GROUP, messageId, [
                versionOf(1, {
                    text: '两张内嵌图',
                    media: keys.map((key, index) => ({
                        placement: index === 0 ? 'inline' : 'attachment',
                        mediaKey: key,
                        mimeType: 'image/png',
                        sizeBytes: Buffer.from(PNG_1PX, 'base64').length,
                    })),
                }),
            ]);

            const response = await app.request(`/api/public/shares/${share.token}`);
            const raw = await response.text();
            expect(response.status === 200, `200 for a multi-picture reply share (got ${response.status})`);
            const reply = asRecord(asRecord(asRecord(JSON.parse(raw)).share).reply);
            const media = Array.isArray(reply.media) ? reply.media.map(asRecord) : [];
            expect(media.length === 2, `both pictures are listed (got ${JSON.stringify(reply.media)})`);
            expect(
                media.every((item) => item.kind === 'image' && item.mimeType === 'image/png' && item.fileName === null),
                'each item carries its facts'
            );
            expect(
                media.every((item) => !Object.hasOwn(item, 'messageId')),
                'a reply attachment names no message of its own'
            );
            expect(!raw.includes(PNG_1PX), 'no image bytes in the public JSON');
        },
    },
    {
        name: 'the public API answers a conversation share with bubbles',
        body: async () => {
            const rootId = takeMessageId();
            const botId = takeMessageId();
            await saveMessage(GROUP, rootId, ALICE.id, '用户的问题', {
                file: Buffer.from(PNG_1PX, 'base64'),
                fileMime: 'image/png',
            });
            await saveMessage(GROUP, botId, BOT_USER_ID, '', { replyToId: rootId });
            const response = await db.createBotResponse(GROUP, botId, rootId, {
                model: 'offline-model',
                hasImage: false,
            });
            response.setVersions([
                versionOf(1, {
                    text: 'bot 的回答',
                    widget: { mode: 'a2ui', html: '<div>会话卡片</div>', htmlBytes: 20, zlibBytes: 30, caption: '会话说明' },
                }),
            ]);
            response.currentVersionIndex = 0;
            await response.save();
            const created = await service.createUserShare({
                kind: 'conversation',
                chatId: GROUP,
                rootId,
                createdBy: ALICE.id,
            });
            if (!created.ok) throw new Error(`could not create the share: ${created.reason}`);

            const body = await jsonOf(await app.request(`/api/public/shares/${created.share.token}`));
            const shareView = asRecord(body.share);
            expect(shareView.kind === 'conversation', 'kind conversation');
            expect(shareView.reply === undefined, 'no reply key on a conversation share');
            const conversation = asRecord(shareView.conversation);
            expect(conversation.rootId === rootId, 'rootId');
            const bubbles = Array.isArray(conversation.bubbles) ? conversation.bubbles.map(asRecord) : [];
            expect(bubbles.length === 2, `two bubbles (got ${bubbles.length})`);

            const userBubble = bubbles[0] ?? {};
            expect(userBubble.kind === 'user' && userBubble.messageId === rootId, 'the user bubble');
            expect(userBubble.authorName === 'Alice', 'the display name');
            expect(
                bubbles.every((bubble) => typeof bubble.deleted === 'boolean'),
                'every bubble states whether its message is deleted'
            );
            expect(userBubble.deleted === false, 'the root is not deleted here');
            const userMedia = Array.isArray(userBubble.media) ? userBubble.media.map(asRecord) : [];
            expect(
                userMedia.length === 1 &&
                    userMedia[0]?.kind === 'image' &&
                    userMedia[0]?.mimeType === 'image/png' &&
                    userMedia[0]?.messageId === rootId,
                `the user image names its message (got ${JSON.stringify(userBubble.media)})`
            );
            expect(userBubble.widget === null, 'a user bubble has no widget');
            expect(userBubble.quote === null && userBubble.previewText === null, 'no quote or preview text here');
            expect(userBubble.replyTo === null, 'the root answers nothing');

            const botBubble = bubbles[1] ?? {};
            expect(botBubble.kind === 'bot' && botBubble.messageId === botId, 'the bot bubble');
            expect(botBubble.deleted === false, 'the bot message is not deleted here');
            expect(botBubble.text === 'bot 的回答', 'the bot text');
            expect(botBubble.mediaHint === null, 'a bot bubble has no media hint');
            expect(asRecord(botBubble.widget).caption === '会话说明', 'the bot widget caption');
            expect(
                Array.isArray(botBubble.media) && botBubble.media.length === 0,
                `a bot bubble without media carries an empty list (got ${JSON.stringify(botBubble.media)})`
            );
            const botReplyTo = asRecord(botBubble.replyTo);
            expect(
                botReplyTo.messageId === rootId && botReplyTo.authorName === 'Alice' && botReplyTo.snippet === '用户的问题',
                `the bot bubble names the message it answers (got ${JSON.stringify(botBubble.replyTo)})`
            );

            // The public API reads the database per request: marking the row is enough
            await offlineDb.Message.update(
                { deletedAt: new Date('2026-11-18T12:00:00.000Z') },
                { where: { chatId: GROUP, messageId: rootId } }
            );
            const markedBody = await jsonOf(await app.request(`/api/public/shares/${created.share.token}`));
            const markedBubbles = bubblesOf(asRecord(markedBody.share));
            const markedUser = markedBubbles.find((bubble) => bubble.messageId === rootId);
            const markedBot = markedBubbles.find((bubble) => bubble.messageId === botId);
            expect(markedUser?.deleted === true, `the deleted message is flagged (got ${JSON.stringify(markedUser?.deleted)})`);
            expect(markedBot?.deleted === false, 'the bubble that is still there is not flagged');

            await exclusions.excludeMessage({ chatId: GROUP, messageId: rootId, actorId: ALICE.id });
            const excludedBody = await jsonOf(await app.request(`/api/public/shares/${created.share.token}`));
            const excludedBubbles = bubblesOf(asRecord(excludedBody.share));
            expect(excludedBubbles.length === markedBubbles.length - 1, `the excluded bubble leaves the share (got ${excludedBubbles.length})`);
            expect(!excludedBubbles.some((bubble) => bubble.messageId === rootId), 'the excluded message is gone');
            expect(
                excludedBubbles.every((bubble) => typeof bubble.deleted === 'boolean'),
                'the remaining bubble keeps the deleted field'
            );
        },
    },
    {
        name: 'sensitive ids never reach the public JSON or the share page',
        body: async () => {
            const rootId = takeMessageId();
            const botId = takeMessageId();
            const link = 'https://t.me/c/1415974153/1118043';
            await saveMessage(GROUP, rootId, ALICE.id, `看 [黑猫](tg://user?id=841282418) 发的 ${link}`, {
                quoteText: 'tg://user?id=42 的原话',
            });
            await db.LinkPreviewCache.upsert({
                url: link,
                status: 'ready',
                siteName: 'TG',
                title: '预览标题',
                description: '预览描述',
                previewType: 'article',
                author: null,
                embedUrl: null,
                fullText: null,
                mediaItems: null,
                ocrText: null,
                ocrSourceTimestamp: null,
                ocrSourceUpdateId: null,
                lastUsedAt: new Date(),
            });
            await saveMessage(GROUP, botId, BOT_USER_ID, '', { replyToId: rootId });
            const response = await db.createBotResponse(GROUP, botId, rootId, {
                model: 'offline-model',
                hasImage: false,
            });
            response.setVersions([
                versionOf(1, { text: '回 [黑猫](tg://user?id=603421700)，顺便看 https://t.me/+InviteHash99' }),
            ]);
            response.currentVersionIndex = 0;
            await response.save();
            const created = await service.createUserShare({
                kind: 'conversation',
                chatId: GROUP,
                rootId,
                createdBy: ALICE.id,
            });
            if (!created.ok) throw new Error(`could not create the share: ${created.reason}`);

            const apiText = await (await app.request(`/api/public/shares/${created.share.token}`)).text();
            expect(!apiText.includes('841282418'), 'no mention id in the public JSON');
            expect(!apiText.includes('603421700'), 'no mention id of a bot reply in the public JSON');
            expect(!apiText.includes('1415974153'), 'no internal chat id in the public JSON');
            expect(!apiText.includes('InviteHash99'), 'no invite hash in the public JSON');
            expect(apiText.includes('[data-deletion]'), 'the JSON carries the placeholder');

            const page = await (await app.request(`/s/${created.share.token}`)).text();
            expect(!page.includes('841282418') && !page.includes('603421700'), 'no mention ids in the page');
            expect(!page.includes('1415974153') && !page.includes('InviteHash99'), 'no internal id or invite hash in the page');
            expect(page.includes('[data-deletion]'), 'the page carries the placeholder');
            expect(page.includes('网页预览') && page.includes('预览标题'), 'the captured web preview text is shown');
            expect(page.includes('↳ 回复') && page.includes('黑猫'), 'the reply block names who was answered');
            expect(page.includes('tg://user?id=[data-deletion] 的原话'), 'the quote is redacted');

            const body = await jsonOf(await app.request(`/api/public/shares/${created.share.token}`));
            const bubbles = asRecord(asRecord(body.share).conversation).bubbles as Record<string, unknown>[];
            const userBubble = asRecord(bubbles[0]);
            expect(
                typeof userBubble.previewText === 'string' &&
                    userBubble.previewText.includes('预览标题') &&
                    userBubble.previewText.includes('[data-deletion]'),
                `the preview text is public but redacted (got ${JSON.stringify(userBubble.previewText)})`
            );
            expect(
                typeof userBubble.quote === 'string' && userBubble.quote.includes('[data-deletion]'),
                'the quote is public but redacted'
            );
        },
    },
    {
        name: 'unknown, revoked and malformed tokens get the same 404',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [versionOf(1, { text: '撤销后不应泄露' })]);
            const revoked = await service.revokeShare(share.token, { userId: ALICE.id, isOwner: false });
            expect(revoked === 'revoked', 'revoked');

            const revokedResponse = await app.request(`/api/public/shares/${share.token}`);
            const unknownResponse = await app.request('/api/public/shares/AAAAAAAAAAAAAAAAAAAAAAAA');
            const malformedResponse = await app.request('/api/public/shares/not-a-token');
            expect(revokedResponse.status === 404, 'revoked 404');
            expect(unknownResponse.status === 404, 'unknown 404');
            expect(malformedResponse.status === 404, 'malformed 404');
            const revokedBody = await revokedResponse.text();
            expect(revokedBody === (await unknownResponse.text()), 'revoked and unknown read the same');
            expect(revokedBody === (await malformedResponse.text()), 'malformed reads the same too');
            expect(!revokedBody.includes('撤销后不应泄露'), 'no content leaks');
            expect(revokedResponse.headers.get('X-Robots-Tag') === 'noindex, nofollow', 'noindex on 404');
            expect(revokedResponse.headers.get('Cache-Control') === 'no-store', 'no-store on 404');
        },
    },
    {
        name: 'SHARE_ENABLED=0 answers the public API with the same 404 JSON',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [versionOf(1)]);
            const enabledBody = await (await app.request('/api/public/shares/AAAAAAAAAAAAAAAAAAAAAAAA')).text();
            // No initData here: a 401 would mean the public route sits behind the auth middleware
            const disabled = await disabledApp.request(`/api/public/shares/${share.token}`);
            expect(disabled.status === 404, `404, not 401 (got ${disabled.status})`);
            expect((await disabled.text()) === enabledBody, 'the same 404 body as an unknown token');
        },
    },
    {
        name: 'the public API rate-limits per address',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [versionOf(1)]);
            const limited = new Hono<PanelEnv>();
            publicApi.registerPublicShareApiRoutes(limited, {
                enabled: true,
                now: () => clockMs,
                rateLimit: { limit: 2, windowMs: 60_000 },
            });
            const call = async (address: string): Promise<Response> =>
                limited.request(`/api/public/shares/${share.token}`, { headers: { 'x-forwarded-for': address } });
            expect((await call('1.2.3.4')).status === 200, 'the first request passes');
            expect((await call('1.2.3.4')).status === 200, 'the second request passes');
            const refused = await call('1.2.3.4');
            expect(refused.status === 429, `the third is refused (got ${refused.status})`);
            expect(refused.headers.get('Retry-After') === '60', 'Retry-After');
            expect((await call('5.6.7.8')).status === 200, 'another address has its own window');
        },
    },
    {
        name: 's<token> is a share start_param that lands on the share',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [versionOf(1)]);
            const target = startParam.parseStartParam(`s${share.token}`);
            expect(
                JSON.stringify(target) === JSON.stringify({ kind: 'share', token: share.token }),
                `the share target (got ${JSON.stringify(target)})`
            );
            for (const raw of [
                's',
                `s${'A'.repeat(15)}`,
                `s${'A'.repeat(65)}`,
                'snot a token at all!',
                `S${share.token}`,
                'share',
            ]) {
                expect(startParam.parseStartParam(raw) === null, `"${raw}" is ignored`);
            }
            expect(startParam.parseStartParam('c-1001000000001')?.kind === 'chat', 'chat links still parse');
            expect(startParam.parseStartParam('i7')?.kind === 'issue', 'issue links still parse');
            expect(startParam.parseStartParam('r5_9')?.kind === 'reply', 'reply links still parse');
            const hint = await startParam.resolveHintChatId({ kind: 'share', token: share.token }, async () => null);
            expect(hint === null, 'a share has no chat hint');

            // /api/me: a group member upgrades straight to the live reply in one step,
            // while a stranger receives `{ kind: 'share', token }` to fall back to SSR
            const memberMe = await jsonOf(
                await app.request('/api/me', { headers: { 'X-Init-Data': initDataFor(ALICE, `s${share.token}`) } })
            );
            expect(
                JSON.stringify(memberMe.startTarget) ===
                    JSON.stringify({ kind: 'reply', chatId: GROUP, firstMessageId: messageId, access: 'member' }),
                `a member's startTarget upgrades to live reply (got ${JSON.stringify(memberMe.startTarget)})`
            );
            const strangerMe = await jsonOf(
                await app.request('/api/me', { headers: { 'X-Init-Data': initDataFor(BOB, `s${share.token}`) } })
            );
            expect(
                JSON.stringify(strangerMe.startTarget) === JSON.stringify({ kind: 'share', token: share.token }),
                `a stranger's startTarget stays on the public share (got ${JSON.stringify(strangerMe.startTarget)})`
            );

            // A widget reply share sets focusWidget: true when upgrading a member
            const widgetMsgId = takeMessageId();
            const widgetShare = await replyShare(GROUP, widgetMsgId, [
                versionOf(1, {
                    widget: {
                        html: '<p>card</p>',
                        caption: 'cap',
                        mode: 'html',
                        htmlBytes: 11,
                        zlibBytes: 11,
                    },
                }),
            ]);
            const widgetMemberMe = await jsonOf(
                await app.request('/api/me', {
                    headers: { 'X-Init-Data': initDataFor(ALICE, `s${widgetShare.token}`) },
                })
            );
            expect(
                JSON.stringify(widgetMemberMe.startTarget) ===
                    JSON.stringify({
                        kind: 'reply',
                        chatId: GROUP,
                        firstMessageId: widgetMsgId,
                        access: 'member',
                        focusWidget: true,
                    }),
                `a widget share sets focusWidget for members (got ${JSON.stringify(widgetMemberMe.startTarget)})`
            );

            // A revoked share never upgrades even for a group member
            await store.markShareRevoked(share.token, '2026-11-09T13:00:00.000Z');
            const revokedMe = await jsonOf(
                await app.request('/api/me', { headers: { 'X-Init-Data': initDataFor(ALICE, `s${share.token}`) } })
            );
            expect(
                JSON.stringify(revokedMe.startTarget) === JSON.stringify({ kind: 'share', token: share.token }),
                `a revoked share does not upgrade (got ${JSON.stringify(revokedMe.startTarget)})`
            );
        },
    },
    {
        name: 'SSR /s/:token keeps web-logged-in members on the share page with a panel button, supports ?from=miniapp, and /share/:token 302s',
        body: async () => {
            const webAuth = createWebAuthRuntime(() => clockMs);
            const webApp = createPanelApp({
                botToken: BOT_TOKEN,
                membershipLookup: fakeLookup,
                staticRoot: STATIC_ROOT,
                startedAt: new Date('2026-11-09T00:00:00.000Z'),
                version: 'abc1234',
                now: () => clockMs,
                shareEnabled: true,
                webAuth,
            });

            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [
                versionOf(1, {
                    widget: { html: '<p>w</p>', mode: 'html', htmlBytes: 8, zlibBytes: 8 },
                }),
            ]);
            const aliceSession = await webAuth.sessions.create(ALICE.id);
            const bobSession = await webAuth.sessions.create(BOB.id);
            const panelReplyPath = `/c/${GROUP}/replies/${messageId}?focus=widget`;

            // A logged-in member stays on the share page (no redirect) and gets the panel button
            const memberRes = await webApp.request(`/s/${share.token}`, {
                headers: { Cookie: `kob_web=${aliceSession.token}` },
            });
            expect(memberRes.status === 200, `member stays on the share page 200 (got ${memberRes.status})`);
            expect(memberRes.headers.get('Location') === null, 'member is not redirected');
            expect(memberRes.headers.get('Vary') === 'Cookie', 'the page varies on Cookie');
            expect(
                !(memberRes.headers.get('Content-Security-Policy') ?? '').includes("frame-ancestors 'none'"),
                'SHARE_PAGE_CSP omits frame-ancestors none'
            );
            const memberHtml = await memberRes.text();
            expect(
                memberHtml.includes(`<a class="panel-link" href="${panelReplyPath.replace('&', '&amp;')}">在管理面板中打开</a>`),
                'member sees the panel button pointing at the live reply with focus=widget'
            );
            expect(memberHtml.includes('<main>'), 'member still sees the share content');

            // The preview page for browsers carries the same button for a member
            const memberPreviewHtml = await (
                await webApp.request(`/s/${share.token}/preview`, {
                    headers: { Cookie: `kob_web=${aliceSession.token}` },
                })
            ).text();
            expect(memberPreviewHtml.includes('class="panel-link"'), 'member sees the panel button on /preview');

            // A conversation share links to the conversation tree
            const rootId = takeMessageId();
            await saveMessage(GROUP, rootId, ALICE.id, '会话');
            const conversation = await service.createUserShare({
                kind: 'conversation',
                chatId: GROUP,
                rootId,
                createdBy: ALICE.id,
            });
            if (!conversation.ok) throw new Error('could not create the conversation share');
            const conversationRes = await webApp.request(`/s/${conversation.share.token}`, {
                headers: { Cookie: `kob_web=${aliceSession.token}` },
            });
            expect(conversationRes.status === 200, 'conversation share stays on the page for a member');
            expect(
                (await conversationRes.text()).includes(`<a class="panel-link" href="/c/${GROUP}/conv/${rootId}">`),
                'conversation share button points at /c/:chatId/conv/:rootId'
            );

            // Anonymous readers and logged-in non-members see the public page with no internal link
            const anonymousHtml = await (await webApp.request(`/s/${share.token}`)).text();
            const strangerRes = await webApp.request(`/s/${share.token}`, {
                headers: { Cookie: `kob_web=${bobSession.token}` },
            });
            expect(strangerRes.status === 200, `stranger stays on SSR 200 (got ${strangerRes.status})`);
            const strangerHtml = await strangerRes.text();
            const invalidSessionHtml = await (
                await webApp.request(`/s/${share.token}`, { headers: { Cookie: 'kob_web=not-a-session' } })
            ).text();
            for (const [label, html] of [
                ['anonymous', anonymousHtml],
                ['stranger', strangerHtml],
                ['invalid session', invalidSessionHtml],
            ] as const) {
                expect(!html.includes('class="panel-link"'), `${label} reader sees no panel button`);
                expect(!html.includes(`/c/${GROUP}`), `${label} reader's page leaks no internal panel URL`);
                expect(!html.includes(String(GROUP)), `${label} reader's page leaks no chat id`);
            }
            expect(strangerHtml === anonymousHtml, 'a logged-in non-member gets exactly the anonymous page');

            // ?from=miniapp hides the loop-back Mini App button
            const fromMiniAppHtml = await (await webApp.request(`/s/${share.token}?from=miniapp`)).text();
            expect(!fromMiniAppHtml.includes('在 Telegram 打开 Mini App'), 'from=miniapp hides Mini App button');

            // Legacy /share/:token 302s to /s/:token; malformed token gets 404
            const legacyRes = await webApp.request(`/share/${share.token}`);
            expect(legacyRes.status === 302, `legacy /share redirects 302 (got ${legacyRes.status})`);
            expect(legacyRes.headers.get('Location') === `/s/${share.token}`, 'legacy /share points to /s/:token');
            expect((await webApp.request('/share/bad')).status === 404, 'malformed /share answers 404');
        },
    },
    {
        name: 'the share page footer opens the share itself in the Mini App',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [versionOf(1)]);
            const html = await (await app.request(`/s/${share.token}`)).text();
            expect(
                html.includes(`href="https://t.me/k_on_test_bot/panel?startapp=s${share.token}"`),
                'the reply share footer button'
            );

            const rootId = takeMessageId();
            await saveMessage(GROUP, rootId, ALICE.id, '会话');
            const conversation = await service.createUserShare({
                kind: 'conversation',
                chatId: GROUP,
                rootId,
                createdBy: ALICE.id,
            });
            if (!conversation.ok) throw new Error('could not create the conversation share');
            const conversationHtml = await (await app.request(`/s/${conversation.share.token}`)).text();
            expect(
                conversationHtml.includes(
                    `href="https://t.me/k_on_test_bot/panel?startapp=s${conversation.share.token}"`
                ),
                'the conversation share footer button'
            );

            // Without BOT_USER_NAME there is no Mini App to open: no button at all
            const botUserName = process.env.BOT_USER_NAME;
            // Typed as always set; this case removes it at runtime on purpose
            Reflect.deleteProperty(process.env, 'BOT_USER_NAME');
            const noBotHtml = await (await app.request(`/s/${share.token}`)).text();
            process.env.BOT_USER_NAME = botUserName;
            expect(!noBotHtml.includes('在 Telegram 打开 Mini App'), 'no button without a bot username');
        },
    },
    {
        name: 'a share token can be recovered from its stored URL',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [versionOf(1)]);
            expect(shareUrls.shareTokenOfUrl(share.url) === share.token, 'the absolute URL');
            expect(shareUrls.shareTokenOfUrl(`/s/${share.token}`) === share.token, 'the relative URL');
            expect(shareUrls.shareTokenOfUrl('https://miniapp.test/s/abc') === null, 'a short segment is not a token');
            expect(shareUrls.shareTokenOfUrl('https://miniapp.test/c/-100') === null, 'another path is not a token');
        },
    },
    // v5.3: the Mini App share page needs the snapshot and where each picture
    // sits (design 2026-1116-0310 §三.1); the fields appear only when present.
    {
        name: 'the public JSON carries a rich reply snapshot and its media placement',
        body: async () => {
            const messageId = takeMessageId();
            const snapshot = [
                '开头。',
                '',
                '![](tg://photo?id=img1 "第一张：红色圆形")',
                '',
                '中间。',
                '',
                '![](tg://photo?id=img2 "第二张：绿色三角形")',
                '',
                '结尾。',
            ].join('\n');
            const share = await replyShare(GROUP, messageId, [
                versionOf(1, {
                    text: '原始正文',
                    delivery: 'rich',
                    richRenderer: 'v1',
                    richAnswerMarkdown: snapshot,
                    media: [
                        {
                            placement: 'inline',
                            id: 'img1',
                            mimeType: 'image/png',
                            sizeBytes: 101,
                            // B1: a caption is a public string too
                            caption: '第一张：**红色**圆形 [来源](https://t.me/c/-1009876543210/77) [提及](tg://user?id=123456789)',
                        },
                        {
                            placement: 'inline',
                            id: 'img2',
                            mimeType: 'image/png',
                            sizeBytes: 102,
                            caption: '第二张：绿色三角形',
                        },
                        { placement: 'attachment', mimeType: 'image/png', sizeBytes: 103 },
                    ],
                }),
            ]);
            const body = await jsonOf(await app.request(`/api/public/shares/${share.token}`));
            const reply = asRecord(body.share)['reply'];
            const replyView = asRecord(reply);
            expect(replyView.richAnswerMarkdown === snapshot, `the reply snapshot (got ${JSON.stringify(replyView.richAnswerMarkdown)})`);
            const media = Array.isArray(replyView.media) ? replyView.media.map(asRecord) : [];
            expect(media.length === 3, `all three pictures, order unchanged (got ${JSON.stringify(media)})`);
            expect(
                media[0]?.placement === 'inline' && media[0]?.id === 'img1',
                `an inline picture names its placement and media id (got ${JSON.stringify(media[0])})`
            );
            expect(
                typeof media[0]?.caption === 'string' && media[0].caption.includes('[data-deletion]'),
                `the caption is redacted (got ${JSON.stringify(media[0]?.caption)})`
            );
            expect(
                !JSON.stringify(media).includes('-1009876543210') && !JSON.stringify(media).includes('123456789'),
                'no internal id leaks through a caption'
            );
            expect(media[1]?.id === 'img2' && media[1]?.caption === '第二张：绿色三角形', 'the second inline picture too');
            expect(
                media[2]?.placement === 'attachment' && !('id' in (media[2] ?? {})) && !('caption' in (media[2] ?? {})),
                `an attachment has no id and no null caption placeholder (got ${JSON.stringify(media[2])})`
            );
        },
    },
    {
        name: 'a rich conversation bubble carries its snapshot, a user bubble never does',
        body: async () => {
            const rootId = takeMessageId();
            const botId = takeMessageId();
            const snapshot = '先看图：\n\n![](tg://photo?id=img1 "一张")';
            await saveMessage(GROUP, rootId, ALICE.id, '用户的问题');
            await saveMessage(GROUP, botId, BOT_USER_ID, '', { replyToId: rootId });
            const response = await db.createBotResponse(GROUP, botId, rootId, { model: 'offline-model', hasImage: false });
            response.setVersions([
                versionOf(1, {
                    text: 'bot 的回答',
                    delivery: 'rich',
                    richRenderer: 'v1',
                    richAnswerMarkdown: snapshot,
                    media: [
                        {
                            placement: 'inline',
                            id: 'img1',
                            mimeType: 'image/png',
                            sizeBytes: 301,
                            caption: '一张',
                        },
                    ],
                }),
            ]);
            response.currentVersionIndex = 0;
            await response.save();
            const created = await service.createUserShare({
                kind: 'conversation',
                chatId: GROUP,
                rootId,
                createdBy: ALICE.id,
            });
            if (!created.ok) throw new Error(`could not create the conversation share: ${created.reason}`);
            const body = await jsonOf(await app.request(`/api/public/shares/${created.share.token}`));
            const conversation = asRecord(asRecord(body.share)['conversation']);
            const bubbles = Array.isArray(conversation.bubbles) ? conversation.bubbles.map(asRecord) : [];
            const userBubble = bubbles.find((bubble) => bubble.kind === 'user');
            const botBubble = bubbles.find((bubble) => bubble.kind === 'bot');
            expect(botBubble?.richAnswerMarkdown === snapshot, `the bot bubble snapshot (got ${JSON.stringify(botBubble?.richAnswerMarkdown)})`);
            expect(!('richAnswerMarkdown' in (userBubble ?? {})), 'a user bubble never carries a snapshot');
            const botMedia = botBubble?.media;
            const media = Array.isArray(botMedia) ? botMedia.map(asRecord) : [];
            expect(
                media[0]?.placement === 'inline' && media[0]?.id === 'img1' && media[0]?.caption === '一张',
                `the bubble media keeps its placement (got ${JSON.stringify(media[0])})`
            );
        },
    },
    {
        // m6 (design §八): the new fields are additive, so an old reader keeps
        // working and an old server's JSON keeps the old shape exactly.
        name: 'the rich fields are additive: old shapes stay valid and new ones only add',
        body: async () => {
            const oldMessageId = takeMessageId();
            const oldShare = await replyShare(GROUP, oldMessageId, [
                versionOf(1, {
                    text: '旧版正文',
                    imageBase64: PNG_1PX,
                    imageCaption: '旧图注',
                }),
            ]);
            const oldBody = await jsonOf(await app.request(`/api/public/shares/${oldShare.token}`));
            const oldReply = asRecord(asRecord(oldBody.share)['reply']);
            expect(!('richAnswerMarkdown' in oldReply), 'an old reply has no snapshot key (not even null)');
            const oldMedia = Array.isArray(oldReply.media) ? oldReply.media.map(asRecord) : [];
            // The legacy single picture now names its placement, which old
            // readers ignore; everything they knew keeps its shape.
            expect(oldMedia[0]?.kind === 'image' && oldMedia[0]?.mimeType === 'image/png', 'the old media fields');
            expect(!('id' in (oldMedia[0] ?? {})), 'no id placeholder');

            const newMessageId = takeMessageId();
            const newShare = await replyShare(GROUP, newMessageId, [
                versionOf(1, {
                    delivery: 'rich',
                    richRenderer: 'v1',
                    richAnswerMarkdown: '正文。\n\n![](tg://photo?id=img1 "图")',
                    media: [{ placement: 'inline', id: 'img1', mimeType: 'image/png', sizeBytes: 10, caption: '图' }],
                }),
            ]);
            const newBody = await jsonOf(await app.request(`/api/public/shares/${newShare.token}`));
            const newReply = asRecord(asRecord(newBody.share)['reply']);
            // Every key an old reader consumed is still present and typed the same
            expect(typeof newReply.firstMessageId === 'number', 'firstMessageId');
            expect(typeof newReply.versionId === 'number', 'versionId');
            expect(typeof newReply.createdAt === 'string', 'createdAt');
            expect(typeof newReply.text === 'string', 'text');
            expect(Array.isArray(newReply.media), 'media stays an array');
            expect(typeof newReply.richAnswerMarkdown === 'string', 'the new snapshot is additive');
        },
    },
    {
        name: 'a version without a v1 snapshot adds no rich fields to the public JSON',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [
                versionOf(1, {
                    text: '旧版正文',
                    imageBase64: PNG_1PX,
                    richAnswerMarkdown: 'entities 版本不该出现的快照',
                    media: [{ placement: 'attachment', mimeType: 'image/png', sizeBytes: 401 }],
                }),
            ]);
            const body = await jsonOf(await app.request(`/api/public/shares/${share.token}`));
            const replyView = asRecord(asRecord(body.share)['reply']);
            expect(!('richAnswerMarkdown' in replyView), `no snapshot without the v1 claim (got ${JSON.stringify(replyView.richAnswerMarkdown)})`);
            const media = Array.isArray(replyView.media) ? replyView.media.map(asRecord) : [];
            expect(media[0]?.placement === 'attachment', 'the stored placement still shows');
            expect(!('id' in (media[0] ?? {})), 'no id placeholder');
        },
    },
    {
        // The share page is public: reaction pills show the emoji and a count,
        // never the people behind them; the model of the pinned version shows too.
        name: 'a reply share shows reaction pills (counts only) and the model',
        body: async () => {
            const messageId = takeMessageId();
            const share = await replyShare(GROUP, messageId, [
                versionOf(1, { model: 'gemini-4-neon', text: '正文' }),
            ]);
            await react(GROUP, messageId, 5001, 'Alice', '👍');
            await react(GROUP, messageId, 5002, 'Bob', '👍');
            await react(GROUP, messageId, 5003, 'Cara', '🔥');
            const body = await jsonOf(await app.request(`/api/public/shares/${share.token}`));
            const reply = asRecord(asRecord(body.share)['reply']);
            expect(reply.model === 'gemini-4-neon', `the model of the pinned version (got ${JSON.stringify(reply.model)})`);
            const pills = Array.isArray(reply.reactions) ? reply.reactions.map(asRecord) : [];
            expect(
                JSON.stringify(pills) === JSON.stringify([{ emoji: '👍', count: 2 }, { emoji: '🔥', count: 1 }]),
                `emoji + count, Telegram's order (got ${JSON.stringify(pills)})`
            );
            expect(
                !JSON.stringify(body).includes('Alice') && !JSON.stringify(body).includes('Cara'),
                'reactor names never leave the server'
            );
        },
    },
    {
        name: 'a conversation share shows each bubble reaction pills and the bot model',
        body: async () => {
            const rootId = takeMessageId();
            const botId = takeMessageId();
            await saveMessage(GROUP, rootId, ALICE.id, '用户的问题');
            await saveMessage(GROUP, botId, BOT_USER_ID, '', { replyToId: rootId });
            const response = await db.createBotResponse(GROUP, botId, rootId, {
                model: 'offline-model',
                hasImage: false,
            });
            response.setVersions([versionOf(1, { text: 'bot 的回答', model: 'gemini-4-large' })]);
            response.currentVersionIndex = 0;
            await response.save();
            await react(GROUP, botId, 5001, 'Alice', '👍');
            await react(GROUP, rootId, 5002, 'Bob', '😂');
            const created = await service.createUserShare({
                kind: 'conversation',
                chatId: GROUP,
                rootId,
                createdBy: ALICE.id,
            });
            if (!created.ok) throw new Error(`could not create the conversation share: ${created.reason}`);
            const body = await jsonOf(await app.request(`/api/public/shares/${created.share.token}`));
            const bubbles = bubblesOf(asRecord(body.share));
            const botBubble = bubbles.find((bubble) => bubble.kind === 'bot');
            const userBubble = bubbles.find((bubble) => bubble.kind === 'user');
            expect(
                botBubble?.model === 'gemini-4-large',
                `the bot bubble carries the version model (got ${JSON.stringify(botBubble?.model)})`
            );
            const pillsOf = (value: unknown): Record<string, unknown>[] =>
                Array.isArray(value) ? value.map(asRecord) : [];
            const botPills = pillsOf(botBubble?.reactions);
            expect(
                JSON.stringify(botPills) === JSON.stringify([{ emoji: '👍', count: 1 }]),
                `bot bubble pills (got ${JSON.stringify(botPills)})`
            );
            const userPills = pillsOf(userBubble?.reactions);
            expect(
                JSON.stringify(userPills) === JSON.stringify([{ emoji: '😂', count: 1 }]),
                `user bubble pills (got ${JSON.stringify(userPills)})`
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) results.push(await runCase(testCase.name, testCase.body));
reportResults(results);
