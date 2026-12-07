/**
 * Per-chat notepad governance endpoints:
 * - GET    /api/chats/:chatId/notepad?query=&tag=
 * - POST   /api/chats/:chatId/notepad
 * - PUT    /api/chats/:chatId/notepad/:key
 * - DELETE /api/chats/:chatId/notepad/:key
 * - DELETE /api/chats/:chatId/notepad
 * - GET    /api/chats/:chatId/notepad/audit?limit=&beforeId=
 * - POST   /api/chats/:chatId/notepad/restore/:auditId
 *
 * Every endpoint checks `requireChatAccess`; every write checks
 * `isChatSettingsLocked` (non-owners are read-only when locked).
 */
import type { Hono } from 'hono';
import { match } from 'ts-pattern';
import { listSettingsAudit } from '../../db/queries/settings-audit.js';
import { resolveChatModel } from '../../services/chat-model.js';
import { isChatSettingsLocked } from '../../services/chat-settings-service.js';
import {
    clearNotepadEntries,
    deleteNotepadEntry,
    listNotepadEntries,
    parseNotepadAuditSnapshot,
    restoreNotepadEntryFromAudit,
    toNotepadEntryView,
    upsertNotepadEntry,
    type NotepadErrorCode,
} from '../../services/notepad-service.js';
import { AUDIT_PAGE_LIMIT_DEFAULT, AUDIT_PAGE_LIMIT_MAX } from '../../shared/contracts/common.js';
import { notepadAuditScope, type NotepadAuditEntryView } from '../../shared/contracts/notepad.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv, type RequestAuth } from '../context.js';
import { PanelError } from '../errors.js';
import {
    checkBodyKeys,
    invalid,
    parseChatId,
    parseOptionalPositiveInteger,
    readJsonObject,
} from '../request.js';
import { toAuditEntryViews } from '../views/audit-view.js';
import { currentChatSettings } from '../views/chat-view.js';
import { buildToolMatrix } from '../views/tool-matrix.js';

const CREATE_BODY_KEYS: ReadonlySet<string> = new Set([
    'key',
    'title',
    'content',
    'tags',
    'pinned',
    'expiresInDays',
]);

const UPDATE_BODY_KEYS: ReadonlySet<string> = new Set([
    'title',
    'content',
    'tags',
    'pinned',
    'expiresInDays',
    'expectedVersion',
]);

const checkWriteUnlocked = (auth: RequestAuth, chatId: number): void => {
    if (auth.user.isOwner) return;
    if (isChatSettingsLocked(chatId)) {
        throw new PanelError('locked', '本聊天的设置已被机主锁定，小本本当前只读');
    }
};

const toPanelError = (code: NotepadErrorCode, message: string): PanelError =>
    match(code)
        .with('invalid', 'quota', () => new PanelError('invalid', message))
        .with('not_found', () => new PanelError('not_found', message))
        .with('conflict', () => new PanelError('conflict', message))
        .exhaustive();

const parseExpectedVersion = (raw: unknown): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
        throw invalid('expectedVersion 必须是正整数');
    }
    return raw;
};

const decodePathKey = (raw: string | undefined): string => {
    if (raw === undefined || raw === '') throw invalid('key 不能为空');
    try {
        return decodeURIComponent(raw);
    } catch {
        throw invalid('key 编码不合法');
    }
};

