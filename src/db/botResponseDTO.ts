/**
 * Bot Response data model
 * Manages bot responses with version history and button states
 */
import type {
    InferAttributes,
    InferCreationAttributes,
} from '@sequelize/core';
import {
    DataTypes,
    Model,
} from '@sequelize/core';
import { sequelize } from './config.js';
import type { StoredReplyMedia } from '../shared/reply-media.js';

/**
 * Button state for bot responses
 */
export enum ButtonState {
    /** No buttons (normal completion, single version) */
    NONE = 'none',
    /** Show stop button (streaming in progress) */
    PROCESSING = 'processing',
    /** Show retry button only (first stop/error) */
    RETRY_ONLY = 'retry_only',
    /** Has multiple versions, show [< retry >] */
    HAS_VERSIONS = 'has_versions',
    /** User edited message, show retry with special text */
    EDIT_DETECTED = 'edit_detected',
}

/**
 * The sticker a version sent, enough to send it again after a version switch.
 * The bytes live in `imageBase64`; this is the pack metadata.
 */
export interface StoredSticker {
    packIndex: number;
    label: string;
    emoji: string;
    fileId: string;
    fileUniqueId: string;
}

/**
 * A text file a version sent, enough to re-send it after a version switch.
 * The bytes live in `fileBase64`.
 */
export interface StoredFile {
    /** Name the chat downloads, e.g. `SKILL.md` */
    name: string;
    /** From the extension, e.g. `text/markdown` */
    mimeType: string;
    sizeBytes: number;
    /** Caption the file went out with; absent when it had none */
    caption?: string;
}

/**
 * A chat UI card a version sent, enough to re-send it after a version switch
 * and to let a later turn read what the chat already shows. The HTML is final:
 * Telegram has no edit-message-html method.
 */
export interface StoredWidget {
    /** a2ui = compiled from the model's surface; html = written by the model */
    mode: 'a2ui' | 'html';
    /** Final self-contained widget HTML */
    html: string;
    /** Caption it went out with; absent when it had none */
    caption?: string;
    /** Telegram message id of the widget message */
    messageId?: number;
    /** UTF-8 bytes of html */
    htmlBytes: number;
    /** zlib level 9 bytes, the number the server enforces */
    zlibBytes: number;
    /** The original A2UI surface, when mode is a2ui */
    surface?: unknown;
    /** 600px-wide rendered PNG (base64); absent when externalized or renderer was unavailable */
    imageBase64?: string;
    /** media_cache key of the 600px-wide rendered PNG (`out:widget:sha256:...`) */
    imageMediaKey?: string;
    /** Delivered as the native widget (private chat) or as a Mini App link fallback (groups) */
    deliveredAs?: 'widget' | 'link';
    /** Share page URL used by the link fallback's preview (groups only) */
    shareUrl?: string;
}

/**
 * Single version of a response
 */
export interface ResponseVersion {
    /** Version number, starting from 1 */
    versionId: number;
    /** ISO timestamp of creation */
    createdAt: string;
    /** Model that generated this version; absent on versions stored before it was recorded */
    model?: string;
    /** All message IDs for this version */
    messageIds: number[];
    /** Current active message ID (where buttons are) */
    currentMessageId: number;
    /** Complete text content */
    text: string;
    /** Thinking content */
    thinkingText?: string;
    /**
     * Token of the long-thinking link this version shows as its first message
     * instead of the thinking quote; absent on versions from before it existed.
     */
    thinkingLinkToken?: string;
    /**
     * Signed token of the folded GoogleSearch footer this version shows as its
     * last message instead of the inline footer; absent on versions from before
     * the feature, or whose footer fit one message anyway.
     */
    searchLinkToken?: string;
    /**
     * Signed token of the folded Tools block this version shows as a link
     * message instead of the inline block (design 2026-1119-1835); absent when
     * the block fit one message or the version is from before the feature.
     */
    toolLogLinkToken?: string;
    /** Grounding/search data */
    groundingData?: any[];
    /** Agent stats / tool usage summary */
    agentStats?: any;
    /** Error message if any */
    errorMessage?: string;
    /** AI model raw response parts */
    modelParts?: any;
    /** Whether stopped by user */
    wasStoppedByUser: boolean;
    /** Image data as base64 (for version switching); a sticker's webp when `sticker` is set */
    imageBase64?: string;
    /** Caption the image went out with (generate_image); re-sent with it on version switching */
    imageCaption?: string;
    /** Set when the visual attachment was a sticker, not an image */
    sticker?: StoredSticker;
    /** Set when the attachment was a file; bytes live in `fileMediaKey` (media_cache) or legacy `fileBase64` */
    file?: StoredFile;
    /** media_cache key of the file bytes (`out:file:sha256:...`) */
    fileMediaKey?: string;
    /** File bytes as base64 (legacy inline copy; version switching prefers `fileMediaKey`) */
    fileBase64?: string;
    /** Set when the attachment was a chat UI card */
    widget?: StoredWidget;
    /**
     * How the version's pictures actually reached the chat (v5 unified media):
     * `rich` = inline pictures in the rich body, `rich-text` = rich body
     * without inline pictures (a fallback), absent = the entities layout
     * (legacy versions and plain replies). Readers prefer `media` and fall
     * back to the legacy single-image `imageBase64` slot.
     */
    delivery?: 'rich' | 'rich-text';
    /** Renderer generation of `richAnswerMarkdown`, so a later dialect upgrade can rebuild instead of replaying an old snapshot */
    richRenderer?: 'v1';
    /** The answer section exactly as the rich body delivered it (replay snapshot; never context/panel text) */
    richAnswerMarkdown?: string;
    /** Every picture this version delivered, in delivery order (inline pictures first, then attachments) */
    media?: StoredReplyMedia[];
    /** Message ids of the pictures sent as separate messages: one id, or the album's ids */
    mediaMessageIds?: number[];
    /**
     * Message IDs of mid-reply interjections that were successfully injected
     * during this version's generation (sorted ascending, deduplicated).
     */
    interjectionMessageIds?: number[];
    /**
     * True when an active mid-reply interjection split the final reply to fresh
     * bottom message(s) and turned `messageIds[0]` into a redirect stub.
     */
    interjectionSplit?: boolean;
}

