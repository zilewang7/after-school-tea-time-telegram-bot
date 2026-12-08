/**
 * Canonical per-chat tool switch groups shared by the backend and Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies so both `src/` and
 * `webapp/src/` import from this single source of truth. Adding a key to
 * `TOOL_GROUP_KEYS` enforces compile-time completeness on labels, hints,
 * domain grouping, and any exhaustive consumers.
 */

export const TOOL_GROUP_KEYS = [
    'sms',
    'image',
    'imageSearch',
    'imageFetch',
    'imageReverseSearch',
    'sticker',
    'file',
    'history',
    'harnessIssues',
    // Phase 0 gray: the whole widget pair is one switch
    'widget',
    // New groups are appended, never inserted: this order is the canonical
    // JSON/audit order, and stored overrides of older key sets stay valid
    'workspace',
    // Free per-chat reaction tool: on everywhere unless the panel turns it off
    'reaction',
    // On-demand repository skill catalog and load_skill tool
    'skills',
    // Per-chat long-term model notepad
    'notepad',
    // Scheduled reminders, delayed replies and recurring tasks
    'scheduler',
] as const;

export type ToolGroupKey = (typeof TOOL_GROUP_KEYS)[number];

/** Risk-prioritized business domain grouping for the Mini App tools matrix */
export const TOOL_GROUP_DOMAINS = [
    'high_risk_cost',
    'media_search',
    'memory_schedule',
    'delivery_ops',
] as const;

export type ToolGroupDomain = (typeof TOOL_GROUP_DOMAINS)[number];

export const TOOL_GROUP_DOMAIN_LABELS: Readonly<Record<ToolGroupDomain, string>> = {
    high_risk_cost: '高费与敏感',
    media_search: '媒体与网络检索',
    memory_schedule: '记忆、工作区与定时',
    delivery_ops: '表达、交付与运维',
};

export const TOOL_GROUP_DOMAIN_BY_KEY: Readonly<Record<ToolGroupKey, ToolGroupDomain>> = {
    sms: 'high_risk_cost',
    image: 'high_risk_cost',
    imageSearch: 'media_search',
    imageFetch: 'media_search',
    imageReverseSearch: 'media_search',
    history: 'media_search',
    notepad: 'memory_schedule',
    workspace: 'memory_schedule',
    scheduler: 'memory_schedule',
    skills: 'memory_schedule',
    widget: 'delivery_ops',
    sticker: 'delivery_ops',
    file: 'delivery_ops',
    reaction: 'delivery_ops',
    harnessIssues: 'delivery_ops',
};

export const toolGroupDomainOf = (key: ToolGroupKey): ToolGroupDomain => TOOL_GROUP_DOMAIN_BY_KEY[key];

/** true = on for this chat, false = off, missing key = follow the env whitelist */
export type ToolOverrides = Partial<Record<ToolGroupKey, boolean>>;

/** Canonical display and serialization order of tool groups */
export const TOOL_GROUP_ORDER: readonly ToolGroupKey[] = TOOL_GROUP_KEYS;

const TOOL_GROUP_KEY_SET: ReadonlySet<string> = new Set(TOOL_GROUP_KEYS);

export const isToolGroupKey = (key: string): key is ToolGroupKey => TOOL_GROUP_KEY_SET.has(key);

/** Chinese display label of every tool group */
export const TOOL_GROUP_LABELS: Readonly<Record<ToolGroupKey, string>> = {
    sms: '发送短信',
    image: '生成图片',
    imageSearch: '搜索网络图片',
    imageFetch: '读取图片',
    imageReverseSearch: '以图搜图',
    sticker: '发送贴纸',
    file: '发送文件',
    history: '历史检索',
    harnessIssues: 'Issue 工具',
    widget: '聊天卡片',
    workspace: '工作区',
    reaction: '消息 reaction',
    skills: '技能规范',
    notepad: '小本本',
    scheduler: '定时任务',
};

