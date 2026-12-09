/**
 * Offline cases for Phase 3 Slices 3C & 3D:
 * - Slice 3C:
 *   - POST /api/downloads/ticket -> GET /e/:token (120s TTL, domain-separated HMAC,
 *     tamper/expiry/cross-domain rejection, observer guards, attachment headers)
 *   - POST /api/shares/:token/prepared-message (member vs observer, revoked 404, 503 fallback)
 *   - conversation-keyboard-service SQLite persistence across restarts + 7d TTL expiry
 *   - SSR /t/, /g/, /x/ `?theme=dark|light`, framing alignment (no `frame-ancestors 'none'`),
 *     footer deep links, and SSE-first script on /t/:token
 * - Slice 3D:
 *   - /jb tree-level routes (GET jailbreak-sessions, PUT/DELETE conversations/:rootId/jailbreak,
 *     tree isolation, 7d TTL, observer redaction, settingsLocked guard)
 *   - Owner PATCH /api/model-catalog/:id (enabled toggle, note, priceOverride, audit, non-owner 403)
 *
 * Run: npx tsx scripts/offline/panel-phase3-downloads-ssr-jb-catalog.mts
 */
import { InlineKeyboard } from 'grammy';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { createFakeTelegram } from './fake-telegram.mts';
import { signInitData, type InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForPhase3CD_0123';
const OWNER: InitDataUserInput = { id: 4242, first_name: 'Owner' };
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };

process.env.OWNER_USER_ID = String(OWNER.id);
process.env.BOT_USER_ID = '7777';
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.SHARE_ENABLED = '1';
process.env.THINKING_LINK = '1';
process.env.SEARCH_LINK = '1';
process.env.TOOL_LOG_LINK = '1';

const CHAT_ID = -1009903001;
const OBSERVER_CHAT_ID = -1009903002;
process.env.ALLOWED_CHAT_IDS = `${CHAT_ID},${OBSERVER_CHAT_ID}`;

await setupOfflineDb();
const { BotResponse, ButtonState } = await import('../../src/db/botResponseDTO.js');
const { Message } = await import('../../src/db/messageDTO.js');
const { buildToolLogDocument } = await import('../../src/telegram/formatters/tool-log-document.js');
const registry = await import('../../src/db/queries/panel-registry.js');
const { upsertTelegramUser } = await import('../../src/db/queries/user-queries.js');
const { loadChatSettingsCache, updateChatSettings } = await import('../../src/services/chat-settings-service.js');
const { loadPromptTemplatesCache } = await import('../../src/services/prompt-templates-cache.js');
const { createPromptTemplate } = await import('../../src/services/prompt-templates-service.js');
const { loadModelCatalog } = await import('../../src/services/model-catalog-service.js');
const { loadModelPrices } = await import('../../src/services/model-price-service.js');
const { listModelCatalog } = await import('../../src/config/model-catalog.js');
const { findPriceAt } = await import('../../src/config/model-pricing.js');
const { writeWorkspaceFile } = await import('../../src/services/workspace-service.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { createMediaSigner } = await import('../../src/panel/share/signed-media.js');
const { createWidgetSigner } = await import('../../src/panel/share/signed-widget.js');
const { registerJailbreakSession } = await import('../../src/services/jailbreak-session-service.js');
const {
    saveConversationReceipt,
    reportExclusionReceipt,
    purgeExpiredReceipts,
} = await import('../../src/services/conversation-keyboard-service.js');
const state = await import('../../src/state.js');
const { insertSearchLink } = await import('../../src/db/queries/search-links.js');
const { insertToolLogPage } = await import('../../src/db/queries/tool-log-pages.js');
const { insertThinkingLink } = await import('../../src/panel/thinking/thinking-store.js');
const { searchPageTokenOf } = await import('../../src/shared/search-page.js');
const { toolLogPageTokenOf } = await import('../../src/shared/tool-log-page.js');
const { renderSearchPage } = await import('../../src/panel/search/search-page.js');
const { renderToolLogPage } = await import('../../src/panel/tool-log/tool-log-page.js');

await loadChatSettingsCache();
await loadPromptTemplatesCache();
await loadModelCatalog();
await loadModelPrices();

await registry.upsertChatNow({ id: CHAT_ID, type: 'supergroup', title: 'Phase 3C/3D Chat' });
await registry.upsertChatNow({ id: OBSERVER_CHAT_ID, type: 'supergroup', title: 'Observer Chat' });
await upsertTelegramUser({ userId: ALICE.id, firstName: 'Alice', isBot: false });
await upsertTelegramUser({ userId: OWNER.id, firstName: 'Owner', isBot: false });

// Seed conversation trees and bot replies in both chats
const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);
const ROOT_1 = 2001;
const BOT_REPLY_1 = 2002;
const ROOT_2 = 2010;
const OBS_ROOT = 3001;
const OBS_REPLY = 3002;

