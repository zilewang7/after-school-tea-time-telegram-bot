import { match, P } from 'ts-pattern';
import {
    CHAT_SETTING_V2_LABELS,
    MODEL_ID_MAX_LENGTH,
    TOOL_GROUP_ORDER,
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    countCodePoints,
    orderToolOverrides,
    parseToolOverridesJson,
    thinkingEffortLabel,
    toolGroupLabelOf,
    toolOverridesEqual,
    type ChatSettingKeyV2,
    type ChatSettings,
    type ChatSettingsPatch,
    type ChatType,
    type ErrorKind,
    type ModelPricingFlag,
    type PricingFlag,
    type PriorityHitCounts,
    type ReplyOutcome,
    type ThinkingEffort,
    type ToolOverrides,
} from '../../contracts';

const CHAT_ID_PATTERN = /^-?\d+$/;
const COUNT_FORMAT = new Intl.NumberFormat('zh-CN');

const CHAT_TYPE_LABELS: Readonly<Record<ChatType, string>> = {
    private: '私聊',
    group: '群',
    supergroup: '超级群',
    channel: '频道',
};

const AUDIT_KEY_LABELS: Readonly<Partial<Record<string, string>>> = {
    ...CHAT_SETTING_V2_LABELS,
    defaultModel: '全局默认模型',
    defaultGeminiPriority: '全局 Priority PayGo',
    keepVideosInContext: '上下文保留视频',
    exclude: '排除消息',
    include: '恢复消息',
    link: '拼接对话',
    create: '新建反馈',
    status: '状态',
    note: '处理备注',
    notepad_upsert: '小本本写入',
    notepad_delete: '删除小本本',
    notepad_clear: '清空小本本',
    notepad_restore: '恢复小本本',
};

const ON_OFF_AUDIT_KEYS = [
    'paused',
    'settingsLocked',
    'richReplies',
    'notepadReadOnly',
    'geminiPriority',
    'defaultGeminiPriority',
    'keepVideosInContext',
    'promptTemplatesAuto',
] as const;

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
    gemini: 'Gemini',
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    deepseek: 'DeepSeek',
    grok: 'Grok',
};

/** Parse a Telegram chat ID route param (negative integers allowed for groups). */
export const parseChatIdParam = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

export interface ChatLabelInput {
    readonly chatId: number;
    readonly type: ChatType | null;
    readonly title: string | null;
    readonly username: string | null;
}

export const chatTypeLabel = (type: ChatType): string => CHAT_TYPE_LABELS[type];

export const chatLabelOf = (chat: ChatLabelInput): string => {
    const base = chat.title ?? `${chat.type === null ? '聊天' : chatTypeLabel(chat.type)} ${chat.chatId}`;
    return chat.username === null || chat.username === '' ? base : `${base} @${chat.username}`;
};

// ---- Model draft helpers --------------------------------------------------

export type ModelDraft =
    | { readonly kind: 'unset' }
    | { readonly kind: 'menu'; readonly id: string }
    | { readonly kind: 'custom'; readonly text: string };

export type ResolvedModel =
    | { readonly ok: true; readonly value: string | null }
    | { readonly ok: false; readonly error: string };

export const modelDraftOf = (value: string | null, models: readonly string[]): ModelDraft => {
    if (value === null) return { kind: 'unset' };
    return models.includes(value) ? { kind: 'menu', id: value } : { kind: 'custom', text: value };
};

export const resolveModelDraft = (draft: ModelDraft): ResolvedModel =>
    match(draft)
        .returnType<ResolvedModel>()
        .with({ kind: 'unset' }, () => ({ ok: true, value: null }))
        .with({ kind: 'menu' }, ({ id }) => ({ ok: true, value: id }))
        .with({ kind: 'custom' }, ({ text }) => {
            const trimmed = text.trim();
            if (trimmed === '') return { ok: false, error: '请填写模型 ID' };
            if (countCodePoints(trimmed) > MODEL_ID_MAX_LENGTH) {
                return { ok: false, error: `模型 ID 最多 ${MODEL_ID_MAX_LENGTH} 个字符` };
            }
            return { ok: true, value: trimmed };
        })
        .exhaustive();

