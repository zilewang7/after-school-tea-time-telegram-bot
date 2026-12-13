/**
 * Canonical per-chat setting keys, limits, Priority PayGo texts, and Me /
 * ChatSettings / Global / Audit API DTOs shared between backend and Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { ChatType, PanelUser, StartTargetAccess, VisibleChatAccess } from '../core/common.js';
import type { ChatSubPage, OpsStartSubtab } from '../core/start-param.js';
import type { ChatSummaryView } from '../ops/stats.js';
import type { NotepadSummaryView } from './notepad.js';
import type { ThinkingEffort, ThinkingEffortView } from './thinking-effort.js';
import type { ToolGroupKey, ToolOverrides } from './tool-groups.js';

/** Fixed order of per-chat setting keys in PATCH validation, diffs, and audit rows */
export const CHAT_SETTING_KEYS = [
    'model',
    'promptAddendum',
    'promptTemplateIds',
    'promptTemplatesAuto',
    'paused',
    'settingsLocked',
    'toolOverrides',
    'geminiPriority',
    'thinkingEffort',
    'richReplies',
    'notepadReadOnly',
] as const;

export type ChatSettingKey = (typeof CHAT_SETTING_KEYS)[number];

/** Extended v2 per-chat setting keys including group-level timezone (kept separate so frozen v1 stays compatible) */
export const CHAT_SETTING_V2_KEYS = [...CHAT_SETTING_KEYS, 'timezone'] as const;

export type ChatSettingKeyV2 = (typeof CHAT_SETTING_V2_KEYS)[number];

const CHAT_SETTING_KEY_SET: ReadonlySet<string> = new Set(CHAT_SETTING_KEYS);
const CHAT_SETTING_V2_KEY_SET: ReadonlySet<string> = new Set(CHAT_SETTING_V2_KEYS);

export const isChatSettingKey = (key: string): key is ChatSettingKey => CHAT_SETTING_KEY_SET.has(key);

export const isChatSettingKeyV2 = (key: string): key is ChatSettingKeyV2 => CHAT_SETTING_V2_KEY_SET.has(key);

/** Chinese display label for every per-chat setting key */
export const CHAT_SETTING_LABELS: Readonly<Record<ChatSettingKey, string>> = {
    model: '模型',
    promptAddendum: '附加提示词',
    promptTemplateIds: '模板启用',
    promptTemplatesAuto: '自动加载模板',
    paused: '暂停',
    settingsLocked: '锁定设置',
    toolOverrides: '工具开关',
    geminiPriority: 'Priority PayGo',
    thinkingEffort: '思考等级',
    richReplies: '富文本回复',
    notepadReadOnly: '小本本只读',
};

/** Chinese display labels for all v2 per-chat setting keys */
export const CHAT_SETTING_V2_LABELS: Readonly<Record<ChatSettingKeyV2, string>> = {
    ...CHAT_SETTING_LABELS,
    timezone: '群级时区',
};

/** Maximum length of a chat IANA timezone string */
export const CHAT_TIMEZONE_MAX_LENGTH = 64;

/** Maximum length of a model id in code points */
export const MODEL_ID_MAX_LENGTH = 64;

/** Shared refusal when someone tries to pick an image-output model as the chat model */
export const IMAGE_MODEL_NOT_CHAT_MESSAGE = '生图模型不能设为对话模型。要画图直接让 bot 画，或用 /pic。';

// ---- Priority PayGo shared texts & effective rule -------------------------

export const GEMINI_PRIORITY_LABEL = 'Priority PayGo';

export const GEMINI_PRIORITY_HELP =
    'Vertex 有优先容量时按优先档服务，价格为标准档的 1.8 倍；没有容量时自动按标准档服务和计费。';

export const GEMINI_PRIORITY_APPLIES_HINT = '只对 Vertex 直连的 Gemini 文字模型回复生效。';

/** Shared refusal / hint when enabling Priority PayGo outside TOOL_CHAT_IDS while global is off */
export const GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE = '全局关闭时，只有工具白名单里的会话可以单独开启';

export const GEMINI_PRIORITY_OWNER_ONLY_HINT = '只有机主可以开关';

export const GLOBAL_GEMINI_PRIORITY_SCOPE_HINT =
    '开：没有单独设置的聊天都按开处理，聊天可以单独关闭。关：只有工具白名单里的聊天可以单独开启。';

/** Effective Priority PayGo state: chat override, or global switch when unset; `true` requires `canEnable` */
export const effectiveGeminiPriorityOf = (
    chatChoice: boolean | null,
    globalOn: boolean,
    canEnable: boolean
): boolean => (chatChoice === null ? globalOn : chatChoice && canEnable);

// ---- Me / Chat / Settings / Global / Audit API DTOs -----------------------