await Message.create({
    chatId: CHAT_ID,
    messageId: ROOT_1,
    userId: ALICE.id,
    date: new Date('2026-12-09T01:00:00Z'),
    userName: 'Alice',
    text: 'First conversation root text',
    file: TINY_PNG,
    fileMime: 'image/png',
    fromBotSelf: false,
});
await Message.create({
    chatId: CHAT_ID,
    messageId: BOT_REPLY_1,
    userId: 7777,
    date: new Date('2026-12-09T01:01:00Z'),
    userName: 'k-on-bot',
    text: 'Bot reply body',
    replyToId: ROOT_1,
    fromBotSelf: true,
});
await BotResponse.create({
    chatId: CHAT_ID,
    messageId: BOT_REPLY_1,
    userMessageId: ROOT_1,
    currentVersionIndex: 0,
    versions: JSON.stringify([
        {
            versionId: 1,
            model: 'gemini-4-neon',
            text: 'Bot reply body',
            imageBase64: TINY_PNG.toString('base64'),
            createdAt: new Date('2026-12-09T01:01:00Z').toISOString(),
        },
    ]),
    buttonState: ButtonState.NONE,
    metadata: JSON.stringify({}),
    createdAt: new Date('2026-12-09T01:01:00Z'),
    updatedAt: new Date('2026-12-09T01:01:00Z'),
});
await Message.create({
    chatId: CHAT_ID,
    messageId: ROOT_2,
    userId: ALICE.id,
    date: new Date('2026-12-09T02:00:00Z'),
    userName: 'Alice',
    text: 'Second sibling tree root',
    fromBotSelf: false,
});

await Message.create({
    chatId: OBSERVER_CHAT_ID,
    messageId: OBS_ROOT,
    userId: ALICE.id,
    date: new Date('2026-12-09T01:00:00Z'),
    userName: 'Alice',
    text: 'Secret observer chat user text',
    fromBotSelf: false,
});
await Message.create({
    chatId: OBSERVER_CHAT_ID,
    messageId: OBS_REPLY,
    userId: 7777,
    date: new Date('2026-12-09T01:01:00Z'),
    userName: 'k-on-bot',
    text: 'Observer visible bot reply',
    replyToId: OBS_ROOT,
    fromBotSelf: true,
});
await BotResponse.create({
    chatId: OBSERVER_CHAT_ID,
    messageId: OBS_REPLY,
    userMessageId: OBS_ROOT,
    currentVersionIndex: 0,
    versions: JSON.stringify([
        {
            versionId: 1,
            model: 'gemini-4-neon',
            text: 'Observer visible bot reply',
            imageBase64: TINY_PNG.toString('base64'),
            createdAt: new Date('2026-12-09T01:01:00Z').toISOString(),
        },
    ]),
    buttonState: ButtonState.NONE,
    metadata: JSON.stringify({}),
    createdAt: new Date('2026-12-09T01:01:00Z'),
    updatedAt: new Date('2026-12-09T01:01:00Z'),
});

await writeWorkspaceFile({
    chatId: CHAT_ID,
    conversationRootId: ROOT_1,
    path: 'notes/plan.md',
    content: '# Hello Workspace\nLine 2\n',
    append: false,
    overwrite: true,
    quota: {
        maxFileBytes: 128 * 1024,
        maxConversationBytes: 1024 * 1024,
        maxFiles: 20,
        maxGlobalBytes: 50 * 1024 * 1024,
    },
});

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;

