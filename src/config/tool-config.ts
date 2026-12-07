/**
 * Client tool settings, read from the env once (on first use).
 *
 * - TOOL_CHAT_IDS: chats offered the tools with side effects (owner SMS, image
 *   generation), comma-separated
 * - DISABLED_TOOLS: tool names (MCP tools by their original name) or MCP server
 *   keys switched off, comma-separated
 * - GEMINI_CLIENT_TOOLS=0: Gemini keeps its built-in search tools only
 * - IMAGE_TOOLS=0: no find_image(web) / fetch_image / send_image
 * - IMAGE_SEARCH_URL: the SearXNG base URL (default http://searxng:8080)
 * - IMAGE_SEARCH_ENGINES: comma-separated SearXNG engines; empty = its defaults
 * - IMAGE_SEARCH_SAFESEARCH: 0 / 1 / 2, fixed for the model (default 1)
 * - IMAGE_SEARCH_GROUNDING=0: image generation does not declare imageSearch
 * - IMAGE_REVERSE_SEARCH=0: no find_image(reverse) (Yandex reverse image search)
 * - OWNER_SMS_MCP_URL: the owner SMS endpoint; empty = no SMS tool
 * - OWNER_SMS_ALLOW_TEST=1: the test instance may send SMS too (off by default:
 *   it inherits the production env)
 * - OWNER_USER_ID / OWNER_DISPLAY_NAME / OWNER_SHORT_NAME: who send_sms_to_owner
 *   reaches, the short name being what the chat calls them. They live in the
 *   env, never in the code: the repository is public.
 * - STICKER_SET_NAME: the fixed Telegram sticker pack send_sticker draws from;
 *   empty = no sticker tools
 * - STICKER_TOOLS=0: no send_sticker / fetch_image(sticker)
 * - FILE_TOOLS=0: no send_file (the model writing a text file into the chat)
 * - HISTORY_TOOLS=0: no history tool (luoxu's archive)
 * - HISTORY_CHAT_IDS: chats whose history luoxu archives, comma-separated
 * - HARNESS_ISSUES=0: no harness_issue tool
 * - WIDGET_ENABLE=1: offer send_widget (Phase 0 default off; the readiness
 *   probe and the switch make it safe to turn on when Telegram opens widgets
 *   for group chats and the self-hosted Bot API is 10.4)
 * - WIDGET_CHAT_IDS: chats offered the widget tools (empty = TOOL_CHAT_IDS)
 * - WIDGET_ALLOW_HTML=1: additionally allow the model to write full widget
 *   HTML; default only the A2UI subset is accepted
 * - WIDGET_API_ROOT: Bot API root used for widget calls (cloud, or local after
 *   the self-hosted server is 10.4)
 * - WIDGET_READY_CHECK=0: no startup readiness probe
 * - WIDGET_MAX_HTML_BYTES / WIDGET_MAX_GZIP_BYTES: server limits, kept as
 *   configuration so a future Telegram change only touches .env
 * - WIDGET_PROBE_CHAT_ID: chat the owner /widget_probe sends a throwaway widget to
 * - WORKSPACE_ENABLE=1: offer the workspace draft tools (default off, the
 *   WIDGET_ENABLE pattern: enable it for the chats in WORKSPACE_CHAT_IDS first)
 * - WORKSPACE_CHAT_IDS: chats offered the workspace tools (empty = TOOL_CHAT_IDS)
 * - WORKSPACE_MAX_FILE_BYTES / WORKSPACE_MAX_CONVERSATION_BYTES /
 *   WORKSPACE_MAX_FILES / WORKSPACE_MAX_GLOBAL_BYTES: workspace quotas
 * - SKILLS_ENABLE=0: disables load_skill and the skill catalog tail (default on)
 * - SKILLS_CHAT_IDS: chats allowed skills; empty = all chats allowed by default
 * - SKILLS_DIR: override repository skills directory (tests)
 * - NOTEPAD_ENABLE=1: offer the per-chat long-term notepad tool (default off)
 * - NOTEPAD_CHAT_IDS: chats offered notepad (empty = TOOL_CHAT_IDS)
 * - NOTEPAD_MAX_ENTRIES / NOTEPAD_MAX_CHAT_CHARS / NOTEPAD_MAX_GLOBAL_BYTES: notepad quotas
 * - SCHEDULER_ENABLE=1: offer schedule_task and enable /tasks scheduling (default off)
 * - SCHEDULER_CHAT_IDS: chats offered schedule_task (empty = TOOL_CHAT_IDS)
 * - SCHEDULER_MAX_PER_CHAT / SCHEDULER_MAX_PER_USER / SCHEDULER_MAX_GLOBAL: active task quotas
 */
