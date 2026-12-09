import {
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    TOOL_GROUP_ORDER,
    thinkingEffortLabel,
    toolGroupLabelOf,
    type ChatSettings,
    type ChatSettingsPatch,
    type ModelCatalogEntryView,
    type ThinkingEffort,
    type ThinkingEffortView,
    type ToolGroupEntry,
    type ToolGroupKey,
    type ToolOverrides,
    type ToolStatsRow,
} from '../../contracts';
import { resolveDraftThinkingEffortView } from './thinking-effort-resolver';

export interface PipelinePreset {
    readonly id: string;
    readonly label: string;
    readonly description: string;
    readonly model: string | null;
    readonly thinkingEffort: ThinkingEffort | null;
}

export type PipelineDiffSign = '+' | '−' | '~';

export interface PipelineDiffRow {
    readonly key: string;
    readonly sign: PipelineDiffSign;
    readonly label: string;
    readonly change: string;
}

export interface PipelineDiffSummary {
    readonly plus: number;
    readonly minus: number;
    readonly tilde: number;
    readonly total: number;
    readonly rows: readonly PipelineDiffRow[];
}

export type ToolTileVisualState =
    | 'follow-on'
    | 'follow-off'
    | 'override-on'
    | 'override-off'
    | 'restricted'
    | 'owner-only'
    | 'draft-on'
    | 'draft-off'
    | 'draft-reset';

export interface ToolTilePresentation {
    readonly visualState: ToolTileVisualState;
    readonly effectiveEnabled: boolean;
    readonly draftOverride: boolean | null;
    readonly changed: boolean;
    readonly locked: boolean;
    readonly stateLabel: string;
    readonly reasonText: string | null;
}

const effortDisplayText = (effort: ThinkingEffort | null): string => {
    if (effort === null) return THINKING_EFFORT_DEFAULT_LABEL;
    if (effort === THINKING_EFFORT_OFF) return THINKING_EFFORT_OFF_LABEL;
    return thinkingEffortLabel(effort);
};

const priorityDisplayText = (value: boolean | null): string => {
    if (value === null) return '跟随全局';
    return value ? '开' : '关';
};

/**
 * Sum 7-day tool calls per ToolGroupKey by matching tool names in `group.tools`
 * against `stats.tools` returned from `GET /api/stats?chatId=...&range=7d`.
 */
export const buildToolUsage7dMap = (
    groups: readonly ToolGroupEntry[],
    toolStats: readonly ToolStatsRow[] | undefined
): ReadonlyMap<ToolGroupKey, number> => {
    const result = new Map<ToolGroupKey, number>();
    if (toolStats === undefined || toolStats.length === 0) return result;
    const callsByToolName = new Map<string, number>();
    for (const row of toolStats) {
        callsByToolName.set(row.name, (callsByToolName.get(row.name) ?? 0) + row.calls);
    }
    for (const group of groups) {
        let sum = 0;
        for (const toolName of group.tools) {
            sum += callsByToolName.get(toolName) ?? 0;
        }
        result.set(group.key, sum);
    }
    return result;
};

/**
 * Compute visual & semantic state of a single tool tile in the Capability Pipeline
 * across the 4 contract states (`follow-env` / `override` / `restricted` / `reason`)
 * plus unsaved draft deltas.
 */
