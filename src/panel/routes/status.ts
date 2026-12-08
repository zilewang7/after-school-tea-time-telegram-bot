/**
 * GET /api/status: live state for any verified user, polled every 5s by the
 * status pages (design §6.6). Process facts for the owner only; replies being
 * generated and recent errors only for chats the requester may see. The
 * all-chats page and a chat's own page use the same answer, the front end
 * filters by chatId. Shape: views/status-view.ts.
 */
import type { Hono } from 'hono';
import { listChats, type ChatRow } from '../../db/queries/panel-registry.js';
import { getSchedulerOverviewCounts } from '../../db/queries/scheduled-task-queries.js';
import { listActiveSessions, type BotMessageSession } from '../../services/bot-message-service.js';
import { listRecentReplyErrors } from '../../services/recent-reply-errors.js';
import { countResumableReplies } from '../../state.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv } from '../context.js';
import { findTriggerSummary, type TriggerSummary } from '../queries/trigger-messages.js';
import { parseChatId } from '../request.js';
import type { VisibleAccess } from '../types.js';
import {
    buildProcessStatus,
    toActiveReplyView,
    toChatActiveReplyView,
    toStatusChatView,
    toStatusErrorView,
    type ChatActiveRepliesResponse,
    type StatusChatView,
    type StatusResponse,
} from '../views/status-view.js';
import { resolveStatusAccess } from './status-access.js';

export interface StatusRouteInfo {
    readonly startedAt: Date;
    /** Short commit hash; null when unknown */
    readonly version: string | null;
}

/** Observers never get the trigger read at all */
const triggerFor = (session: BotMessageSession, access: VisibleAccess): Promise<TriggerSummary | null> =>
    access === 'member' ? findTriggerSummary(session.chatId, session.userMessageId) : Promise.resolve(null);

export const registerStatusRoute = (app: Hono<PanelEnv>, info: StatusRouteInfo): void => {
    app.get('/api/status', async (context) => {
        const auth = requireAuth(context);
        const now = new Date();
        const sessions = listActiveSessions();
        const errors = listRecentReplyErrors();
        const accessByChat = await resolveStatusAccess(
            auth,
            new Set([...sessions.map((session) => session.chatId), ...errors.map((entry) => entry.chatId)])
        );
        const chats: ReadonlyMap<number, ChatRow> =
            accessByChat.size === 0 ? new Map() : new Map((await listChats()).map((chat) => [chat.chatId, chat]));
        const chatView = (chatId: number): StatusChatView => toStatusChatView(chatId, chats.get(chatId));

        const visibleSessions = sessions
            .flatMap((session) => {
                const access = accessByChat.get(session.chatId);
                return access === undefined ? [] : [{ session, access }];
            })
            .sort((first, second) => first.session.metrics.startedAt.getTime() - second.session.metrics.startedAt.getTime());
        const active = await Promise.all(
            visibleSessions.map(async ({ session, access }) =>
                toActiveReplyView({
                    session,
                    chat: chatView(session.chatId),
                    access,
                    trigger: await triggerFor(session, access),
                    now,
                })
            )
        );
        const recentErrors = errors.flatMap((entry) => {
            const access = accessByChat.get(entry.chatId);
            return access === undefined ? [] : [toStatusErrorView(entry, chatView(entry.chatId), access)];
        });

        const schedulerOverview = auth.user.isOwner
            ? await getSchedulerOverviewCounts()
                  .then((counts) => ({
                      pendingCount: counts.pendingCount,
                      runningCount: counts.runningCount,
                      nextRunAt: counts.nextRunAt === null ? null : counts.nextRunAt.toISOString(),
                  }))
                  .catch(() => undefined)
            : undefined;

        const resumableReplies = countResumableReplies(now.getTime());
        const body: StatusResponse = {
            serverTime: now.toISOString(),
            process: auth.user.isOwner ? buildProcessStatus(info, now, schedulerOverview, resumableReplies) : null,
            active,
            recentErrors,
            resumableReplies,
        };
        return context.json(body);
    });

    // Lightweight per-chat live replies endpoint (0 SQLite queries for payload)
    app.get('/api/chats/:chatId/active-replies', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        await requireChatAccess(auth, chatId);
        const now = new Date();
        const active = listActiveSessions()
            .filter((session) => session.chatId === chatId)
            .sort((first, second) => first.metrics.startedAt.getTime() - second.metrics.startedAt.getTime())
            .map(toChatActiveReplyView);
        const body: ChatActiveRepliesResponse = {
            serverTime: now.toISOString(),
            active,
        };
        return context.json(body);
    });
};
