/**
 * Offline cases for Conversation Workspace API (`src/panel/routes/workspace.ts`):
 * - GET /api/chats/:chatId/conversations/:rootId/workspace (list, handoff, quota, canDelete)
 * - GET /api/chats/:chatId/conversations/:rootId/workspace/file?path= (preview, 512KB cap)
 * - DELETE /api/chats/:chatId/conversations/:rootId/workspace/file?path= (delete, audit without content)
 * - GET /api/chats/:chatId/conversations/:rootId (`workspaceSummary` present for member, null for observer)
 * - Security & failure paths: 401, non-member 403, observer read/write 403, settingsLocked 403 locked,
 *   path traversal / invalid path 400, missing file 404, non-root / missing conversation 404.
 *
 * Run: npx tsx scripts/offline/panel-workspace.mts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import type { InitDataUserInput } from '../lib/init-data.mts';

const BOT_TOKEN = '123456789:AAFakeOfflineTokenForWorkspaceTests_01';
const OWNER_ID = 4242;
const ALICE: InitDataUserInput = { id: 5001, first_name: 'Alice' };
const BOB: InitDataUserInput = { id: 5002, first_name: 'Bob' };
const OWNER: InitDataUserInput = { id: OWNER_ID, first_name: 'Owner' };
const GROUP = -1001000000777;

process.env.OWNER_USER_ID = String(OWNER_ID);
process.env.WEBAPP_PUBLIC_URL = 'https://miniapp.test';
process.env.BOT_USER_NAME = 'k_on_test_bot';
process.env.WIDGET_RENDER_URL = '';
process.env.WEBAPP_SHARE_SECRET = 'offline-workspace-secret';
process.env.BOT_USER_ID = '9999';
process.env.ALLOWED_CHAT_IDS = String(GROUP);

await setupOfflineDb();
const registry = await import('../../src/db/queries/panel-registry.js');
const db = await import('../../src/db/index.js');
const auditQueries = await import('../../src/db/queries/settings-audit.js');
const chatSettingsService = await import('../../src/services/chat-settings-service.js');
const workspaceService = await import('../../src/services/workspace-service.js');
const { createPanelApp } = await import('../../src/panel/app.js');
const { signInitData } = await import('../lib/init-data.mts');

type MembershipLookup = import('../../src/panel/access/membership.js').MembershipLookup;
type ConversationWorkspaceResponse =
    import('../../src/shared/contracts/chat/workspace.js').ConversationWorkspaceResponse;
type WorkspaceFilePreviewResponse =
    import('../../src/shared/contracts/chat/workspace.js').WorkspaceFilePreviewResponse;
type WorkspaceFileDeleteResponse =
    import('../../src/shared/contracts/chat/workspace.js').WorkspaceFileDeleteResponse;
type ConversationTreeResponse =
    import('../../src/shared/contracts/chat/conversations.js').ConversationTreeResponse;

const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-panel-workspace-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
const STATIC_ROOT = join(scratch, 'dist');
mkdirSync(join(STATIC_ROOT, 'assets'), { recursive: true });
writeFileSync(join(STATIC_ROOT, 'index.html'), '<!doctype html><title>panel</title>');

const memberships = new Map<string, 'member' | 'left'>([
    [`${GROUP}:${ALICE.id}`, 'member'],
    [`${GROUP}:${BOB.id}`, 'left'],
    // Owner starts as observer (not in group)
    [`${GROUP}:${OWNER.id}`, 'left'],
]);

const fakeLookup: MembershipLookup = async (chatId, userId) => {
    const answer = memberships.get(`${chatId}:${userId}`);
    return answer === 'member' ? { status: 'member' } : { status: 'left' };
};

let clockMs = Date.now();
const makeApp = () =>
    createPanelApp({
        botToken: BOT_TOKEN,
        membershipLookup: fakeLookup,
        staticRoot: STATIC_ROOT,
        startedAt: new Date('2026-12-08T00:00:00.000Z'),
        version: 'ws12345',
        now: () => clockMs,
        rateLimit: { limit: 200, windowMs: 60_000 },
    });

const app = makeApp();
await registry.upsertChatNow({ id: GROUP, type: 'supergroup', title: 'Workspace 测试群' });

const ROOT_ID = 1001;
const CHILD_ID = 1002;
await db.saveMessage({
    chatId: GROUP,
    messageId: ROOT_ID,
    userId: ALICE.id,
    date: new Date('2026-12-08T10:00:00.000Z'),
    userName: 'Alice',
    message: '帮我写一份组件草稿',
});
await db.saveMessage({
    chatId: GROUP,
    messageId: CHILD_ID,
    userId: ALICE.id,
    date: new Date('2026-12-08T10:01:00.000Z'),
    userName: 'Alice',
    replyToId: ROOT_ID,
    message: '顺便再整理个交接文档',
});

const TEST_QUOTA = {
    maxFileBytes: 1024 * 1024,
    maxConversationBytes: 10 * 1024 * 1024,
    maxFiles: 100,
    maxGlobalBytes: 1024 * 1024 * 1024,
} as const;

const writeDraft = async (path: string, content: string): Promise<void> => {
    const res = await workspaceService.writeWorkspaceFile({
        chatId: GROUP,
        conversationRootId: ROOT_ID,
        path,
        content,
        append: false,
        overwrite: true,
        quota: TEST_QUOTA,
    });
    expect(res.ok, `seed workspace file ${path} failed: ${res.ok ? '' : res.error}`);
};

const SECRET_BODY = 'TOP_SECRET_WORKSPACE_CONTENT_NEVER_LOGGED';
await writeDraft('widgets/card.html', `<h1>Card</h1><script>alert(1)</script>\n<!-- ${SECRET_BODY} -->`);
await writeDraft('notes/plan.md', '# 设计计划\n\n第一行正文\n第二行正文');
await writeDraft('handoff.md', `交接摘要开头：${'甲'.repeat(2300)}`);

const initDataFor = (user: InitDataUserInput): string =>
    signInitData({ botToken: BOT_TOKEN, user, authDate: Math.floor(clockMs / 1000) });

async function callApi<T = unknown>(
    path: string,
    options: { method?: string; user?: InitDataUserInput | null; appInstance?: ReturnType<typeof makeApp> } = {}
): Promise<{ status: number; body: T }> {
    const headers: Record<string, string> = {};
    if (options.user !== null) {
        headers['X-Init-Data'] = initDataFor(options.user ?? ALICE);
    }
    const targetApp = options.appInstance ?? app;
    const response = await targetApp.request(path, {
        method: options.method ?? 'GET',
        headers,
    });
    const body: T = JSON.parse(await response.text());
    return { status: response.status, body };
}

const results: CaseResult[] = [];

results.push(
    await runCase('GET workspace returns files, truncated handoff card, quota, and canDelete for member', async () => {
        const res = await callApi<ConversationWorkspaceResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace`
        );
        expect(res.status === 200, `expected 200, got ${res.status}`);
        expect(res.body.chatId === GROUP && res.body.rootId === ROOT_ID, 'chatId/rootId match');
        expect(res.body.files.length === 3, `expected 3 files, got ${res.body.files.length}`);
        expect(res.body.quota.fileCount === 3, 'quota.fileCount = 3');
        expect(res.body.quota.totalBytes > 0, 'quota.totalBytes > 0');
        expect(res.body.canDelete === true, 'unlocked member canDelete = true');

        const handoff = res.body.handoff;
        expect(handoff !== null, 'handoff summary present');
        expect(handoff?.path === 'handoff.md', 'handoff path');
        expect(handoff?.truncated === true, 'handoff >2000 chars is truncated');
        expect(Array.from(handoff?.previewText ?? '').length === 2000, 'handoff preview capped at 2000 code points');
        expect((handoff?.charCount ?? 0) > 2000, 'handoff charCount reports full count');
    })
);

results.push(
    await runCase('GET conversation tree exposes workspaceSummary to member and null to observer', async () => {
        const memberRes = await callApi<ConversationTreeResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}`,
            { user: ALICE }
        );
        expect(memberRes.status === 200, `member tree 200, got ${memberRes.status}`);
        expect(memberRes.body.workspaceSummary?.fileCount === 3, 'member sees workspaceSummary.fileCount = 3');
        expect(memberRes.body.workspaceSummary?.hasHandoff === true, 'member sees hasHandoff = true');

        const observerRes = await callApi<ConversationTreeResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}`,
            { user: OWNER }
        );
        expect(observerRes.status === 200, `observer tree 200, got ${observerRes.status}`);
        expect(observerRes.body.workspaceSummary === null, 'observer gets workspaceSummary = null');
    })
);

results.push(
    await runCase('GET workspace/file reads nested file and enforces 512KB inline preview cap cleanly', async () => {
        const normal = await callApi<WorkspaceFilePreviewResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=${encodeURIComponent('widgets/card.html')}`
        );
        expect(normal.status === 200, `expected 200, got ${normal.status}`);
        expect(normal.body.path === 'widgets/card.html', 'nested path returned');
        expect(normal.body.mimeType === 'text/html', `expected text/html, got ${normal.body.mimeType}`);
        expect(normal.body.truncated === false, 'small file not truncated');
        expect(normal.body.lineCount === 2, `expected 2 lines, got ${normal.body.lineCount}`);
        expect(normal.body.content.includes('<h1>Card</h1>'), 'content returned intact');

        // Seed a >512 KB multi-byte UTF-8 file to verify clean truncation
        const largeContent = '字'.repeat(200_000); // 600,000 UTF-8 bytes
        await writeDraft('big.txt', largeContent);
        const large = await callApi<WorkspaceFilePreviewResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=big.txt`
        );
        expect(large.status === 200, `large file preview 200, got ${large.status}`);
        expect(large.body.truncated === true, 'large file >512KB marked truncated');
        expect(
            Buffer.byteLength(large.body.content, 'utf8') <= 512 * 1024,
            'truncated content stays <= 512KB UTF-8 bytes'
        );
        expect(!large.body.content.includes('\uFFFD'), 'no replacement chars from split UTF-8 bytes');

        // Clean up big.txt
        await workspaceService.deleteWorkspaceFile(GROUP, ROOT_ID, 'big.txt');
    })
);

results.push(
    await runCase('unauthenticated, non-member, and observing Owner are strictly blocked (401/403)', async () => {
        const unauth = await callApi(`/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace`, {
            user: null,
        });
        expect(unauth.status === 401, `unauthenticated gets 401, got ${unauth.status}`);

        const nonMember = await callApi(`/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace`, {
            user: BOB,
        });
        expect(nonMember.status === 403, `non-member gets 403, got ${nonMember.status}`);

        const observerList = await callApi(`/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace`, {
            user: OWNER,
        });
        expect(observerList.status === 403, `observer list gets 403, got ${observerList.status}`);

        const observerRead = await callApi(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=notes/plan.md`,
            { user: OWNER }
        );
        expect(observerRead.status === 403, `observer read gets 403, got ${observerRead.status}`);

        const observerDelete = await callApi(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=notes/plan.md`,
            { method: 'DELETE', user: OWNER }
        );
        expect(observerDelete.status === 403, `observer delete gets 403, got ${observerDelete.status}`);
    })
);

results.push(
    await runCase('path traversal, invalid paths, missing files, and non-root conversations fail cleanly', async () => {
        const badPaths = [
            '',
            '../etc/passwd',
            '/etc/passwd',
            'notes\\plan.md',
            'a/b/c/d.txt',
            '~/secret.txt',
            'C:secret.txt',
            'notes/./plan.md',
        ];
        for (const badPath of badPaths) {
            const getRes = await callApi<{ error: { code: string } }>(
                `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=${encodeURIComponent(badPath)}`
            );
            expect(getRes.status === 400 && getRes.body.error.code === 'invalid', `GET bad path "${badPath}" -> 400`);

            const delRes = await callApi<{ error: { code: string } }>(
                `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=${encodeURIComponent(badPath)}`,
                { method: 'DELETE' }
            );
            expect(delRes.status === 400 && delRes.body.error.code === 'invalid', `DELETE bad path "${badPath}" -> 400`);
        }

        const missingGet = await callApi<{ error: { code: string } }>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=does-not-exist.txt`
        );
        expect(missingGet.status === 404 && missingGet.body.error.code === 'not_found', 'missing file GET -> 404');

        const missingDel = await callApi<{ error: { code: string } }>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=does-not-exist.txt`,
            { method: 'DELETE' }
        );
        expect(missingDel.status === 404 && missingDel.body.error.code === 'not_found', 'missing file DELETE -> 404');

        const childRoot = await callApi<{ error: { code: string } }>(
            `/api/chats/${GROUP}/conversations/${CHILD_ID}/workspace`
        );
        expect(childRoot.status === 404 && childRoot.body.error.code === 'not_found', 'non-root child -> 404');

        const missingRoot = await callApi<{ error: { code: string } }>(
            `/api/chats/${GROUP}/conversations/999999/workspace`
        );
        expect(missingRoot.status === 404 && missingRoot.body.error.code === 'not_found', 'missing root -> 404');
    })
);

results.push(
    await runCase('settingsLocked blocks non-Owner delete with 403 locked while member Owner can still delete', async () => {
        await chatSettingsService.updateChatSettings({
            chatId: GROUP,
            patch: { settingsLocked: true },
            actor: { userId: OWNER_ID, isOwner: true },
        });

        const listLocked = await callApi<ConversationWorkspaceResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace`,
            { user: ALICE }
        );
        expect(listLocked.status === 200 && listLocked.body.canDelete === false, 'locked member gets canDelete=false');

        const lockedDel = await callApi<{ error: { code: string } }>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=notes/plan.md`,
            { method: 'DELETE', user: ALICE }
        );
        expect(lockedDel.status === 403 && lockedDel.body.error.code === 'locked', 'locked non-Owner delete -> 403 locked');

        // Promote Owner to real member of the chat (fresh app instance so membership cache is fresh)
        memberships.set(`${GROUP}:${OWNER.id}`, 'member');
        const memberOwnerApp = makeApp();
        const ownerDel = await callApi<WorkspaceFileDeleteResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=notes/plan.md`,
            { method: 'DELETE', user: OWNER, appInstance: memberOwnerApp }
        );
        expect(ownerDel.status === 200, `member Owner delete succeeds when locked, got ${ownerDel.status}`);
        expect(ownerDel.body.deletedPath === 'notes/plan.md', 'deletedPath matches');
        expect(ownerDel.body.freedBytes > 0, 'freedBytes reported');
        expect(ownerDel.body.quota.fileCount === 2, 'remaining fileCount = 2');

        // Unlock again for subsequent member delete audit check
        await chatSettingsService.updateChatSettings({
            chatId: GROUP,
            patch: { settingsLocked: false },
            actor: { userId: OWNER_ID, isOwner: true },
        });
    })
);

results.push(
    await runCase('DELETE removes file and writes metadata-only audit row without file content', async () => {
        const res = await callApi<WorkspaceFileDeleteResponse>(
            `/api/chats/${GROUP}/conversations/${ROOT_ID}/workspace/file?path=${encodeURIComponent('widgets/card.html')}`,
            { method: 'DELETE', user: ALICE }
        );
        expect(res.status === 200, `delete succeeded, got ${res.status}`);
        expect(res.body.deletedPath === 'widgets/card.html', 'deletedPath = widgets/card.html');
        expect(res.body.quota.fileCount === 1, 'remaining fileCount = 1 (handoff.md)');

        const auditRows = await auditQueries.listSettingsAudit({
            scope: auditQueries.chatAuditScope(GROUP),
            limit: 10,
        });
        const deleteAudit = auditRows.find(
            (row) => row.key === 'workspace.delete' && row.actorId === ALICE.id
        );
        expect(deleteAudit !== undefined, 'workspace.delete audit row recorded');
        expect(deleteAudit?.newValue === null, 'audit newValue is null');
        expect(
            deleteAudit?.oldValue?.includes('widgets/card.html') === true,
            'audit oldValue contains deleted path'
        );
        expect(
            deleteAudit?.oldValue?.includes(SECRET_BODY) === false,
            'audit oldValue NEVER contains file content'
        );
    })
);

reportResults(results);