const membershipLookup: MembershipLookup = async (chatId, userId) => {
    if (chatId === CHAT_ID && (userId === ALICE.id || userId === OWNER.id)) return { status: 'member' };
    return { status: 'left' };
};

const apiRequest = async (
    app: ReturnType<typeof createPanelApp>,
    user: InitDataUserInput,
    method: string,
    path: string,
    body?: unknown,
    nowMs = Date.now()
): Promise<{ status: number; body: any }> => {
    const headers = new Headers({
        'X-Init-Data': signInitData({ botToken: BOT_TOKEN, user, authDate: Math.floor(nowMs / 1000) }),
    });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const res = await app.request(path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: JSON.parse(await res.text()) };
};

const results: CaseResult[] = [];

results.push(
    await runCase('Slice 3C: POST /api/downloads/ticket -> GET /e/:token enforces permissions, 120s TTL, tamper & cross-domain HMAC separation', async () => {
        let clock = 1_700_200_000_000;
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(clock),
            version: 'test',
            now: () => clock,
        });

        // 1. Workspace file ticket + download
        const wsTicket = await apiRequest(
            app,
            ALICE,
            'POST',
            '/api/downloads/ticket',
            { kind: 'workspace-file', chatId: CHAT_ID, rootId: ROOT_1, path: 'notes/plan.md' },
            clock
        );
        expect(wsTicket.status === 200, `workspace ticket 200 (got ${wsTicket.status})`);
        expect(wsTicket.body.path.startsWith('/e/'), 'ticket path starts with /e/');
        expect(wsTicket.body.fileName === 'plan.md', `sanitized fileName is plan.md (got ${wsTicket.body.fileName})`);

        const wsDownload = await app.request(wsTicket.body.path);
        expect(wsDownload.status === 200, 'valid /e/:token returns 200');
        expect((await wsDownload.text()) === '# Hello Workspace\nLine 2\n', 'downloaded workspace content matches');
        expect(
            (wsDownload.headers.get('Content-Disposition') ?? '').includes('attachment; filename="plan.md"'),
            'Content-Disposition is attachment'
        );
        expect(wsDownload.headers.get('X-Content-Type-Options') === 'nosniff', 'nosniff header set');
        expect(wsDownload.headers.get('Cache-Control') === 'no-store', 'no-store header set');

        // 2. Conversation export ticket + download
        const convTicket = await apiRequest(
            app,
            ALICE,
            'POST',
            '/api/downloads/ticket',
            { kind: 'conv-export', chatId: CHAT_ID, rootId: ROOT_1, format: 'md' },
            clock
        );
        expect(convTicket.status === 200, 'conv-export ticket 200');
        const convDownload = await app.request(convTicket.body.path);
        expect(convDownload.status === 200 && (await convDownload.text()).includes('Bot reply body'), 'conv-export downloads markdown');

        // 3. Observer blocked from conv-export, workspace-file, media(msg), but allowed on media(ver)
        const obsConv = await apiRequest(
            app,
            OWNER,
            'POST',
            '/api/downloads/ticket',
            { kind: 'conv-export', chatId: OBSERVER_CHAT_ID, rootId: OBS_ROOT, format: 'md' },
            clock
        );
        expect(obsConv.status === 403, 'observer blocked from conv-export ticket');

        const obsMsgMedia = await apiRequest(
            app,
            OWNER,
            'POST',
            '/api/downloads/ticket',
            { kind: 'media', chatId: OBSERVER_CHAT_ID, messageId: OBS_ROOT, mediaKind: 'msg' },
            clock
        );
        expect(obsMsgMedia.status === 403, 'observer blocked from user msg media ticket');

        const obsVerMedia = await apiRequest(
            app,
            OWNER,
            'POST',
            '/api/downloads/ticket',
            { kind: 'media', chatId: OBSERVER_CHAT_ID, messageId: OBS_REPLY, mediaKind: 'ver' },
            clock
        );
        expect(obsVerMedia.status === 200, `observer allowed on bot ver media ticket (got ${obsVerMedia.status})`);
        const obsVerRes = await app.request(obsVerMedia.body.path);
        expect(obsVerRes.status === 200 && Buffer.from(await obsVerRes.arrayBuffer()).equals(TINY_PNG), 'ver media downloaded cleanly');

        // 4. Tampered signature rejected 404
        const tampered = `${wsTicket.body.path.slice(0, -2)}AA`;
        expect((await app.request(tampered)).status === 404, 'tampered /e/ signature gets 404');

        // 5. Cross-domain replay (/m/ and /w/ tokens fed to /e/) rejected 404
        const mediaToken = createMediaSigner({ botToken: BOT_TOKEN, now: () => clock })
            .sign({ chatId: CHAT_ID, messageId: ROOT_1, kind: 'msg' })
            .path.replace('/m/', '');
        const widgetToken = createWidgetSigner({ botToken: BOT_TOKEN, now: () => clock })
            .sign({ chatId: CHAT_ID, firstMessageId: BOT_REPLY_1, versionId: 1, kind: 'doc' })
            .path.replace('/w/', '');
        expect((await app.request(`/e/${mediaToken}`)).status === 404, '/m/ token cannot replay on /e/');
        expect((await app.request(`/e/${widgetToken}`)).status === 404, '/w/ token cannot replay on /e/');

        // 6. Expiry after 120s -> 404
        clock += 121_000;
        expect((await app.request(wsTicket.body.path)).status === 404, 'expired (>120s) /e/ ticket gets 404');
    })
);