/** Effective model ID corresponding to the current draft, falling back to global default. */
export const effectiveDraftModelOf = (
    resolved: ResolvedModel,
    globalDefaultModel: string,
    fallbackEffectiveModel: string
): string => {
    if (!resolved.ok) return fallbackEffectiveModel;
    return resolved.value ?? globalDefaultModel;
};

// ---- Settings PATCH diff helpers ------------------------------------------

export interface ChatSettingsFormDraft {
    readonly model: ResolvedModel;
    readonly addendumValue: string | null;
    readonly templateIds: readonly number[] | null;
    readonly templatesAuto: boolean;
    readonly paused: boolean;
    readonly settingsLocked: boolean;
    readonly toolOverrides: ToolOverrides | null;
    readonly geminiPriority: boolean | null;
    readonly thinkingEffort: ThinkingEffort | null;
    readonly richReplies: boolean;
    readonly notepadReadOnly: boolean;
    readonly timezone: string | null;
}

const canonicalTemplateIdsOf = (ids: readonly number[]): number[] =>
    Array.from(new Set(ids)).sort((left, right) => left - right);

export const templateIdsValueOf = (ids: readonly number[]): number[] | null => {
    const canonical = canonicalTemplateIdsOf(ids);
    return canonical.length === 0 ? null : canonical;
};

const sameTemplateIds = (
    draftIds: readonly number[] | null,
    savedIds: readonly number[] | null
): boolean => {
    const left = draftIds === null ? [] : canonicalTemplateIdsOf(draftIds);
    const right = savedIds === null ? [] : canonicalTemplateIdsOf(savedIds);
    return left.length === right.length && left.every((id, index) => id === right[index]);
};

const normalizeToolOverridesOrNull = (overrides: ToolOverrides | null): ToolOverrides | null => {
    if (overrides === null) return null;
    const ordered = orderToolOverrides(overrides);
    return Object.keys(ordered).length === 0 ? null : ordered;
};

const FORM_DIFFERS: Readonly<
    Record<ChatSettingKeyV2, (saved: ChatSettings, draft: ChatSettingsFormDraft) => boolean>
> = {
    model: (saved, draft) => draft.model.ok && draft.model.value !== saved.model,
    promptAddendum: (saved, draft) => draft.addendumValue !== saved.promptAddendum,
    promptTemplateIds: (saved, draft) => !sameTemplateIds(draft.templateIds, saved.promptTemplateIds),
    promptTemplatesAuto: (saved, draft) => draft.templatesAuto !== saved.promptTemplatesAuto,
    paused: (saved, draft) => draft.paused !== saved.paused,
    settingsLocked: (saved, draft) => draft.settingsLocked !== saved.settingsLocked,
    toolOverrides: (saved, draft) =>
        !toolOverridesEqual(
            normalizeToolOverridesOrNull(draft.toolOverrides),
            normalizeToolOverridesOrNull(saved.toolOverrides)
        ),
    geminiPriority: (saved, draft) => draft.geminiPriority !== saved.geminiPriority,
    thinkingEffort: (saved, draft) => draft.thinkingEffort !== saved.thinkingEffort,
    richReplies: (saved, draft) => draft.richReplies !== saved.richReplies,
    notepadReadOnly: (saved, draft) => draft.notepadReadOnly !== saved.notepadReadOnly,
    timezone: (saved, draft) => draft.timezone !== (saved.timezone ?? null),
};

