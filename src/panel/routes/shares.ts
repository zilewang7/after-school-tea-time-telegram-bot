/**
 * The share API of the panel (design §5.6): create, read and revoke a share
 * link. Everything goes through initData plus the chat access gate:
 * - a reply share is open to members and observers (it only contains bot
 *   output);
 * - a conversation share is members only (it contains user names and text);
 * - revoking is the creator's or the owner's call.
 *
 * `SHARE_ENABLED=0` registers nothing here, so the paths fall through to the
 * JSON 404 (design §7.4).
 */
import type { Api } from 'grammy';
import type { Hono } from 'hono';
import { match } from 'ts-pattern';
import {
    SHARE_BATCH_REVOKE_MAX,
    SHARE_LIST_LIMIT_DEFAULT,
    SHARE_LIST_LIMIT_MAX,
    type ShareListScope,
    type ShareStatusFilter,
} from '../../shared/contracts/chat/shares.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, requireOwner, type PanelEnv } from '../context.js';
import { PANEL_MESSAGES, PanelError } from '../errors.js';
import { checkBodyKeys, invalid, parseChatId, parseOptionalPositiveInteger, readJsonObject } from '../request.js';
import {
    createPreparedShareSaver,
    type SavePreparedShareFn,
} from '../share/prepared-message.js';
import {
    batchRevokeShares,
    createUserShare,
    findActiveShareView,
    listShareLinkViews,
    revokeShare,
    resolveShareTarget,
    type ShareTargetInput,
} from '../share/share-link-service.js';
import { findShareRowByToken } from '../share/share-store.js';
import { SHARE_CREATE_FAILURES, type ShareCreateFailure, type ShareKind } from '../share/share-types.js';
import { baseUrlOfRequest } from '../share/share-urls.js';

const CREATE_BODY_KEYS: ReadonlySet<string> = new Set(['kind', 'chatId', 'firstMessageId', 'rootId', 'versionId']);
const BATCH_REVOKE_BODY_KEYS: ReadonlySet<string> = new Set(['tokens']);
const MAX_TOKEN_LENGTH = 128;
const OBSERVER_CONVERSATION_MESSAGE = '观察者只能分享单条回复';
const OBSERVER_CONVERSATION_LIST_MESSAGE = '观察者只能查看单条回复分享';
const REVOKE_FORBIDDEN_MESSAGE = '只有创建者或机主可以撤销分享';
const REVOKE_MISSING_MESSAGE = '分享链接不存在或已撤销';

const parseScope = (raw: string | undefined): ShareListScope => {
    if (raw === undefined || raw === '') return 'mine';
    if (raw === 'mine' || raw === 'chat' || raw === 'all') return raw;
    throw invalid('scope 必须是 mine、chat 或 all');
};

const parseStatusFilter = (raw: string | undefined): ShareStatusFilter => {
    if (raw === undefined || raw === '') return 'active';
    if (raw === 'active' || raw === 'revoked' || raw === 'all') return raw;
    throw invalid('status 必须是 active、revoked 或 all');
};

const parseOptionalKind = (raw: string | undefined): ShareKind | undefined => {
    if (raw === undefined || raw === '') return undefined;
    if (raw === 'reply' || raw === 'conversation') return raw;
    throw invalid('kind 必须是 reply 或 conversation');
};

const parseBatchTokens = (raw: unknown): readonly string[] => {
    if (!Array.isArray(raw)) throw invalid('tokens 必须是字符串数组');
    if (raw.length < 1 || raw.length > SHARE_BATCH_REVOKE_MAX) {
        throw invalid(`tokens 数量必须在 1 到 ${SHARE_BATCH_REVOKE_MAX} 之间`);
    }
    const tokens: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string' || item.trim() === '' || item.length > MAX_TOKEN_LENGTH) {
            throw invalid('tokens 包含无效的分享标识');
        }
        tokens.push(item.trim());
    }
    return tokens;
};

const parseKind = (raw: unknown): ShareKind => {
    if (raw === 'reply' || raw === 'conversation') return raw;
    throw invalid('kind 必须是 reply 或 conversation');
};