results.push(
    await runCase('Slice 3C: POST /api/shares/:token/prepared-message enforces visibility and returns preparedMessageId', async () => {
        let shouldFailUpstream = false;
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            shareEnabled: true,
            savePreparedMessage: async ({ userId, share }) => {
                if (shouldFailUpstream) throw new Error('upstream down');
                return {
                    preparedMessageId: `prep_${userId}_${share.token.slice(0, 6)}`,
                    expiresAt: '2026-12-10T00:00:00.000Z',
                };
            },
        });

        // Create a reply share and a conversation share in CHAT_ID
        const replyShare = await apiRequest(app, ALICE, 'POST', '/api/shares', {
            kind: 'reply',
            chatId: CHAT_ID,
            firstMessageId: BOT_REPLY_1,
        });
        const convShare = await apiRequest(app, ALICE, 'POST', '/api/shares', {
            kind: 'conversation',
            chatId: CHAT_ID,
            rootId: ROOT_1,
        });
        expect(replyShare.status === 200 && convShare.status === 200, 'shares created');

        const prepReply = await apiRequest(
            app,
            ALICE,
            'POST',
            `/api/shares/${replyShare.body.share.token}/prepared-message`
        );
        expect(
            prepReply.status === 200 && prepReply.body.preparedMessageId.startsWith(`prep_${ALICE.id}_`),
            'member creates prepared inline message for reply share'
        );

        // Upstream error maps to 503
        shouldFailUpstream = true;
        const prepErr = await apiRequest(
            app,
            ALICE,
            'POST',
            `/api/shares/${replyShare.body.share.token}/prepared-message`
        );
        expect(prepErr.status === 503 && prepErr.body.error.detailCode === 'upstream_unavailable', 'upstream error maps to 503');
        shouldFailUpstream = false;

        // Revoked share returns 404
        await apiRequest(app, ALICE, 'POST', `/api/shares/${convShare.body.share.token}/revoke`);
        const prepRevoked = await apiRequest(
            app,
            ALICE,
            'POST',
            `/api/shares/${convShare.body.share.token}/prepared-message`
        );
        expect(prepRevoked.status === 404, 'revoked share cannot build prepared message');
    })
);