/** Build a minimal ChatSettingsPatch containing only modified fields. */
export const changedSettingsOf = (
    saved: ChatSettings,
    draft: ChatSettingsFormDraft
): Omit<ChatSettingsPatch, 'expectedUpdatedAt'> => {
    const patch: Omit<ChatSettingsPatch, 'expectedUpdatedAt'> = {};
    if (FORM_DIFFERS.model(saved, draft) && draft.model.ok) patch.model = draft.model.value;
    if (FORM_DIFFERS.promptAddendum(saved, draft)) patch.promptAddendum = draft.addendumValue;
    if (FORM_DIFFERS.promptTemplateIds(saved, draft)) {
        patch.promptTemplateIds = templateIdsValueOf(draft.templateIds ?? []);
    }
    if (FORM_DIFFERS.promptTemplatesAuto(saved, draft)) patch.promptTemplatesAuto = draft.templatesAuto;
    if (FORM_DIFFERS.paused(saved, draft)) patch.paused = draft.paused;
    if (FORM_DIFFERS.settingsLocked(saved, draft)) patch.settingsLocked = draft.settingsLocked;
    if (FORM_DIFFERS.toolOverrides(saved, draft)) {
        patch.toolOverrides = normalizeToolOverridesOrNull(draft.toolOverrides);
    }
    if (FORM_DIFFERS.geminiPriority(saved, draft)) patch.geminiPriority = draft.geminiPriority;
    if (FORM_DIFFERS.thinkingEffort(saved, draft)) patch.thinkingEffort = draft.thinkingEffort;
    if (FORM_DIFFERS.richReplies(saved, draft)) patch.richReplies = draft.richReplies;
    if (FORM_DIFFERS.notepadReadOnly(saved, draft)) patch.notepadReadOnly = draft.notepadReadOnly;
    if (FORM_DIFFERS.timezone(saved, draft)) patch.timezone = draft.timezone;
    return patch;
};

// ---- Audit value formatters -----------------------------------------------

export const auditKeyLabel = (key: string): string => AUDIT_KEY_LABELS[key] ?? key;

const formatToolOverridesAuditValue = (value: string | null): string => {
    const overrides = parseToolOverridesJson(value);
    if (overrides === null) return '跟随环境配置';
    const parts = TOOL_GROUP_ORDER.flatMap((key) => {
        const state = overrides[key];
        return state === undefined ? [] : [`${toolGroupLabelOf(key)}${state ? '开' : '关'}`];
    });
    return parts.length === 0 ? '跟随环境配置' : parts.join('，');
};

const formatPromptTemplateIdsAuditValue = (json: string): string => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return json;
    }
    if (!Array.isArray(parsed)) return json;
    const ids = parsed.filter((item): item is number => typeof item === 'number');
    return ids.length === 0 ? '无' : ids.map((id) => `#${id}`).join('、');
};

export const formatAuditValue = (key: string, value: string | null): string =>
    match({ key, value })
        .with({ key: 'model', value: P.nullish }, () => '跟随全局默认')
        .with({ key: 'defaultModel', value: P.nullish }, () => '环境变量默认')
        .with({ key: 'geminiPriority', value: P.nullish }, () => '跟随全局')
        .with({ key: 'defaultGeminiPriority', value: P.nullish }, () => '关（未设置）')
        .with({ key: 'keepVideosInContext', value: P.nullish }, () => '开（未设置）')
        .with({ key: 'toolOverrides' }, ({ value: raw }) => formatToolOverridesAuditValue(raw))
        .with({ key: 'promptTemplateIds', value: P.nullish }, () => '无')
        .with({ key: 'promptTemplateIds', value: P.string }, ({ value: raw }) =>
            formatPromptTemplateIdsAuditValue(raw)
        )
        .with({ key: 'thinkingEffort', value: P.nullish }, () => THINKING_EFFORT_DEFAULT_LABEL)
        .with({ key: 'thinkingEffort', value: THINKING_EFFORT_OFF }, () => THINKING_EFFORT_OFF_LABEL)
        .with({ key: 'thinkingEffort', value: P.string }, ({ value: effort }) => thinkingEffortLabel(effort))
        .with({ key: 'timezone', value: P.nullish }, () => '跟随部署默认')
        .with({ value: P.nullish }, () => '（空）')
        .with({ key: P.union(...ON_OFF_AUDIT_KEYS), value: 'true' }, () => '开')
        .with({ key: P.union(...ON_OFF_AUDIT_KEYS), value: 'false' }, () => '关')
        .with({ value: P.string }, ({ value: text }) => text)
        .exhaustive();