/** What each group does that the owner may care about; shown under the panel row */
export const TOOL_GROUP_HINTS: Readonly<Record<ToolGroupKey, string>> = {
    sms: '开启后本聊天成员可让 bot 给机主发短信',
    image: '开启后本聊天可以画图并发送，会产生模型费用',
    imageSearch: '开启后本聊天可以搜索网络图片并发送',
    imageFetch: '开启后本聊天可以让模型拉取图片链接查看原图',
    imageReverseSearch: '开启后本聊天可以用图片搜索来源（Yandex，二次元补充 SauceNAO）',
    sticker: '开启后本聊天可以发贴纸包里的贴纸',
    file: '开启后本聊天可以把长文本写成文件发出',
    history: '开启后本聊天可以检索 luoxu 的历史归档',
    harnessIssues: '开启后模型可以把使用中遇到的问题记成 issue',
    widget: '开启后模型可在回复里附一张 A2UI/HTML 卡片（群聊会发一条带预览的 Mini App 链接）',
    workspace: '开启后模型可以在本会话的草稿区里写、读、改、删文件，7 天未使用自动清理',
    reaction: '开启后模型可以给本聊天里的消息点一个 emoji reaction',
    skills: '开启后模型可按需加载仓库内的工具使用规范（仅在存在可用技能时生效）',
    notepad: '开启后模型可以读写本聊天的长期备忘小本本（按聊天隔离）',
    scheduler: '开启后模型可在指定时间发送提醒、延迟回复或周期任务（支持回复指定消息与 @ 成员）',
};

export const toolGroupLabelOf = (key: ToolGroupKey): string => TOOL_GROUP_LABELS[key];

export const toolGroupHintOf = (key: ToolGroupKey): string | null => {
    const hint = TOOL_GROUP_HINTS[key];
    return hint === '' ? null : hint;
};

export type ToolOverridesNormalization =
    | { readonly ok: true; readonly value: ToolOverrides | null }
    | { readonly ok: false; readonly message: string };

/** Fixed key order, so stored JSON and audit text are canonical */
export const orderToolOverrides = (overrides: ToolOverrides): ToolOverrides => {
    const ordered: ToolOverrides = {};
    for (const key of TOOL_GROUP_KEYS) {
        const value = overrides[key];
        if (value !== undefined) ordered[key] = value;
    }
    return ordered;
};

/** null or an empty object means "follow the env"; bad shapes are rejected, never dropped */
export const normalizeToolOverrides = (raw: unknown): ToolOverridesNormalization => {
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, message: '工具开关必须是对象或 null' };
    }
    const overrides: ToolOverrides = {};
    let hasAnyKey = false;
    for (const [key, value] of Object.entries(raw)) {
        if (!isToolGroupKey(key)) return { ok: false, message: `未知的工具组：${key}` };
        if (typeof value !== 'boolean') return { ok: false, message: `工具开关 ${key} 必须是布尔值` };
        overrides[key] = value;
        hasAnyKey = true;
    }
    return { ok: true, value: hasAnyKey ? orderToolOverrides(overrides) : null };
};

/** The stored form: canonical JSON, or null when nothing is overridden */
export const canonicalToolOverridesJson = (overrides: ToolOverrides | null): string | null =>
    overrides === null ? null : JSON.stringify(orderToolOverrides(overrides));

export const toolOverridesEqual = (left: ToolOverrides | null, right: ToolOverrides | null): boolean =>
    canonicalToolOverridesJson(left) === canonicalToolOverridesJson(right);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parse canonical audit JSON leniently (drops unknown keys); null when absent or unreadable */
export const parseToolOverridesJson = (text: string | null): ToolOverrides | null => {
    if (text === null) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (!isPlainRecord(parsed)) return null;
    const overrides: ToolOverrides = {};
    for (const key of TOOL_GROUP_ORDER) {
        const value = parsed[key];
        if (typeof value === 'boolean') overrides[key] = value;
    }
    return overrides;
};
