/**
 * How a chat and its settings appear in API responses.
 */
import type { ChatRow, ChatType } from '../../db/queries/panel-registry.js';
import { resolveRuntimeTraits } from '../../ai/model-traits.js';
import { defaultEffortShownOf } from '../../ai/thinking-effort.js';
import {
    canEnableGeminiPriority,
    defaultChatSettings,
    getChatSettings,
    getGlobalGeminiPriority,
    resolveGeminiPriority,
    thinkingEffortOptionsOf,
    thinkingEffortSupportedOf,
    type ChatSettings,
} from '../../services/chat-settings-service.js';
import type { ChatSettings as ContractChatSettings } from '../../shared/contracts/chat-settings.js';
import type { ThinkingEffortView } from '../../shared/contracts/thinking-effort.js';
import type { VisibleAccess } from '../types.js';

export type ChatSettingsView = ContractChatSettings;
export type { ThinkingEffortView };

/** The Priority PayGo switch as the chat page shows it (design §8.2, §8.5) */
export interface GeminiPriorityView {
    /** Whether this chat's Gemini replies ask for the priority tier now */
    effectiveGeminiPriority: boolean;
    globalGeminiPriority: boolean;
    /** "On" can take effect here: the global switch is on, or the chat is in TOOL_CHAT_IDS */
    geminiPriorityCanEnable: boolean;
}

export interface ChatHeaderView {
    chatId: number;
    type: ChatType;
    /** Group title, or the private chat user's full name; null until named */
    title: string | null;
    /** Public @username of the group or user, without the @ */
    username: string | null;
    access: VisibleAccess;
}

/** The chat's settings, or the defaults when it has no row */
export const currentChatSettings = (chatId: number): ChatSettings =>
    getChatSettings(chatId) ?? defaultChatSettings(chatId);

export const toSettingsView = (settings: ChatSettings): ChatSettingsView => ({
    model: settings.model,
    promptAddendum: settings.promptAddendum,
    promptTemplateIds: settings.promptTemplateIds,
    promptTemplatesAuto: settings.promptTemplatesAuto,
    paused: settings.paused,
    settingsLocked: settings.settingsLocked,
    toolOverrides: settings.toolOverrides,
    geminiPriority: settings.geminiPriority,
    thinkingEffort: settings.thinkingEffort,
    richReplies: settings.richReplies,
    notepadReadOnly: settings.notepadReadOnly,
    timezone: settings.timezone,
    updatedAt: settings.updatedAt.toISOString(),
    updatedBy: settings.updatedBy,
});

export const geminiPriorityViewOf = (chatId: number): GeminiPriorityView => ({
    effectiveGeminiPriority: resolveGeminiPriority(chatId),
    globalGeminiPriority: getGlobalGeminiPriority(),
    geminiPriorityCanEnable: canEnableGeminiPriority(chatId),
});

/**
 * The option list follows the chat's effective model (the same one the reply
 * uses), not the model a draft may be about to change to.
 */
export const thinkingEffortViewOf = (chatId: number, effectiveModel: string): ThinkingEffortView => {
    const value = getChatSettings(chatId)?.thinkingEffort ?? null;
    // The same source the menu and the request path resolve from (catalog row →
    // code seed → code), so a seed-only id without a catalog row still shows
    // its efforts instead of looking unsupported in the panel.
    const traits = resolveRuntimeTraits(effectiveModel);
    const reasoning = traits.reasoning.value;
    return {
        value,
        source: value === null ? 'model-default' : 'chat',
        // What a null setting sends, operator override included (same as /model)
        effectiveDefault: defaultEffortShownOf(effectiveModel, traits),
        enabledDefault: reasoning?.defaultEnabled ?? null,
        options: thinkingEffortOptionsOf(reasoning),
        supported: thinkingEffortSupportedOf(reasoning),
        toggle: reasoning?.toggle === true,
    };
};

export const toChatHeaderView = (chat: ChatRow, access: VisibleAccess): ChatHeaderView => ({
    chatId: chat.chatId,
    type: chat.type,
    title: chat.title,
    username: chat.username,
    access,
});

/**
 * The title the runtime block gets: none for private chats, whose chats.title
 * holds the user's first name and would render as 「当前群聊：<名字>」 instead of
 * the real request's 「当前对话：私聊」.
 */
export const runtimeChatTitleOf = (chat: Pick<ChatRow, 'type' | 'title'>): string | null =>
    chat.type === 'private' ? null : chat.title;
