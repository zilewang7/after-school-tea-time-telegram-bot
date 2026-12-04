/**
 * Pure rules of a prompt template and of composing a chat's addendum: how each
 * field is normalized and validated (design D8), how a loading rule matches a
 * model, and which templates a selection loads (design D3, §4.3). No I/O, so the
 * template service, the panel and the reply path share one implementation.
 */
import {
    MODEL_PATTERN_MAX_COUNT,
    MODEL_PATTERN_MAX_LENGTH,
    TEMPLATE_CONTENT_MAX_CODE_POINTS,
    TEMPLATE_NAME_MAX_CODE_POINTS,
    TEMPLATE_SORT_ORDER_MAX,
    canonicalModelPatternsJson,
    modelMatchesPattern,
    normalizeModelPatterns,
    normalizeSortOrder,
    normalizeTemplateContent,
    normalizeTemplateEnabled,
    normalizeTemplateName,
    normalizeTemplateVisibility,
    type PromptTemplateVisibility,
    type TemplateFieldNormalization,
} from '../shared/contracts/prompt-templates.js';
import type { PromptTemplate } from './prompt-templates-cache.js';

export {
    MODEL_PATTERN_MAX_COUNT,
    MODEL_PATTERN_MAX_LENGTH,
    TEMPLATE_CONTENT_MAX_CODE_POINTS,
    TEMPLATE_NAME_MAX_CODE_POINTS,
    TEMPLATE_SORT_ORDER_MAX,
    canonicalModelPatternsJson,
    modelMatchesPattern,
    normalizeModelPatterns,
    normalizeSortOrder,
    normalizeTemplateContent,
    normalizeTemplateEnabled,
    normalizeTemplateName,
    normalizeTemplateVisibility,
    type PromptTemplateVisibility,
    type TemplateFieldNormalization,
};

/**
 * A stored rule list read back. `null` means the stored value is unusable: the
 * cache skips such a row instead of guessing which models the author meant.
 */
export const parseStoredModelPatterns = (text: string): readonly string[] | null => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        console.warn('[prompt-templates] ignoring a stored model-pattern list that is not JSON');
        return null;
    }
    const normalized = normalizeModelPatterns(parsed);
    if (!normalized.ok) {
        console.warn(`[prompt-templates] ignoring an invalid stored model-pattern list: ${normalized.message}`);
        return null;
    }
    return normalized.value;
};

/**
 * No rule means no automatic load (the template can still be enabled by hand);
 * an explicit `*` matches every model. Otherwise any rule may match.
 */
export const templateMatchesModel = (template: Pick<PromptTemplate, 'modelPatterns'>, model: string): boolean =>
    template.modelPatterns.some((pattern) => modelMatchesPattern(pattern, model));

/** What one reply loads, as the chat settings and the preview request carry it */
export interface AddendumSelection {
    readonly custom: string | null;
    readonly templateIds: readonly number[] | null;
    readonly auto: boolean;
}

/** Where the reply happens: a private chat names its user, a group names none */
export interface AddendumChatContext {
    /** The private chat's user id, or null when the reply is in a group */
    readonly privateChatUserId: number | null;
    readonly ownerId: number;
}

/** The member facts the automatic channel compares templates against */
export interface AutoCandidatesContext {
    readonly ownerId: number;
    readonly knownMemberIds: ReadonlySet<number>;
}

/** Everything the automatic channel needs; the private chat's user decides where a private template may load */
export interface AutoCandidateContext extends AutoCandidatesContext {
    readonly privateChatUserId: number | null;
}

export interface AppliedTemplate {
    readonly id: number;
    readonly name: string;
}

export interface ComposedAddendum {
    readonly text: string | null;
    readonly applied: readonly AppliedTemplate[];
    readonly customIncluded: boolean;
}

/**
 * Where a private template may load: only in the creator's own private chat or
 * in the owner's private chat. A group and anyone else's private chat never load
 * it, so one user's private prompt cannot reach another user's reply context.
 */
export const privateTemplateLoadable = (template: PromptTemplate, context: AddendumChatContext): boolean =>
    context.privateChatUserId !== null &&
    (template.createdBy === context.privateChatUserId || context.privateChatUserId === context.ownerId);

/**
 * Whether one template may be auto-loaded (design 2026-1119-1740 §变更1):
 * enabled, created by the owner or by a known member of this chat, and — for a
 * private template — in a chat that may load it (privateTemplateLoadable). The
 * loading rule is checked separately by templateMatchesModel; the manual list
 * never consults this rule.
 */
export const isAutoCandidate = (template: PromptTemplate, context: AutoCandidateContext): boolean => {
    if (!template.enabled) return false;
    if (template.createdBy !== context.ownerId && !context.knownMemberIds.has(template.createdBy)) return false;
    return (
        template.visibility !== 'private' ||
        privateTemplateLoadable(template, {
            privateChatUserId: context.privateChatUserId,
            ownerId: context.ownerId,
        })
    );
};

/**
 * The addendum one reply loads (design 2026-1119-1146 §4.3, 2026-1119-1740):
 * the manually enabled templates (whatever the model matches; a private one only
 * where privateTemplateLoadable allows it), then the auto-loaded ones
 * (isAutoCandidate and a loading rule that matches the model), deduplicated by
 * id, ordered by (sortOrder, id), joined by a blank line, and the chat's own
 * text last.
 */
export const composeChatAddendum = (
    selection: AddendumSelection,
    templates: readonly PromptTemplate[],
    model: string,
    autoContext: AutoCandidatesContext | null,
    chat: AddendumChatContext
): ComposedAddendum => {
    const byId = new Map(templates.map((template) => [template.id, template] as const));
    const applied: PromptTemplate[] = [];
    const appliedIds = new Set<number>();
    const apply = (template: PromptTemplate): void => {
        if (appliedIds.has(template.id)) return;
        appliedIds.add(template.id);
        applied.push(template);
    };

    for (const id of selection.templateIds ?? []) {
        const template = byId.get(id);
        if (template === undefined || !template.enabled) continue;
        // A private template loads only in the creator's or the owner's private chat
        if (template.visibility === 'private' && !privateTemplateLoadable(template, chat)) continue;
        apply(template);
    }
    if (selection.auto && autoContext !== null) {
        const candidateContext: AutoCandidateContext = {
            ...autoContext,
            privateChatUserId: chat.privateChatUserId,
        };
        for (const template of templates) {
            if (!isAutoCandidate(template, candidateContext)) continue;
            if (!templateMatchesModel(template, model)) continue;
            apply(template);
        }
    }

    applied.sort((left, right) => left.sortOrder - right.sortOrder || left.id - right.id);

    const custom = selection.custom;
    const customIncluded = custom !== null && custom.trim().length > 0;
    const parts = applied.map((template) => template.content);
    if (customIncluded && custom !== null) parts.push(custom);
    return {
        text: parts.length === 0 ? null : parts.join('\n\n'),
        applied: applied.map((template) => ({ id: template.id, name: template.name })),
        customIncluded,
    };
};
