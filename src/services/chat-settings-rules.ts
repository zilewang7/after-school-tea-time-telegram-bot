/**
 * Pure rules of a chat settings change: who may change what, how each value is
 * normalized and validated, and which keys actually change. No I/O, so the
 * service only persists what this decides.
 */
import {
    canonicalToolOverridesJson,
    normalizeToolOverrides,
    toolOverridesEqual,
    type ToolOverrides,
} from './tool-overrides.js';
import { normalizeThinkingEffort, type ThinkingEffortValue } from './thinking-effort-values.js';
import { isImageOutputModel } from '../ai/model-kinds.js';
import { countCodePoints } from '../shared/code-points.js';
import {
    CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS,
    PROMPT_ADDENDUM_MAX_CODE_POINTS,
    normalizePromptAddendum,
} from '../shared/contracts/addendum.js';
import {
    CHAT_SETTING_KEYS,
    CHAT_SETTING_V2_KEYS,
    CHAT_TIMEZONE_MAX_LENGTH,
    GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE,
    IMAGE_MODEL_NOT_CHAT_MESSAGE,
    MODEL_ID_MAX_LENGTH,
    type ChatSettingKey,
    type ChatSettingKeyV2,
} from '../shared/contracts/chat-settings.js';
import { isValidTimeZone } from './scheduler-cron.js';
import {
    canonicalTemplateIdListJson,
    normalizeTemplateIdList,
    templateIdListEqual,
} from './prompt-template-ids.js';

export {
    CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS,
    CHAT_SETTING_KEYS,
    CHAT_SETTING_V2_KEYS,
    GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE,
    IMAGE_MODEL_NOT_CHAT_MESSAGE,
    MODEL_ID_MAX_LENGTH,
    PROMPT_ADDENDUM_MAX_CODE_POINTS,
    countCodePoints,
    normalizePromptAddendum,
    type ChatSettingKey,
    type ChatSettingKeyV2,
};

export interface ChatSettingsPatch {
    /** null = follow the global default */
    model?: string | null;
    /**
     * Manually enabled prompt templates: ascending unique ids, at most
     * `MAX_TEMPLATE_SELECTIONS`; null = none. Manually enabled templates always
     * load, whatever the reply model matches (a private one only in a private
     * chat).
     */
    promptTemplateIds?: number[] | null;
    /**
     * Per-chat auto-load switch: on top of the manual list, load the visible
     * templates whose loading rule matches the reply model (design 2026-1119-1740
     * §变更1/2: a template with no rule never loads automatically).
     */
    promptTemplatesAuto?: boolean;
    /** null or blank = none */
    promptAddendum?: string | null;
    paused?: boolean;
    /** Owner only */
    settingsLocked?: boolean;
    /** Per-chat tool switches; null = every group follows the env. Only the owner may touch `sms` */
    toolOverrides?: ToolOverrides | null;
    /**
     * Priority PayGo for Gemini; null = follow the global switch. Owner only;
     * true only where it can take effect (global on, or a TOOL_CHAT_IDS chat)
     */
    geminiPriority?: boolean | null;
    /**
     * Thinking level; null = the model default, 'off' = thinking off, else a
     * graded effort. A free string here (like model): the rules narrow it to
     * the closed set.
     */
    thinkingEffort?: string | null;
    /**
     * Experimental rich replies. Presentation only and free, so the same rule
     * as paused: any member while the chat is unlocked.
     */
    richReplies?: boolean;
    /**
     * Per-chat notepad read-only lock: when true, the model may only read/search
     * the notepad. Same rule as paused/richReplies: any member while unlocked.
     */
    notepadReadOnly?: boolean;
    /**
     * Per-chat IANA timezone (e.g. 'Asia/Shanghai', 'America/New_York'); null = follow deployment default.
     * Used only by scheduler & panel display; never enters buildStaticSystemPrompt().
     */
    timezone?: string | null;
}

