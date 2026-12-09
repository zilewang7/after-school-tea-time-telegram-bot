import {
    PROMPT_TEMPLATE_VISIBILITY_LABELS,
    TEMPLATE_CONTENT_MAX_CODE_POINTS,
    TEMPLATE_NAME_MAX_CODE_POINTS,
    TEMPLATE_SORT_ORDER_MAX,
    modelMatchesPattern,
    normalizeLineEndings,
    normalizeModelPatterns,
    normalizeSortOrder,
    normalizeTemplateContent,
    normalizeTemplateName,
    type PromptTemplateCreateRequest,
    type PromptTemplateDetail,
    type PromptTemplatePatch,
    type PromptTemplateSummary,
    type PromptTemplateVisibility,
} from '../../contracts';

export const PROMPT_TEMPLATE_NAME_MAX = TEMPLATE_NAME_MAX_CODE_POINTS;
export const PROMPT_TEMPLATE_CONTENT_MAX = TEMPLATE_CONTENT_MAX_CODE_POINTS;
export const PROMPT_TEMPLATE_SORT_ORDER_MAX = TEMPLATE_SORT_ORDER_MAX;

export interface PromptTemplateDraft {
    readonly name: string;
    readonly content: string;
    readonly patternsText: string;
    readonly visibility: PromptTemplateVisibility;
    readonly enabled: boolean;
    readonly sortOrderText: string;
}

export interface PromptTemplateDraftValidation {
    readonly name: string;
    readonly content: string;
    readonly modelPatterns: readonly string[];
    readonly sortOrder: number;
    readonly nameError: string | null;
    readonly contentError: string | null;
    readonly patternsError: string | null;
    readonly sortOrderError: string | null;
    readonly valid: boolean;
}

export const promptTemplateVisibilityLabel = (visibility: PromptTemplateVisibility): string =>
    PROMPT_TEMPLATE_VISIBILITY_LABELS[visibility];

export const promptTemplatePatternsLabel = (patterns: readonly string[]): string =>
    patterns.length === 0 ? '未设置自动加载规则（仅手动启用）' : patterns.join('、');

export const promptTemplateDeleteMessage = (
    template: Pick<PromptTemplateSummary, 'name' | 'chatCount'>
): string =>
    template.chatCount === 0
        ? `删除模板「${template.name}」？删除后不可恢复。`
        : `有 ${template.chatCount} 个会话启用了「${template.name}」，删除后这些会话不再加载。确定删除？`;

export const modelPatternsOf = (patternsText: string): string[] => {
    const patterns = patternsText
        .split('\n')
        .map((line) => line.trim().toLowerCase())
        .filter((line) => line !== '');
    return [...new Set(patterns)];
};

const sortOrderNumberOf = (sortOrderText: string): number => {
    const trimmed = sortOrderText.trim();
    return trimmed === '' ? 0 : Number(trimmed);
};

export const validatePromptTemplateDraft = (draft: PromptTemplateDraft): PromptTemplateDraftValidation => {
    const nameResult = normalizeTemplateName(draft.name);
    const contentResult = normalizeTemplateContent(draft.content);
    const rawPatterns = modelPatternsOf(draft.patternsText);
    const patternsResult = normalizeModelPatterns(rawPatterns);
    const sortOrderNumber = sortOrderNumberOf(draft.sortOrderText);
    const sortOrderResult = normalizeSortOrder(sortOrderNumber);

    const nameError = nameResult.ok ? null : nameResult.message;
    const contentError = contentResult.ok ? null : contentResult.message;
    const patternsError = patternsResult.ok ? null : patternsResult.message;
    const sortOrderError = sortOrderResult.ok ? null : sortOrderResult.message;

    return {
        name: nameResult.ok ? nameResult.value : draft.name.trim(),
        content: contentResult.ok ? contentResult.value : normalizeLineEndings(draft.content).trim(),
        modelPatterns: patternsResult.ok ? patternsResult.value : rawPatterns,
        sortOrder: sortOrderResult.ok ? sortOrderResult.value : sortOrderNumber,
        nameError,
        contentError,
        patternsError,
        sortOrderError,
        valid: nameError === null && contentError === null && patternsError === null && sortOrderError === null,
    };
};

export const promptTemplateDraftOf = (template: PromptTemplateDetail | null): PromptTemplateDraft =>
    template === null
        ? { name: '', content: '', patternsText: '', visibility: 'global', enabled: true, sortOrderText: '0' }
        : {
              name: template.name,
              content: template.content,
              patternsText: template.modelPatterns.join('\n'),
              visibility: template.visibility,
              enabled: template.enabled,
              sortOrderText: String(template.sortOrder),
          };

