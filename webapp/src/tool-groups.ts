/**
 * The tool groups of the panel's per-chat switches: labels, hints, canonical
 * order, and audit JSON parser all come from `src/shared/contracts/tool-groups.ts`.
 */
export {
    TOOL_GROUP_HINTS,
    TOOL_GROUP_KEYS,
    TOOL_GROUP_LABELS,
    TOOL_GROUP_ORDER,
    isToolGroupKey,
    parseToolOverridesJson,
    toolGroupHintOf,
    toolGroupLabelOf,
    type ToolGroupKey,
    type ToolOverrides,
} from '../../src/shared/contracts/tool-groups.js';