/** `conflict`: the caller edited a version that someone else has since replaced */
export type ChatSettingsErrorCode = 'invalid' | 'forbidden' | 'locked' | 'conflict' | 'not_found';

/** The values a patch can change */
export interface ChatSettingValues {
    model: string | null;
    promptAddendum: string | null;
    /** Normalized: ascending unique ids, or null for none */
    promptTemplateIds: number[] | null;
    promptTemplatesAuto: boolean;
    paused: boolean;
    settingsLocked: boolean;
    toolOverrides: ToolOverrides | null;
    geminiPriority: boolean | null;
    thinkingEffort: ThinkingEffortValue | null;
    richReplies: boolean;
    notepadReadOnly: boolean;
    timezone: string | null;
}

/** Who asks, and what the chat allows; the service reads both before the rules run */
export interface PatchContext {
    actorIsOwner: boolean;
    /** Priority PayGo may be switched on here: the global switch is on, or the chat is in TOOL_CHAT_IDS */
    geminiPriorityCanEnable: boolean;
}

export interface ChatSettingChange {
    key: ChatSettingKeyV2;
    /** Audit format: model id / full text / 'true' | 'false' / canonical overrides JSON; null = unset */
    oldValue: string | null;
    newValue: string | null;
}

export type PatchResolution =
    | { kind: 'rejected'; code: ChatSettingsErrorCode; message: string }
    | { kind: 'resolved'; next: ChatSettingValues; changes: readonly ChatSettingChange[] };

type Normalized<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * A model id: any trimmed non-empty string up to 64 characters that is no
 * image model; null = follow global. An image model only serves
 * generate_image and the /pic commands: as the chat model its platform would
 * turn the whole conversation into one image prompt.
 */
export const normalizeModelId = (raw: unknown): Normalized<string | null> => {
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: '模型 id 必须是字符串或 null' };
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: false, message: '模型 id 不能为空' };
    if (countCodePoints(trimmed) > MODEL_ID_MAX_LENGTH) {
        return { ok: false, message: `模型 id 不能超过 ${MODEL_ID_MAX_LENGTH} 个字符` };
    }
    if (isImageOutputModel(trimmed)) return { ok: false, message: IMAGE_MODEL_NOT_CHAT_MESSAGE };
    return { ok: true, value: trimmed };
};

/** Normalize an optional IANA timezone name; null or blank clears back to deployment default */
export const normalizeChatTimeZone = (raw: unknown): Normalized<string | null> => {
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: 'timezone 必须是 IANA 时区字符串或 null' };
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, value: null };
    if (trimmed.length > CHAT_TIMEZONE_MAX_LENGTH || !isValidTimeZone(trimmed)) {
        return { ok: false, message: `无效的 IANA 时区：${trimmed}` };
    }
    return { ok: true, value: trimmed };
};

const normalizeFlag = (raw: unknown, key: ChatSettingKeyV2): Normalized<boolean> =>
    typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false, message: `${key} 必须是布尔值` };

/** A three-state switch: true / false, or null for "not set, follow the global value" */
export const normalizeNullableFlag = (raw: unknown, key: ChatSettingKeyV2): Normalized<boolean | null> =>
    raw === null || typeof raw === 'boolean'
        ? { ok: true, value: raw }
        : { ok: false, message: `${key} 必须是布尔值或 null` };

/** 'true' / 'false', and NULL for an unset three-state switch (never the text 'null') */
const nullableFlagAuditText = (value: boolean | null): string | null => (value === null ? null : String(value));

const unchanged = <T>(value: T): Normalized<T> => ({ ok: true, value });

