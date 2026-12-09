/**
 * Tree-level `/jb` jailbreak session management routes (Phase 3 Slice 3D):
 * - GET    /api/chats/:chatId/jailbreak-sessions
 * - PUT    /api/chats/:chatId/conversations/:rootId/jailbreak
 * - DELETE /api/chats/:chatId/conversations/:rootId/jailbreak
 *
 * Strictly scoped to conversation trees `(chatId, rootMessageId)` with 7-day
 * sliding TTL (never chat-level). Observers receive `rootExcerpt: null` and
 * cannot mutate sessions; non-owners respect `settingsLocked`.
 */
import type { Hono } from 'hono';
import { getMessage } from '../../db/index.js';
import { withBusyRetry } from '../../db/busy-retry.js';
import { writeSettingsAudit, chatAuditScope } from '../../db/queries/settings-audit.js';
import { findTelegramUsersByIds } from '../../db/queries/user-queries.js';
import { normalizeModelId } from '../../services/chat-settings-rules.js';
import { isChatSettingsLocked } from '../../services/chat-settings-service.js';
import {
    clearJailbreakSession,
    JAILBREAK_SESSION_TTL_MS,
    listJailbreakSessions,
    registerJailbreakSession,
    type JailbreakSession,
} from '../../services/jailbreak-session-service.js';
import {
    ensurePromptTemplatesCacheLoaded,
    getPromptTemplate,
    listPromptTemplates,
    type PromptTemplate,
} from '../../services/prompt-templates-cache.js';
import type {
    ChatJailbreakSessionsResponse,
    DeleteJailbreakSessionResponse,
    JailbreakPolicyOption,
    JailbreakSessionView,
    UpsertJailbreakSessionResponse,
} from '../../shared/contracts/chat/jailbreak.js';
import type { VisibleChatAccess } from '../../shared/contracts/core/common.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv, type RequestAuth } from '../context.js';
import { PanelError } from '../errors.js';
import { checkBodyKeys, invalid, parseChatId, readJsonObject } from '../request.js';
import { parseMessageIdParam, requireConversationRoot, requireMember } from './conversation-params.js';

const UPSERT_BODY_KEYS: ReadonlySet<string> = new Set(['profileId', 'model']);
const EXCERPT_MAX_CHARS = 120;
const POLICY_PREFIX = 'policy:';

const displayNameOfUser = (
    userId: number,
    usersById: ReadonlyMap<number, { readonly firstName?: string | null; readonly lastName?: string | null; readonly username?: string | null }>
): string => {
    const user = usersById.get(userId);
    if (user === undefined) return `用户 #${userId}`;
    const full = [user.firstName, user.lastName].filter((part): part is string => Boolean(part?.trim())).join(' ');
    if (full !== '') return full;
    if (user.username !== undefined && user.username !== null && user.username !== '') {
        return `@${user.username}`;
    }
    return `用户 #${userId}`;
};

const isTemplateVisibleToUser = (template: PromptTemplate, auth: RequestAuth): boolean =>
    auth.user.isOwner || template.visibility === 'global' || template.createdBy === auth.user.id;

const excerptOfRootMessage = async (chatId: number, rootMessageId: number): Promise<string | null> => {
    const row = await getMessage(chatId, rootMessageId);
    if (row === null) return null;
    const raw = (row.text ?? row.mediaHint ?? '').replace(/\s+/g, ' ').trim();
    if (raw === '') return null;
    const chars = Array.from(raw);
    return chars.length > EXCERPT_MAX_CHARS ? `${chars.slice(0, EXCERPT_MAX_CHARS).join('')}…` : raw;
};

const checkUnlockedForJailbreak = (auth: RequestAuth, chatId: number): void => {
    if (auth.user.isOwner) return;
    if (isChatSettingsLocked(chatId)) {
        throw new PanelError('locked', '本聊天的设置已被机主锁定，当前无法修改破甲会话');
    }
};

export const hydrateJailbreakSessionViews = async (
    sessions: readonly JailbreakSession[],
    access: VisibleChatAccess,
    nowMs: number
): Promise<readonly JailbreakSessionView[]> => {
    if (sessions.length === 0) return [];
    await ensurePromptTemplatesCacheLoaded();
    const creatorIds = [...new Set(sessions.map((session) => session.createdBy))];
    const userRows = await findTelegramUsersByIds(creatorIds);
    const users = new Map(userRows.map((user) => [user.userId, user]));

    return Promise.all(
        sessions.map(async (session): Promise<JailbreakSessionView> => {
            const template = getPromptTemplate(session.profileId);
            const rootExcerpt =
                access === 'member'
                    ? await excerptOfRootMessage(session.chatId, session.rootMessageId)
                    : null;
            return {
                chatId: session.chatId,
                rootMessageId: session.rootMessageId,
                profileId: session.profileId,
                profileName: template !== undefined && template.enabled ? template.name : null,
                profileEnabled: template?.enabled === true,
                model: session.model,
                createdBy: session.createdBy,
                createdByName: displayNameOfUser(session.createdBy, users),
                expiresAt: session.expiresAt.toISOString(),
                remainingMs: Math.max(0, session.expiresAt.getTime() - nowMs),
                rootExcerpt,
            };
        })
    );
};