import {
    NOTEPAD_DEFAULT_MAX_CHAT_CHARS,
    NOTEPAD_DEFAULT_MAX_ENTRIES,
    NOTEPAD_DEFAULT_MAX_GLOBAL_BYTES,
} from '../shared/contracts/notepad.js';
import { parseChatIdList } from './chat-id-list.js';
import type { EnvSource } from './env-source.js';

export interface OwnerIdentity {
    /** Telegram user id; null when not configured */
    readonly userId: string | null;
    readonly displayName: string;
    /** What the chat calls the owner; null when not configured */
    readonly shortName: string | null;
}

export interface ToolConfig {
    readonly toolChatIds: ReadonlySet<number>;
    readonly disabledTools: ReadonlySet<string>;
    readonly geminiClientTools: boolean;
    /** find_image(web) / send_image / fetch_image are on */
    readonly imageTools: boolean;
    readonly imageSearchUrl: string;
    /** Comma-joined SearXNG engines; empty = the instance's own default */
    readonly imageSearchEngines: string;
    readonly imageSearchSafesearch: 0 | 1 | 2;
    /** Image generation declares searchTypes.imageSearch (supported models only) */
    readonly imageSearchGrounding: boolean;
    /** find_image(reverse) is offered */
    readonly imageReverseSearch: boolean;
    /** Empty when not configured */
    readonly ownerSmsUrl: string;
    /** The fixed sticker pack; empty = sticker tools off */
    readonly stickerSetName: string;
    /** STICKER_TOOLS is not 0 */
    readonly stickerTools: boolean;
    /** FILE_TOOLS is not 0 */
    readonly fileTools: boolean;
    /** HISTORY_TOOLS is not 0 */
    readonly historyTools: boolean;
    /** HARNESS_ISSUES is not 0: the model may record harness friction itself */
    readonly harnessIssues: boolean;
    /** Chats allowed to search the archive (they must also be indexed by luoxu) */
    readonly historyChatIds: ReadonlySet<number>;
    /** luoxu base URL; empty = no history tools */
    readonly historyBaseUrl: string;
    readonly ownerSmsAllowTest: boolean;
    readonly owner: OwnerIdentity;
    /** WIDGET_ENABLE is 1: send_widget may be offered */
    readonly widgetEnabled: boolean;
    /** Chats offered the widget tools; empty = toolChatIds */
    readonly widgetChatIds: ReadonlySet<number>;
    /** WIDGET_ALLOW_HTML is 1: the model may write full widget HTML */
    readonly widgetAllowHtml: boolean;
    /** Bot API root for widget calls (cloud API, or local once it is 10.4) */
    readonly widgetApiRoot: string;
    /** WIDGET_READY_CHECK is not 0: probe the widget methods at startup */
    readonly widgetReadyCheck: boolean;
    /** Chat /widget_probe sends a throwaway widget to; null when unset */
    readonly widgetProbeChatId: number | null;
    /** Server limit: widget HTML bytes before compression */
    readonly widgetMaxHtmlBytes: number;
    /** Server limit: widget HTML bytes after zlib level 9 */
    readonly widgetMaxGzipBytes: number;
    /**
     * Base URL of the widget-render sidecar; empty = rendering disabled.
     * Defaults to the compose service; set WIDGET_RENDER_URL= (empty) to turn it off.
     */
    readonly widgetRenderUrl: string;
    /** WIDGET_GROUP_FALLBACK is 1: groups get a Mini App link with a large preview instead of an image */
    readonly widgetGroupFallback: boolean;
    /** SHARE_ENABLED is not 0: the public share pages and the share API are on */
    readonly shareEnabled: boolean;
    /** WORKSPACE_ENABLE is 1: the model workspace (draft files) tools may be offered */
    readonly workspaceEnabled: boolean;
    /** Chats offered the workspace tools; empty = toolChatIds */
    readonly workspaceChatIds: ReadonlySet<number>;
    /** One workspace file may not exceed this many bytes */
    readonly workspaceMaxFileBytes: number;
    /** One conversation's workspace may not exceed this many bytes */
    readonly workspaceMaxConversationBytes: number;
    /** One conversation's workspace may not hold more files than this */
    readonly workspaceMaxFiles: number;
    /** All workspaces together may not exceed this many bytes */
    readonly workspaceMaxGlobalBytes: number;
    /** SKILLS_ENABLE is not 0: load_skill and the skill catalog tail may be offered */
    readonly skillsEnabled: boolean;
    /** Chats allowed skills; null = SKILLS_CHAT_IDS empty (all chats allowed by default) */
    readonly skillsChatIds: ReadonlySet<number> | null;
    /** Override skills directory; empty = <cwd>/skills */
    readonly skillsDir: string;
    /** NOTEPAD_ENABLE is 1: the per-chat long-term notepad tool may be offered */
    readonly notepadEnabled: boolean;
    /** Chats offered notepad; empty = toolChatIds */
    readonly notepadChatIds: ReadonlySet<number>;
    /** Maximum entries per chat */
    readonly notepadMaxEntries: number;
    /** Maximum total content code points per chat */
    readonly notepadMaxChatChars: number;
    /** Maximum total content UTF-8 bytes across all chats */
    readonly notepadMaxGlobalBytes: number;
    /** SCHEDULER_ENABLE is 1: schedule_task tool and scheduler delivery are enabled */
    readonly schedulerEnabled: boolean;
    /** Chats offered schedule_task; empty = toolChatIds */
    readonly schedulerChatIds: ReadonlySet<number>;
    /** Max active (pending/running) scheduled tasks per chat */
    readonly schedulerMaxPerChat: number;
    /** Max active (pending/running) scheduled tasks per creator in one chat */
    readonly schedulerMaxPerUser: number;
    /** Max active (pending/running) scheduled tasks globally */
    readonly schedulerMaxGlobal: number;
}

