/**
 * Conversation workspace virtual file endpoints (members only):
 * - GET    /api/chats/:chatId/conversations/:rootId/workspace
 * - GET    /api/chats/:chatId/conversations/:rootId/workspace/file?path=
 * - DELETE /api/chats/:chatId/conversations/:rootId/workspace/file?path=
 *
 * Workspace files may contain member-pasted drafts or AI-synthesized notes, so
 * observers (including an observing owner) are strictly blocked on every route.
 * Deletion additionally enforces `settingsLocked` for non-owners and records a
 * metadata-only audit entry (never file contents).
 */
import type { Hono } from 'hono';
import { getToolConfig } from '../../config/tool-config.js';
import { withBusyRetry } from '../../db/busy-retry.js';
import { chatAuditScope, writeSettingsAudit } from '../../db/queries/settings-audit.js';
import { isChatSettingsLocked } from '../../services/chat-settings-service.js';
import {
    deleteWorkspaceFile,
    listWorkspaceFiles,
    normalizeWorkspacePath,
    readWorkspaceFile,
    type WorkspaceFileInfo,
    type WorkspaceUsage,
} from '../../services/workspace-service.js';
import {
    WORKSPACE_HANDOFF_PATH,
    WORKSPACE_HANDOFF_PREVIEW_CHARS,
    WORKSPACE_PREVIEW_MAX_BYTES,
    type ConversationWorkspaceResponse,
    type WorkspaceFileDeleteResponse,
    type WorkspaceFilePreviewResponse,
    type WorkspaceFileSummaryView,
    type WorkspaceHandoffView,
    type WorkspaceQuotaStatusView,
} from '../../shared/contracts/chat/workspace.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv, type RequestAuth } from '../context.js';
import { PanelError } from '../errors.js';
import { invalid, parseChatId } from '../request.js';
import { parseMessageIdParam, requireConversationRoot, requireMember } from './conversation-params.js';

const WORKSPACE_DELETE_AUDIT_KEY = 'workspace.delete';

const buildQuotaView = (usage: WorkspaceUsage): WorkspaceQuotaStatusView => {
    const config = getToolConfig();
    return {
        fileCount: usage.fileCount,
        maxFiles: config.workspaceMaxFiles,
        totalBytes: usage.totalBytes,
        maxConversationBytes: config.workspaceMaxConversationBytes,
        maxFileBytes: config.workspaceMaxFileBytes,
    };
};

const toFileSummaryView = (file: WorkspaceFileInfo): WorkspaceFileSummaryView => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    summary: file.summary,
    mimeType: file.mimeType,
    updatedAt: file.updatedAt.toISOString(),
    isHandoff: file.path === WORKSPACE_HANDOFF_PATH,
});

const parseWorkspacePathQuery = (raw: string | undefined): string => {
    const normalized = normalizeWorkspacePath(raw ?? '');
    if (!normalized.ok) throw invalid(normalized.error);
    return normalized.path;
};

const checkDeleteUnlocked = (auth: RequestAuth, chatId: number): void => {
    if (auth.user.isOwner) return;
    if (isChatSettingsLocked(chatId)) {
        throw new PanelError('locked', '本聊天的设置已被机主锁定，工作区文件当前不可删除');
    }
};

/** Truncate UTF-8 text to at most `maxBytes` without splitting a code point. */
const truncateUtf8Bytes = (
    text: string,
    maxBytes: number
): { readonly content: string; readonly truncated: boolean } => {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
        return { content: text, truncated: false };
    }
    let bytes = 0;
    const chunks: string[] = [];
    for (const char of text) {
        const charBytes = Buffer.byteLength(char, 'utf8');
        if (bytes + charBytes > maxBytes) break;
        chunks.push(char);
        bytes += charBytes;
    }
    return { content: chunks.join(''), truncated: true };
};

const countLines = (text: string): number => (text === '' ? 0 : text.split('\n').length);

