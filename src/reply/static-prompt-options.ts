/**
 * Which capability lines the static head carries, from the turn's tool
 * availability and its available skills. One mapping for the first answer and
 * the retry, so the two never drift apart again (the retry once lost the
 * harness issue line). The skills are required: a caller that forgot them
 * would build a head whose skill pointers differ from the declared tools.
 */
import type { StaticPromptOptions } from '../ai/system-prompt/index.js';
import type { SkillEntry } from './skills/skill-types.js';
import type { ToolAvailability } from './tools/index.js';
import { skillHintNamesOf } from './tools/skill-hints.js';

export const buildStaticPromptOptions = (
    availability: ToolAvailability,
    availableSkills: readonly SkillEntry[]
): StaticPromptOptions => ({
    sms: availability.sms,
    imageTools: availability.imageSearch,
    imageFetch: availability.imageFetch,
    imageCrop: availability.imageCrop,
    imageFrames: availability.imageFrames,
    imageReverseSearch: availability.imageReverseSearch,
    imageGenerate: availability.image,
    stickerTools: availability.sticker,
    historyTools: availability.history,
    fileTools: availability.file,
    workspace: availability.workspace,
    workspacePreview: availability.workspacePreview,
    handoff: availability.handoff,
    harnessIssues: availability.harnessIssues,
    widget: availability.widget,
    reaction: availability.reaction,
    notepad: availability.notepad,
    notepadReadOnly: availability.notepadReadOnly,
    scheduler: availability.scheduler,
    skills: [...skillHintNamesOf(availableSkills)],
});