export const resolveToolTilePresentation = (
    group: ToolGroupEntry,
    draftOverrides: ToolOverrides | null,
    isOwner: boolean
): ToolTilePresentation => {
    const smsOwnerOnly = group.key === 'sms' && !isOwner;
    const locked = group.blocked || smsOwnerOnly;
    const draftOverride = draftOverrides?.[group.key] ?? null;
    const effectiveEnabled = group.blocked ? false : (draftOverride ?? group.defaultEnabled);
    const liveOverride = group.override;
    const changed = !locked && draftOverride !== liveOverride;

    if (group.blocked) {
        return {
            visualState: 'restricted',
            effectiveEnabled: false,
            draftOverride: null,
            changed: false,
            locked: true,
            stateLabel: '受限 · 服务端限制',
            reasonText: group.reason,
        };
    }

    if (smsOwnerOnly) {
        return {
            visualState: 'owner-only',
            effectiveEnabled: group.enabled,
            draftOverride: liveOverride,
            changed: false,
            locked: true,
            stateLabel: group.enabled ? '开 · 仅机主可改' : '关 · 仅机主可改',
            reasonText: group.reason ?? '短信工具仅机主可开关',
        };
    }

    if (changed) {
        if (draftOverride === null) {
            return {
                visualState: 'draft-reset',
                effectiveEnabled,
                draftOverride,
                changed: true,
                locked: false,
                stateLabel: `草稿 · 恢复跟随环境（${effectiveEnabled ? '开' : '关'}）`,
                reasonText: group.reason,
            };
        }
        return {
            visualState: effectiveEnabled ? 'draft-on' : 'draft-off',
            effectiveEnabled,
            draftOverride,
            changed: true,
            locked: false,
            stateLabel: effectiveEnabled ? '草稿 · 将开启' : '草稿 · 将关闭',
            reasonText: group.reason,
        };
    }

    if (draftOverride !== null) {
        return {
            visualState: effectiveEnabled ? 'override-on' : 'override-off',
            effectiveEnabled,
            draftOverride,
            changed: false,
            locked: false,
            stateLabel: effectiveEnabled ? '开 · 面板覆盖' : '关 · 面板覆盖',
            reasonText: group.reason,
        };
    }

    return {
        visualState: effectiveEnabled ? 'follow-on' : 'follow-off',
        effectiveEnabled,
        draftOverride: null,
        changed: false,
        locked: false,
        stateLabel: effectiveEnabled ? '开 · 跟随环境' : '关 · 跟随环境',
        reasonText: group.reason,
    };
};

const pickSupportedEffort = (
    targetModel: string,
    preferred: readonly (ThinkingEffort | null)[],
    savedEffectiveModel: string,
    serverView: ThinkingEffortView,
    catalogModels: readonly ModelCatalogEntryView[] | undefined
): ThinkingEffort | null => {
    const resolved = resolveDraftThinkingEffortView({
        draftEffectiveModel: targetModel,
        savedEffectiveModel,
        serverView,
        choice: null,
        catalogModels,
    }).view;
    const supportedValues = new Set<ThinkingEffort>(resolved.options.map((opt) => opt.value));
    for (const candidate of preferred) {
        if (candidate === null) return null;
        if (candidate === THINKING_EFFORT_OFF && resolved.toggle) return THINKING_EFFORT_OFF;
        if (candidate !== THINKING_EFFORT_OFF && resolved.supported && supportedValues.has(candidate)) {
            return candidate;
        }
    }
    return null;
};

/**
 * Derive safe Capability Pipeline presets purely from the live available `models`
 * list and dynamic `reasoning.efforts` capabilities (never hardcodes unavailable IDs).
 */