export const registerNotepadRoutes = (app: Hono<PanelEnv>): void => {
    app.get('/api/chats/:chatId/notepad', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);

        const query = context.req.query('query')?.trim() || undefined;
        const tag = context.req.query('tag')?.trim() || undefined;
        const settings = currentChatSettings(chatId);
        const effectiveModel = resolveChatModel(chatId);
        const tools = buildToolMatrix(effectiveModel, chatId, settings.toolOverrides);
        const toolEnabled = tools.some((tool) => tool.key === 'notepad' && tool.enabled);

        const list = await listNotepadEntries(chatId, {
            ...(query === undefined ? {} : { query }),
            ...(tag === undefined ? {} : { tag }),
        });

        return context.json({
            entries: list.entries.map(toNotepadEntryView),
            quota: list.quota,
            toolEnabled,
            readOnly: settings.notepadReadOnly,
            allTags: [...list.allTags],
        });
    });

    app.get('/api/chats/:chatId/notepad/audit', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);

        const limit =
            parseOptionalPositiveInteger(context.req.query('limit'), 'limit', AUDIT_PAGE_LIMIT_MAX) ??
            AUDIT_PAGE_LIMIT_DEFAULT;
        const beforeId = parseOptionalPositiveInteger(context.req.query('beforeId'), 'beforeId');

        const rows = await listSettingsAudit({
            scope: notepadAuditScope(chatId),
            limit: limit + 1,
            ...(beforeId !== undefined ? { beforeId } : {}),
        });
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const nextBeforeId = hasMore ? (page.at(-1)?.id ?? null) : null;
        const views = await toAuditEntryViews(page);
        const entries: NotepadAuditEntryView[] = views.map((view) => ({
            id: view.id,
            actorId: view.actorId,
            actorName: view.actorName,
            key: view.key,
            oldValue: view.oldValue,
            newValue: view.newValue,
            restorable: parseNotepadAuditSnapshot(view.oldValue) !== null,
            createdAt: view.createdAt,
        }));
        return context.json({ entries, nextBeforeId });
    });

    app.post('/api/chats/:chatId/notepad/restore/:auditId', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);
        checkWriteUnlocked(auth, chatId);

        const auditId = parseOptionalPositiveInteger(context.req.param('auditId'), 'auditId');
        if (auditId === undefined) throw invalid('auditId 必须是正整数');

        const result = await restoreNotepadEntryFromAudit({
            chatId,
            auditId,
            actorUserId: auth.user.id,
        });
        if (!result.ok) throw toPanelError(result.code, result.message);
        return context.json({
            entry: toNotepadEntryView(result.entry),
            quota: result.quota,
        });
    });

    app.post('/api/chats/:chatId/notepad', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);
        checkWriteUnlocked(auth, chatId);

        const body = await readJsonObject(context);
        checkBodyKeys(body, CREATE_BODY_KEYS, ['key', 'title', 'content']);

        const result = await upsertNotepadEntry({
            chatId,
            key: body.key,
            title: body.title,
            content: body.content,
            ...(Object.hasOwn(body, 'tags') ? { tags: body.tags } : {}),
            ...(Object.hasOwn(body, 'pinned') ? { pinned: body.pinned } : {}),
            ...(Object.hasOwn(body, 'expiresInDays') ? { expiresInDays: body.expiresInDays } : {}),
            source: 'user',
            sourceMessageId: null,
            sourceUserId: auth.user.id,
        });
        if (!result.ok) throw toPanelError(result.code, result.message);
        return context.json(
            {
                entry: toNotepadEntryView(result.entry),
                quota: result.quota,
            },
            result.created ? 201 : 200
        );
    });

    app.put('/api/chats/:chatId/notepad/:key', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);
        checkWriteUnlocked(auth, chatId);

        const key = decodePathKey(context.req.param('key'));
        const body = await readJsonObject(context);
        checkBodyKeys(body, UPDATE_BODY_KEYS, ['title', 'content']);
        const expectedVersion = parseExpectedVersion(body.expectedVersion);

        const result = await upsertNotepadEntry({
            chatId,
            key,
            title: body.title,
            content: body.content,
            ...(Object.hasOwn(body, 'tags') ? { tags: body.tags } : {}),
            ...(Object.hasOwn(body, 'pinned') ? { pinned: body.pinned } : {}),
            ...(Object.hasOwn(body, 'expiresInDays') ? { expiresInDays: body.expiresInDays } : {}),
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
            source: 'user',
            sourceUserId: auth.user.id,
        });
        if (!result.ok) throw toPanelError(result.code, result.message);
        return context.json({
            entry: toNotepadEntryView(result.entry),
            quota: result.quota,
        });
    });

    app.delete('/api/chats/:chatId/notepad/:key', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);
        checkWriteUnlocked(auth, chatId);

        const key = decodePathKey(context.req.param('key'));
        const result = await deleteNotepadEntry({
            chatId,
            key,
            source: 'user',
            actorUserId: auth.user.id,
        });
        if (!result.ok) throw toPanelError(result.code, result.message);
        return context.json({
            deletedKey: result.deleted.key,
            quota: result.quota,
        });
    });

    app.delete('/api/chats/:chatId/notepad', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);
        checkWriteUnlocked(auth, chatId);

        const result = await clearNotepadEntries({
            chatId,
            actorUserId: auth.user.id,
        });
        if (!result.ok) throw toPanelError(result.code, result.message);
        return context.json({
            clearedCount: result.clearedCount,
            quota: result.quota,
        });
    });
};
