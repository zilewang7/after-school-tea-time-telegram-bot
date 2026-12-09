import {
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    THINKING_EFFORT_ORDER,
    isGradedThinkingEffort,
    thinkingEffortLabel,
    type GradedThinkingEffort,
    type ModelCatalogEntryView,
    type ModelCapabilityReasoning,
    type ThinkingEffort,
    type ThinkingEffortOption,
    type ThinkingEffortView,
} from '../../contracts';

export const THINKING_EFFORT_UNSUPPORTED_HINT = '当前模型不支持思考档位';
export const THINKING_EFFORT_TRADEOFF_HINT = '档位越高，思考越久、回复越慢。';

export interface ThinkingEffortChip {
    readonly value: ThinkingEffort | null;
    readonly label: string;
    readonly disabled: boolean;
}

export interface DraftThinkingEffortResolution {
    readonly view: ThinkingEffortView;
    readonly origin: 'server' | 'catalog' | 'inferred';
}

const toEffortOptions = (efforts: readonly GradedThinkingEffort[]): ThinkingEffortOption[] => {
    const allowed = new Set<GradedThinkingEffort>(efforts);
    return THINKING_EFFORT_ORDER.filter((effort) => allowed.has(effort)).map((effort) => ({
        value: effort,
        label: thinkingEffortLabel(effort),
    }));
};

const buildViewFromReasoning = (
    choice: ThinkingEffort | null,
    reasoning: ModelCapabilityReasoning | undefined
): ThinkingEffortView => {
    const efforts = reasoning?.efforts ?? [];
    const options = toEffortOptions(efforts);
    const supported = reasoning?.supported === true && options.length > 0;
    const toggle = reasoning?.toggle === true;
    return {
        value: choice,
        source: choice === null ? 'model-default' : 'chat',
        effectiveDefault: reasoning?.defaultEffort ?? null,
        enabledDefault: reasoning?.defaultEnabled ?? null,
        toggle,
        options,
        supported,
    };
};

/**
 * Fallback reasoning traits for non-owner users (who cannot query owner-only
 * `/api/model-catalog`) or custom model IDs when previewing an unsaved model draft.
 */
const inferReasoningForModelId = (modelId: string): ModelCapabilityReasoning | undefined => {
    const normalized = modelId.trim().toLowerCase();
    const base = normalized.includes('/') ? (normalized.split('/').at(-1) ?? normalized) : normalized;

    if (base.startsWith('gemini-3')) {
        return {
            supported: true,
            toggle: false,
            efforts: ['minimal', 'low', 'medium', 'high'],
            defaultEffort: 'high',
        };
    }
    if (base.startsWith('gemini-2.5-pro')) {
        return {
            supported: true,
            toggle: false,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
        };
    }
    if (base.startsWith('gemini-2.5-flash')) {
        return {
            supported: true,
            toggle: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
        };
    }
    if (base.startsWith('gpt-5') || base.startsWith('o3') || base.startsWith('o4')) {
        return {
            supported: true,
            toggle: false,
            efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
        };
    }
    if (base.startsWith('claude-opus-4') || base.startsWith('claude-sonnet-4') || base.startsWith('claude-3-7')) {
        return {
            supported: true,
            toggle: true,
            efforts: ['low', 'medium', 'high', 'max'],
            defaultEffort: 'medium',
            defaultEnabled: true,
        };
    }
    if (base.includes('deepseek-reasoner') || base.includes('deepseek-r1')) {
        return { supported: false, toggle: true, defaultEnabled: true };
    }
    if (base.startsWith('grok-3-mini') || base.startsWith('grok-4')) {
        return {
            supported: true,
            toggle: false,
            efforts: ['low', 'high'],
            defaultEffort: 'low',
        };
    }
    return undefined;
};

const findCatalogModel = (
    catalogModels: readonly ModelCatalogEntryView[],
    targetModelId: string
): ModelCatalogEntryView | undefined => {
    const lowerTarget = targetModelId.trim().toLowerCase();
    const exact = catalogModels.find((entry) => entry.id.toLowerCase() === lowerTarget);
    if (exact !== undefined) return exact;
    const strippedTarget = lowerTarget.includes('/') ? (lowerTarget.split('/').at(-1) ?? lowerTarget) : lowerTarget;
    return catalogModels.find((entry) => {
        const lowerId = entry.id.toLowerCase();
        const strippedId = lowerId.includes('/') ? (lowerId.split('/').at(-1) ?? lowerId) : lowerId;
        return strippedId === strippedTarget;
    });
};

