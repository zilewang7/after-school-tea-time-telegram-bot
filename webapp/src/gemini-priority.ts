/**
 * Priority PayGo texts and rules shared by the global and the chat settings
 * pages (backed by `src/shared/contracts/chat-settings.ts`).
 */
import {
    GEMINI_PRIORITY_APPLIES_HINT,
    GEMINI_PRIORITY_HELP,
    GEMINI_PRIORITY_LABEL,
    GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE,
    GEMINI_PRIORITY_OWNER_ONLY_HINT,
    GLOBAL_GEMINI_PRIORITY_SCOPE_HINT,
    effectiveGeminiPriorityOf,
} from '../../src/shared/contracts/chat-settings.js';

export {
    GEMINI_PRIORITY_APPLIES_HINT,
    GEMINI_PRIORITY_HELP,
    GEMINI_PRIORITY_LABEL,
    GEMINI_PRIORITY_OWNER_ONLY_HINT,
    GLOBAL_GEMINI_PRIORITY_SCOPE_HINT,
    effectiveGeminiPriorityOf,
};

export const GEMINI_PRIORITY_NOT_ALLOWED_HINT = GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE;

export const onOffLabel = (on: boolean): string => (on ? '开' : '关');

/** The switch as GET /api/chats/:id reports it for one chat */
export interface ChatGeminiPriorityState {
    // Whether the chat's Gemini replies ask for the priority tier now
    effective: boolean;
    // The global switch
    globalOn: boolean;
    // "On" can take effect here: the global switch is on, or the chat is in TOOL_CHAT_IDS
    canEnable: boolean;
}

/** One chip of the chat page's choice (a ChoiceChips option) */
export interface GeminiPriorityOption {
    // null = follow the global switch
    value: boolean | null;
    label: string;
    disabled: boolean;
}

/**
 * The chat page's three choices. "On" cannot be newly chosen where it would not
 * take effect; a saved "on" can still be picked back after moving away from it.
 */
export const chatGeminiPriorityOptionsOf = (
    globalOn: boolean,
    canEnable: boolean,
    savedChoice: boolean | null
): GeminiPriorityOption[] => [
    { value: null, label: `跟随全局（当前 ${onOffLabel(globalOn)}）`, disabled: false },
    { value: true, label: '开', disabled: !canEnable && savedChoice !== true },
    { value: false, label: '关', disabled: false },
];