export const buildPipelinePresets = (params: {
    readonly models: readonly string[];
    readonly globalDefaultModel: string;
    readonly savedEffectiveModel: string;
    readonly serverThinkingView: ThinkingEffortView;
    readonly catalogModels: readonly ModelCatalogEntryView[] | undefined;
}): readonly PipelinePreset[] => {
    const { models, globalDefaultModel, savedEffectiveModel, serverThinkingView, catalogModels } = params;
    const findModel = (predicates: readonly ((lowerId: string) => boolean)[]): string | null => {
        for (const predicate of predicates) {
            const matched = models.find((id) => predicate(id.toLowerCase()));
            if (matched !== undefined) return matched;
        }
        return null;
    };

    const dailyModel =
        findModel([
            (id) => id.includes('sonnet'),
            (id) => id.includes('gemini') && !id.includes('flash') && !id.includes('banana'),
            (id) => id.includes('gpt') && !id.includes('mini'),
        ]) ?? globalDefaultModel;

    const deepModel = findModel([
        (id) => id.includes('opus'),
        (id) => id.includes('pro') && !id.includes('flash'),
        (id) => id.includes('gpt-5') || id.includes('gpt-6') || id.includes('o3'),
        (id) => id.includes('reasoner'),
    ]);

    const economyModel = findModel([
        (id) => id.includes('flash'),
        (id) => id.includes('deepseek') && !id.includes('reasoner'),
        (id) => id.includes('mini') || id.includes('haiku'),
    ]);

    const presets: PipelinePreset[] = [
        {
            id: 'daily',
            label: '日常闲聊',
            description: `${dailyModel} · 均衡响应`,
            model: dailyModel === globalDefaultModel ? null : dailyModel,
            thinkingEffort: pickSupportedEffort(
                dailyModel,
                ['medium', 'low', null],
                savedEffectiveModel,
                serverThinkingView,
                catalogModels
            ),
        },
    ];

    if (deepModel !== null) {
        presets.push({
            id: 'deep',
            label: '深度研究',
            description: `${deepModel} · 高档思考`,
            model: deepModel,
            thinkingEffort: pickSupportedEffort(
                deepModel,
                ['high', 'max', 'xhigh', null],
                savedEffectiveModel,
                serverThinkingView,
                catalogModels
            ),
        });
    }

    if (economyModel !== null && economyModel !== deepModel) {
        presets.push({
            id: 'economy',
            label: '省钱模式',
            description: `${economyModel} · 快速轻量`,
            model: economyModel,
            thinkingEffort: pickSupportedEffort(
                economyModel,
                [THINKING_EFFORT_OFF, 'minimal', 'low', null],
                savedEffectiveModel,
                serverThinkingView,
                catalogModels
            ),
        });
    }

    presets.push({
        id: 'follow-global',
        label: '跟随全局默认',
        description: `${globalDefaultModel} · 模型默认`,
        model: null,
        thinkingEffort: null,
    });

    return presets;
};

/**
 * Compute live `+plus / −minus / ~tilde` counts and mono diff rows comparing the
 * unsaved Capability Pipeline draft patch against the live server configuration.
 */