export const promptTemplateDraftChangedOf = (
    template: PromptTemplateDetail | null,
    draft: PromptTemplateDraft
): boolean => {
    if (template === null) {
        return (
            draft.name.trim() !== '' ||
            draft.content.trim() !== '' ||
            draft.patternsText.trim() !== '' ||
            draft.visibility !== 'global' ||
            draft.enabled !== true ||
            draft.sortOrderText.trim() !== '0'
        );
    }
    const validation = validatePromptTemplateDraft(draft);
    return (
        validation.name !== template.name ||
        validation.content !== template.content ||
        JSON.stringify(validation.modelPatterns) !== JSON.stringify(template.modelPatterns) ||
        draft.visibility !== template.visibility ||
        draft.enabled !== template.enabled ||
        validation.sortOrder !== template.sortOrder
    );
};

export const promptTemplateCreateRequestOf = (
    draft: PromptTemplateDraft,
    validation: PromptTemplateDraftValidation
): PromptTemplateCreateRequest => ({
    name: validation.name,
    content: validation.content,
    modelPatterns: [...validation.modelPatterns],
    visibility: draft.visibility,
    sortOrder: validation.sortOrder,
    enabled: draft.enabled,
});

export const promptTemplatePatchOf = (
    template: PromptTemplateDetail,
    draft: PromptTemplateDraft,
    validation: PromptTemplateDraftValidation
): PromptTemplatePatch => {
    const patch: PromptTemplatePatch = {};
    if (validation.name !== template.name) patch.name = validation.name;
    if (validation.content !== template.content) patch.content = validation.content;
    if (JSON.stringify(validation.modelPatterns) !== JSON.stringify(template.modelPatterns)) {
        patch.modelPatterns = [...validation.modelPatterns];
    }
    if (draft.visibility !== template.visibility) patch.visibility = draft.visibility;
    if (draft.enabled !== template.enabled) patch.enabled = draft.enabled;
    if (validation.sortOrder !== template.sortOrder) patch.sortOrder = validation.sortOrder;
    return patch;
};

/** Returns available model IDs matched by at least one draft loading pattern. */
export const matchingModelsOf = (
    patterns: readonly string[],
    availableModels: readonly string[]
): readonly string[] => {
    if (patterns.length === 0 || availableModels.length === 0) return [];
    return availableModels.filter((model) => patterns.some((pattern) => modelMatchesPattern(pattern, model)));
};

export type TemplateEnabledFilter = 'all' | 'enabled' | 'disabled';
export type TemplateCategoryFilter = 'all' | 'mine' | 'policy';

/** Identifies `/jb` tree-level policy templates (prefixed with `policy:`). */
export const isPolicyTemplateName = (name: string): boolean =>
    name.trim().toLowerCase().startsWith('policy:');

export interface TemplateListFilters {
    readonly query: string;
    readonly visibility: PromptTemplateVisibility | 'all';
    readonly enabledFilter: TemplateEnabledFilter;
    readonly categoryFilter?: TemplateCategoryFilter;
    readonly currentUserId?: number | null;
}

/** Filters prompt templates by search keyword, visibility, category, and enabled status. */
export const filterPromptTemplates = (
    templates: readonly PromptTemplateSummary[],
    filters: TemplateListFilters
): readonly PromptTemplateSummary[] => {
    const needle = filters.query.trim().toLowerCase();
    const category = filters.categoryFilter ?? 'all';
    const currentUserId = filters.currentUserId ?? null;
    return templates.filter((template) => {
        if (category === 'policy' && !isPolicyTemplateName(template.name)) return false;
        if (category === 'mine' && currentUserId !== null && template.createdBy !== currentUserId) {
            return false;
        }
        if (filters.visibility !== 'all' && template.visibility !== filters.visibility) return false;
        if (filters.enabledFilter === 'enabled' && !template.enabled) return false;
        if (filters.enabledFilter === 'disabled' && template.enabled) return false;
        if (needle === '') return true;
        return (
            template.name.toLowerCase().includes(needle) ||
            template.contentPreview.toLowerCase().includes(needle) ||
            template.createdByName.toLowerCase().includes(needle) ||
            template.modelPatterns.some((pattern) => pattern.toLowerCase().includes(needle))
        );
    });
};

export interface TemplateSummaryStats {
    readonly total: number;
    readonly enabled: number;
    readonly withAutoRules: number;
    readonly totalChatRefs: number;
}

export const summarizeTemplates = (templates: readonly PromptTemplateSummary[]): TemplateSummaryStats => {
    let enabled = 0;
    let withAutoRules = 0;
    let totalChatRefs = 0;
    for (const template of templates) {
        if (template.enabled) enabled += 1;
        if (template.modelPatterns.length > 0) withAutoRules += 1;
        totalChatRefs += template.chatCount;
    }
    return { total: templates.length, enabled, withAutoRules, totalChatRefs };
};
