/**
 * Skill pointers in the tool descriptions, in one table.
 *
 * A description asks the model to `load_skill([...])` only when that skill is
 * available this turn: the panel `skills` switch, DISABLED_TOOLS=load_skill or
 * a missing flag can gate it out, and a pointer to a skill load_skill cannot
 * load costs a wasted round. The names come from skillHintNamesOf, which
 * depends on the chat alone, so one chat's declarations stay byte-identical
 * (prefix caching) whoever asks.
 */
import type { ToolHandler } from '../../ai/tools/tool-types.js';
import {
    HARNESS_REPORTING_SKILL,
    HISTORY_SQL_SKILL,
    NOTEPAD_USAGE_SKILL,
    WIDGET_SKILLS,
    WORKSPACE_USAGE_SKILL,
} from '../../shared/skill-names.js';
import type { SkillEntry } from '../skills/skill-types.js';
import {
    HARNESS_ISSUE_TOOL_NAME,
    HISTORY_TOOL_NAME,
    LEAVE_HANDOFF_TOOL_NAME,
    NOTEPAD_TOOL_NAME,
    SEND_WIDGET_TOOL_NAME,
    WORKSPACE_TOOL_NAME,
} from './tool-names.js';

export interface SkillHintOptions {
    /** notepad is read-only this turn: its writing guide is not pointed to */
    readonly notepadReadOnly: boolean;
}

/**
 * The skills the static head and the descriptions may point to. Owner-only
 * skills are left out: they depend on who asks, and a pointer that comes and
 * goes per requester would break the chat's cached prefix.
 */
export const skillHintNamesOf = (availableSkills: readonly SkillEntry[]): ReadonlySet<string> =>
    new Set(availableSkills.filter((skill) => !skill.ownerOnly).map((skill) => skill.name));

const loadSkillCall = (name: string): string => `load_skill(['${name}'])`;

type HintOf = (skillNames: ReadonlySet<string>, options: SkillHintOptions) => string | null;

const whenAvailable =
    (skillName: string, hint: string): HintOf =>
    (skillNames) =>
        skillNames.has(skillName) ? hint : null;

/** Appended to the end of the tool's description; null = no pointer this turn */
const HINTS: ReadonlyMap<string, HintOf> = new Map<string, HintOf>([
    [
        SEND_WIDGET_TOOL_NAME,
        (skillNames) => {
            const widgetSkills = WIDGET_SKILLS.filter((name) => skillNames.has(name));
            return widgetSkills.length === 0
                ? null
                : `先 ${widgetSkills.map(loadSkillCall).join(' 或 ')} 读规范。`;
        },
    ],
    [
        WORKSPACE_TOOL_NAME,
        whenAvailable(WORKSPACE_USAGE_SKILL, `批量/交接与协作规范见 ${loadSkillCall(WORKSPACE_USAGE_SKILL)}。`),
    ],
    [LEAVE_HANDOFF_TOOL_NAME, whenAvailable(WORKSPACE_USAGE_SKILL, `结构见 ${loadSkillCall(WORKSPACE_USAGE_SKILL)}。`)],
    [HISTORY_TOOL_NAME, whenAvailable(HISTORY_SQL_SKILL, `query 前先 ${loadSkillCall(HISTORY_SQL_SKILL)} 看表结构。`)],
    [
        HARNESS_ISSUE_TOOL_NAME,
        whenAvailable(HARNESS_REPORTING_SKILL, `提单规范见 ${loadSkillCall(HARNESS_REPORTING_SKILL)}。`),
    ],
    [
        NOTEPAD_TOOL_NAME,
        (skillNames, options) =>
            !options.notepadReadOnly && skillNames.has(NOTEPAD_USAGE_SKILL)
                ? `记录边界与整理规范见 ${loadSkillCall(NOTEPAD_USAGE_SKILL)}。`
                : null,
    ],
]);

/** The skill pointer one tool gets this turn, or null */
export const skillHintOf = (
    toolName: string,
    skillNames: ReadonlySet<string>,
    options: SkillHintOptions
): string | null => HINTS.get(toolName)?.(skillNames, options) ?? null;

/** Each handler whose skill is available gets its pointer; the rest pass through unchanged */
export const applySkillHints = (
    handlers: readonly ToolHandler[],
    skillNames: ReadonlySet<string>,
    options: SkillHintOptions
): ToolHandler[] =>
    handlers.map((handler) => {
        const hint = skillHintOf(handler.definition.name, skillNames, options);
        if (hint === null) return handler;
        return {
            ...handler,
            definition: { ...handler.definition, description: handler.definition.description + hint },
        };
    });