/** Every key's audit text: booleans as 'true' / 'false', overrides as canonical JSON */
const auditValuesOf = (values: ChatSettingValues): Record<ChatSettingKeyV2, string | null> => ({
    model: values.model,
    promptAddendum: values.promptAddendum,
    promptTemplateIds: canonicalTemplateIdListJson(values.promptTemplateIds),
    promptTemplatesAuto: String(values.promptTemplatesAuto),
    paused: String(values.paused),
    settingsLocked: String(values.settingsLocked),
    toolOverrides: canonicalToolOverridesJson(values.toolOverrides),
    geminiPriority: nullableFlagAuditText(values.geminiPriority),
    thinkingEffort: values.thinkingEffort,
    richReplies: String(values.richReplies),
    notepadReadOnly: String(values.notepadReadOnly),
    timezone: values.timezone,
});

/** Whether one key's value actually changes (overrides compare as canonical JSON) */
const CHANGED: Record<ChatSettingKeyV2, (current: ChatSettingValues, next: ChatSettingValues) => boolean> = {
    model: (current, next) => current.model !== next.model,
    promptAddendum: (current, next) => current.promptAddendum !== next.promptAddendum,
    promptTemplateIds: (current, next) => !templateIdListEqual(current.promptTemplateIds, next.promptTemplateIds),
    promptTemplatesAuto: (current, next) => current.promptTemplatesAuto !== next.promptTemplatesAuto,
    paused: (current, next) => current.paused !== next.paused,
    settingsLocked: (current, next) => current.settingsLocked !== next.settingsLocked,
    toolOverrides: (current, next) => !toolOverridesEqual(current.toolOverrides, next.toolOverrides),
    geminiPriority: (current, next) => current.geminiPriority !== next.geminiPriority,
    thinkingEffort: (current, next) => current.thinkingEffort !== next.thinkingEffort,
    richReplies: (current, next) => current.richReplies !== next.richReplies,
    notepadReadOnly: (current, next) => current.notepadReadOnly !== next.notepadReadOnly,
    timezone: (current, next) => current.timezone !== next.timezone,
};

/** Normalize every key present in the patch; absent keys keep `current`. The first bad value wins */
const applyPatchValues = (current: ChatSettingValues, patch: ChatSettingsPatch): Normalized<ChatSettingValues> => {
    const model = patch.model === undefined ? unchanged(current.model) : normalizeModelId(patch.model);
    if (!model.ok) return model;
    const promptAddendum = patch.promptAddendum === undefined
        ? unchanged(current.promptAddendum)
        : normalizePromptAddendum(patch.promptAddendum);
    if (!promptAddendum.ok) return promptAddendum;
    const promptTemplateIds = patch.promptTemplateIds === undefined
        ? unchanged(current.promptTemplateIds)
        : normalizeTemplateIdList(patch.promptTemplateIds);
    if (!promptTemplateIds.ok) return promptTemplateIds;
    const promptTemplatesAuto = patch.promptTemplatesAuto === undefined
        ? unchanged(current.promptTemplatesAuto)
        : normalizeFlag(patch.promptTemplatesAuto, 'promptTemplatesAuto');
    if (!promptTemplatesAuto.ok) return promptTemplatesAuto;
    const paused = patch.paused === undefined ? unchanged(current.paused) : normalizeFlag(patch.paused, 'paused');
    if (!paused.ok) return paused;
    const settingsLocked = patch.settingsLocked === undefined
        ? unchanged(current.settingsLocked)
        : normalizeFlag(patch.settingsLocked, 'settingsLocked');
    if (!settingsLocked.ok) return settingsLocked;
    const toolOverrides = patch.toolOverrides === undefined
        ? unchanged(current.toolOverrides)
        : normalizeToolOverrides(patch.toolOverrides);
    if (!toolOverrides.ok) return toolOverrides;
    const geminiPriority = patch.geminiPriority === undefined
        ? unchanged(current.geminiPriority)
        : normalizeNullableFlag(patch.geminiPriority, 'geminiPriority');
    if (!geminiPriority.ok) return geminiPriority;
    const thinkingEffort = patch.thinkingEffort === undefined
        ? unchanged(current.thinkingEffort)
        : normalizeThinkingEffort(patch.thinkingEffort);
    if (!thinkingEffort.ok) return thinkingEffort;
    const richReplies = patch.richReplies === undefined
        ? unchanged(current.richReplies)
        : normalizeFlag(patch.richReplies, 'richReplies');
    if (!richReplies.ok) return richReplies;
    const notepadReadOnly = patch.notepadReadOnly === undefined
        ? unchanged(current.notepadReadOnly)
        : normalizeFlag(patch.notepadReadOnly, 'notepadReadOnly');
    if (!notepadReadOnly.ok) return notepadReadOnly;
    const timezone = patch.timezone === undefined
        ? unchanged(current.timezone)
        : normalizeChatTimeZone(patch.timezone);
    if (!timezone.ok) return timezone;
    return {
        ok: true,
        value: {
            model: model.value,
            promptAddendum: promptAddendum.value,
            promptTemplateIds: promptTemplateIds.value,
            promptTemplatesAuto: promptTemplatesAuto.value,
            paused: paused.value,
            settingsLocked: settingsLocked.value,
            toolOverrides: toolOverrides.value,
            geminiPriority: geminiPriority.value,
            thinkingEffort: thinkingEffort.value,
            richReplies: richReplies.value,
            notepadReadOnly: notepadReadOnly.value,
            timezone: timezone.value,
        },
    };
};