/** chatId from a JSON body (a number, as the webapp sends it) */
const parseBodyChatId = (raw: unknown): number => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw === 0) {
        throw invalid(PANEL_MESSAGES.invalidChatId);
    }
    return raw;
};

const positiveIntegerOf = (raw: unknown, name: string): number | undefined => {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) throw invalid(`${name} 必须是正整数`);
    return raw;
};

/** The optional target ids, present only when given */
const targetFieldsOf = (
    firstMessageId: number | undefined,
    rootId: number | undefined,
    versionId: number | undefined
): Pick<ShareTargetInput, 'firstMessageId' | 'rootId' | 'versionId'> => ({
    ...(firstMessageId === undefined ? {} : { firstMessageId }),
    ...(rootId === undefined ? {} : { rootId }),
    ...(versionId === undefined ? {} : { versionId }),
});

const targetOf = (kind: ShareKind, chatId: number, body: Record<string, unknown>): ShareTargetInput => ({
    kind,
    chatId,
    ...targetFieldsOf(
        positiveIntegerOf(body.firstMessageId, 'firstMessageId'),
        positiveIntegerOf(body.rootId, 'rootId'),
        positiveIntegerOf(body.versionId, 'versionId')
    ),
});

const createFailureOf = (reason: ShareCreateFailure): PanelError =>
    match(reason)
        .with(SHARE_CREATE_FAILURES.invalidTarget, () => invalid('分享目标不合法'))
        .with(SHARE_CREATE_FAILURES.replyNotFound, () => new PanelError('not_found', '这条回复不存在'))
        .with(SHARE_CREATE_FAILURES.versionNotFound, () => new PanelError('not_found', '这个版本不存在'))
        .with(SHARE_CREATE_FAILURES.conversationNotFound, () => new PanelError('not_found', '这段对话不存在'))
        .exhaustive();

/** Observers may share one reply but never a whole conversation */
const requireConversationMember = (access: 'member' | 'observer'): void => {
    if (access !== 'member') throw new PanelError('forbidden', OBSERVER_CONVERSATION_MESSAGE);
};

export interface ShareRouteDeps {
    readonly botApi?: Api | null;
    readonly savePreparedMessage?: SavePreparedShareFn;
}

