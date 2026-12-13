/**
 * Assemble the static system prompt.
 *
 * It is deliberately split from the runtime block (runtime-context.ts): the head
 * must be byte-identical for every request served by the same model, because
 * upstream prefix caches only hit when the prompt starts with the same bytes.
 * The volatile parts — current time, model id, user roster — are appended to the
 * newest message instead. One changing line in here would invalidate the whole
 * cached prefix for every reply.
 */
import { isFormatLegendEnabled } from '../../config/prompt-disclosure.js';
import { getToolConfig } from '../../config/tool-config.js';
import { getModelCapabilities } from '../platform-factory.js';
import type { ModelCapabilities } from '../types.js';
import { getPreferencePrompt } from './preference.js';
import {
    buildCapabilitiesSection,
    buildFormatSection,
    NOTES_SECTION,
    ROSTER_SECTION,
} from './sections.js';

export interface StaticPromptOptions {
    /**
     * send_sms_to_owner is offered this turn. Decided per model and chat only,
     * so the prompt stays byte-identical across requests of one conversation.
     */
    readonly sms?: boolean;
    /** find_image(web) / send_image are offered this turn */
    readonly imageTools?: boolean;
    /** fetch_image is offered this turn */
    readonly imageFetch?: boolean;
    /** crop_image is offered this turn */
    readonly imageCrop?: boolean;
    /** extract_frames is offered this turn */
    readonly imageFrames?: boolean;
    /** find_image(reverse) is offered this turn */
    readonly imageReverseSearch?: boolean;
    /** generate_image is offered this turn */
    readonly imageGenerate?: boolean;
    /** send_sticker is offered this turn */
    readonly stickerTools?: boolean;
    /** send_file is offered this turn */
    readonly fileTools?: boolean;
    /** the workspace tool is offered this turn */
    readonly workspace?: boolean;
    /** workspace(action="preview") is offered this turn */
    readonly workspacePreview?: boolean;
    /** leave_handoff is offered this turn */
    readonly handoff?: boolean;
    /** history is offered this turn */
    readonly historyTools?: boolean;
    /** harness_issue is offered this turn */
    readonly harnessIssues?: boolean;
    /** send_widget is offered this turn */
    readonly widget?: boolean;
    /** react_to_message is offered this turn */
    readonly reaction?: boolean;
    /** notepad is offered this turn */
    readonly notepad?: boolean;
    /** notepad is restricted to read-only actions this turn */
    readonly notepadReadOnly?: boolean;
    /** schedule_task is offered this turn */
    readonly scheduler?: boolean;
    /**
     * Skills load_skill offers this turn; a capability line points to a skill
     * only when it is listed. Must depend on the chat alone (never on who
     * asks), or one chat's head would stop being byte-identical.
     */
    readonly skills?: readonly string[];
    /**
     * Use the slim static format section and defer low-frequency legends to
     * runtime-context.ts; defaults to `isFormatLegendEnabled()`.
     */
    readonly formatLegend?: boolean;
}

export const buildStaticSystemPrompt = (
    model: string,
    options: StaticPromptOptions = {},
    resolvedCapabilities?: ModelCapabilities
): string => {
    const capabilities = resolvedCapabilities ?? getModelCapabilities(model);
    const formatLegend = options.formatLegend ?? isFormatLegendEnabled();

    return [
        getPreferencePrompt(),
        ROSTER_SECTION,
        buildFormatSection({
            includeOcrNote: !capabilities.supportsImageInput,
            formatLegend,
        }),
        buildCapabilitiesSection({
            smsOwner: options.sms === true ? getToolConfig().owner : null,
            imageTools: options.imageTools === true,
            imageFetch: options.imageFetch === true,
            imageCrop: options.imageCrop === true,
            imageFrames: options.imageFrames === true,
            imageReverseSearch: options.imageReverseSearch === true,
            imageGenerate: options.imageGenerate === true,
            stickerTools: options.stickerTools === true,
            fileTools: options.fileTools === true,
            workspace: options.workspace === true,
            workspacePreview: options.workspacePreview === true,
            workspaceHandoff: options.handoff === true,
            historyTools: options.historyTools === true,
            harnessIssues: options.harnessIssues === true,
            widget: options.widget === true,
            reactionTools: options.reaction === true,
            notepad: options.notepad === true,
            notepadReadOnly: options.notepadReadOnly === true,
            scheduler: options.scheduler === true,
            skillNames: new Set(options.skills ?? []),
        }),
        NOTES_SECTION,
    ]
        .filter((section) => section.length > 0)
        .join('\n\n');
};
