/**
 * The chat setting's manually enabled prompt-template ids: normalization and
 * canonical JSON come from `src/shared/contracts/prompt-templates.ts`; this
 * module adds the lenient DB-read parser with logging.
 */
import {
    MAX_TEMPLATE_SELECTIONS,
    canonicalTemplateIdListJson,
    normalizeTemplateIdList,
    templateIdListEqual,
    type TemplateIdListNormalization,
} from '../shared/contracts/prompt-templates.js';

export {
    MAX_TEMPLATE_SELECTIONS,
    canonicalTemplateIdListJson,
    normalizeTemplateIdList,
    templateIdListEqual,
    type TemplateIdListNormalization,
};

/**
 * A stored value read back. Only the settings service writes the column, so bad
 * JSON or a bad shape means a hand-edited database: say so and read it as none.
 */
export const parseStoredTemplateIdList = (text: string | null): number[] | null => {
    if (text === null) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        console.warn('[prompt-templates] ignoring an unparsable stored template id list');
        return null;
    }
    const normalized = normalizeTemplateIdList(parsed);
    if (!normalized.ok) {
        console.warn(`[prompt-templates] ignoring an invalid stored template id list: ${normalized.message}`);
        return null;
    }
    return normalized.value;
};
