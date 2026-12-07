/**
 * Which tools one turn gets — the only place DISABLED_TOOLS is applied.
 *
 * Decided from the model, the chat, startup configuration and the chat's panel
 * switches — never from what the messages say — so the same (model, chat,
 * settings) always declares the same tools, byte for byte (implicit prompt
 * caching), and the system prompt line about SMS is present exactly when the
 * tool is. The panel's per-chat switches override only the chat whitelists;
 * env kill switches, URLs, model capabilities and the test instance's SMS
 * guard remain hard prerequisites.
 */
import { getModelCapabilities } from '../../ai/platform-factory.js';
import { platformTypeOf } from '../../ai/platform-routing.js';
import type { ModelCapabilities } from '../../ai/types.js';
import { listMcpServers } from '../../ai/mcp/index.js';
import { isTestInstance } from '../../config/instance.js';
import {
    getToolConfig,
    WORKSPACE_PREVIEW_DISABLE_KEY,
    type ToolConfig,
} from '../../config/tool-config.js';
import { isTgsConverterConfigured } from '../../services/tgs-client.js';
import { toolOverrideOf, type ToolGroupKey, type ToolOverrides } from '../../services/tool-overrides.js';
import {
    CROP_IMAGE_TOOL_NAME,
    EXTRACT_FRAMES_TOOL_NAME,
    FETCH_IMAGE_TOOL_NAME,
    FIND_IMAGE_TOOL_NAME,
    GENERATE_IMAGE_TOOL_NAME,
    HARNESS_ISSUE_TOOL_NAME,
    HISTORY_TOOL_NAME,
    LEAVE_HANDOFF_TOOL_NAME,
    LOAD_SKILL_TOOL_NAME,
    NOTEPAD_TOOL_NAME,
    REACT_TO_MESSAGE_TOOL_NAME,
    SCHEDULE_TASK_TOOL_NAME,
    SEND_FILE_TOOL_NAME,
    SEND_IMAGE_TOOL_NAME,
    SEND_SMS_TOOL_NAME,
    SEND_STICKER_TOOL_NAME,
    SEND_WIDGET_TOOL_NAME,
    WORKSPACE_TOOL_NAME,
} from './tool-names.js';

export interface ToolAvailability {
    /** Connected MCP servers this turn draws tools from, in config order */
    readonly mcpServers: readonly string[];
    /** Whether an MCP tool, by its original MCP name, is left on */
    readonly isMcpToolEnabled: (toolName: string) => boolean;
    /** send_sms_to_owner is offered */
    readonly sms: boolean;
    /** generate_image is offered (it delivers through send_image) */
    readonly image: boolean;
    /** find_image(web) is offered (text-only models may still pick and send) */
    readonly imageSearch: boolean;
    /** send_image is offered: the delivery path of a searched or drawn picture */
    readonly sendImage: boolean;
    /** find_image(reverse) is offered */
    readonly imageReverseSearch: boolean;
    /** fetch_image is offered: only models that can see what they read */
    readonly imageFetch: boolean;
    /** crop_image is offered: it hands a magnified region back to the model */
    readonly imageCrop: boolean;
    /** extract_frames is offered: stills of a video/GIF/animation message */
    readonly imageFrames: boolean;
    /** send_sticker is offered */
    readonly sticker: boolean;
    /** send_file is offered */
    readonly file: boolean;
    /** history is offered (this chat is archived by luoxu) */
    readonly history: boolean;
    /** harness_issue is offered */
    readonly harnessIssues: boolean;
    /** send_widget is offered (WIDGET_ENABLE + widget chat whitelist + load_skill enabled) */
    readonly widget: boolean;
    /** workspace is offered */
    readonly workspace: boolean;
    /** workspace(action="preview") is offered (workspace + a vision model + the render sidecar) */
    readonly workspacePreview: boolean;
    /** leave_handoff is offered (the workspace is on and the tool is not disabled) */
    readonly handoff: boolean;
    /** react_to_message is offered (free, one emoji, visible only in this chat) */
    readonly reaction: boolean;
    /** Repository skills and load_skill are permitted for this chat (actual declaration still requires >=1 available skill) */
    readonly skills: boolean;
    /** notepad is offered (per-chat long-term notes) */
    readonly notepad: boolean;
    /** notepad is offered in read-only mode (no upsert/delete) */
    readonly notepadReadOnly: boolean;
    /** schedule_task is offered */
    readonly scheduler: boolean;
}

const NO_TOOLS: ToolAvailability = {
    mcpServers: [],
    isMcpToolEnabled: () => false,
    sms: false,
    image: false,
    imageSearch: false,
    sendImage: false,
    imageReverseSearch: false,
    imageFetch: false,
    imageCrop: false,
    imageFrames: false,
    sticker: false,
    file: false,
    history: false,
    harnessIssues: false,
    widget: false,
    workspace: false,
    workspacePreview: false,
    handoff: false,
    reaction: false,
    skills: false,
    notepad: false,
    notepadReadOnly: false,
    scheduler: false,
};