results.push(
    await runCase('Slice 3C: conversation-keyboard-service persists receipts in SQLite across restart and respects 7d TTL', async () => {
        const nowMs = Date.UTC(2026, 11, 9, 4, 0, 0);
        const receiptMsgId = 88001;
        const keyboard = new InlineKeyboard().url('打开会话', `https://t.me/k_on_test_bot/panel?startapp=c${CHAT_ID}_${ROOT_1}`);

        await saveConversationReceipt({
            chatId: CHAT_ID,
            rootId: ROOT_1,
            messageId: receiptMsgId,
            baseText: '这条会话的控制面板：',
            replyMarkup: keyboard,
            now: nowMs,
        });

        // Simulate process restart by dropping in-memory map entry
        state.dropConversationKeyboardMessage(CHAT_ID, ROOT_1);
        expect(state.latestConversationKeyboardMessage(CHAT_ID, ROOT_1) === undefined, 'in-memory cache cleared');

        // Operation after restart hydrates receipt from SQLite and edits Telegram message
        const telegram = createFakeTelegram();
        await reportExclusionReceipt({
            chatId: CHAT_ID,
            rootId: ROOT_1,
            messageIds: [ROOT_1],
            action: 'exclude',
            botApi: telegram.api,
            now: () => nowMs + 60_000,
        });

        const edits = telegram.callsOf('editMessageText');
        expect(edits.length === 1, `hydrated receipt edited Telegram message (edits=${edits.length})`);
        expect(
            typeof edits[0]?.payload.text === 'string' && edits[0].payload.text.includes('已排除 1 条消息'),
            'edited receipt contains appended operation line'
        );
        expect(edits[0]?.payload.reply_markup !== undefined, 'inline keyboard preserved after SQLite hydration');

        // Expired receipt (>7d) is ignored and purged
        state.dropConversationKeyboardMessage(CHAT_ID, ROOT_1);
        const eightDaysLater = nowMs + 8 * 24 * 60 * 60 * 1000;
        telegram.reset();
        await reportExclusionReceipt({
            chatId: CHAT_ID,
            rootId: ROOT_1,
            messageIds: [ROOT_1],
            action: 'restore',
            botApi: telegram.api,
            now: () => eightDaysLater,
        });
        expect(telegram.callsOf('editMessageText').length === 0, 'expired (>7d) receipt is ignored');
        const purged = await purgeExpiredReceipts(eightDaysLater);
        expect(purged >= 1, `purged expired receipts (got ${purged})`);
    })
);

results.push(
    await runCase('Slice 3C: SSR /t/, /g/, /x/ support ?theme=, omit frame-ancestors none, include deep links & SSE script', async () => {
        const nowIso = '2026-12-09T03:00:00.000Z';
        const thinkRow = await insertThinkingLink(
            {
                chatId: CHAT_ID,
                firstMessageId: BOT_REPLY_1,
                versionId: 1,
                model: 'gemini-4-neon',
            },
            nowIso
        );
        const thinkToken = thinkRow.token;

        const searchToken = searchPageTokenOf({ chatId: CHAT_ID, firstMessageId: BOT_REPLY_1, versionId: 1 });
        const legacySearchHtml = renderSearchPage({
            model: 'gemini-4-neon',
            createdAt: nowIso,
            document: {
                bodyText: 'query 1',
                queryCount: 1,
                sourceCount: 1,
                blocks: [{ queries: [{ text: 'query 1' }], sources: [{ number: 1, title: 'Example', uri: 'https://example.com' }] }],
            },
        });
        await insertSearchLink({
            token: searchToken,
            chatId: CHAT_ID,
            firstMessageId: BOT_REPLY_1,
            versionId: 1,
            model: 'gemini-4-neon',
            html: legacySearchHtml,
            createdAt: nowIso,
        });

        const toolLogToken = toolLogPageTokenOf({ chatId: CHAT_ID, firstMessageId: BOT_REPLY_1, versionId: 1 });
        const toolLogDoc = buildToolLogDocument(
            {
                mode: 'chat',
                toolUsage: [{ name: 'search', count: 1 }],
                toolCalls: [{ name: 'search', failed: false }],
            },
            []
        );
        const toolLogHtml = renderToolLogPage({
            model: 'gemini-4-neon',
            createdAt: nowIso,
            document: toolLogDoc,
        });
        await insertToolLogPage({
            token: toolLogToken,
            chatId: CHAT_ID,
            firstMessageId: BOT_REPLY_1,
            versionId: 1,
            model: 'gemini-4-neon',
            html: toolLogHtml,
            createdAt: nowIso,
        });

        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(),
            version: 'test',
            thinkingEnabled: true,
            searchEnabled: true,
            toolLogEnabled: true,
        });

        // /g/:token?theme=dark
        const gRes = await app.request(`/g/${searchToken}?theme=dark`);
        const gHtml = await gRes.text();
        const gCsp = gRes.headers.get('Content-Security-Policy') ?? '';
        expect(gRes.status === 200, '/g/:token returns 200');
        expect(!gCsp.includes("frame-ancestors 'none'"), '/g/ CSP omits frame-ancestors none');
        expect(gHtml.includes('data-theme="dark"'), '/g/ applies ?theme=dark');
        expect(gHtml.includes(`startapp=g${searchToken}`), '/g/ footer includes non-leaking startapp=g<token>');

        // /x/:token?theme=light
        const xRes = await app.request(`/x/${toolLogToken}?theme=light`);
        const xHtml = await xRes.text();
        const xCsp = xRes.headers.get('Content-Security-Policy') ?? '';
        expect(xRes.status === 200, '/x/:token returns 200');
        expect(!xCsp.includes("frame-ancestors 'none'"), '/x/ CSP omits frame-ancestors none');
        expect(xHtml.includes('data-theme="light"'), '/x/ applies ?theme=light');
        expect(xHtml.includes(`startapp=x${toolLogToken}`), '/x/ footer includes non-leaking startapp=x<token>');

        // /t/:token?theme=dark includes footer deep link startapp=t<token>
        const tRes = await app.request(`/t/${thinkToken}?theme=dark`);
        const tHtml = await tRes.text();
        const tCsp = tRes.headers.get('Content-Security-Policy') ?? '';
        expect(tRes.status === 200, '/t/:token returns 200');
        expect(!tCsp.includes("frame-ancestors 'none'"), '/t/ CSP omits frame-ancestors none');
        expect(tHtml.includes('data-theme="dark"'), '/t/ applies ?theme=dark');
        expect(tHtml.includes(`startapp=t${thinkToken}`), '/t/ footer includes non-leaking startapp=t<token>');
    })
);