// ---- Stats metrics formatters ---------------------------------------------

export const formatCount = (value: number): string => COUNT_FORMAT.format(value);

export const formatUsd = (value: number | null): string => {
    if (value === null) return '—';
    if (value === 0) return '$0';
    if (value < 0.01) return `$${value.toFixed(4)}`;
    if (value < 1) return `$${value.toFixed(3)}`;
    return `$${value.toFixed(2)}`;
};

export const formatRatioPercent = (ratio: number | null, digits = 1): string =>
    ratio === null ? '—' : `${(ratio * 100).toFixed(digits)}%`;

export const formatMs = (ms: number | null): string => {
    if (ms === null) return '—';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes}m ${seconds}s`;
};

export const formatTokens = (value: number | null): string => {
    if (value === null) return '—';
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
    return String(value);
};

export const formatCharsPerSecond = (value: number | null): string =>
    value === null ? '—' : `${value.toFixed(1)} 字/秒`;

export const formatPriceTableVersion = (version: string): string => (version === 'seed' ? '内置' : version);

export const formatBucketLabel = (bucket: string, unit: 'hour' | 'day'): string =>
    unit === 'hour' ? bucket.slice(-5) : bucket.slice(5);

export const platformLabel = (platform: string): string => PLATFORM_LABELS[platform] ?? platform;

const COMMAND_TYPE_LABELS: Readonly<Record<string, string>> = {
    chat: '日常对话',
    scheduled: '定时任务',
    picbanana: 'Banana 生图',
    picgpt: 'GPT 生图',
    picgrok: 'Grok 生图',
    pic: 'ComfyUI 生图',
    vid: 'ComfyUI 生视频',
};

export const commandTypeLabel = (commandType: string): string =>
    COMMAND_TYPE_LABELS[commandType] ?? commandType;

export const outcomeLabel = (outcome: ReplyOutcome): string =>
    match(outcome)
        .with('ok', () => '正常')
        .with('error', () => '错误')
        .with('stopped', () => '已停止')
        .with('empty', () => '空回复')
        .exhaustive();

export const errorKindLabel = (kind: ErrorKind | null): string =>
    match(kind)
        .with(null, () => '未知')
        .with('rate_limit', () => '限流 429')
        .with('timeout', () => '超时')
        .with('network', () => '网络')
        .with('upstream', () => '上游错误')
        .with('content_filter', () => '内容风控')
        .with('pre_request', () => '请求前失败')
        .with('other', () => '其他')
        .exhaustive();

export const pricingLabel = (pricing: PricingFlag | ModelPricingFlag): string =>
    match(pricing)
        .with('priced', () => '已定价')
        .with('subscription', () => '订阅')
        .with('unpriced', () => '未定价')
        .with('no_usage', () => '无用量')
        .with('partial', () => '部分定价')
        .exhaustive();

export const pricingNoteOf = (
    pricing: PricingFlag | ModelPricingFlag,
    priorityAtStandardPrice: boolean
): string =>
    priorityAtStandardPrice ? `${pricingLabel(pricing)} · Priority 轮按标准价估算` : pricingLabel(pricing);

export const priorityHitTextOf = (counts: PriorityHitCounts): string | null =>
    counts.priorityReplies === 0
        ? null
        : `Priority 命中 ${formatCount(counts.priorityHitRounds)} / ${formatCount(counts.priorityRequestedRounds)} 轮（${formatRatioPercent(counts.priorityHitRate)}）`;

export const strayPriorityTextOf = (counts: PriorityHitCounts): string | null =>
    counts.strayPriorityRounds === 0
        ? null
        : `未请求 Priority 却按优先档服务 ${formatCount(counts.strayPriorityRounds)} 轮`;