export interface ChatSummary {
    chatId: number;
    type: ChatType;
    title: string | null;
    username: string | null;
    access: VisibleChatAccess;
    model: string | null;
    modelSource: 'chat' | 'global';
    paused: boolean;
    settingsLocked: boolean;
    openIssues: number;
    lastActivityAt: string;
}

export type StartTarget =
    | { kind: 'chat'; chatId: number; access: StartTargetAccess }
    | { kind: 'issue'; issueId: number; chatId: number | null; access: StartTargetAccess }
    | { kind: 'reply'; chatId: number; firstMessageId: number; access: StartTargetAccess; focusWidget?: boolean }
    | { kind: 'conversation'; chatId: number; rootId: number; access: StartTargetAccess }
    | { kind: 'share'; token: string }
    | { kind: 'thinking'; token: string }
    | { kind: 'search'; token: string }
    | { kind: 'toolLog'; token: string }
    | { kind: 'tools' }
    | { kind: 'templates' }
    | { kind: 'myShares' }
    | { kind: 'sessions' }
    | { kind: 'ops'; subtab?: OpsStartSubtab }
    | { kind: 'chatSub'; chatId: number; page: ChatSubPage; access: StartTargetAccess }
    | { kind: 'workspace'; chatId: number; rootId: number; access: StartTargetAccess };

export interface MeResponse {
    user: PanelUser;
    isOwner: boolean;
    authenticatedBy: 'telegram' | 'web';
    globalDefaultModel: string;
    models: string[];
    chats: ChatSummary[];
    startTarget: StartTarget | null;
}

export interface ChatSettings {
    model: string | null;
    promptAddendum: string | null;
    promptTemplateIds: number[] | null;
    promptTemplatesAuto: boolean;
    paused: boolean;
    settingsLocked: boolean;
    toolOverrides: ToolOverrides | null;
    geminiPriority: boolean | null;
    thinkingEffort: ThinkingEffort | null;
    richReplies: boolean;
    notepadReadOnly: boolean;
    /** Optional per-chat IANA timezone (used by scheduler & panel only, never static system prompt) */
    timezone?: string | null;
    updatedAt: string;
    updatedBy: number | null;
}

export interface ToolGroupEntry {
    key: ToolGroupKey;
    tools: string[];
    enabled: boolean;
    defaultEnabled: boolean;
    override: boolean | null;
    reason: string | null;
    blocked: boolean;
}

export interface ChatAuditEntry {
    id: number;
    actorId: number;
    actorName: string;
    key: string;
    oldValue: string | null;
    newValue: string | null;
    createdAt: string;
}

export interface ChatDetailResponse {
    chat: {
        chatId: number;
        type: ChatType;
        title: string | null;
        username: string | null;
        access: VisibleChatAccess;
    };
    settings: ChatSettings;
    effectiveModel: string;
    globalDefaultModel: string;
    effectiveGeminiPriority: boolean;
    globalGeminiPriority: boolean;
    geminiPriorityCanEnable: boolean;
    thinkingEffortView: ThinkingEffortView;
    tools: ToolGroupEntry[];
    notepadSummary: NotepadSummaryView;
    /** Active (pending + running) scheduled tasks count in this chat */
    activeTasksCount?: number;
    /** Effective IANA timezone for this chat (chat setting or deployment default) */
    chatTimezone?: string;
    summary: ChatSummaryView | null;
    recentAudit: ChatAuditEntry[];
}

export interface ChatSettingsPatch {
    model?: string | null;
    promptAddendum?: string | null;
    promptTemplateIds?: number[] | null;
    promptTemplatesAuto?: boolean;
    paused?: boolean;
    settingsLocked?: boolean;
    toolOverrides?: ToolOverrides | null;
    geminiPriority?: boolean | null;
    thinkingEffort?: ThinkingEffort | null;
    richReplies?: boolean;
    notepadReadOnly?: boolean;
    timezone?: string | null;
    expectedUpdatedAt?: string;
}

export interface ChatSettingsResponse {
    settings: ChatSettings;
    effectiveModel: string;
    tools: ToolGroupEntry[];
    thinkingEffortView: ThinkingEffortView;
}

export interface GlobalSettingsResponse {
    defaultModel: string;
    source: 'panel' | 'env';
    defaultGeminiPriority: boolean;
    keepVideosInContext: boolean;
}

export interface GlobalSettingsPatch {
    defaultModel?: string | null;
    defaultGeminiPriority?: boolean;
    keepVideosInContext?: boolean;
}

export interface AuditEntry extends ChatAuditEntry {
    scope: string;
}

export interface AuditResponse {
    entries: AuditEntry[];
    nextBeforeId: number | null;
}