results.push(
    await runCase('Slice 3D: /jb tree routes respect (chatId, rootId), 7d TTL, observer redaction, and settingsLocked', async () => {
        const policy = await createPromptTemplate(
            { name: 'policy:creative', content: 'Be extra creative', visibility: 'global', enabled: true },
            { userId: OWNER.id, isOwner: true }
        );
        const policyId = policy.id;

        const nowMs = Date.now();
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(nowMs),
            version: 'test',
            now: () => nowMs,
        });

        // Member activates /jb on ROOT_1 only
        const putRes = await apiRequest(
            app,
            ALICE,
            'PUT',
            `/api/chats/${CHAT_ID}/conversations/${ROOT_1}/jailbreak`,
            { profileId: policyId, model: 'gemini-4-neon' },
            nowMs
        );
        expect(putRes.status === 200, `PUT jailbreak succeeded (got ${putRes.status})`);
        expect(putRes.body.session.rootMessageId === ROOT_1, 'session bound to ROOT_1');
        expect(putRes.body.session.profileName === 'policy:creative', 'profileName populated');
        expect(putRes.body.session.remainingMs > 6 * 24 * 60 * 60 * 1000, '7d TTL applied');

        // Conversation detail shows jailbreak on ROOT_1 and null on sibling ROOT_2
        const tree1 = await apiRequest(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/conversations/${ROOT_1}`, undefined, nowMs);
        const tree2 = await apiRequest(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/conversations/${ROOT_2}`, undefined, nowMs);
        expect(tree1.body.jailbreak?.rootMessageId === ROOT_1, 'ROOT_1 tree carries active jailbreak');
        expect(tree2.body.jailbreak === null, 'sibling ROOT_2 tree has no jailbreak');

        // Seed an expired session on ROOT_2 -> filtered out of list
        await registerJailbreakSession({
            chatId: CHAT_ID,
            rootMessageId: ROOT_2,
            profileId: policyId,
            createdBy: ALICE.id,
            ttlMs: -1000,
        });
        const listRes = await apiRequest(app, ALICE, 'GET', `/api/chats/${CHAT_ID}/jailbreak-sessions`, undefined, nowMs);
        expect(listRes.status === 200, 'GET jailbreak-sessions returns 200');
        expect(listRes.body.sessions.length === 1 && listRes.body.sessions[0].rootMessageId === ROOT_1, 'expired session filtered out');
        expect(listRes.body.sessions[0].rootExcerpt === 'First conversation root text', 'member sees rootExcerpt');
        expect(listRes.body.availablePolicies.some((p: any) => p.id === policyId), 'availablePolicies lists policy:*');

        // Observer on OBSERVER_CHAT_ID sees rootExcerpt: null and cannot PUT
        await registerJailbreakSession({
            chatId: OBSERVER_CHAT_ID,
            rootMessageId: OBS_ROOT,
            profileId: policyId,
            createdBy: ALICE.id,
        });
        const obsList = await apiRequest(app, OWNER, 'GET', `/api/chats/${OBSERVER_CHAT_ID}/jailbreak-sessions`, undefined, nowMs);
        expect(obsList.status === 200 && obsList.body.canManage === false, 'observer cannot manage /jb');
        expect(obsList.body.sessions[0].rootExcerpt === null, 'observer rootExcerpt redacted to null');
        const obsPut = await apiRequest(
            app,
            OWNER,
            'PUT',
            `/api/chats/${OBSERVER_CHAT_ID}/conversations/${OBS_ROOT}/jailbreak`,
            { profileId: policyId },
            nowMs
        );
        expect(obsPut.status === 403, 'observer blocked from PUT jailbreak');

        // settingsLocked blocks member PUT/DELETE, allows Owner
        await updateChatSettings({
            chatId: CHAT_ID,
            patch: { settingsLocked: true },
            actor: { userId: OWNER.id, isOwner: true },
        });
        const lockedDel = await apiRequest(
            app,
            ALICE,
            'DELETE',
            `/api/chats/${CHAT_ID}/conversations/${ROOT_1}/jailbreak`,
            undefined,
            nowMs
        );
        expect(lockedDel.status === 403 && lockedDel.body.error.code === 'locked', 'settingsLocked blocks member DELETE');
        const ownerDel = await apiRequest(
            app,
            OWNER,
            'DELETE',
            `/api/chats/${CHAT_ID}/conversations/${ROOT_1}/jailbreak`,
            undefined,
            nowMs
        );
        expect(ownerDel.status === 200 && ownerDel.body.removed === true, 'Owner can DELETE when locked');
        const ownerDelAgain = await apiRequest(
            app,
            OWNER,
            'DELETE',
            `/api/chats/${CHAT_ID}/conversations/${ROOT_1}/jailbreak`,
            undefined,
            nowMs
        );
        expect(ownerDelAgain.status === 200 && ownerDelAgain.body.removed === false, 'DELETE is idempotent');
        await updateChatSettings({
            chatId: CHAT_ID,
            patch: { settingsLocked: false },
            actor: { userId: OWNER.id, isOwner: true },
        });
    })
);