export const resolveToolAvailability = (
    model: string,
    chatId: number,
    config: ToolConfig = getToolConfig(),
    overrides: ToolOverrides | null = null,
    resolvedCapabilities?: ModelCapabilities,
    options?: {
        readonly notepadReadOnly?: boolean;
        /** Reserved for Phase 3 agentic scheduled turns: spawnDepth > 0 always disables schedule_task */
        readonly spawnDepth?: number;
    }
): ToolAvailability => {
    const capabilities = resolvedCapabilities ?? getModelCapabilities(model);
    if (capabilities.supportsClientTools !== true) return NO_TOOLS;

    const isEnabled = (name: string): boolean => !config.disabledTools.has(name);
    const platformType = platformTypeOf(model);
    // Widget tools are off unless WIDGET_ENABLE=1, the chat is whitelisted (an
    // empty WIDGET_CHAT_IDS follows the normal tool whitelist) and the chat can
    // receive the card: a private chat gets the native widget, a group gets the
    // Mini App link fallback (Telegram still rejects widgets in groups), which
    // needs both WIDGET_GROUP_FALLBACK and the share pages as its preview
    // landing spot. The panel may override the whitelist part, never the env
    // switches or the chat kind.
    const widgetChats = config.widgetChatIds.size > 0 ? config.widgetChatIds : config.toolChatIds;
    const linkFallbackReady = config.widgetGroupFallback && config.shareEnabled;
    const chatCanReceiveWidget = chatId > 0 || linkFallbackReady;
    const widget =
        config.widgetEnabled &&
        chatCanReceiveWidget &&
        (toolOverrideOf(overrides, 'widget') ?? widgetChats.has(chatId)) &&
        isEnabled(SEND_WIDGET_TOOL_NAME) &&
        isEnabled(LOAD_SKILL_TOOL_NAME);

    // The model workspace (per-conversation draft files) follows WIDGET_ENABLE's
    // pattern: off by default, then a chat whitelist the panel may override.
    // Preview additionally needs a model that can see the PNG and the render
    // sidecar; a text-only model would get a tool whose images it cannot read.
    const workspaceChats =
        config.workspaceChatIds.size > 0 ? config.workspaceChatIds : config.toolChatIds;
    const workspace =
        config.workspaceEnabled &&
        (toolOverrideOf(overrides, 'workspace') ?? workspaceChats.has(chatId)) &&
        isEnabled(WORKSPACE_TOOL_NAME);
    const workspacePreview =
        workspace &&
        capabilities.supportsImageInput === true &&
        config.widgetRenderUrl !== '' &&
        isEnabled(WORKSPACE_PREVIEW_DISABLE_KEY);
    // Offered with the workspace, killable on its own: turning it off must not
    // turn the whole workspace group off.
    const handoff = workspace && isEnabled(LEAVE_HANDOFF_TOOL_NAME);

    // A server is out when excluded for this platform, disabled by its key, or
    // left with no enabled tool.
    const mcpServers = listMcpServers()
        .filter((server) => !(server.config.excludePlatforms ?? []).includes(platformType))
        .filter((server) => isEnabled(server.name))
        .filter((server) => server.tools.some((tool) => isEnabled(tool.name)))
        .map((server) => server.name);

    // The one layer the panel may override: which chats are offered the tools
    // with side effects. Everything else below stays a hard prerequisite.
    const sideEffectGate = (key: ToolGroupKey): boolean =>
        toolOverrideOf(overrides, key) ?? config.toolChatIds.has(chatId);
    // The test instance inherits the production env, so it must opt in to SMS
    const smsInstanceAllowed = !isTestInstance() || config.ownerSmsAllowTest;

    // History is read-only, so it follows its own chat list rather than the
    // side-effecting TOOL_CHAT_IDS: bilibili-archive chats can still be searched.
    // The owner's private chat has no archive of its own but may search every
    // archived group (scope=all), so it gets the tools without an env entry.
    const ownerDmChat =
        config.owner.userId !== null &&
        chatId > 0 &&
        Number.parseInt(config.owner.userId, 10) === chatId;
    const historyAllowed =
        (toolOverrideOf(overrides, 'history') ??
            (config.historyChatIds.has(chatId) || ownerDmChat)) &&
        config.historyTools &&
        config.historyBaseUrl !== '' &&
        isEnabled(HISTORY_TOOL_NAME);

    // Media tools follow generate_image's scope: same chats, same switch.
    // send_image is the only way a picture reaches the chat — a drawn one
    // included — so it is offered whenever searching or drawing is.
    const sendImageEnabled = isEnabled(SEND_IMAGE_TOOL_NAME);
    const wantsSearchImages =
        sideEffectGate('imageSearch') &&
        config.imageTools &&
        config.imageSearchUrl !== '' &&
        isEnabled(FIND_IMAGE_TOOL_NAME);
    const wantsGenerateImage = sideEffectGate('image') && isEnabled(GENERATE_IMAGE_TOOL_NAME);
    const imageSearch = wantsSearchImages && sendImageEnabled;
    const image = wantsGenerateImage && sendImageEnabled;
    const tgsConverterReady = isTgsConverterConfigured();

    // Repository skills are on by default across all chats (SKILLS_CHAT_IDS
    // empty = null = no whitelist restriction), unless turned off by env, panel
    // override, or DISABLED_TOOLS=load_skill.
    const skills =
        config.skillsEnabled &&
        (toolOverrideOf(overrides, 'skills') ??
            (config.skillsChatIds === null || config.skillsChatIds.has(chatId))) &&
        isEnabled(LOAD_SKILL_TOOL_NAME);

    // Per-chat long-term notepad follows WORKSPACE_ENABLE's gray rollout pattern.
    const notepadChats = config.notepadChatIds.size > 0 ? config.notepadChatIds : config.toolChatIds;
    const notepad =
        config.notepadEnabled &&
        (toolOverrideOf(overrides, 'notepad') ?? notepadChats.has(chatId)) &&
        isEnabled(NOTEPAD_TOOL_NAME);
    const notepadReadOnly = notepad && options?.notepadReadOnly === true;

    // Scheduled tasks follow the WORKSPACE_ENABLE / WIDGET_ENABLE gray-switch pattern.
    // spawnDepth > 0 (reserved for Phase 3 scheduled agent turns) unconditionally disables
    // schedule_task to prevent recursive task creation bombs.
    const spawnDepth = options?.spawnDepth ?? 0;
    const schedulerChats =
        config.schedulerChatIds.size > 0 ? config.schedulerChatIds : config.toolChatIds;
    const scheduler =
        spawnDepth === 0 &&
        config.schedulerEnabled &&
        (toolOverrideOf(overrides, 'scheduler') ?? schedulerChats.has(chatId)) &&
        isEnabled(SCHEDULE_TASK_TOOL_NAME);

    return {
        mcpServers,
        isMcpToolEnabled: isEnabled,
        sms:
            sideEffectGate('sms') &&
            config.ownerSmsUrl !== '' &&
            smsInstanceAllowed &&
            isEnabled(SEND_SMS_TOOL_NAME),
        image,
        imageSearch,
        sendImage: sendImageEnabled && (image || imageSearch),
        imageReverseSearch:
            sideEffectGate('imageReverseSearch') &&
            config.imageTools &&
            config.imageReverseSearch &&
            isEnabled(FIND_IMAGE_TOOL_NAME),
        // Reading a picture is only useful to a model that can see it; the panel
        // may switch it off, but cannot switch it on without find_image(web)
        imageFetch:
            imageSearch &&
            toolOverrideOf(overrides, 'imageFetch') !== false &&
            capabilities.supportsImageInput &&
            isEnabled(FETCH_IMAGE_TOOL_NAME),
        // Crop/frames share the "读取图片" panel group but don't need
        // fetch_image itself: they are offered whenever the group is on, the
        // model can see pictures and the media sidecar is configured.
        imageCrop:
            imageSearch &&
            toolOverrideOf(overrides, 'imageFetch') !== false &&
            capabilities.supportsImageInput &&
            tgsConverterReady &&
            isEnabled(CROP_IMAGE_TOOL_NAME),
        imageFrames:
            imageSearch &&
            toolOverrideOf(overrides, 'imageFetch') !== false &&
            capabilities.supportsImageInput &&
            tgsConverterReady &&
            isEnabled(EXTRACT_FRAMES_TOOL_NAME),
        sticker:
            sideEffectGate('sticker') &&
            config.stickerTools &&
            config.stickerSetName !== '' &&
            isEnabled(SEND_STICKER_TOOL_NAME),
        file: sideEffectGate('file') && config.fileTools && isEnabled(SEND_FILE_TOOL_NAME),
        history: historyAllowed,
        // Self-reporting is chat-scoped like the other side-effecting tools: it
        // writes a row, and the row is about this deployment, not the user.
        harnessIssues:
            sideEffectGate('harnessIssues') &&
            config.harnessIssues &&
            isEnabled(HARNESS_ISSUE_TOOL_NAME),
        widget,
        workspace,
        workspacePreview,
        handoff,
        // Deliberate exception to the "side-effecting tools follow TOOL_CHAT_IDS"
        // rule: a reaction spends no external service, fails harmlessly and is
        // visible only in this chat, so it is on everywhere by default and the
        // panel may switch it off. DISABLED_TOOLS still kills it.
        reaction:
            isEnabled(REACT_TO_MESSAGE_TOOL_NAME) &&
            toolOverrideOf(overrides, 'reaction') !== false,
        skills,
        notepad,
        notepadReadOnly,
        scheduler,
    };
};
