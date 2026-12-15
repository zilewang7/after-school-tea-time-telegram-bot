/**
 * Client tool contract shared by the platforms and the tool providers.
 *
 * Only contracts live here; concrete tools (SMS, image generation) are built by
 * the reply layer and injected per turn, so the AI layer never imports them.
 */
import type { SniffedMediaMime } from '../image-generation/image-mime.js';
import type {
    FileDelivery,
    GroundingData,
    StickerDelivery,
    ToolCallLink,
    ToolChatAction,
    ToolStatus,
    WidgetDelivery,
} from '../types.js';

export type { ToolChatAction, ToolStatus } from '../types.js';

export interface ToolDefinition {
    /** Name the model sees; unique per turn; ^[A-Za-z_][A-Za-z0-9_-]{0,63}$ */
    readonly name: string;
    readonly description: string;
    /** Object JSON Schema; wire formats adapt it per provider */
    readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ToolCall {
    /** Provider call id; synthesized by the platform when the provider has none */
    readonly id: string;
    readonly name: string;
    /** Raw JSON arguments exactly as the model produced them */
    readonly argumentsJson: string;
}

export interface ToolImage {
    readonly data: Buffer;
    readonly mimeType: string;
    readonly caption?: string;
    /** Telegram spoiler overlay: the chat shows the picture blurred until tapped */
    readonly spoiler?: boolean;
    /** Deliver as a Telegram static WebP sticker via sendSticker */
    readonly asSticker?: boolean;
}

/**
 * An image the model itself should see (thumbnails of a search, a page being
 * checked). Never delivered to the chat: only `images` goes out.
 *
 * `video/mp4` is a GIF re-encoded so the model can watch the motion: a GIF
 * given as an image is read as a single frame. Only platforms whose
 * capabilities say `supportsVideoToolResult` get one (currently Gemini); the
 * other replay paths keep receiving still frames.
 */
export interface ToolModelImage {
    readonly data: Buffer;
    /** PNG / JPEG / WebP, a GIF (bare-URL fallback), or an mp4 made from a GIF */
    readonly mimeType: SniffedMediaMime | 'video/mp4';
    /** Short model-facing label, e.g. `[s3] 标题 — example.com` */
    readonly caption: string;
    /**
     * The bytes are already the model-facing version (a derivative, a
     * stand-in thumbnail, or an original the tool judged fine); the reply's
     * derivative pass leaves them alone (design 2026-1213-0215).
     */
    readonly modelReady?: boolean;
}

/**
 * How one call reads in the Tools block's per-call log (design 2026-1119-1835).
 * A handler fills what only it knows (hit counts, candidate ids, sizes); the
 * dispatcher derives a generic summary when it does not.
 */
export interface ToolCallTrace {
    /** Display form of the arguments; absent = derive one from the raw JSON */
    readonly argument?: string;
    /** Display form of the outcome; absent = derive one from the result content */
    readonly result?: string;
    /**
     * Clickable spans of this call's display line, e.g. `h45` → its archived
     * message (design 2026-1120-1617). Persisted with the record: a replay or a
     * restart keeps the links, unlike the reply-scoped `hN` numbering.
     */
    readonly links?: readonly ToolCallLink[];
}

export interface ToolResult {
    /** What the model reads back */
    readonly content: string;
    readonly isError: boolean;
    /** Images that become part of the bot reply */
    readonly images: readonly ToolImage[];
    /** Stickers that become part of the bot reply (one per reply) */
    readonly stickers?: readonly StickerDelivery[];
    /** Files that become part of the bot reply (only the last one is delivered) */
    readonly files?: readonly FileDelivery[];
    /** Chat UI cards that become part of the bot reply (one per reply) */
    readonly widgets?: readonly WidgetDelivery[];
    /** Images only the model sees, replayed after the tool result */
    readonly modelImages?: readonly ToolModelImage[];
    /** Record for the merged Tools/Sources block; null = usage count only */
    readonly record: GroundingData | null;
    /** Display trace for the per-call log; absent = derived generically */
    readonly trace?: ToolCallTrace;
    /**
     * Sub-labels of a successful call, each also counted in toolUsage as
     * `<tool>:<label>` (e.g. `load_skill:history-sql`), so metrics can tell
     * what the call did. They are not extra calls: totals skip them.
     */
    readonly usageDetails?: readonly string[];
}

export interface ToolHandler {
    readonly definition: ToolDefinition;
    /** Status line while this tool runs; a function derives it from the parsed arguments */
    readonly statusText?: string | ((args: Readonly<Record<string, unknown>>) => string | undefined);
    /** Chat action while this tool runs; a function derives it from the parsed arguments; 'typing' when absent */
    readonly chatAction?: ToolChatAction | ((args: Readonly<Record<string, unknown>>) => ToolChatAction | undefined);
    /** Should not throw; the dispatcher converts throws into error results anyway */
    readonly execute: (args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolResult>;
}

export interface TurnTools {
    readonly definitions: readonly ToolDefinition[];
    /** Never throws: unknown names, bad JSON and handler failures come back as error results */
    readonly execute: (call: ToolCall, signal?: AbortSignal) => Promise<ToolResult>;
    /** What to show while the named tool runs */
    readonly statusOf: (name: string, argumentsJson?: string) => ToolStatus;
}