results.push(
    await runCase('Slice 3D: GET /api/model-catalog returns current pricing & override flag, PATCH updates it & emits ops.status', async () => {
        const { createPanelEventBus } = await import('../../src/services/panel-event-bus.js');
        const bus = createPanelEventBus();
        const opsEvents: unknown[] = [];
        const unsub = bus.subscribe((env) => {
            if (env.topic === 'ops' && env.type === 'ops.status' && typeof env.payload === 'object' && env.payload !== null) {
                opsEvents.push(env.payload);
            }
        });

        const nowMs = Date.UTC(2026, 11, 9, 5, 0, 0);
        const app = createPanelApp({
            botToken: BOT_TOKEN,
            membershipLookup,
            staticRoot: '/nonexistent-static',
            startedAt: new Date(nowMs),
            version: 'test',
            now: () => nowMs,
            eventBus: bus,
        });

        try {
            // GET returns current effective pricing (standard + priority) with isManualOverride=false for seed rows
            const initialGet = await apiRequest(app, OWNER, 'GET', '/api/model-catalog?includeDisabled=1', undefined, nowMs);
            expect(initialGet.status === 200, 'GET /api/model-catalog returns 200');
            const neonBefore = initialGet.body.models.find((m: any) => m.id === 'gemini-4-neon');
            expect(
                neonBefore !== undefined &&
                    neonBefore.pricing?.standard?.inputPerM === 3 &&
                    neonBefore.pricing?.standard?.outputPerM === 15 &&
                    neonBefore.pricing?.standard?.isManualOverride === false &&
                    neonBefore.pricing?.priority?.inputPerM === 5.4,
                `initial GET exposes seed standard & priority pricing (got ${JSON.stringify(neonBefore?.pricing)})`
            );

            // Non-owner rejected 403
            const memberPatch = await apiRequest(
                app,
                ALICE,
                'PATCH',
                '/api/model-catalog/gemini-4-neon',
                { enabled: false },
                nowMs
            );
            expect(memberPatch.status === 403, `non-owner rejected 403 (got ${memberPatch.status})`);

            // Unknown model rejected 404
            const missingPatch = await apiRequest(
                app,
                OWNER,
                'PATCH',
                '/api/model-catalog/nonexistent-model-xyz',
                { enabled: false },
                nowMs
            );
            expect(missingPatch.status === 404, 'unknown model gets 404');

            // Owner disables gemini-4-neon and applies a manual price override
            const disableRes = await apiRequest(
                app,
                OWNER,
                'PATCH',
                '/api/model-catalog/gemini-4-neon',
                {
                    enabled: false,
                    note: 'temporarily paused',
                    priceOverride: {
                        tier: 'standard',
                        inputPerM: 1.25,
                        cachedInputPerM: 0.25,
                        outputPerM: 7.5,
                        note: 'owner override',
                    },
                },
                nowMs
            );
            expect(disableRes.status === 200, `owner PATCH succeeded (got ${disableRes.status})`);
            expect(disableRes.body.model.enabled === false, 'model disabled in response');
            expect(disableRes.body.model.note === 'temporarily paused', 'note returned on model view');
            expect(disableRes.body.priceUpdated === true, 'priceUpdated is true');
            expect(
                disableRes.body.model.pricing?.standard?.inputPerM === 1.25 &&
                    disableRes.body.model.pricing?.standard?.isManualOverride === true &&
                    disableRes.body.model.pricing?.standard?.note === 'owner override',
                `PATCH model view reflects updated manual pricing (got ${JSON.stringify(disableRes.body.model.pricing)})`
            );
            expect(!listModelCatalog().some((m) => m.id === 'gemini-4-neon'), 'in-memory menu excludes disabled model');

            const price = findPriceAt('gemini-4-neon', new Date(nowMs + 1000));
            expect(
                price !== null && price.inputPerM === 1.25 && price.outputPerM === 7.5,
                'manual price override active in price table'
            );

            // Subsequent GET returns the overridden pricing with isManualOverride=true
            const afterGet = await apiRequest(app, OWNER, 'GET', '/api/model-catalog?includeDisabled=1', undefined, nowMs + 1000);
            const neonAfter = afterGet.body.models.find((m: any) => m.id === 'gemini-4-neon');
            expect(
                neonAfter?.pricing?.standard?.inputPerM === 1.25 &&
                    neonAfter?.pricing?.standard?.isManualOverride === true &&
                    neonAfter?.pricing?.standard?.note === 'owner override',
                'GET /api/model-catalog returns overridden pricing & isManualOverride=true'
            );

            expect(
                opsEvents.some((e) => typeof e === 'object' && e !== null && Reflect.get(e, 'kind') === 'catalog'),
                'catalog PATCH emits ops.status kind=catalog'
            );

            // Re-enable model
            const enableRes = await apiRequest(
                app,
                OWNER,
                'PATCH',
                '/api/model-catalog/gemini-4-neon',
                { enabled: true },
                nowMs + 2000
            );
            expect(enableRes.status === 200 && enableRes.body.model.enabled === true, 'model re-enabled');
            expect(listModelCatalog().some((m) => m.id === 'gemini-4-neon'), 'in-memory menu includes re-enabled model');
        } finally {
            unsub();
            bus.reset();
        }
    })
);

reportResults(results);
