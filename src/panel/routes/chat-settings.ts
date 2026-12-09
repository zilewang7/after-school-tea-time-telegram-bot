/**
 * PATCH /api/chats/:chatId/settings.
 *
 * Order (design §7 + v2 §2.3): access (403 / 503) → requireMember (403 for
 * observers) → body shape (400) → locked chat and non-owner (403 locked,
 * before any value is looked at) → non-owner touching the lock (403 forbidden)
 * → value types (400) → the settings service (lengths and normalization 400,
 * the owner-only sms and Priority PayGo switches 403, Priority PayGo "on"
 * where it cannot take effect 403, a trial user changing the model or the
 * thinking level 403 trial, then expectedUpdatedAt / If-Match 409 inside its
 * write queue). Unchanged values answer 200 and write nothing.
 */
import type { Hono } from 'hono';
import { resolveChatModel } from '../../services/chat-model.js';
import {
    isChatSettingsLocked,
    updateChatSettings,
} from '../../services/chat-settings-service.js';
import {
    emitTaskChangedEvent,
    panelEventBus,
    type PanelEventBus,
} from '../../services/panel-event-bus.js';
import type { ChatSettingsResponse } from '../../shared/contracts/chat/chat-settings.js';
import { requireChatAccess, requireMember } from '../access/require-access.js';
import { requireAuth, type PanelEnv, type RequestAuth } from '../context.js';
import { PanelError } from '../errors.js';
import { parseChatId, readJsonObject } from '../request.js';
import { thinkingEffortViewOf, toSettingsView } from '../views/chat-view.js';
import { buildToolMatrix } from '../views/tool-matrix.js';
import { parseSettingsPatchShape, toChatSettingsPatch, type SettingsPatchShape } from './settings-body.js';
import { rethrowSettingsError } from './settings-errors.js';

const IF_MATCH_MS_PATTERN = /^(?:W\/)?"(\d{1,16})"$/;

/** Parse `If-Match: W/"<ms>"` as a fallback optimistic lock when body omits `expectedUpdatedAt` */
const parseIfMatchDate = (raw: string | undefined): Date | undefined => {
    if (raw === undefined) return undefined;
    const matched = IF_MATCH_MS_PATTERN.exec(raw.trim());
    if (matched?.[1] === undefined) return undefined;
    const ms = Number(matched[1]);
    return Number.isSafeInteger(ms) ? new Date(ms) : undefined;
};

/** The two owner checks, ahead of value validation (the service repeats them under its lock) */
const checkOwnerRules = (auth: RequestAuth, chatId: number, shape: SettingsPatchShape): void => {
    if (auth.user.isOwner) return;
    if (isChatSettingsLocked(chatId)) throw new PanelError('locked', '本聊天的设置已被机主锁定');
    if (shape.keys.includes('settingsLocked')) {
        throw new PanelError('forbidden', '只有机主可以锁定或解锁本聊天的设置');
    }
};

export interface ChatSettingsRouteDeps {
    readonly bus?: PanelEventBus;
}

export const registerChatSettingsRoute = (app: Hono<PanelEnv>, deps: ChatSettingsRouteDeps = {}): void => {
    const bus = deps.bus ?? panelEventBus;
    app.patch('/api/chats/:chatId/settings', async (context) => {
        const auth = requireAuth(context);
        const chatId = parseChatId(context.req.param('chatId'));
        const granted = await requireChatAccess(auth, chatId);
        requireMember(granted);

        const body = await readJsonObject(context);
        const shape = parseSettingsPatchShape(body);
        checkOwnerRules(auth, chatId, shape);
        const patch = toChatSettingsPatch(body, shape);
        const expectedUpdatedAt = shape.expectedUpdatedAt ?? parseIfMatchDate(context.req.header('If-Match'));

        const result = await updateChatSettings({
            chatId,
            patch,
            actor: { userId: auth.user.id, isOwner: auth.user.isOwner },
            expectedUpdatedAt,
        }).catch(rethrowSettingsError);

        if (patch.toolOverrides !== undefined) {
            const schedulerToggle = result.settings.toolOverrides?.scheduler;
            emitTaskChangedEvent(
                {
                    chatId,
                    taskId: 0,
                    action: 'toggled',
                    status: schedulerToggle === false ? 'disabled' : 'enabled',
                    nextRunAt: null,
                },
                bus
            );
        }

        const effectiveModel = resolveChatModel(chatId);
        const tools = buildToolMatrix(effectiveModel, chatId, result.settings.toolOverrides).map((entry) => ({
            ...entry,
            tools: [...entry.tools],
        }));
        const thinkingEffortView = thinkingEffortViewOf(chatId, effectiveModel);
        const responseBody: ChatSettingsResponse = {
            settings: toSettingsView(result.settings),
            effectiveModel,
            tools,
            thinkingEffortView,
        };
        context.header('ETag', `W/"${result.settings.updatedAt.getTime()}"`);
        return context.json(responseBody);
    });
};
