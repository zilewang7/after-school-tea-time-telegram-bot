/**
 * Names of the repository skills (`skills/<name>/SKILL.md`) that the static
 * head and the tool descriptions point to. A pointer is written only when the
 * skill is available this turn, so each name must match its directory.
 */
export const WORKSPACE_USAGE_SKILL = 'workspace-usage';
export const WIDGET_A2UI_SKILL = 'widget-a2ui';
export const WIDGET_HTML_SKILL = 'widget-html';
export const HARNESS_REPORTING_SKILL = 'harness-reporting';
export const NOTEPAD_USAGE_SKILL = 'notepad-usage';
export const SCHEDULER_USAGE_SKILL = 'scheduler-usage';
export const HISTORY_SQL_SKILL = 'history-sql';

/** The widget specs, in the order the head and send_widget name them */
export const WIDGET_SKILLS: readonly string[] = [WIDGET_A2UI_SKILL, WIDGET_HTML_SKILL];

/** Every skill name a pointer may use: a test checks each has a SKILL.md */
export const POINTED_SKILL_NAMES: readonly string[] = [
    WORKSPACE_USAGE_SKILL,
    WIDGET_A2UI_SKILL,
    WIDGET_HTML_SKILL,
    HARNESS_REPORTING_SKILL,
    NOTEPAD_USAGE_SKILL,
    SCHEDULER_USAGE_SKILL,
    HISTORY_SQL_SKILL,
];