const loadHandoffView = async (
    chatId: number,
    rootId: number,
    files: readonly WorkspaceFileInfo[]
): Promise<WorkspaceHandoffView | null> => {
    if (!files.some((file) => file.path === WORKSPACE_HANDOFF_PATH)) return null;
    const handoffFile = await readWorkspaceFile(chatId, rootId, WORKSPACE_HANDOFF_PATH);
    if (handoffFile === null) return null;
    const chars = Array.from(handoffFile.content);
    const truncated = chars.length > WORKSPACE_HANDOFF_PREVIEW_CHARS;
    return {
        path: WORKSPACE_HANDOFF_PATH,
        sizeBytes: handoffFile.sizeBytes,
        charCount: chars.length,
        previewText: truncated
            ? chars.slice(0, WORKSPACE_HANDOFF_PREVIEW_CHARS).join('')
            : handoffFile.content,
        truncated,
        updatedAt: handoffFile.updatedAt.toISOString(),
    };
};

export const registerWorkspaceRoutes = (app: Hono<PanelEnv>): void => {
    app.get('/api/chats/:chatId/conversations/:rootId/workspace', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const rootId = parseMessageIdParam(context.req.param('rootId'), 'rootId');
        await requireConversationRoot(chatId, rootId);

        const snapshot = await listWorkspaceFiles(chatId, rootId);
        const handoff = await loadHandoffView(chatId, rootId, snapshot.files);

        const response: ConversationWorkspaceResponse = {
            chatId,
            rootId,
            files: snapshot.files.map(toFileSummaryView),
            handoff,
            quota: buildQuotaView(snapshot.usage),
            canDelete: auth.user.isOwner || !isChatSettingsLocked(chatId),
        };
        return context.json(response);
    });

    app.get('/api/chats/:chatId/conversations/:rootId/workspace/file', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const rootId = parseMessageIdParam(context.req.param('rootId'), 'rootId');
        await requireConversationRoot(chatId, rootId);

        const path = parseWorkspacePathQuery(context.req.query('path'));
        const file = await readWorkspaceFile(chatId, rootId, path);
        if (file === null) {
            throw new PanelError('not_found', '工作区里找不到该文件');
        }

        const { content, truncated } = truncateUtf8Bytes(file.content, WORKSPACE_PREVIEW_MAX_BYTES);
        const response: WorkspaceFilePreviewResponse = {
            path: file.path,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            updatedAt: file.updatedAt.toISOString(),
            content,
            truncated,
            lineCount: countLines(file.content),
        };
        return context.json(response);
    });

    app.delete('/api/chats/:chatId/conversations/:rootId/workspace/file', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);
        checkDeleteUnlocked(auth, chatId);

        const rootId = parseMessageIdParam(context.req.param('rootId'), 'rootId');
        await requireConversationRoot(chatId, rootId);

        const path = parseWorkspacePathQuery(context.req.query('path'));
        const deleted = await deleteWorkspaceFile(chatId, rootId, path);
        if (!deleted.ok) {
            throw new PanelError('not_found', deleted.error);
        }

        await withBusyRetry(
            () =>
                writeSettingsAudit({
                    actorId: auth.user.id,
                    scope: chatAuditScope(chatId),
                    key: WORKSPACE_DELETE_AUDIT_KEY,
                    oldValue: JSON.stringify({
                        rootId,
                        path: deleted.path,
                        freedBytes: deleted.freedBytes,
                    }),
                    newValue: null,
                }),
            `workspace delete audit ${chatId}/${rootId}/${deleted.path}`
        );

        const response: WorkspaceFileDeleteResponse = {
            deletedPath: deleted.path,
            freedBytes: deleted.freedBytes,
            quota: buildQuotaView({
                fileCount: deleted.fileCount,
                totalBytes: deleted.totalBytes,
            }),
        };
        return context.json(response);
    });
};