/** The SMS switch sends a real SMS to the owner, so only the owner may change it */
const smsChanged = (current: ToolOverrides | null, next: ToolOverrides | null): boolean =>
    (current?.sms ?? null) !== (next?.sms ?? null);

/**
 * Decide a patch against the current values. Checks run in this order:
 * 1. the chat is locked and the actor is not the owner → locked (before any
 *    value is looked at);
 * 2. a non-owner touches settingsLocked → forbidden;
 * 3. a value is malformed → invalid;
 * 4. a non-owner changes the sms switch → forbidden;
 * 5. a non-owner changes the Priority PayGo switch → forbidden;
 * 6. the Priority PayGo switch changes to on where it cannot take effect → forbidden.
 * Keys whose normalized value equals the current one are not changes, so a
 * stored "on" the global switch no longer allows does not block other keys.
 */
export const resolveChatSettingsPatch = (
    current: ChatSettingValues,
    patch: ChatSettingsPatch,
    context: PatchContext
): PatchResolution => {
    const { actorIsOwner } = context;
    if (current.settingsLocked && !actorIsOwner) {
        return { kind: 'rejected', code: 'locked', message: '本聊天的设置已被机主锁定' };
    }
    if (patch.settingsLocked !== undefined && !actorIsOwner) {
        return { kind: 'rejected', code: 'forbidden', message: '只有机主可以锁定或解锁本聊天的设置' };
    }
    const applied = applyPatchValues(current, patch);
    if (!applied.ok) return { kind: 'rejected', code: 'invalid', message: applied.message };

    const next = applied.value;
    if (!actorIsOwner && smsChanged(current.toolOverrides, next.toolOverrides)) {
        return { kind: 'rejected', code: 'forbidden', message: '只有机主可以开关本聊天的短信工具' };
    }
    // Priority PayGo is billed to the owner at 1.8 times the standard price
    const priorityChanged = CHANGED.geminiPriority(current, next);
    if (!actorIsOwner && priorityChanged) {
        return { kind: 'rejected', code: 'forbidden', message: '只有机主可以开关本聊天的 Priority PayGo' };
    }
    if (priorityChanged && next.geminiPriority === true && !context.geminiPriorityCanEnable) {
        return { kind: 'rejected', code: 'forbidden', message: GEMINI_PRIORITY_NOT_ALLOWED_MESSAGE };
    }

    const oldValues = auditValuesOf(current);
    const newValues = auditValuesOf(next);
    const changes = CHAT_SETTING_V2_KEYS
        .filter((key) => CHANGED[key](current, next))
        .map((key) => ({ key, oldValue: oldValues[key], newValue: newValues[key] }));
    return { kind: 'resolved', next, changes };
};