export const registerShareRoutes = (app: Hono<PanelEnv>, deps: ShareRouteDeps = {}): void => {
    const savePrepared = deps.savePreparedMessage ?? createPreparedShareSaver(deps.botApi ?? null);
    app.post('/api/shares', async (context) => {
        const auth = requireAuth(context);
        const body = await readJsonObject(context);
        checkBodyKeys(body, CREATE_BODY_KEYS, ['kind', 'chatId']);
        const kind = parseKind(body.kind);
        const chatId = parseBodyChatId(body.chatId);
        const { access } = await requireChatAccess(auth, chatId);
        if (kind === 'conversation') requireConversationMember(access);

        const result = await createUserShare({ ...targetOf(kind, chatId, body), createdBy: auth.user.id });
        if (!result.ok) throw createFailureOf(result.reason);
        return context.json({
            share: {
                ...result.share,
                canRevoke:
                    result.share.revokedAt === null &&
                    (auth.user.isOwner || (result.share.source === 'user' && result.share.createdBy === auth.user.id)),
            },
        });
    });

    app.get('/api/shares', async (context) => {
        const auth = requireAuth(context);
        const kind = parseKind(context.req.query('kind'));
        const chatId = parseChatId(context.req.query('chatId'));
        const { access } = await requireChatAccess(auth, chatId);
        if (kind === 'conversation') requireConversationMember(access);

        const target: ShareTargetInput = {
            kind,
            chatId,
            ...targetFieldsOf(
                parseOptionalPositiveInteger(context.req.query('firstMessageId'), 'firstMessageId'),
                parseOptionalPositiveInteger(context.req.query('rootId'), 'rootId'),
                parseOptionalPositiveInteger(context.req.query('versionId'), 'versionId')
            ),
        };
        const resolved = await resolveShareTarget(target);
        if (!resolved.ok && resolved.reason === SHARE_CREATE_FAILURES.invalidTarget) throw createFailureOf(resolved.reason);
        const share = resolved.ok
            ? await findActiveShareView(resolved.filter, { userId: auth.user.id, isOwner: auth.user.isOwner })
            : null;
        return context.json({ share });
    });

    app.get('/api/shares/list', async (context) => {
        const auth = requireAuth(context);
        const scope = parseScope(context.req.query('scope'));
        if (scope === 'all') {
            requireOwner(auth);
        }

        const rawChatId = context.req.query('chatId');
        let chatId: number | undefined;
        let effectiveKind = parseOptionalKind(context.req.query('kind'));

        if (scope === 'chat') {
            chatId = parseChatId(rawChatId);
            const { access } = await requireChatAccess(auth, chatId);
            if (access === 'observer') {
                if (effectiveKind === 'conversation') {
                    throw new PanelError('forbidden', OBSERVER_CONVERSATION_LIST_MESSAGE);
                }
                effectiveKind = 'reply';
            }
        } else if (rawChatId !== undefined && rawChatId !== '') {
            chatId = parseChatId(rawChatId);
        }

        const status = parseStatusFilter(context.req.query('status'));
        const beforeRaw = context.req.query('beforeId') ?? context.req.query('before');
        const beforeId = parseOptionalPositiveInteger(beforeRaw, 'beforeId');
        const limit =
            parseOptionalPositiveInteger(context.req.query('limit'), 'limit', SHARE_LIST_LIMIT_MAX) ??
            SHARE_LIST_LIMIT_DEFAULT;

        const response = await listShareLinkViews({
            ...(scope === 'mine' ? { createdBy: auth.user.id } : {}),
            ...(chatId === undefined ? {} : { chatId }),
            ...(effectiveKind === undefined ? {} : { kind: effectiveKind }),
            status,
            ...(beforeId === undefined ? {} : { beforeId }),
            limit,
            viewer: { userId: auth.user.id, isOwner: auth.user.isOwner },
        });
        return context.json(response);
    });

    app.post('/api/shares/batch-revoke', async (context) => {
        const auth = requireAuth(context);
        const body = await readJsonObject(context);
        checkBodyKeys(body, BATCH_REVOKE_BODY_KEYS, ['tokens']);
        const tokens = parseBatchTokens(body.tokens);
        const result = await batchRevokeShares(tokens, {
            userId: auth.user.id,
            isOwner: auth.user.isOwner,
        });
        return context.json(result);
    });

    app.post('/api/shares/:token/prepared-message', async (context) => {
        const auth = requireAuth(context);
        const token = context.req.param('token');
        const row = await findShareRowByToken(token);
        if (row === null || row.revokedAt !== null) {
            throw new PanelError('not_found', REVOKE_MISSING_MESSAGE);
        }
        const { access } = await requireChatAccess(auth, row.chatId);
        if (row.kind === 'conversation') {
            requireConversationMember(access);
        }
        try {
            const prepared = await savePrepared({
                userId: auth.user.id,
                share: row,
                origin: baseUrlOfRequest(context.req.url),
            });
            return context.json(prepared);
        } catch (error: unknown) {
            console.warn(`[shares] savePreparedInlineMessage failed token=${token}:`, error);
            throw new PanelError('internal', '暂时无法生成原生转发卡片，请使用链接复制', {
                status: 503,
                detailCode: 'upstream_unavailable',
            });
        }
    });

    app.post('/api/shares/:token/revoke', async (context) => {
        const auth = requireAuth(context);
        const result = await revokeShare(context.req.param('token'), {
            userId: auth.user.id,
            isOwner: auth.user.isOwner,
        });
        return match(result)
            .with('revoked', () => context.json({ ok: true }))
            .with('forbidden', () => {
                throw new PanelError('forbidden', REVOKE_FORBIDDEN_MESSAGE);
            })
            .with('not_found', () => {
                throw new PanelError('not_found', REVOKE_MISSING_MESSAGE);
            })
            .exhaustive();
    });
};