/** Non-mutating lookup for a single tree's active `/jb` view (used by conversation detail). */
export const findActiveJailbreakViewForTree = async (
    chatId: number,
    rootMessageId: number,
    access: VisibleChatAccess,
    nowMs: number
): Promise<JailbreakSessionView | null> => {
    const sessions = await listJailbreakSessions(chatId, nowMs);
    const matching = sessions.find((session) => session.rootMessageId === rootMessageId);
    if (matching === undefined) return null;
    const views = await hydrateJailbreakSessionViews([matching], access, nowMs);
    return views[0] ?? null;
};

export interface JailbreakRouteDeps {
    readonly now?: () => number;
}

export const registerJailbreakRoutes = (app: Hono<PanelEnv>, deps: JailbreakRouteDeps = {}): void => {
    const now = deps.now ?? Date.now;

    app.get('/api/chats/:chatId/jailbreak-sessions', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const { access } = await requireChatAccess(auth, chatId);

        const nowMs = now();
        await ensurePromptTemplatesCacheLoaded();
        const rawSessions = await listJailbreakSessions(chatId, nowMs);
        const sessions = await hydrateJailbreakSessionViews(rawSessions, access, nowMs);

        const availablePolicies: JailbreakPolicyOption[] = listPromptTemplates()
            .filter(
                (template) =>
                    template.enabled &&
                    template.name.startsWith(POLICY_PREFIX) &&
                    isTemplateVisibleToUser(template, auth)
            )
            .map((template) => ({
                id: template.id,
                name: template.name,
                visibility: template.visibility,
            }));

        const response: ChatJailbreakSessionsResponse = {
            chatId,
            defaultTtlHours: Math.round(JAILBREAK_SESSION_TTL_MS / (60 * 60 * 1000)),
            canManage: access === 'member' && (auth.user.isOwner || !isChatSettingsLocked(chatId)),
            sessions,
            availablePolicies,
        };
        return context.json(response);
    });

    app.put('/api/chats/:chatId/conversations/:rootId/jailbreak', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);
        checkUnlockedForJailbreak(auth, chatId);

        const rootId = parseMessageIdParam(context.req.param('rootId'), 'rootId');
        await requireConversationRoot(chatId, rootId);

        const body = await readJsonObject(context);
        checkBodyKeys(body, UPSERT_BODY_KEYS, ['profileId']);

        const profileId = body.profileId;
        if (typeof profileId !== 'number' || !Number.isSafeInteger(profileId) || profileId < 1) {
            throw invalid('profileId 必须是正整数');
        }

        await ensurePromptTemplatesCacheLoaded();
        const template = getPromptTemplate(profileId);
        if (template === undefined || !template.enabled || !isTemplateVisibleToUser(template, auth)) {
            throw new PanelError('not_found', '指定的策略模板不存在、已禁用或无权使用');
        }

        let model: string | null = null;
        if (body.model !== undefined) {
            const normalized = normalizeModelId(body.model);
            if (!normalized.ok) throw invalid(normalized.message);
            model = normalized.value;
        }

        const saved = await registerJailbreakSession({
            chatId,
            rootMessageId: rootId,
            profileId,
            model,
            createdBy: auth.user.id,
        });

        await withBusyRetry(
            () =>
                writeSettingsAudit({
                    actorId: auth.user.id,
                    scope: chatAuditScope(chatId),
                    key: 'jailbreak.upsert',
                    oldValue: null,
                    newValue: JSON.stringify({ rootId, profileId, model }),
                }),
            `jailbreak upsert audit ${chatId}/${rootId}`
        );

        const views = await hydrateJailbreakSessionViews([saved], 'member', now());
        const session = views[0];
        if (session === undefined) {
            throw new PanelError('internal', '破甲会话保存后读取失败');
        }
        const response: UpsertJailbreakSessionResponse = { session };
        return context.json(response);
    });

    app.delete('/api/chats/:chatId/conversations/:rootId/jailbreak', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);
        checkUnlockedForJailbreak(auth, chatId);

        const rootId = parseMessageIdParam(context.req.param('rootId'), 'rootId');
        const removed = await clearJailbreakSession(chatId, rootId);

        if (removed) {
            await withBusyRetry(
                () =>
                    writeSettingsAudit({
                        actorId: auth.user.id,
                        scope: chatAuditScope(chatId),
                        key: 'jailbreak.delete',
                        oldValue: JSON.stringify({ rootId }),
                        newValue: null,
                    }),
                `jailbreak delete audit ${chatId}/${rootId}`
            );
        }

        const response: DeleteJailbreakSessionResponse = { removed };
        return context.json(response);
    });
};
