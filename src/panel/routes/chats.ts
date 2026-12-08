/**
 * GET /api/chats/:chatId: one chat's dashboard for members and observers —
 * settings, effective model, the Priority PayGo switch (effective value,
 * global value, whether "on" can take effect), the thinking level with the
 * options the effective model allows, tool matrix, the last 7 days of replies
 * (`summary`, null when there were none) and the latest settings changes.
 */
import type { Hono } from 'hono';
import { resolveChatModel } from '../../services/chat-model.js';
import { countActiveScheduledTasksInChat } from '../../db/queries/scheduled-task-queries.js';
import { chatAuditScope, listSettingsAudit } from '../../db/queries/settings-audit.js';
import { getGlobalDefaultModel, resolveChatTimeZone } from '../../services/chat-settings-service.js';
import { getNotepadSummary } from '../../services/notepad-service.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv } from '../context.js';
import { parseChatId } from '../request.js';
import { toAuditEntryViews, withoutScope } from '../views/audit-view.js';
import {
    currentChatSettings,
    geminiPriorityViewOf,
    thinkingEffortViewOf,
    toChatHeaderView,
    toSettingsView,
} from '../views/chat-view.js';
import { buildToolMatrix } from '../views/tool-matrix.js';
import { buildChatSummary } from '../stats/chat-summary.js';

const RECENT_AUDIT_LIMIT = 5;

export const registerChatRoutes = (app: Hono<PanelEnv>): void => {
    app.get('/api/chats/:chatId', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const { chat, access } = await requireChatAccess(auth, chatId);

        const effectiveModel = resolveChatModel(chatId);
        const settings = currentChatSettings(chatId);
        const recentAudit = await listSettingsAudit({ scope: chatAuditScope(chatId), limit: RECENT_AUDIT_LIMIT });
        const recentAuditViews = await toAuditEntryViews(recentAudit);
        const tools = buildToolMatrix(effectiveModel, chatId, settings.toolOverrides);
        const notepadToolEnabled = tools.some((tool) => tool.key === 'notepad' && tool.enabled);
        const [summary, notepadSummary, activeTasksCount] = await Promise.all([
            buildChatSummary(chatId, new Date()),
            getNotepadSummary(chatId, {
                toolEnabled: notepadToolEnabled,
                readOnly: settings.notepadReadOnly,
            }),
            countActiveScheduledTasksInChat(chatId),
        ]);

        context.header('ETag', `W/"${settings.updatedAt.getTime()}"`);
        return context.json({
            chat: toChatHeaderView(chat, access),
            settings: toSettingsView(settings),
            effectiveModel,
            globalDefaultModel: getGlobalDefaultModel(),
            ...geminiPriorityViewOf(chatId),
            thinkingEffortView: thinkingEffortViewOf(chatId, effectiveModel),
            tools,
            notepadSummary,
            activeTasksCount,
            chatTimezone: resolveChatTimeZone(chatId),
            summary,
            recentAudit: recentAuditViews.map(withoutScope),
        });
    });
};
