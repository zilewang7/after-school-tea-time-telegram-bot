import {
    normalizeModelPatterns,
    normalizeSortOrder,
    normalizeTemplateContent,
    normalizeTemplateName,
} from '../../../../src/shared/contracts/prompt-templates.js';
import { normalizeLineEndings } from '../../../../src/shared/contracts/text.js';
import type {
    PromptTemplateCreateRequest,
    PromptTemplateDetail,
    PromptTemplatePatch,
    PromptTemplateVisibility,
} from '../../api';

/** The template form's values, as typed */
export interface PromptTemplateDraft {
    name: string;
    content: string;
    // One model pattern per line
    patternsText: string;
    visibility: PromptTemplateVisibility;
    enabled: boolean;
    // As typed; empty = 0
    sortOrderText: string;
}

/** The normalized field values plus the first error of each field; valid = no error */
export interface PromptTemplateDraftValidation {
    name: string;
    content: string;
    modelPatterns: string[];
    sortOrder: number;
    nameError: string | null;
    contentError: string | null;
    patternsError: string | null;
    sortOrderError: string | null;
    valid: boolean;
}

/** Lines to patterns: trimmed, lower-cased, blank lines dropped, order kept, duplicates dropped */
export const modelPatternsOf = (patternsText: string): string[] => {
    const patterns = patternsText
        .split('\n')
        .map((line) => line.trim().toLowerCase())
        .filter((line) => line !== '');
    return Array.from(new Set(patterns));
};

const sortOrderNumberOf = (sortOrderText: string): number => {
    const trimmed = sortOrderText.trim();
    return trimmed === '' ? 0 : Number(trimmed);
};

/**
 * The normalized values the server would store, plus every field error the page
 * shows — backed by the same normalizers the backend executes on POST/PATCH.
 */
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

/** The initial form values: a new template, or the one being edited */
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

/** Whether the form has anything unsaved; a new template always has (it does not exist yet) */
export const promptTemplateDraftChangedOf = (
    template: PromptTemplateDetail | null,
    draft: PromptTemplateDraft
): boolean => {
    if (template === null) return true;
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

/** The POST body; call it with a valid draft only */
export const promptTemplateCreateRequestOf = (
    draft: PromptTemplateDraft,
    validation: PromptTemplateDraftValidation
): PromptTemplateCreateRequest => ({
    name: validation.name,
    content: validation.content,
    modelPatterns: validation.modelPatterns,
    visibility: draft.visibility,
    sortOrder: validation.sortOrder,
    enabled: draft.enabled,
});

/** Only the fields that differ from the saved template */
export const promptTemplatePatchOf = (
    template: PromptTemplateDetail,
    draft: PromptTemplateDraft,
    validation: PromptTemplateDraftValidation
): PromptTemplatePatch => {
    const patch: PromptTemplatePatch = {};
    if (validation.name !== template.name) patch.name = validation.name;
    if (validation.content !== template.content) patch.content = validation.content;
    if (JSON.stringify(validation.modelPatterns) !== JSON.stringify(template.modelPatterns)) {
        patch.modelPatterns = validation.modelPatterns;
    }
    if (draft.visibility !== template.visibility) patch.visibility = draft.visibility;
    if (draft.enabled !== template.enabled) patch.enabled = draft.enabled;
    if (validation.sortOrder !== template.sortOrder) patch.sortOrder = validation.sortOrder;
    return patch;
};
