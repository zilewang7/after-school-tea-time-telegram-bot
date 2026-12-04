/**
 * Per-chat tool switches (panel, owner-controlled).
 *
 * Canonical normalization and serialization live in
 * `src/shared/contracts/tool-groups.ts`; this module adds `NO_TOOL_OVERRIDES`,
 * `toolOverrideOf`, and lenient DB parsing with logging.
 */
import {
    TOOL_GROUP_KEYS,
    canonicalToolOverridesJson,
    isToolGroupKey,
    normalizeToolOverrides,
    toolOverridesEqual,
    type ToolGroupKey,
    type ToolOverrides,
    type ToolOverridesNormalization,
} from '../shared/contracts/tool-groups.js';

export {
    TOOL_GROUP_KEYS,
    canonicalToolOverridesJson,
    isToolGroupKey,
    normalizeToolOverrides,
    toolOverridesEqual,
    type ToolGroupKey,
    type ToolOverrides,
    type ToolOverridesNormalization,
};

/** No overrides at all: every group follows the env */
export const NO_TOOL_OVERRIDES: ToolOverrides = Object.freeze({});

/**
 * A stored value read back. Only this service writes the column, so bad data
 * means a hand-edited database: log it and behave as "no overrides".
 */
export const parseStoredToolOverrides = (text: string | null): ToolOverrides | null => {
    if (text === null) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        console.warn('[tool-overrides] ignoring an unparsable stored value');
        return null;
    }
    const normalized = normalizeToolOverrides(parsed);
    if (!normalized.ok) {
        console.warn(`[tool-overrides] ignoring an invalid stored value: ${normalized.message}`);
        return null;
    }
    return normalized.value;
};

/** The override of one group; null = follow the env */
export const toolOverrideOf = (overrides: ToolOverrides | null, key: ToolGroupKey): boolean | null => {
    if (overrides === null) return null;
    return overrides[key] ?? null;
};