export const computePipelineDiffSummary = (params: {
    readonly saved: ChatSettings;
    readonly patch: Omit<ChatSettingsPatch, 'expectedUpdatedAt'>;
    readonly globalDefaultModel: string;
    readonly tools: readonly ToolGroupEntry[];
    readonly defaultTimezone: string;
}): PipelineDiffSummary => {
    const { saved, patch, globalDefaultModel, tools, defaultTimezone } = params;
    const rows: PipelineDiffRow[] = [];
    let plus = 0;
    let minus = 0;
    let tilde = 0;

    if (patch.paused !== undefined) {
        tilde += 1;
        rows.push({
            key: 'paused',
            sign: '~',
            label: '暂停本群回复',
            change: `${saved.paused ? '开' : '关'} → ${patch.paused ? '开' : '关'}`,
        });
    }

    if (patch.model !== undefined) {
        tilde += 1;
        const fromModel = saved.model ?? `全局默认 (${globalDefaultModel})`;
        const toModel = patch.model ?? `全局默认 (${globalDefaultModel})`;
        rows.push({
            key: 'model',
            sign: '~',
            label: '模型',
            change: `${fromModel} → ${toModel}`,
        });
    }

    if (patch.thinkingEffort !== undefined) {
        tilde += 1;
        rows.push({
            key: 'thinkingEffort',
            sign: '~',
            label: '思考等级',
            change: `${effortDisplayText(saved.thinkingEffort)} → ${effortDisplayText(patch.thinkingEffort)}`,
        });
    }

    if (patch.geminiPriority !== undefined) {
        tilde += 1;
        rows.push({
            key: 'geminiPriority',
            sign: '~',
            label: 'Priority PayGo',
            change: `${priorityDisplayText(saved.geminiPriority)} → ${priorityDisplayText(patch.geminiPriority)}`,
        });
    }

    if (patch.promptAddendum !== undefined) {
        const hadText = saved.promptAddendum !== null && saved.promptAddendum !== '';
        const hasText = patch.promptAddendum !== null && patch.promptAddendum !== '';
        const sign: PipelineDiffSign = !hadText && hasText ? '+' : hadText && !hasText ? '−' : '~';
        if (sign === '+') plus += 1;
        else if (sign === '−') minus += 1;
        else tilde += 1;
        rows.push({
            key: 'promptAddendum',
            sign,
            label: '附加提示词',
            change: hasText ? `更新（${Array.from(patch.promptAddendum ?? '').length} 字）` : '清空',
        });
    }

    if (patch.promptTemplateIds !== undefined) {
        tilde += 1;
        const fromCount = saved.promptTemplateIds?.length ?? 0;
        const toCount = patch.promptTemplateIds?.length ?? 0;
        rows.push({
            key: 'promptTemplateIds',
            sign: '~',
            label: '手动模板',
            change: `${fromCount} 个 → ${toCount} 个`,
        });
    }

    if (patch.promptTemplatesAuto !== undefined) {
        tilde += 1;
        rows.push({
            key: 'promptTemplatesAuto',
            sign: '~',
            label: '自动加载模板',
            change: `${saved.promptTemplatesAuto ? '开' : '关'} → ${patch.promptTemplatesAuto ? '开' : '关'}`,
        });
    }

    if (patch.toolOverrides !== undefined) {
        const toolByKey = new Map<ToolGroupKey, ToolGroupEntry>();
        for (const entry of tools) {
            toolByKey.set(entry.key, entry);
        }
        for (const key of TOOL_GROUP_ORDER) {
            const entry = toolByKey.get(key);
            if (entry === undefined) continue;
            const prevOverride = saved.toolOverrides?.[key] ?? null;
            const nextOverride = patch.toolOverrides?.[key] ?? null;
            if (prevOverride === nextOverride) continue;
            const prevEffective = entry.blocked ? false : (prevOverride ?? entry.defaultEnabled);
            const nextEffective = entry.blocked ? false : (nextOverride ?? entry.defaultEnabled);
            let sign: PipelineDiffSign = '~';
            if (nextEffective && !prevEffective) {
                sign = '+';
                plus += 1;
            } else if (!nextEffective && prevEffective) {
                sign = '−';
                minus += 1;
            } else {
                tilde += 1;
            }
            const nextDesc =
                nextOverride === null
                    ? `跟随环境（${nextEffective ? '开' : '关'}）`
                    : nextOverride
                      ? '开（覆写）'
                      : '关（覆写）';
            rows.push({
                key: `toolOverrides.${key}`,
                sign,
                label: toolGroupLabelOf(key),
                change: `${prevEffective ? '开' : '关'} → ${nextDesc}`,
            });
        }
    }

    if (patch.richReplies !== undefined) {
        tilde += 1;
        rows.push({
            key: 'richReplies',
            sign: '~',
            label: '富文本回复',
            change: `${saved.richReplies ? '开' : '关'} → ${patch.richReplies ? '开' : '关'}`,
        });
    }

    if (patch.timezone !== undefined) {
        tilde += 1;
        rows.push({
            key: 'timezone',
            sign: '~',
            label: '群时区',
            change: `${saved.timezone ?? defaultTimezone} → ${patch.timezone ?? defaultTimezone}`,
        });
    }

    if (patch.notepadReadOnly !== undefined) {
        tilde += 1;
        rows.push({
            key: 'notepadReadOnly',
            sign: '~',
            label: '小本本只读',
            change: `${saved.notepadReadOnly ? '开' : '关'} → ${patch.notepadReadOnly ? '开' : '关'}`,
        });
    }

    if (patch.settingsLocked !== undefined) {
        tilde += 1;
        rows.push({
            key: 'settingsLocked',
            sign: '~',
            label: '锁定设置',
            change: `${saved.settingsLocked ? '开' : '关'} → ${patch.settingsLocked ? '开' : '关'}`,
        });
    }

    return {
        plus,
        minus,
        tilde,
        total: plus + minus + tilde,
        rows,
    };
};