/** Special DISABLED_TOOLS entry that disables only `workspace(action="preview")` */
export const WORKSPACE_PREVIEW_DISABLE_KEY = 'workspace_preview';

const LEGACY_DISABLED_TOOL_NAMES: ReadonlySet<string> = new Set([
    'get_ui_guide',
    'search_images',
    'search_by_image',
    'search_history',
    'read_history',
    'list_harness_issues',
    'create_harness_issue',
    'workspace_write',
    'workspace_read',
    'workspace_list',
    'workspace_find',
    'workspace_edit',
    'workspace_copy',
    'workspace_delete',
]);

/** Stands in for OWNER_DISPLAY_NAME when it is not set */
const DEFAULT_OWNER_NAME = '机主';

const splitList = (raw: string | undefined): string[] =>
    (raw ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

/** A trimmed env value; null when unset or blank */
const optionalValue = (raw: string | undefined): string | null => raw?.trim() || null;

const DEFAULT_IMAGE_SEARCH_URL = 'http://searxng:8080';

/** A positive integer env value; anything else keeps the default */
const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
    const parsed = Number.parseInt((raw ?? '').trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** A single chat id env value (may be negative); null when unset or invalid */
const parseOptionalChatId = (raw: string | undefined): number | null => {
    const parsed = Number.parseInt((raw ?? '').trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
};

/** 0 / 1 / 2; anything else keeps the moderate default */
const parseSafesearch = (raw: string | undefined): 0 | 1 | 2 => {
    const parsed = Number.parseInt((raw ?? '').trim(), 10);
    return parsed === 0 || parsed === 2 ? parsed : 1;
};

const readOwner = (env: EnvSource): OwnerIdentity => {
    const displayName = optionalValue(env.OWNER_DISPLAY_NAME) ?? DEFAULT_OWNER_NAME;
    const shortName = optionalValue(env.OWNER_SHORT_NAME);
    return {
        userId: optionalValue(env.OWNER_USER_ID),
        displayName,
        // A short name equal to the display name adds nothing
        shortName: shortName === displayName ? null : shortName,
    };
};

/** The settings in `env`; exported for tests, the app goes through getToolConfig */
export const readToolConfig = (env: EnvSource = process.env): ToolConfig => {
    const disabledTools = new Set(splitList(env.DISABLED_TOOLS));
    const legacyDisabled = [...disabledTools].filter((name) => LEGACY_DISABLED_TOOL_NAMES.has(name));
    if (legacyDisabled.length > 0) {
        console.warn(`[config] legacy DISABLED_TOOLS name ignored: ${legacyDisabled.join(', ')}`);
    }
    const skillsChatList = parseChatIdList(env.SKILLS_CHAT_IDS);
    return {
    toolChatIds: new Set(parseChatIdList(env.TOOL_CHAT_IDS)),
    disabledTools,
    geminiClientTools: env.GEMINI_CLIENT_TOOLS !== '0',
    imageTools: env.IMAGE_TOOLS !== '0',
    imageSearchUrl: optionalValue(env.IMAGE_SEARCH_URL) ?? DEFAULT_IMAGE_SEARCH_URL,
    imageSearchEngines: splitList(env.IMAGE_SEARCH_ENGINES).join(','),
    imageSearchSafesearch: parseSafesearch(env.IMAGE_SEARCH_SAFESEARCH),
    imageSearchGrounding: env.IMAGE_SEARCH_GROUNDING !== '0',
    imageReverseSearch: env.IMAGE_REVERSE_SEARCH !== '0',
    ownerSmsUrl: env.OWNER_SMS_MCP_URL?.trim() ?? '',
    ownerSmsAllowTest: env.OWNER_SMS_ALLOW_TEST === '1',
    stickerSetName: optionalValue(env.STICKER_SET_NAME) ?? '',
    stickerTools: env.STICKER_TOOLS !== '0',
    fileTools: env.FILE_TOOLS !== '0',
    historyTools: env.HISTORY_TOOLS !== '0',
    harnessIssues: env.HARNESS_ISSUES !== '0',
    historyChatIds: new Set(parseChatIdList(env.HISTORY_CHAT_IDS)),
    historyBaseUrl: optionalValue(env.LUOXU_PREVIEW_URL) ?? '',
    widgetEnabled: env.WIDGET_ENABLE === '1',
    widgetChatIds: new Set(parseChatIdList(env.WIDGET_CHAT_IDS)),
    widgetAllowHtml: env.WIDGET_ALLOW_HTML === '1',
    widgetApiRoot: optionalValue(env.WIDGET_API_ROOT) ?? 'https://api.telegram.org',
    widgetReadyCheck: env.WIDGET_READY_CHECK !== '0',
    widgetProbeChatId: parseOptionalChatId(env.WIDGET_PROBE_CHAT_ID),
    widgetMaxHtmlBytes: parsePositiveInt(env.WIDGET_MAX_HTML_BYTES, 32768),
    widgetMaxGzipBytes: parsePositiveInt(env.WIDGET_MAX_GZIP_BYTES, 4096),
    // Undefined keeps the compose default; an explicitly empty value disables rendering
    widgetRenderUrl:
        env.WIDGET_RENDER_URL === undefined
            ? 'http://widget-render:8099'
            : env.WIDGET_RENDER_URL.trim(),
    widgetGroupFallback: env.WIDGET_GROUP_FALLBACK === '1',
    shareEnabled: env.SHARE_ENABLED !== '0',
    workspaceEnabled: env.WORKSPACE_ENABLE === '1',
    workspaceChatIds: new Set(parseChatIdList(env.WORKSPACE_CHAT_IDS)),
    workspaceMaxFileBytes: parsePositiveInt(env.WORKSPACE_MAX_FILE_BYTES, 1024 * 1024),
    workspaceMaxConversationBytes: parsePositiveInt(
        env.WORKSPACE_MAX_CONVERSATION_BYTES,
        10 * 1024 * 1024
    ),
    workspaceMaxFiles: parsePositiveInt(env.WORKSPACE_MAX_FILES, 100),
    workspaceMaxGlobalBytes: parsePositiveInt(
        env.WORKSPACE_MAX_GLOBAL_BYTES,
        1024 * 1024 * 1024
    ),
    skillsEnabled: env.SKILLS_ENABLE !== '0',
    skillsChatIds: skillsChatList.length > 0 ? new Set(skillsChatList) : null,
    skillsDir: optionalValue(env.SKILLS_DIR) ?? '',
    notepadEnabled: env.NOTEPAD_ENABLE === '1',
    notepadChatIds: new Set(parseChatIdList(env.NOTEPAD_CHAT_IDS)),
    notepadMaxEntries: parsePositiveInt(env.NOTEPAD_MAX_ENTRIES, NOTEPAD_DEFAULT_MAX_ENTRIES),
    notepadMaxChatChars: parsePositiveInt(env.NOTEPAD_MAX_CHAT_CHARS, NOTEPAD_DEFAULT_MAX_CHAT_CHARS),
    notepadMaxGlobalBytes: parsePositiveInt(
        env.NOTEPAD_MAX_GLOBAL_BYTES,
        NOTEPAD_DEFAULT_MAX_GLOBAL_BYTES
    ),
    schedulerEnabled: env.SCHEDULER_ENABLE === '1',
    schedulerChatIds: new Set(parseChatIdList(env.SCHEDULER_CHAT_IDS)),
    schedulerMaxPerChat: parsePositiveInt(env.SCHEDULER_MAX_PER_CHAT, 20),
    schedulerMaxPerUser: parsePositiveInt(env.SCHEDULER_MAX_PER_USER, 5),
    schedulerMaxGlobal: parsePositiveInt(env.SCHEDULER_MAX_GLOBAL, 200),
    owner: readOwner(env),
    };
};

let cachedToolConfig: ToolConfig | undefined;

export const getToolConfig = (): ToolConfig => {
    cachedToolConfig ??= readToolConfig();
    return cachedToolConfig;
};

export interface OwnerLabelOptions {
    /** How the id is introduced, e.g. `Telegram id` */
    readonly idLabel: string;
    /** Lead with the short name, the display name moving into the brackets */
    readonly withShortName: boolean;
}

/**
 * The owner as model-facing text names them: `阿主（阿主 某某，Telegram id 1）`
 * with the short name, `阿主 某某（id 1）` without; unset parts drop out.
 */
export const formatOwnerLabel = (owner: OwnerIdentity, options: OwnerLabelOptions): string => {
    const leadName = options.withShortName && owner.shortName !== null ? owner.shortName : owner.displayName;
    const details = [
        leadName === owner.displayName ? null : owner.displayName,
        owner.userId === null ? null : `${options.idLabel} ${owner.userId}`,
    ].filter((detail): detail is string => detail !== null);
    return details.length > 0 ? `${leadName}（${details.join('，')}）` : leadName;
};
