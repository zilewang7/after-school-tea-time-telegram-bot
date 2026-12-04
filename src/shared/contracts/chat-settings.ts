/**
 * Canonical per-chat setting keys shared by settings rules, PATCH body parsing,
 * audit formatting, and the Mini App settings form.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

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
] as const;

export type ChatSettingKey = (typeof CHAT_SETTING_KEYS)[number];

const CHAT_SETTING_KEY_SET: ReadonlySet<string> = new Set(CHAT_SETTING_KEYS);

export const isChatSettingKey = (key: string): key is ChatSettingKey => CHAT_SETTING_KEY_SET.has(key);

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
};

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