const extractCatalogReasoning = (entry: ModelCatalogEntryView): ModelCapabilityReasoning | undefined => {
    if (entry.capabilities.reasoning !== undefined) {
        return entry.capabilities.reasoning;
    }
    const graded = entry.capabilities.reasoningEffort.filter(isGradedThinkingEffort);
    if (graded.length > 0) {
        return { supported: true, efforts: graded };
    }
    return undefined;
};

/**
 * Recompute ThinkingEffortView dynamically whenever the draft model changes.
 * Uses the authoritative server view when matching `savedEffectiveModel`,
 * otherwise resolves against `modelCatalog` (for owners) or family heuristics.
 */
export const resolveDraftThinkingEffortView = (params: {
    readonly draftEffectiveModel: string;
    readonly savedEffectiveModel: string;
    readonly serverView: ThinkingEffortView;
    readonly choice: ThinkingEffort | null;
    readonly catalogModels: readonly ModelCatalogEntryView[] | undefined;
}): DraftThinkingEffortResolution => {
    const { draftEffectiveModel, savedEffectiveModel, serverView, choice, catalogModels } = params;
    if (draftEffectiveModel === savedEffectiveModel) {
        return {
            origin: 'server',
            view: {
                ...serverView,
                value: choice,
                source: choice === null ? 'model-default' : 'chat',
            },
        };
    }

    if (catalogModels !== undefined) {
        const matched = findCatalogModel(catalogModels, draftEffectiveModel);
        if (matched !== undefined) {
            return {
                origin: 'catalog',
                view: buildViewFromReasoning(choice, extractCatalogReasoning(matched)),
            };
        }
    }

    return {
        origin: 'inferred',
        view: buildViewFromReasoning(choice, inferReasoningForModelId(draftEffectiveModel)),
    };
};

export const thinkingEffortUnsupportedOf = (view: ThinkingEffortView): boolean =>
    !view.supported && !view.toggle;

export const thinkingEffortDefaultLabelOf = (view: ThinkingEffortView): string => {
    if (view.effectiveDefault !== null) {
        return `${THINKING_EFFORT_DEFAULT_LABEL}（${thinkingEffortLabel(view.effectiveDefault)}）`;
    }
    if (!view.toggle) return THINKING_EFFORT_DEFAULT_LABEL;
    if (view.enabledDefault === null) return `${THINKING_EFFORT_DEFAULT_LABEL}（由模型决定）`;
    return `${THINKING_EFFORT_DEFAULT_LABEL}（${view.enabledDefault ? '思考开' : '思考关'}）`;
};

export const thinkingEffortChipsOf = (view: ThinkingEffortView): readonly ThinkingEffortChip[] => {
    const chips: ThinkingEffortChip[] = [
        { value: null, label: thinkingEffortDefaultLabelOf(view), disabled: false },
    ];
    for (const option of view.options) {
        chips.push({
            value: option.value,
            label: thinkingEffortLabel(option.value),
            disabled: !view.supported,
        });
    }
    if (view.toggle) {
        chips.push({ value: THINKING_EFFORT_OFF, label: THINKING_EFFORT_OFF_LABEL, disabled: false });
    }
    if (view.value !== null && !chips.some((chip) => chip.value === view.value)) {
        chips.push({
            value: view.value,
            label: `${thinkingEffortLabel(view.value)}（目标模型不支持）`,
            disabled: true,
        });
    }
    return chips;
};

export const thinkingEffortIssueOf = (view: ThinkingEffortView): string | null => {
    if (view.value === null) return null;
    if (view.value === THINKING_EFFORT_OFF) {
        return view.toggle ? null : '目标模型不支持关闭思考';
    }
    const offered = view.supported && view.options.some((option) => option.value === view.value);
    return offered ? null : `目标模型不支持「${thinkingEffortLabel(view.value)}」，保存后可能被裁剪或忽略`;
};