/**
 * Command type for bot responses
 */
export type CommandType = 'chat' | 'picbanana' | 'picgpt' | 'picgrok' | 'scheduled';

/**
 * Response metadata
 */
export interface ResponseMetadata {
    /** Model used for generation */
    model: string;
    /** Whether response contains images */
    hasImage: boolean;
    /** Whether the visual attachment is a sticker */
    hasSticker?: boolean;
    /** Whether the attachment is a file */
    hasFile?: boolean;
    /** Whether the attachment is a chat UI card */
    hasWidget?: boolean;
    /** Command type that generated this response */
    commandType?: CommandType;
    /** Input token count */
    promptTokens?: number;
    /** Output token count */
    completionTokens?: number;
}

/**
 * Bot Response model
 */
export class BotResponse extends Model<
    InferAttributes<BotResponse>,
    InferCreationAttributes<BotResponse>
> {
    /** Reply's first message id; half of the composite primary key */
    declare messageId: number;

    /** Chat the reply lives in; the other half of the composite primary key */
    declare chatId: number;

    /** User message ID that this response replies to */
    declare userMessageId: number;

    /** Current version index being displayed */
    declare currentVersionIndex: number;

    /** All versions (JSON: ResponseVersion[]) */
    declare versions: string;

    /** Current button state */
    declare buttonState: ButtonState;

    /** Metadata (JSON: ResponseMetadata) */
    declare metadata: string;

    /** Created timestamp */
    declare createdAt?: Date;

    /** Updated timestamp */
    declare updatedAt?: Date;

    /**
     * Get parsed versions array
     */
    getVersions(): ResponseVersion[] {
        try {
            return JSON.parse(this.versions || '[]');
        } catch {
            return [];
        }
    }

    /**
     * Set versions array
     */
    setVersions(versions: ResponseVersion[]): void {
        this.versions = JSON.stringify(versions);
    }

    /**
     * Get current version
     */
    getCurrentVersion(): ResponseVersion | null {
        const versions = this.getVersions();
        return versions[this.currentVersionIndex] ?? null;
    }

    /**
     * Add a new version
     */
    addVersion(version: ResponseVersion): void {
        const versions = this.getVersions();
        versions.push(version);
        this.setVersions(versions);
        this.currentVersionIndex = versions.length - 1;
    }

    /**
     * Get parsed metadata
     */
    getMetadata(): ResponseMetadata {
        try {
            return JSON.parse(this.metadata || '{}');
        } catch {
            return { model: 'unknown', hasImage: false };
        }
    }

    /**
     * Set metadata
     */
    setMetadata(metadata: ResponseMetadata): void {
        this.metadata = JSON.stringify(metadata);
    }

    /**
     * Check if this response has multiple versions
     */
    hasMultipleVersions(): boolean {
        return this.getVersions().length > 1;
    }

    /**
     * Check if can switch to previous version
     */
    canSwitchPrev(): boolean {
        return this.currentVersionIndex > 0;
    }

    /**
     * Check if can switch to next version
     */
    canSwitchNext(): boolean {
        const versions = this.getVersions();
        return this.currentVersionIndex < versions.length - 1;
    }
}

BotResponse.init(
    {
        // Composite key (chatId, messageId): a Telegram message id is unique
        // only inside its chat, so a single-column key would let two chats'
        // replies overwrite each other.
        messageId: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            allowNull: false,
        },
        chatId: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            allowNull: false,
        },
        userMessageId: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        currentVersionIndex: {
            type: DataTypes.INTEGER,
            defaultValue: 0,
            allowNull: false,
        },
        versions: {
            type: DataTypes.JSON,
            defaultValue: '[]',
            allowNull: false,
        },
        buttonState: {
            type: DataTypes.STRING,
            defaultValue: ButtonState.NONE,
            allowNull: false,
        },
        metadata: {
            type: DataTypes.JSON,
            defaultValue: '{}',
            allowNull: false,
        },
        createdAt: {
            type: DataTypes.DATE,
            defaultValue: DataTypes.NOW,
            allowNull: false,
        },
        updatedAt: {
            type: DataTypes.DATE,
            defaultValue: DataTypes.NOW,
            allowNull: false,
        },
    },
    {
        sequelize,
        tableName: 'bot_responses',
        timestamps: true,
        indexes: [
            { fields: ['chatId', 'userMessageId'] },
            // (chatId, messageId) is the primary key; no separate index needed
            // Expiry sweep in the hourly cleanup
            { fields: ['createdAt'] },
        ],
    }
);
