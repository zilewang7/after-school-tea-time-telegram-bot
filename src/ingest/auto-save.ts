import type { Bot } from "grammy";
import type { Api } from "grammy";
import { match } from "ts-pattern";
import { getBotUserIdNumber, getBotUserName, getBotUserNameRaw } from "../config/bot-identity.js";
import { MEDIA_INLINE_MAX_BYTES, mediaBlobMaxBytes } from "../config/media-store-config.js";
import { isCustomEmojiEnabled } from "../config/tuning.js";
import { getLocalApiRoot } from "../config/runtime.js";
import { saveMessage, findBotResponseByMessageId, BotResponse, ButtonState } from "../db/index.js";
import { deleteOrphanReactions } from '../db/queries/reaction-queries.js';
import { deleteOrphanReplyParts, deleteReplyPartsForCanonical } from '../db/queries/reply-part-queries.js';
import {
    deleteExpiredNotepadEntriesByIds,
    listExpiredNotepadEntryIds,
} from '../db/queries/notepad-queries.js';
import { runInTransaction } from '../db/transaction.js';
import { parseChatCommand, serializeChatCommand } from "../shared/chat-command-parser.js";
import { withBusyRetry } from "../db/busy-retry.js";
import { Message } from "../db/messageDTO.js";
import {
    clearMessageFileBytesByKeys,
    deleteBotResponsesByKeys,
    deleteCustomEmojiAssetsByIds,
    deleteLinkPreviewsByUrls,
    deleteMediaCacheByIds,
    deleteMessageLinksByIds,
    deleteSettingsAuditByIds,
    deleteStaleMessageChunk,
    deleteStaleWorkspaceFilesByIds,
    deleteTgMessageLinksByUrls,
    getMediaBlobTotalBytes,
    listAllActiveBlobPaths,
    listLruBlobEvictionCandidates,
    listMessagesWithStaleFileBytes,
    listProtectedShareMediaKeys,
    listStaleBotResponseKeys,
    listStaleCustomEmojiAssetIds,
    listStaleLinkPreviewUrls,
    listStaleMediaCacheRows,
    listStaleMessageKeys,
    listStaleMessageLinkIds,
    listStaleSettingsAuditIds,
    listStaleTgMessageLinkUrls,
    listStaleWorkspaceFileIds,
    type RetentionMessageKey,
    type StaleMessageDeleteCounts,
} from '../db/queries/retention-cleanup-queries.js';
import { deleteBlob, sweepOrphanBlobs } from '../services/media-blob-store.js';
import {
    getMediaGroupIdTemp,
    setMediaGroupIdTemp,
    addAsyncFileSaveTask,
    removeAsyncFileSaveTask,
    retainAsyncFileSaveTasks,
    addAsyncPreviewTask,
    removeAsyncPreviewTask,
    retainAsyncPreviewTasks,
    addAsyncOcrTask,
    removeAsyncOcrTask,
    retainAsyncOcrTasks,
    markPendingEditWhileProcessing,
    showsResumableVersion,
} from '../state.js';
import { recordContextMessageEdit } from '../reply/interjection/index.js';
import {
    applyReplyMarkupSafe,
    buildResponseButtons,
    isNativeWidgetVersion,
} from '../telegram/response-buttons.js';
import { getReusableCachedMedia, putCachedMedia, sweepExpiredGcsMedia } from '../services/media-cache-service.js';
import { isGeminiSupportedMimeType } from '../ai/supported-mime.js';
import { sniffMediaMime } from '../ai/image-generation/image-mime.js';
import { uploadFileToGcs, uploadBytesToGcs, isGcsEnabled } from '../services/gcs-service.js';
import { acquireLinkPreview, extractFirstUrl, isLuoxuPreviewEnabled } from '../services/luoxu-preview-service.js';
import { acquireTgMessageLinkPreviews, type TgChatLookup } from '../services/tg-message-link-service.js';
import { extractTelegramMessageLinks } from '../shared/telegram-message-link.js';
import { chatTitleOf } from '../telegram/chat-title.js';
import { primeDanmakuSnapshot } from '../services/bilibili-danmaku-service.js';
import { acquireOcr, isLuoxuOcrEnabled } from '../services/luoxu-ocr-service.js';
import {
    convertTgsToWebmOutcome,
    normalizeShortVideo,
    renderTgsStill,
    type TgsRenderFailure,
} from '../services/tgs-client.js';
import {
    ANIMATED_STICKER_STILL_KIND,
    cacheHitStatusOf,
    noteTgsRenderFailure,
    noteTgsRenderSuccess,
    scheduleStillUpgrade,
    type StillUpgradeOutcome,
} from './animated-sticker-upgrade.js';
import { to } from 'await-to-js';
import { readFile, unlink } from 'node:fs/promises';
import type { Document, Message as TgMessage, MessageEntity, MessageOrigin, RichBlock, RichMessage, TextQuote, User } from 'grammy/types';
import { upsertTelegramUser } from '../db/queries/user-queries.js';
import { harvestChatRegistry } from '../db/queries/panel-registry.js';
import { purgeOrphanedExclusions } from '../db/queries/context-exclusions.js';
import {
    deleteScheduledTasksByIds,
    listStaleTerminalScheduledTaskIds,
} from '../db/queries/scheduled-task-queries.js';
import { SCHEDULE_TERMINAL_RETENTION_DAYS } from '../shared/contracts/scheduled-tasks.js';
import { sweepExpiredJailbreakSessions } from '../services/jailbreak-session-service.js';
import { recordCleanupRun } from '../services/cleanup-status.js';
import { entitiesToMarkdown } from 'telegram-md-entities';
import { renderQuoteRichTexts, renderRichMessage, type RichBlocksRenderer } from '../db/rich-message-text.js';
import { describeMessageContent } from '../db/message-kind.js';
import { extractCustomEmojiOccurrences } from '../services/custom-emoji-extractor.js';
import { acquireCustomEmojiAttachments } from '../services/custom-emoji-service.js';
import {
    failPendingCustomEmojiAttachments,
    replaceCustomEmojiAttachments,
} from '../db/queries/message-attachment-queries.js';
import {
    claimMessageRevision,
    updateMessageMediaForRevision,
    type MessageRevisionToken,
} from '../db/queries/message-revision-queries.js';
import { downloadTelegramFileBytes, resolveTelegramFile } from '../services/telegram-file-service.js';

// Parse sizes like "300M", "1G", "500K", "12345" (bare bytes); undefined on bad input
const parseByteSize = (raw: string | undefined): number | undefined => {
    if (!raw) return undefined;
    const matched = /^(\d+)\s*([KMG]?)B?$/i.exec(raw.trim());
    if (!matched || !matched[1]) return undefined;
    const multipliers: Record<string, number> = { '': 1, K: 1024, M: 1024 * 1024, G: 1024 * 1024 * 1024 };
    return Number(matched[1]) * (multipliers[(matched[2] ?? '').toUpperCase()] ?? 1);
};

/**
 * Normalize a small video buffer for Gemini: ultra-short clips (< ~1s) are
 * looped/padded by tgs-converter; normal-length videos pass through unchanged.
 * Returns a null-safe result so a converter outage never blocks media saving.
 */
const normalizeSmallVideo = async (
    data: Buffer,
    mime: string
): Promise<{ data: Buffer; mime: string }> => {
    if (!mime.startsWith('video/')) {
        return { data, mime };
    }
    const normalized = await normalizeShortVideo(data, mime);
    if (!normalized) {
        return { data, mime };
    }
    if (normalized.normalized) {
        console.log(`[autoSave] normalized short video ${data.length}B ${mime} -> ${normalized.data.length}B ${normalized.mimeType}`);
    }
    return { data: normalized.data, mime: normalized.mimeType };
};

// Hard cap on what we even attempt to fetch, overridable via MAX_MEDIA_BYTES in
// .env (e.g. "300M"). Defaults: cloud getFile tops out at 20MB; a self-hosted
// local Bot API server (TG_LOCAL_API_ROOT) raises it (local mode allows up to 2GB).
const MAX_MEDIA_BYTES = parseByteSize(process.env.MAX_MEDIA_BYTES)
    ?? (getLocalApiRoot() ? 200 * 1024 * 1024 : 20 * 1024 * 1024);

type MediaKind =
    | 'photo' | 'sticker' | 'video_sticker' | 'animated_sticker'
    | 'voice' | 'audio' | 'animation' | 'video' | 'video_note' | 'document';

export interface CapturedMedia {
    /** Telegram file_id to download */
    fileId: string;
    /** Stable cache key across re-sends */
    fileUniqueId: string;
    /** Final MIME to persist (animated stickers become video/webm after conversion) */
    mime: string;
    kind: MediaKind;
    /** File size in bytes if Telegram reported it (used for the size cap) */
    sizeBytes?: number;
    /** Video length in seconds if Telegram reported it (drives frame sampling) */
    durationSeconds?: number;
    /** Human-readable hint appended to message text for non-multimodal models */
    hint: string;
    /**
     * Hint used instead of `hint` when only a single frame of an animation could
     * be materialized (animated stickers above the clip node ceiling).
     */
    stillHint?: string;
    /** Animated sticker (.tgs) needs rendering to webm via the converter service */
    needsTgsConversion: boolean;
    /**
     * The MIME was inferred from the file name because Telegram declared none
     * (a photo sent "as a file"). The bytes must confirm it before use.
     */
    mimeGuessed?: boolean;
}

/**
 * Types worth inferring from a file name when Telegram omits the MIME type.
 * Clients that send a photo "as a file" leave it as application/octet-stream,
 * which would otherwise be dropped as an unreadable binary.
 */
const IMAGE_EXTENSION_MIME: ReadonlyMap<string, string> = new Map([
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'],
    ['webp', 'image/webp'],
]);

/** A guessed image type for a document, only for files small enough to inline */
const imageMimeFromDocument = (
    fileName: string | undefined,
    sizeBytes: number | undefined
): string | undefined => {
    // The bytes are verified after download, so only inline-sized files qualify
    if (sizeBytes === undefined || sizeBytes > MEDIA_INLINE_MAX_BYTES) return undefined;
    const extension = fileName?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    return extension ? IMAGE_EXTENSION_MIME.get(extension) : undefined;
};

/**
 * The MIME to store for downloaded bytes. A type read off the file name is only
 * a claim: the bytes decide, so a renamed archive never reaches the model as a
 * picture. Exported for the offline media-capture cases.
 */
export const verifiedMediaMime = (media: CapturedMedia, bytes: Buffer): string | undefined =>
    media.mimeGuessed ? (sniffMediaMime(bytes) ?? undefined) : media.mime;

/** A file sent as a document: the message's own, or a rich message's document block (Bot API 10.3) */
const captureDocument = (document: Document): CapturedMedia => {
    const declaredMime = document.mime_type ?? 'application/octet-stream';
    const fileName = document.file_name ?? 'unknown';
    // A photo sent "as a file" keeps the name but loses the type: fall back
    // to the extension, and let the download confirm the bytes.
    const guessedMime = declaredMime.startsWith('image/')
        ? undefined
        : imageMimeFromDocument(document.file_name, document.file_size);
    const mime = guessedMime ?? declaredMime;
    return {
        fileId: document.file_id,
        fileUniqueId: document.file_unique_id,
        mime,
        kind: 'document',
        sizeBytes: document.file_size,
        hint: mime.startsWith('image/') ? 'a picture' : `a file: ${fileName}, ${declaredMime}`,
        needsTgsConversion: false,
        ...(guessedMime ? { mimeGuessed: true } : {}),
    };
};

/**
 * Resolve a capturable media file from a Telegram message.
 * Returns undefined when the message carries no supported media.
 *
 * Exported for the offline media-capture cases.
 */
export const resolveCapturedMedia = (msg: TgMessage | undefined): CapturedMedia | undefined => {
    if (!msg) return undefined;

    const photo = msg.photo?.at(-1);
    if (photo) {
        const isGroup = Boolean(msg.media_group_id);
        // A live photo also carries its static picture. Only that picture is
        // downloaded, so the hint says what it is instead of a second type
        // annotation (design §2.3: live_photo refines the hint, no new kind).
        const livePhoto = msg.live_photo !== undefined;
        return {
            fileId: photo.file_id,
            fileUniqueId: photo.file_unique_id,
            mime: 'image/jpeg',
            kind: 'photo',
            sizeBytes: photo.file_size,
            hint: isGroup ? 'some pictures' : livePhoto ? 'a picture (live photo)' : 'a picture',
            needsTgsConversion: false,
        };
    }

    const sticker = msg.sticker;
    if (sticker) {
        // The pack emoji is loose metadata (Telegram often assigns one that has
        // nothing to do with the artwork), so it is surfaced as a labelled hint
        // only — never as the message text. What the emoji is worth is spelled
        // out for the model by the sticker nudges in the context builder.
        const emojiNote = sticker.emoji ? `, pack emoji: ${sticker.emoji}` : '';
        // Video sticker (.webm, VP9): download the real animation, Gemini can read it
        if (sticker.is_video) {
            return {
                fileId: sticker.file_id,
                fileUniqueId: sticker.file_unique_id,
                mime: 'video/webm',
                kind: 'video_sticker',
                sizeBytes: sticker.file_size,
                hint: `an animated sticker (a short video clip${emojiNote})`,
                needsTgsConversion: false,
            };
        }
        // Animated sticker (.tgs, Lottie vector): render to webm via converter service
        if (sticker.is_animated) {
            return {
                fileId: sticker.file_id,
                fileUniqueId: sticker.file_unique_id,
                mime: 'video/webm', // after conversion
                kind: 'animated_sticker',
                sizeBytes: sticker.file_size,
                hint: `an animated sticker (a short video clip${emojiNote})`,
                stillHint: `an animated sticker (a still frame only — the animation could not be rendered${emojiNote})`,
                needsTgsConversion: true,
            };
        }
        return {
            fileId: sticker.file_id,
            fileUniqueId: sticker.file_unique_id,
            mime: 'image/webp',
            kind: 'sticker',
            sizeBytes: sticker.file_size,
            hint: sticker.emoji ? `a sticker image (pack emoji: ${sticker.emoji})` : 'a sticker image',
            needsTgsConversion: false,
        };
    }

    const voice = msg.voice;
    if (voice) {
        return {
            fileId: voice.file_id,
            fileUniqueId: voice.file_unique_id,
            mime: voice.mime_type ?? 'audio/ogg',
            kind: 'voice',
            sizeBytes: voice.file_size,
            hint: `a voice message${voice.duration ? `, ${voice.duration}s` : ''}`,
            needsTgsConversion: false,
        };
    }

    const audio = msg.audio;
    if (audio) {
        return {
            fileId: audio.file_id,
            fileUniqueId: audio.file_unique_id,
            mime: audio.mime_type ?? 'audio/mpeg',
            kind: 'audio',
            sizeBytes: audio.file_size,
            hint: `an audio file${audio.file_name ? `: ${audio.file_name}` : ''}`,
            needsTgsConversion: false,
        };
    }

    // A GIF arrives as an animation and, for backward compatibility, also as a
    // document. Read it before document so it keeps its duration and its kind.
    const animation = msg.animation;
    if (animation) {
        return {
            fileId: animation.file_id,
            fileUniqueId: animation.file_unique_id,
            mime: animation.mime_type ?? 'video/mp4',
            kind: 'animation',
            sizeBytes: animation.file_size,
            durationSeconds: animation.duration,
            hint: 'an animation',
            needsTgsConversion: false,
        };
    }

    const video = msg.video;
    if (video) {
        return {
            fileId: video.file_id,
            fileUniqueId: video.file_unique_id,
            mime: video.mime_type ?? 'video/mp4',
            kind: 'video',
            sizeBytes: video.file_size,
            durationSeconds: video.duration,
            hint: 'a video',
            needsTgsConversion: false,
        };
    }

    const videoNote = msg.video_note;
    if (videoNote) {
        return {
            fileId: videoNote.file_id,
            fileUniqueId: videoNote.file_unique_id,
            mime: 'video/mp4',
            kind: 'video_note',
            sizeBytes: videoNote.file_size,
            durationSeconds: videoNote.duration,
            hint: 'a video note',
            needsTgsConversion: false,
        };
    }

    return msg.document ? captureDocument(msg.document) : undefined;
};

/**
 * Collect downloadable media carried inside rich message blocks. Media blocks
 * hold ordinary file_ids (RichBlockPhoto.photo is a plain PhotoSize[], a 10.3
 * document block a plain Document), so the normal getFile pipeline applies.
 * Container blocks nest, hence the recursion. Expandable quotes and button
 * rows carry no files.
 */
const collectRichBlockMedia = (blocks: RichBlock[], found: CapturedMedia[]): void => {
    for (const block of blocks) {
        switch (block.type) {
            case 'photo': {
                const size = block.photo.at(-1);
                if (size) {
                    found.push({
                        fileId: size.file_id,
                        fileUniqueId: size.file_unique_id,
                        mime: 'image/jpeg',
                        kind: 'photo',
                        sizeBytes: size.file_size,
                        hint: 'a picture',
                        needsTgsConversion: false,
                    });
                }
                break;
            }
            case 'video':
                found.push({
                    fileId: block.video.file_id,
                    fileUniqueId: block.video.file_unique_id,
                    mime: block.video.mime_type ?? 'video/mp4',
                    kind: 'video',
                    sizeBytes: block.video.file_size,
                    durationSeconds: block.video.duration,
                    hint: 'a video',
                    needsTgsConversion: false,
                });
                break;
            case 'animation':
                found.push({
                    fileId: block.animation.file_id,
                    fileUniqueId: block.animation.file_unique_id,
                    mime: block.animation.mime_type ?? 'video/mp4',
                    kind: 'video',
                    sizeBytes: block.animation.file_size,
                    durationSeconds: block.animation.duration,
                    hint: 'an animation',
                    needsTgsConversion: false,
                });
                break;
            case 'audio':
                found.push({
                    fileId: block.audio.file_id,
                    fileUniqueId: block.audio.file_unique_id,
                    mime: block.audio.mime_type ?? 'audio/mpeg',
                    kind: 'audio',
                    sizeBytes: block.audio.file_size,
                    hint: `an audio file${block.audio.file_name ? `: ${block.audio.file_name}` : ''}`,
                    needsTgsConversion: false,
                });
                break;
            case 'voice_note':
                found.push({
                    fileId: block.voice_note.file_id,
                    fileUniqueId: block.voice_note.file_unique_id,
                    mime: block.voice_note.mime_type ?? 'audio/ogg',
                    kind: 'voice',
                    sizeBytes: block.voice_note.file_size,
                    hint: `a voice message${block.voice_note.duration ? `, ${block.voice_note.duration}s` : ''}`,
                    needsTgsConversion: false,
                });
                break;
            case 'document':
                found.push(captureDocument(block.document));
                break;
            case 'blockquote':
            case 'details':
            case 'collage':
            case 'slideshow':
                collectRichBlockMedia(block.blocks, found);
                break;
            case 'list':
                for (const item of block.items) {
                    collectRichBlockMedia(item.blocks, found);
                }
                break;
            default:
                break;
        }
    }
};

/**
 * Pick the media file to attach for a rich message. The messages table has a
 * single file slot per row, so only one media is downloaded: the first photo
 * block; without one, the first media block the model can read, so an archive
 * (refused before its download) never takes the slot of a video; else the
 * first media block. The hint discloses how many media the message carries.
 */
const resolveRichMessageMedia = (
    richMessage: RichMessage | undefined,
    messageKey: string
): CapturedMedia | undefined => {
    if (!richMessage) return undefined;
    const found: CapturedMedia[] = [];
    try {
        collectRichBlockMedia(richMessage.blocks, found);
    } catch (error) {
        // A block shaped unlike its type (a later Bot API change) must not cost
        // the message: its text is stored, with the files found before it
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`[autoSave] media of rich message ${messageKey} could not be read: ${reason}`);
    }
    const picked = found.find((media) => media.kind === 'photo')
        ?? found.find((media) => isGeminiSupportedMimeType(media.mime))
        ?? found[0];
    if (!picked) return undefined;
    if (found.length > 1) {
        return {
            ...picked,
            hint: `${picked.hint} (this rich message carries ${found.length} media files, only this one is attached)`,
        };
    }
    return picked;
};

/**
 * Feed every User object a message exposes into the roster: the author, a
 * forwarded-from user, and text_mention entities (users without a @username
 * being pointed at). Fire-and-forget — roster completeness never blocks or
 * fails an ingest.
 */
const harvestRosterUsers = (msg: TgMessage | undefined): void => {
    if (!msg) return;
    const users: User[] = [];
    if (msg.from) users.push(msg.from);
    if (msg.forward_origin?.type === 'user') users.push(msg.forward_origin.sender_user);
    for (const entity of [...(msg.entities ?? []), ...(msg.caption_entities ?? [])]) {
        if (entity.type === 'text_mention') users.push(entity.user);
    }
    for (const user of users) {
        void upsertTelegramUser({
            userId: user.id,
            username: user.username,
            firstName: user.first_name,
            lastName: user.last_name,
            isBot: user.is_bot,
        });
    }
};

/** Forward origin as stored in the forwardOrigin column, e.g. "user 张三" */
const resolveForwardOrigin = (origin: MessageOrigin | undefined): string | undefined => {
    if (!origin) return undefined;
    return match(origin)
        .with({ type: 'user' }, (o) =>
            `user ${o.sender_user.first_name}${o.sender_user.last_name ? ` ${o.sender_user.last_name}` : ''}`)
        .with({ type: 'hidden_user' }, (o) => `user ${o.sender_user_name}`)
        .with({ type: 'chat' }, (o) =>
            `chat ${'title' in o.sender_chat ? o.sender_chat.title : o.sender_chat.first_name}`)
        .with({ type: 'channel' }, (o) => `channel ${o.chat.title}`)
        .exhaustive();
};

/**
 * Store user messages as markdown: formatting entities (bold/italic/spoiler/
 * code/links/quotes/...) survive into the DB and the LLM context instead of
 * being flattened to plain text. Server auto-detections (bare urls, hashtags,
 * mentions) pass through as plain text unchanged.
 */
const renderTextWithEntities = (
    text: string | undefined,
    entities: MessageEntity[] | undefined
): string | undefined => {
    if (!text) return text;
    if (!entities?.length) return text;
    return entitiesToMarkdown({ text, entities });
};

/**
 * A reply's quote as stored: its text with entities. A quote chosen from a
 * rich message (Bot API 10.4) may have empty text and its content in
 * rich_texts instead.
 */
const renderQuoteText = (quote: TextQuote | undefined, messageKey: string): string | undefined => {
    const quoteText = renderTextWithEntities(quote?.text, quote?.entities);
    if (quoteText || quote === undefined) return quoteText;
    return renderQuoteRichTexts(quote, messageKey) ?? quoteText;
};

/** Seams for the offline cases; production passes none */
export interface AutoSaveOptions {
    /** Rich blocks → markdown; telegram-md-entities' renderer by default */
    renderRichBlocks?: RichBlocksRenderer;
}

let asyncTaskNonce = 0;

const createRevisionTaskId = (
    kind: string,
    revision: MessageRevisionToken
): string => {
    asyncTaskNonce += 1;
    return `${kind}:${asyncTaskNonce}:${revision.telegramTimestamp}:${revision.updateId}`;
};

const CUSTOM_EMOJI_ACQUISITION_TIMEOUT_MS = 60000;

const startCustomEmojiAcquisition = (
    bot: Bot,
    revision: MessageRevisionToken,
    taskId: string
): void => {
    const controller = new AbortController();
    let settled = false;
    const settleTask = (): void => {
        if (settled) return;
        settled = true;
        removeAsyncFileSaveTask(revision.chatId, revision.messageId, taskId);
    };
    const backstop = setTimeout(() => {
        controller.abort(new Error('custom emoji acquisition timed out'));
        void withBusyRetry(
            () => failPendingCustomEmojiAttachments(
                revision,
                'custom emoji acquisition timed out; visual omitted'
            ),
            `custom emoji timeout ${revision.chatId}/${revision.messageId}`
        ).catch((error: unknown) => {
            console.error('[custom-emoji] timeout finalization failed:', error);
        }).finally(settleTask);
    }, CUSTOM_EMOJI_ACQUISITION_TIMEOUT_MS);

    void acquireCustomEmojiAttachments(bot, revision, controller.signal)
        .catch((error: unknown) => {
            console.error(
                `[custom-emoji] acquisition failed for ${revision.chatId}/${revision.messageId}:`,
                error
            );
        })
        .finally(() => {
            clearTimeout(backstop);
            settleTask();
        });
};

/** Outcome of trying to acquire media bytes into the cache */
type AcquireResult =
    | { status: 'cached'; fileUniqueId: string; mime: string }
    | { status: 'cached_still'; fileUniqueId: string; mime: string }
    | { status: 'too_large' }
    | { status: 'unsupported' }
    | { status: 'download_failed' }
    | { status: 'convert_failed' };

const isCachedOutcome = (
    outcome: AcquireResult
): outcome is Extract<AcquireResult, { status: 'cached' | 'cached_still' }> =>
    outcome.status === 'cached' || outcome.status === 'cached_still';

/** Exported for the offline animated-sticker cases */
export const mediaHintForAcquireResult = (
    media: CapturedMedia,
    outcome: AcquireResult
): string =>
    match(outcome)
        .with({ status: 'cached' }, () => media.hint)
        .with({ status: 'cached_still' }, () => media.stillHint ?? `${media.hint} — only a still frame could be rendered, you cannot see the motion`)
        .with({ status: 'too_large' }, () => `${media.hint} — too large to process, you cannot see it`)
        .with({ status: 'unsupported' }, () => `${media.hint} — file type not supported, you cannot see it`)
        .with({ status: 'download_failed' }, () => `${media.hint} — failed to download, you cannot see it`)
        .with({ status: 'convert_failed' }, () => `${media.hint} — failed to render, you cannot see it`)
        .exhaustive();

/** Outcome of rendering the full clip of a .tgs */
type TgsClipResult =
    | { readonly ok: true; readonly mime: string }
    | { readonly ok: false; readonly failure: TgsRenderFailure };

/**
 * Render the full clip and cache it under the sticker's key, replacing a
 * still frame if one was cached. Leaves the row untouched on failure.
 */
const materializeTgsClip = async (media: CapturedMedia, rawBytes: Buffer): Promise<TgsClipResult> => {
    const converted = await convertTgsToWebmOutcome(rawBytes);
    if (!converted.ok) return { ok: false, failure: converted.failure };
    const normalizedVideo = await normalizeSmallVideo(converted.data, converted.mime);
    await putCachedMedia({
        fileUniqueId: media.fileUniqueId,
        data: normalizedVideo.data,
        sizeBytes: normalizedVideo.data.length,
        durationSeconds: media.durationSeconds,
        mime: normalizedVideo.mime,
        kind: media.kind,
    });
    return { ok: true, mime: normalizedVideo.mime };
};

/**
 * Turn raw .tgs bytes from the Telegram download into a cached media row: the
 * rendered clip when the converter accepts the document, otherwise one still
 * frame. Never throws — the caller maps the status to a hint. A failed clip
 * render seeds the background upgrade's retry limits.
 *
 * Exported for the offline animated-sticker cases.
 */
export const materializeTgsMedia = async (
    media: CapturedMedia,
    rawBytes: Buffer
): Promise<AcquireResult> => {
    const clip = await materializeTgsClip(media, rawBytes);
    if (clip.ok) {
        noteTgsRenderSuccess(media.fileUniqueId);
        return { status: 'cached', fileUniqueId: media.fileUniqueId, mime: clip.mime };
    }
    noteTgsRenderFailure(media.fileUniqueId, clip.failure);
    // The clip render is the expensive path; a single frame still shows the
    // artwork where "you cannot see it" shows nothing (tgs-converter /still).
    const still = await renderTgsStill(rawBytes);
    if (!still) {
        return { status: 'convert_failed' };
    }
    await putCachedMedia({
        fileUniqueId: media.fileUniqueId,
        data: still.data,
        sizeBytes: still.data.length,
        durationSeconds: media.durationSeconds,
        mime: still.mime,
        kind: ANIMATED_STICKER_STILL_KIND,
    });
    return { status: 'cached_still', fileUniqueId: media.fileUniqueId, mime: still.mime };
};

/**
 * Retry the full clip of a sticker cached as a still, in the background and
 * within the upgrade module's limits. Errors end up in its log.
 */
const scheduleTgsStillUpgrade = (bot: Bot, media: CapturedMedia): void => {
    scheduleStillUpgrade({
        fileUniqueId: media.fileUniqueId,
        attempt: async (): Promise<StillUpgradeOutcome> => {
            const rawBytes = await downloadTelegramFileBytes(bot, media.fileId);
            const clip = await materializeTgsClip(media, rawBytes);
            return clip.ok ? { status: 'upgraded' } : { status: 'failed', failure: clip.failure };
        },
    });
};

/**
 * Ensure a media file's bytes are available in MediaCache, downloading and
 * (for animated stickers) converting as needed. Never throws — returns a
 * status the caller uses to pick the right text hint.
 */
const acquireMediaBytes = async (
    bot: Bot,
    media: CapturedMedia
): Promise<AcquireResult> => {
    // Gemini can't ingest this type (e.g. a .zip / arbitrary binary). Don't waste
    // a download/upload on bytes the model would only reject — the text hint alone
    // tells the model a file was shared. (media.mime is the final stored MIME;
    // animated stickers are already video/webm here, so they pass.)
    if (!isGeminiSupportedMimeType(media.mime)) {
        return { status: 'unsupported' };
    }

    // Cache hit: nothing to download/convert. A GCS entry is renewed for
    // this message; an expired one reads as a miss and is uploaded again.
    const cached = await getReusableCachedMedia(media.fileUniqueId);
    if (cached) {
        const status = cacheHitStatusOf(cached.kind);
        if (status === 'cached_still' && media.needsTgsConversion) {
            scheduleTgsStillUpgrade(bot, media);
        }
        return { status, fileUniqueId: media.fileUniqueId, mime: cached.mime };
    }

    // Oversized: beyond what we'll even fetch
    if (media.sizeBytes !== undefined && media.sizeBytes > MAX_MEDIA_BYTES) {
        return { status: 'too_large' };
    }

    // Animated stickers (.tgs) need the raw bytes to render to webm (the result
    // is small), so always materialize bytes and inline the converted clip.
    if (media.needsTgsConversion) {
        const [bytesErr, rawBytes] = await to(downloadTelegramFileBytes(bot, media.fileId));
        if (bytesErr || !rawBytes) {
            console.error(`[autoSave] download failed for ${media.kind}:`, bytesErr?.message || 'no bytes');
            return { status: 'download_failed' };
        }
        return materializeTgsMedia(media, rawBytes);
    }

    // Resolve the file: local Bot API yields an on-disk path (so large files can
    // be streamed to GCS without loading them into memory); cloud yields bytes.
    const [resolveErr, resolved] = await to(resolveTelegramFile(bot, media.fileId));
    if (resolveErr || !resolved) {
        console.error(`[autoSave] resolve failed for ${media.kind}:`, resolveErr?.message || 'no file');
        return { status: 'download_failed' };
    }

    const size = resolved.kind === 'path' ? resolved.size : resolved.bytes.length;

    // Large file → GCS (gs:// reference), kept out of SQLite. Without GCS
    // configured we don't take it (inlining would bloat SQLite / blow limits).
    if (size > MEDIA_INLINE_MAX_BYTES) {
        if (!isGcsEnabled()) {
            return { status: 'too_large' };
        }
        const [uploadErr, fileUri] = await to(
            resolved.kind === 'path'
                ? uploadFileToGcs(resolved.path, media.fileUniqueId, media.mime)
                : uploadBytesToGcs(resolved.bytes, media.fileUniqueId, media.mime)
        );
        if (resolved.kind === 'path') {
            await to(unlink(resolved.path)); // drop the local copy regardless
        }
        if (uploadErr || !fileUri) {
            console.error('[autoSave] GCS upload failed:', uploadErr?.message);
            return { status: 'download_failed' };
        }
        await putCachedMedia({ fileUniqueId: media.fileUniqueId, fileUri, sizeBytes: size, durationSeconds: media.durationSeconds, mime: media.mime, kind: media.kind });
        return { status: 'cached', fileUniqueId: media.fileUniqueId, mime: media.mime };
    }

    // Small file → inline BLOB (existing behavior), normalizing ultra-short
    // videos so Gemini accepts them instead of 400-ing the whole request.
    const inlineBytes = resolved.kind === 'path' ? await readFile(resolved.path) : resolved.bytes;
    if (resolved.kind === 'path') {
        await to(unlink(resolved.path));
    }
    // An extension is only a claim: confirm a guessed type against the bytes so
    // a renamed archive never reaches the model as a picture.
    const verifiedMime = verifiedMediaMime(media, inlineBytes);
    if (!verifiedMime) {
        return { status: 'unsupported' };
    }
    const normalizedVideo = await normalizeSmallVideo(inlineBytes, verifiedMime);
    await putCachedMedia({ fileUniqueId: media.fileUniqueId, data: normalizedVideo.data, sizeBytes: normalizedVideo.data.length, durationSeconds: media.durationSeconds, mime: normalizedVideo.mime, kind: media.kind });
    return { status: 'cached', fileUniqueId: media.fileUniqueId, mime: normalizedVideo.mime };
};

/**
 * The URL whose web preview belongs to a message: the first one of its stored
 * text. A rich message has none: luoxu's 'none' for it would be cached for
 * its URL (a button's included), and its OCR run would clear that URL's
 * preview OCR text.
 */
const linkPreviewUrlOf = (message: TgMessage, storedText: string): string | null =>
    isLuoxuPreviewEnabled() && message.rich_message === undefined ? extractFirstUrl(storedText) : null;

/** Bot API getChat adapter, used to resolve public usernames to chat ids */
const buildChatLookup = (bot: Bot): TgChatLookup => ({
    getChat: async (username) => {
        const chat = await bot.api.getChat(username);
        return {
            id: chat.id,
            type: chat.type,
            ...('title' in chat ? { title: chat.title } : {}),
        };
    },
});

// 监听编辑消息并更新数据库
export const autoUpdate = (bot: Bot, options: AutoSaveOptions = {}) => {
    const chatLookup = buildChatLookup(bot);
    bot.on('edited_message', async (ctx) => {
        const editedMsg = ctx.editedMessage;
        if (!editedMsg || !ctx.chat?.id) return;

        const chatId = ctx.chat.id;
        const messageId = editedMsg.message_id;
        const messageKey = `${chatId}/${messageId}`;

        try {
            const newText = renderTextWithEntities(editedMsg.text, editedMsg.entities)
                || renderTextWithEntities(editedMsg.caption, editedMsg.caption_entities)
                || renderRichMessage(editedMsg.rich_message, messageKey, options.renderRichBlocks)
                || '';
            // An edit into a /share command never becomes a stored message: the
            // command message must stay out of telegram_messages (design §3.5)
            if (SHARE_COMMAND_PATTERN().test(newText)) return;
            const resolvedEditedMedia = resolveCapturedMedia(editedMsg)
                ?? resolveRichMessageMedia(editedMsg.rich_message, messageKey);
            // An edit recomputes the type as well: a row that carried a kind
            // must not keep its old annotation once the content is text (or the
            // other way round). Poll/checklist progress arrives as new service
            // messages, not as edits, so this only ever sees an ordinary edit.
            const editedContentKind = describeMessageContent(editedMsg, {
                hasCapturedMedia: resolvedEditedMedia !== undefined,
            });
            const newQuoteText = renderQuoteText(editedMsg.quote, messageKey);
            const revisionToken: MessageRevisionToken = {
                chatId,
                messageId,
                updateId: ctx.update.update_id,
                telegramTimestamp: editedMsg.edit_date ?? editedMsg.date,
            };
            const customEmojiOccurrences = isCustomEmojiEnabled()
                ? extractCustomEmojiOccurrences(editedMsg)
                : [];
            const previewUrl = linkPreviewUrlOf(editedMsg, newText);
            const shouldAcquireOcr = isLuoxuOcrEnabled()
                && Boolean(resolvedEditedMedia || previewUrl);
            const mediaTaskId = createRevisionTaskId('primary-media-edit', revisionToken);
            const emojiTaskId = createRevisionTaskId('custom-emoji', revisionToken);
            const previewTaskId = createRevisionTaskId('link-preview', revisionToken);
            const ocrTaskId = createRevisionTaskId('ocr', revisionToken);
            const tgLinkTaskId = createRevisionTaskId('tg-message-link', revisionToken);
            const tgLinkShouldAcquire = editedMsg.from?.id !== getBotUserIdNumber()
                && extractTelegramMessageLinks(newText).length > 0;

            if (resolvedEditedMedia) addAsyncFileSaveTask(chatId, messageId, mediaTaskId);
            if (customEmojiOccurrences.length > 0) {
                addAsyncFileSaveTask(chatId, messageId, emojiTaskId);
            }
            if (previewUrl) addAsyncPreviewTask(chatId, messageId, previewTaskId);
            if (shouldAcquireOcr) addAsyncOcrTask(chatId, messageId, ocrTaskId);
            if (tgLinkShouldAcquire) addAsyncPreviewTask(chatId, messageId, tgLinkTaskId);
            let editedMediaForAcquisition: CapturedMedia | undefined;
            let contentChanged = false;

            try {
                const editResult = await withBusyRetry(
                    () => runInTransaction(async (transaction) => {
                        if (!(await claimMessageRevision(revisionToken, transaction))) {
                            return { accepted: false, editedMedia: undefined, contentChanged: false };
                        }
                        let currentMessage = await Message.findOne({
                            where: { chatId, messageId },
                            transaction,
                        });
                        let existed = true;
                        if (!currentMessage) {
                            existed = false;
                            currentMessage = await Message.create({
                                chatId,
                                messageId,
                                fromBotSelf: editedMsg.from?.id === getBotUserIdNumber(),
                                userId: editedMsg.from?.id ?? null,
                                date: new Date(editedMsg.date * 1000),
                                userName: editedMsg.from?.first_name ?? '佚名',
                                text: newText,
                                quoteText: newQuoteText ?? null,
                                file: null,
                                fileMime: null,
                                fileUniqueId: null,
                                replyToId: editedMsg.reply_to_message?.message_id ?? null,
                                chatCommand: null,
                                modelParts: null,
                                mediaHint: resolvedEditedMedia?.hint ?? null,
                                messageKind: editedContentKind?.kind ?? null,
                                messageDetail: editedContentKind?.detail ?? null,
                                forwardOrigin: resolveForwardOrigin(editedMsg.forward_origin) ?? null,
                                forwardFromId: editedMsg.forward_origin?.type === 'user'
                                    ? editedMsg.forward_origin.sender_user.id
                                    : null,
                                viaBot: editedMsg.via_bot?.username
                                    ? `@${editedMsg.via_bot.username}`
                                    : editedMsg.via_bot?.first_name ?? null,
                                ocrText: null,
                            }, { transaction });
                        }
                        const editedMedia = resolvedEditedMedia
                            && currentMessage.fileUniqueId !== resolvedEditedMedia.fileUniqueId
                            ? resolvedEditedMedia
                            : undefined;
                        const nextQuoteText = newQuoteText ?? currentMessage.quoteText;
                        const nextMessageKind = editedContentKind?.kind ?? null;
                        const nextMessageDetail = editedContentKind?.detail ?? null;
                        // Skip edit-retry prompts for no-op edits (e.g. Telegram auto-expanding link previews)
                        const hasMeaningfulChange = !existed
                            || currentMessage.text !== newText
                            || currentMessage.quoteText !== nextQuoteText
                            || currentMessage.messageKind !== nextMessageKind
                            || currentMessage.messageDetail !== nextMessageDetail
                            || editedMedia !== undefined;
                        currentMessage.text = newText;
                        currentMessage.quoteText = nextQuoteText;
                        currentMessage.messageKind = nextMessageKind;
                        currentMessage.messageDetail = nextMessageDetail;
                        if (shouldAcquireOcr) currentMessage.ocrText = null;
                        if (editedMedia) {
                            currentMessage.file = null;
                            currentMessage.fileMime = null;
                            currentMessage.fileUniqueId = null;
                            currentMessage.ocrText = null;
                            currentMessage.mediaHint = editedMedia.hint;
                        }
                        await currentMessage.save({ transaction });
                        await replaceCustomEmojiAttachments(
                            revisionToken,
                            customEmojiOccurrences,
                            transaction
                        );
                        return { accepted: true, editedMedia, contentChanged: hasMeaningfulChange };
                    }),
                    `edit ${chatId}/${messageId}`
                );
                if (!editResult.accepted) {
                    removeAsyncFileSaveTask(chatId, messageId, mediaTaskId);
                    removeAsyncFileSaveTask(chatId, messageId, emojiTaskId);
                    removeAsyncPreviewTask(chatId, messageId, previewTaskId);
                    removeAsyncPreviewTask(chatId, messageId, tgLinkTaskId);
                    removeAsyncOcrTask(chatId, messageId, ocrTaskId);
                    return;
                }
                retainAsyncFileSaveTasks(
                    chatId,
                    messageId,
                    revisionToken,
                    [
                        ...(editResult.editedMedia ? [mediaTaskId] : []),
                        ...(customEmojiOccurrences.length > 0 ? [emojiTaskId] : []),
                    ]
                );
                retainAsyncPreviewTasks(
                    chatId,
                    messageId,
                    revisionToken,
                    [
                        ...(previewUrl ? [previewTaskId] : []),
                        ...(tgLinkShouldAcquire ? [tgLinkTaskId] : []),
                    ]
                );
                retainAsyncOcrTasks(
                    chatId,
                    messageId,
                    revisionToken,
                    shouldAcquireOcr ? [ocrTaskId] : []
                );
                if (!editResult.editedMedia) {
                    removeAsyncFileSaveTask(chatId, messageId, mediaTaskId);
                }
                editedMediaForAcquisition = editResult.editedMedia;
                contentChanged = editResult.contentChanged;
            } catch (error) {
                removeAsyncFileSaveTask(chatId, messageId, mediaTaskId);
                removeAsyncFileSaveTask(chatId, messageId, emojiTaskId);
                removeAsyncPreviewTask(chatId, messageId, previewTaskId);
                removeAsyncPreviewTask(chatId, messageId, tgLinkTaskId);
                removeAsyncOcrTask(chatId, messageId, ocrTaskId);
                throw error;
            }

            if (customEmojiOccurrences.length > 0) {
                startCustomEmojiAcquisition(bot, revisionToken, emojiTaskId);
            }

            if (editedMediaForAcquisition) {
                const fileBackstop = setTimeout(
                    () => removeAsyncFileSaveTask(chatId, messageId, mediaTaskId),
                    70000
                );
                void (async () => {
                    const [acquireErr, result] = await to(
                        acquireMediaBytes(bot, editedMediaForAcquisition)
                    );
                    const outcome: AcquireResult = acquireErr || !result
                        ? { status: 'download_failed' }
                        : result;
                    const finalHint = mediaHintForAcquireResult(editedMediaForAcquisition, outcome);
                    const [saveErr] = await to(withBusyRetry(
                        () => updateMessageMediaForRevision(
                            revisionToken,
                            isCachedOutcome(outcome)
                                ? {
                                    fileMime: outcome.mime,
                                    fileUniqueId: outcome.fileUniqueId,
                                    mediaHint: finalHint,
                                }
                                : { mediaHint: finalHint }
                        ),
                        `edited media update ${chatId}/${messageId}`
                    ));
                    if (saveErr) {
                        console.error('[autoUpdate] Failed to update edited media:', saveErr);
                    }
                    clearTimeout(fileBackstop);
                    removeAsyncFileSaveTask(chatId, messageId, mediaTaskId);
                })();
            }

            console.log(`[autoUpdate] Updated message ${messageId} in chat ${chatId}`);

            let previewAcquisition: Promise<unknown> | undefined;
            if (previewUrl) {
                const previewBackstop = setTimeout(
                    () => removeAsyncPreviewTask(chatId, messageId, previewTaskId),
                    70000
                );
                previewAcquisition = (async () => {
                    const [previewErr] = await to(acquireLinkPreview(chatId, messageId, previewUrl));
                    if (previewErr) {
                        console.error('[autoUpdate] link preview acquire failed:', previewErr.message);
                    }
                    clearTimeout(previewBackstop);
                    removeAsyncPreviewTask(chatId, messageId, previewTaskId);
                })();
            }

            if (tgLinkShouldAcquire) {
                const tgLinkBackstop = setTimeout(
                    () => removeAsyncPreviewTask(chatId, messageId, tgLinkTaskId),
                    70000
                );
                void (async () => {
                    const [linkErr] = await to(acquireTgMessageLinkPreviews(chatLookup, {
                        chatId,
                        chatTitle: chatTitleOf(ctx.chat),
                        messageId,
                        text: newText,
                    }));
                    if (linkErr) {
                        console.error('[autoUpdate] tg message link acquire failed:', linkErr.message);
                    }
                    clearTimeout(tgLinkBackstop);
                    removeAsyncPreviewTask(chatId, messageId, tgLinkTaskId);
                })();
            }

            if (shouldAcquireOcr) {
                const ocrBackstop = setTimeout(
                    () => removeAsyncOcrTask(chatId, messageId, ocrTaskId),
                    70000
                );
                void (async () => {
                    if (previewAcquisition) await to(previewAcquisition);
                    const [ocrErr] = await to(acquireOcr(revisionToken, previewUrl));
                    if (ocrErr) {
                        console.error('[autoUpdate] ocr acquire failed:', ocrErr.message);
                    }
                    clearTimeout(ocrBackstop);
                    removeAsyncOcrTask(chatId, messageId, ocrTaskId);
                })();
            }

            if (contentChanged) {
                recordContextMessageEdit(chatId, messageId);
                const ownResponse = await BotResponse.findOne({
                    where: { chatId, userMessageId: messageId },
                });
                if (ownResponse) {
                    if (ownResponse.buttonState === ButtonState.PROCESSING) {
                        markPendingEditWhileProcessing(chatId, messageId);
                    } else if (
                        ownResponse.buttonState === ButtonState.NONE
                        || ownResponse.buttonState === ButtonState.EDIT_DETECTED
                    ) {
                        await addEditDetectedButton(ctx.api, chatId, ownResponse);
                    }
                }
            }
        } catch (error) {
            console.error("[autoUpdate] 更新消息失败", error);
        }
    });
};

const addEditDetectedButton = async (api: Api, chatId: number, response: BotResponse): Promise<void> => {
    const currentVersion = response.getCurrentVersion();
    if (!currentVersion) return;

    // Update button state
    response.buttonState = ButtonState.EDIT_DETECTED;
    await response.save();

    // Prefer currentMessageId: for multi-image album replies messageIds.at(-1)
    // points at an album photo that cannot carry an inline keyboard.
    const targetMessageId = currentVersion.currentMessageId || currentVersion.messageIds.at(-1);
    if (targetMessageId === undefined) return;
    const buttons = buildResponseButtons(ButtonState.EDIT_DETECTED, 0, 1, {
        resumable: showsResumableVersion(chatId, response.messageId, response.getVersions(), response.currentVersionIndex),
    });

    const outcome = await applyReplyMarkupSafe(api, chatId, targetMessageId, buttons, {
        isNativeWidget: isNativeWidgetVersion(currentVersion),
        logTag: '[editMonitor]',
    });

    if (outcome === 'updated' || outcome === 'not_modified') {
        console.log(`[editMonitor] Added edit-detected retry button to message ${targetMessageId}`);
    }
};

/** Escape regex metacharacters so a bot username is matched literally */
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `/share` and `/shareone`, optionally addressed to the bot (`@name`) and with
 * any arguments after whitespace. Case-sensitive on purpose: grammy only treats
 * the exact command spelling as a command, so `/SHARE` stays an ordinary stored
 * message. With no BOT_USER_NAME the addressed form matches nothing.
 */
export const SHARE_COMMAND_PATTERN = (): RegExp => {
    const botUserName = escapeRegExp(getBotUserName());
    const addressed = botUserName === '' ? '' : `(?:@${botUserName})?`;
    // grammy consumes `/share <anything>` as our command, so it is never stored
    return new RegExp(`^/share(?:one)?${addressed}(?:\\s[\\s\\S]*)?$`);
};

/** Command messages kept out of telegram_messages; `/context` keeps its exact match */
export const unsavedCommandText = (text: string, excludeList: string[]): boolean =>
    excludeList.includes(text) || SHARE_COMMAND_PATTERN().test(text);

// 自动保存消息到数据库
export const autoSave = (bot: Bot, options: AutoSaveOptions = {}) => {
    const chatLookup = buildChatLookup(bot);
    // 使用中间件
    bot.use(async (ctx, next) => {
        const excludeList = ['/context', `/context@${getBotUserNameRaw() ?? ''}`];

        if (ctx.chat?.id && ctx.message?.message_id && ctx.from?.id && !unsavedCommandText(ctx.message.text || '', excludeList)) {
            let replyToId = ctx.message.reply_to_message?.message_id;
            let isSubImage = false;
            let registeredPrimaryTask: { chatId: number; messageId: number; taskId: string } | undefined;
            let registeredEmojiTask: { chatId: number; messageId: number; taskId: string } | undefined;
            let registeredPreviewTask: { chatId: number; messageId: number; taskId: string } | undefined;
            let registeredTgLinkTask: { chatId: number; messageId: number; taskId: string } | undefined;
            let registeredOcrTask: { chatId: number; messageId: number; taskId: string } | undefined;

            // If replying to a bot message, resolve to firstMessageId
            // This ensures context building works correctly even after version switching
            if (replyToId) {
                const botResponse = await findBotResponseByMessageId(ctx.chat.id, replyToId);
                if (botResponse) {
                    replyToId = botResponse.messageId; // Use firstMessageId
                }
            }

            try {
                if (ctx.update.message?.media_group_id) {
                    const mediaGroupTemp = getMediaGroupIdTemp();
                    if (mediaGroupTemp.chatId === ctx.chat.id && mediaGroupTemp.mediaGroupId === ctx.message.media_group_id) {
                        replyToId = mediaGroupTemp.messageId;
                        isSubImage = true;
                    } else {
                        setMediaGroupIdTemp({
                            chatId: ctx.chat.id,
                            messageId: ctx.message.message_id,
                            mediaGroupId: ctx.update.message.media_group_id
                        });
                    }
                }

                const messageKey = `${ctx.chat.id}/${ctx.message.message_id}`;
                const media = resolveCapturedMedia(ctx.update.message)
                    ?? resolveRichMessageMedia(ctx.update.message?.rich_message, messageKey);

                // Restore URLs hidden in text_link entities before storing, so the
                // saved text carries the full original information (and link-preview
                // extraction sees the same string at save and build time).
                const messageText = renderTextWithEntities(ctx.message?.text, ctx.message?.entities);
                const messageCaption = renderTextWithEntities(ctx.message?.caption, ctx.message?.caption_entities);

                // A /chat command's own syntax is not content: only what the user
                // wrote after the parameters is stored as the message text, and the
                // parsed parameters go into the chatCommand column — that column is
                // what marks the message as a /chat summon at context-build time,
                // including for `/chat 1`, which attaches nothing at all.
                const chatCommand = parseChatCommand(messageText || messageCaption);
                const chatCommandSpec =
                    !isSubImage && chatCommand.type === 'valid' ? chatCommand.spec : null;

                // Build the base text + an optimistic media hint. This is saved
                // immediately so the message always lands in context, even if the
                // media download/conversion later fails (fixes the big-file bug).
                const baseText = isSubImage ? `sub image of [${replyToId}]` :
                    (
                        (chatCommandSpec
                            ? chatCommandSpec.prompt ?? ''
                            // A sticker-only message has no text: its pack emoji lives
                            // in the media hint, so the model reads the artwork instead
                            // of treating the emoji as something the user typed.
                            : messageText || messageCaption
                                || renderRichMessage(ctx.message?.rich_message, messageKey, options.renderRichBlocks)
                                || ''
                        )
                    );
                harvestRosterUsers(ctx.message);
                harvestChatRegistry(ctx.message);
                // A /chat summon is described by its chatCommand annotation: its
                // empty text is expected, not an unsupported message type.
                const contentKind = chatCommandSpec
                    ? null
                    : describeMessageContent(ctx.update.message, {
                        hasCapturedMedia: media !== undefined,
                    });
                const forwardOrigin = resolveForwardOrigin(ctx.message?.forward_origin);
                // Original sender's id (privacy-protected forwards have none);
                // lets the context roster resolve who the forward came from
                const forwardFromId = ctx.message?.forward_origin?.type === 'user'
                    ? ctx.message.forward_origin.sender_user.id
                    : undefined;
                // Inline-mode messages ("via @bot"): the content came out of that
                // bot's inline results, not typed by the user
                const viaBot = ctx.message?.via_bot
                    ? (ctx.message.via_bot.username
                        ? `@${ctx.message.via_bot.username}`
                        : ctx.message.via_bot.first_name)
                    : undefined;

                const chatId = ctx.chat.id;
                const messageId = ctx.message.message_id;
                const userId = ctx.from.id;
                const date = new Date(ctx.message?.date * 1000);
                const userName = ctx.from.first_name;
                const quoteText = renderQuoteText(ctx.message?.quote, messageKey);
                const revisionToken: MessageRevisionToken = {
                    chatId,
                    messageId,
                    updateId: ctx.update.update_id,
                    telegramTimestamp: ctx.message.date,
                };
                const customEmojiOccurrences = isCustomEmojiEnabled() && !isSubImage
                    ? extractCustomEmojiOccurrences(ctx.message)
                    : [];
                const previewUrl = linkPreviewUrlOf(ctx.message, baseText);
                const shouldAcquireOcr = isLuoxuOcrEnabled() && Boolean(media || previewUrl);
                const tgLinkText = !isSubImage && userId !== getBotUserIdNumber()
                    ? baseText
                    : null;
                const tgLinkShouldAcquire = tgLinkText !== null
                    && extractTelegramMessageLinks(tgLinkText).length > 0;

                // Register every batch before the first await, so a rapid reply
                // waits for both the original media and all custom emoji assets.
                if (media) {
                    registeredPrimaryTask = {
                        chatId,
                        messageId,
                        taskId: createRevisionTaskId('primary-media', revisionToken),
                    };
                    addAsyncFileSaveTask(chatId, messageId, registeredPrimaryTask.taskId);
                }
                if (customEmojiOccurrences.length > 0) {
                    registeredEmojiTask = {
                        chatId,
                        messageId,
                        taskId: createRevisionTaskId('custom-emoji', revisionToken),
                    };
                    addAsyncFileSaveTask(chatId, messageId, registeredEmojiTask.taskId);
                }
                if (previewUrl) {
                    registeredPreviewTask = {
                        chatId,
                        messageId,
                        taskId: createRevisionTaskId('link-preview', revisionToken),
                    };
                    addAsyncPreviewTask(chatId, messageId, registeredPreviewTask.taskId);
                }
                if (shouldAcquireOcr) {
                    registeredOcrTask = {
                        chatId,
                        messageId,
                        taskId: createRevisionTaskId('ocr', revisionToken),
                    };
                    addAsyncOcrTask(chatId, messageId, registeredOcrTask.taskId);
                }
                if (tgLinkShouldAcquire) {
                    registeredTgLinkTask = {
                        chatId,
                        messageId,
                        taskId: createRevisionTaskId('tg-message-link', revisionToken),
                    };
                    addAsyncPreviewTask(chatId, messageId, registeredTgLinkTask.taskId);
                }

                // Text and its emoji manifest become visible atomically. Media
                // acquisition happens afterwards and can fail independently.
                const revisionAccepted = await withBusyRetry(
                    () => runInTransaction(async (transaction) => {
                        if (!(await claimMessageRevision(revisionToken, transaction))) return false;
                        await saveMessage({
                            chatId,
                            messageId,
                            userId,
                            date,
                            userName,
                            message: baseText,
                            quoteText,
                            replyToId,
                            chatCommand: chatCommandSpec ? serializeChatCommand(chatCommandSpec) : null,
                            mediaHint: media ? media.hint : undefined,
                            messageKind: contentKind?.kind ?? null,
                            messageDetail: contentKind?.detail ?? null,
                            forwardOrigin,
                            forwardFromId,
                            viaBot,
                            transaction,
                        });
                        await replaceCustomEmojiAttachments(
                            revisionToken,
                            customEmojiOccurrences,
                            transaction
                        );
                        return true;
                    }),
                    `ingest ${chatId}/${messageId}`
                );
                if (!revisionAccepted) {
                    if (registeredPrimaryTask) {
                        removeAsyncFileSaveTask(chatId, messageId, registeredPrimaryTask.taskId);
                    }
                    if (registeredEmojiTask) {
                        removeAsyncFileSaveTask(chatId, messageId, registeredEmojiTask.taskId);
                    }
                    if (registeredPreviewTask) {
                        removeAsyncPreviewTask(chatId, messageId, registeredPreviewTask.taskId);
                    }
                    if (registeredTgLinkTask) {
                        removeAsyncPreviewTask(chatId, messageId, registeredTgLinkTask.taskId);
                    }
                    if (registeredOcrTask) {
                        removeAsyncOcrTask(chatId, messageId, registeredOcrTask.taskId);
                    }
                    await next();
                    return;
                }

                if (customEmojiOccurrences.length > 0 && registeredEmojiTask) {
                    startCustomEmojiAcquisition(
                        bot,
                        revisionToken,
                        registeredEmojiTask.taskId
                    );
                }

                // Acquire media bytes asynchronously (download + optional .tgs->webm),
                // then update the saved message with the cache key or a corrected hint.
                if (media && registeredPrimaryTask) {
                    const primaryTaskId = registeredPrimaryTask.taskId;
                    // Hard backstop: never let the async-save flag stick (waitForFileSave
                    // would otherwise loop forever). Idempotent with the removal below.
                    const backstop = setTimeout(
                        () => removeAsyncFileSaveTask(chatId, messageId, primaryTaskId),
                        70000
                    );
                    void (async () => {
                        const [acquireErr, result] = await to(acquireMediaBytes(bot, media));
                        const outcome: AcquireResult = acquireErr || !result
                            ? { status: 'download_failed' }
                            : result;

                        const finalHint = mediaHintForAcquireResult(media, outcome);

                        const [saveErr] = await to(withBusyRetry(
                            () => updateMessageMediaForRevision(
                                revisionToken,
                                isCachedOutcome(outcome)
                                    ? {
                                        fileMime: outcome.mime,
                                        fileUniqueId: outcome.fileUniqueId,
                                        mediaHint: finalHint,
                                    }
                                    : { mediaHint: finalHint }
                            ),
                            `media update ${chatId}/${messageId}`
                        ));
                        if (saveErr) {
                            console.error('[autoSave] Failed to update message with media:', saveErr);
                        }
                        clearTimeout(backstop);
                        removeAsyncFileSaveTask(chatId, messageId, primaryTaskId);
                    })();
                }

                // Link preview: messages carrying a URL (rich ones excepted, see
                // linkPreviewUrlOf) get their Telegram-side preview (text +
                // preview media) fetched live via luoxu and cached by URL.
                // Extracted from baseText, the exact string that gets stored,
                // so save time and build time look up the same URL. A rich
                // message fetches nothing, but at build time its first URL can
                // still find a preview another message cached for it.
                // The flag below only gates how long a reply waits; the
                // acquisition itself polls until Telegram confirms ready/none.
                let previewAcquisition: Promise<unknown> | undefined;
                if (previewUrl && registeredPreviewTask) {
                    const previewTaskId = registeredPreviewTask.taskId;
                    const previewBackstop = setTimeout(
                        () => removeAsyncPreviewTask(chatId, messageId, previewTaskId),
                        70000
                    );
                    previewAcquisition = (async () => {
                        const [previewErr] = await to(acquireLinkPreview(chatId, messageId, previewUrl));
                        if (previewErr) {
                            console.error('[autoSave] link preview acquire failed:', previewErr.message);
                        }
                        clearTimeout(previewBackstop);
                        removeAsyncPreviewTask(chatId, messageId, previewTaskId);
                    })();
                }

                // Message links (t.me/…): fetch the linked message and its media
                // into the URL-addressed snapshot cache. Same wait semantics as
                // the web preview above: a reply waits up to 65s for it.
                if (tgLinkText !== null && registeredTgLinkTask) {
                    const tgLinkTaskId = registeredTgLinkTask.taskId;
                    const tgLinkBackstop = setTimeout(
                        () => removeAsyncPreviewTask(chatId, messageId, tgLinkTaskId),
                        70000
                    );
                    void (async () => {
                        const [linkErr] = await to(acquireTgMessageLinkPreviews(chatLookup, {
                            chatId,
                            chatTitle: chatTitleOf(ctx.chat),
                            messageId,
                            text: tgLinkText,
                        }));
                        if (linkErr) {
                            console.error('[autoSave] tg message link acquire failed:', linkErr.message);
                        }
                        clearTimeout(tgLinkBackstop);
                        removeAsyncPreviewTask(chatId, messageId, tgLinkTaskId);
                    })();
                }

                // Bilifeed videos: archive a danmaku snapshot while the video is
                // still alive, so a later deletion can fall back to it.
                primeDanmakuSnapshot({
                    text: baseText,
                    viaBot: viaBot ?? null,
                    forwardOrigin: forwardOrigin ?? null,
                    mediaHint: media ? media.hint : null,
                });

                // OCR: recognize the text inside this message's images (its own,
                // plus the preview/IV images of its link) so models that cannot
                // see pictures still get their content. Fire-and-forget — only a
                // reply that actually needs it waits (see chat-handler).
                if (shouldAcquireOcr && registeredOcrTask) {
                    const ocrTaskId = registeredOcrTask.taskId;
                    const ocrBackstop = setTimeout(
                        () => removeAsyncOcrTask(chatId, messageId, ocrTaskId),
                        70000
                    );
                    void (async () => {
                        // A preview image's text is stored on the preview row, so
                        // that row has to exist first
                        if (previewAcquisition) await to(previewAcquisition);
                        const [ocrErr] = await to(acquireOcr(revisionToken, previewUrl));
                        if (ocrErr) {
                            console.error('[autoSave] ocr acquire failed:', ocrErr.message);
                        }
                        clearTimeout(ocrBackstop);
                        removeAsyncOcrTask(chatId, messageId, ocrTaskId);
                    })();
                }
            } catch (error) {
                // Loud and grep-able: this message is now missing from the
                // context tree, and only the backfill can bring it back.
                console.error(
                    `[autoSave] DROPPED message ${ctx.chat.id}/${ctx.message.message_id} from ${ctx.from.first_name}:`,
                    error
                );
                if (registeredPrimaryTask) {
                    removeAsyncFileSaveTask(
                        registeredPrimaryTask.chatId,
                        registeredPrimaryTask.messageId,
                        registeredPrimaryTask.taskId
                    );
                }
                if (registeredEmojiTask) {
                    removeAsyncFileSaveTask(
                        registeredEmojiTask.chatId,
                        registeredEmojiTask.messageId,
                        registeredEmojiTask.taskId
                    );
                }
                if (registeredPreviewTask) {
                    removeAsyncPreviewTask(
                        registeredPreviewTask.chatId,
                        registeredPreviewTask.messageId,
                        registeredPreviewTask.taskId
                    );
                }
                if (registeredTgLinkTask) {
                    removeAsyncPreviewTask(
                        registeredTgLinkTask.chatId,
                        registeredTgLinkTask.messageId,
                        registeredTgLinkTask.taskId
                    );
                }
                if (registeredOcrTask) {
                    removeAsyncOcrTask(
                        registeredOcrTask.chatId,
                        registeredOcrTask.messageId,
                        registeredOcrTask.taskId
                    );
                }
            }
        }

        await next();
    });
}


/**
 * Rows per delete/update statement. One big statement over blob-carrying tables
 * held the write lock for tens of seconds, and messages arriving in that window
 * were dropped (see docs/2026-0804-1858). Small statements let ingest interleave.
 */
const CLEANUP_BATCH_SIZE = 50;

/** Cleanup slower than this means the lock was contended — worth a look */
const CLEANUP_SLOW_MS = 2000;

/**
 * Apply `mutateChunk` to the keys in small batches, yielding to the event loop
 * between them so a pending write gets its turn at the lock. Stops cleanly
 * between batches when `signal` aborts.
 */
const mutateInChunks = async <T>(
    ids: T[],
    mutateChunk: (chunk: T[]) => Promise<unknown>,
    signal?: AbortSignal
): Promise<number> => {
    let mutated = 0;
    for (let start = 0; start < ids.length; start += CLEANUP_BATCH_SIZE) {
        if (signal?.aborted) return mutated;
        const chunk = ids.slice(start, start + CLEANUP_BATCH_SIZE);
        await mutateChunk(chunk);
        mutated += chunk.length;
        if (signal?.aborted) return mutated;
        await new Promise((resolve) => setImmediate(resolve));
    }
    return mutated;
};

const deleteStaleMessagesInChunks = async (
    candidateKeys: RetentionMessageKey[],
    cutoff: Date,
    signal?: AbortSignal
): Promise<StaleMessageDeleteCounts> => {
    const counts: StaleMessageDeleteCounts = {
        attachments: 0,
        revisions: 0,
        reactions: 0,
        replyParts: 0,
        media: 0,
        messages: 0,
    };
    for (let start = 0; start < candidateKeys.length; start += CLEANUP_BATCH_SIZE) {
        if (signal?.aborted) return counts;
        const candidates = candidateKeys.slice(start, start + CLEANUP_BATCH_SIZE);
        const deleted = await deleteStaleMessageChunk(candidates, cutoff);
        counts.attachments += deleted.attachments;
        counts.revisions += deleted.revisions;
        counts.reactions += deleted.reactions;
        counts.replyParts += deleted.replyParts;
        counts.media += deleted.media;
        counts.messages += deleted.messages;
        if (signal?.aborted) return counts;
        await new Promise((resolve) => setImmediate(resolve));
    }
    return counts;
};

const logCleanupAborted = (startedAt: number): void => {
    console.log(`[autoClear] cleanup aborted during shutdown after ${Date.now() - startedAt}ms`);
};

/**
 * One cleanup pass. Exported so the offline suite can run it directly instead of
 * waiting an hour for the timer. Pass an AbortSignal so shutdown stops the sweep
 * cleanly between batches and releases the SQLite write lock.
 */
export const clearExpiredData = async (signal?: AbortSignal): Promise<void> => {
    const startedAt = Date.now();
    if (signal?.aborted) {
        logCleanupAborted(startedAt);
        return;
    }
    try {
        const now = new Date();
        const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        const oneYearAgo = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);

        // 每一处都是「先按索引选 id（只读），再按主键分批删」，避免一条语句长时间独占写锁
        // 使用 UTC 时间，确保一致性
        const staleMessageKeys = await listStaleMessageKeys(oneWeekAgo);
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }
        const staleMessageDeleteCounts = await deleteStaleMessagesInChunks(
            staleMessageKeys,
            oneWeekAgo,
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }
        const attachmentResult = staleMessageDeleteCounts.attachments;
        const revisionResult = staleMessageDeleteCounts.revisions;
        const reactionResult = staleMessageDeleteCounts.reactions;
        const mediaResult = staleMessageDeleteCounts.media;
        const messageResult = staleMessageDeleteCounts.messages;

        // /chat 拉进上下文的边：消息本体都删了，边没有意义
        const staleLinkIds = await listStaleMessageLinkIds(oneWeekAgo);
        const messageLinkResult = await mutateInChunks(
            staleLinkIds,
            (chunk) => deleteMessageLinksByIds(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 清理 BotResponse 表
        // Composite PK (chatId, messageId): deleting by messageId alone would wipe active replies in other chats.
        const staleResponses = await listStaleBotResponseKeys(oneWeekAgo);
        const botResponseResult = await mutateInChunks(
            staleResponses,
            (chunk) => deleteBotResponsesByKeys(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // The delivery ledger hangs on the reply, not on a message row of its
        // own: once the response is gone, its parts go with it. The message
        // cascade above saw only the ids that had a message row.
        let replyPartResult = staleMessageDeleteCounts.replyParts;
        for (let start = 0; start < staleResponses.length; start += CLEANUP_BATCH_SIZE) {
            if (signal?.aborted) {
                logCleanupAborted(startedAt);
                return;
            }
            for (const row of staleResponses.slice(start, start + CLEANUP_BATCH_SIZE)) {
                if (signal?.aborted) {
                    logCleanupAborted(startedAt);
                    return;
                }
                replyPartResult += await deleteReplyPartsForCanonical(row.chatId, row.messageId);
            }
            if (signal?.aborted) {
                logCleanupAborted(startedAt);
                return;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }

        // Reaction rows the message-key cascade could not see: a bot response
        // cleaned up before a message row was ever written, or the tiny window a
        // cleanup committed in. Run after bot_responses, or those rows look
        // orphaned. The cascade above already deleted the common case.
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }
        // `/jb` 会话与消息同周期：根消息被上一步清掉后，剩下的行已无人可用
        const jailbreakSwept = await sweepExpiredJailbreakSessions();
        if (jailbreakSwept > 0) console.log(`[autoClear] removed ${jailbreakSwept} jailbreak sessions`);

        const orphanReactionResult = await deleteOrphanReactions(oneWeekAgo);

        // Ledger rows the cascades could not see: the reply's response row was
        // already gone when this pass started (a crashed reply, or a version
        // switch that deleted the message), so neither cleanup key matched it.
        // Run after bot_responses, or those rows look orphaned too.
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }
        const orphanReplyPartResult = await deleteOrphanReplyParts(oneWeekAgo);

        // 面板排除记录随所属消息失效：超过 7 天且消息行与回复行都已删除才清理
        // （bot 行的 date 每次收尾 / 切换版本都会重置，单独按 7 天过期会让被排除的回复溜回上下文）
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }
        const exclusionResult = await purgeOrphanedExclusions(oneWeekAgo);
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 媒体字节跟随消息行保留 7 天：面板/分享要能展示，上下文也还能回放
        const staleFileMessageKeys = await listMessagesWithStaleFileBytes(oneWeekAgo);
        const mediaClearedCount = await mutateInChunks(
            staleFileMessageKeys,
            (chunk) => clearMessageFileBytesByKeys(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // GCS 大文件保留到最后一次被消息引用后 7 天：先按条件删行（复查续期），再删被删行的对象
        const gcsRemovedCount = await sweepExpiredGcsMedia({ now, signal });
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 共享媒体缓存按 LRU 清理：超 7 天未被命中续期的先删 DB 行，再异步回收对应磁盘文件
        const staleMediaCacheRows = await listStaleMediaCacheRows(oneWeekAgo);
        const mediaCacheResult = await mutateInChunks(
            staleMediaCacheRows,
            async (chunk) => {
                const deleted = await deleteMediaCacheByIds(chunk.map((row) => row.fileUniqueId));
                await unlinkBlobPaths(chunk.map((row) => row.blobPath));
                return deleted;
            },
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 外置磁盘媒体总字节配额 LRU 驱逐（默认 2 GiB，保护最近 24h 与活跃 share_links）
        const budgetEvictedCount = await evictMediaBlobsOverBudget(signal);
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 每 24 小时低频扫描一次磁盘目录，清扫 >1h 无 DB 引用的 .tmp-* 与孤儿 .bin 文件
        const orphanSweptCount = await maybeSweepOrphanBlobs(signal);
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        const staleEmojiAssetIds = await listStaleCustomEmojiAssetIds(oneWeekAgo);
        const emojiAssetResult = await mutateInChunks(
            staleEmojiAssetIds,
            (chunk) => deleteCustomEmojiAssetsByIds(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 链接预览缓存同节奏 LRU 清理（其媒体行已由上面的 MediaCache 清理覆盖）
        const stalePreviewUrls = await listStaleLinkPreviewUrls(oneWeekAgo);
        const linkPreviewResult = await mutateInChunks(
            stalePreviewUrls,
            (chunk) => deleteLinkPreviewsByUrls(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // TG 消息链接快照同节奏 LRU 清理（媒体行同样由上面的 MediaCache 清理覆盖）
        const staleTgLinkUrls = await listStaleTgMessageLinkUrls(oneWeekAgo);
        const tgLinkResult = await mutateInChunks(
            staleTgLinkUrls,
            (chunk) => deleteTgMessageLinksByUrls(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 模型工作区文件同节奏 LRU 清理。删除条件里再带一次 cutoff：select 与
        // delete 之间被读/写续期的行不能被误删（与消息清理的重查同一思路）。
        const staleWorkspaceFileIds = await listStaleWorkspaceFileIds(oneWeekAgo);
        // Count what was actually deleted, not what was selected: a row renewed
        // between the select and the delete survives and must not be reported.
        let workspaceResult = 0;
        for (let start = 0; start < staleWorkspaceFileIds.length; start += CLEANUP_BATCH_SIZE) {
            if (signal?.aborted) {
                logCleanupAborted(startedAt);
                return;
            }
            const chunk = staleWorkspaceFileIds.slice(start, start + CLEANUP_BATCH_SIZE);
            workspaceResult += await deleteStaleWorkspaceFilesByIds(chunk, oneWeekAgo);
            if (signal?.aborted) {
                logCleanupAborted(startedAt);
                return;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }

        // 小本本过期非置顶条目分批清理（置顶条目不会自动过期）
        const nowForNotepad = new Date();
        const expiredNotepadIds = await listExpiredNotepadEntryIds(nowForNotepad);
        let notepadResult = 0;
        for (let start = 0; start < expiredNotepadIds.length; start += CLEANUP_BATCH_SIZE) {
            if (signal?.aborted) {
                logCleanupAborted(startedAt);
                return;
            }
            const chunk = expiredNotepadIds.slice(start, start + CLEANUP_BATCH_SIZE);
            notepadResult += await deleteExpiredNotepadEntriesByIds(chunk, nowForNotepad);
            if (signal?.aborted) {
                logCleanupAborted(startedAt);
                return;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }

        // 控制面板的设置审计保留 365 天
        const staleAuditIds = await listStaleSettingsAuditIds(oneYearAgo);
        const settingsAuditResult = await mutateInChunks(
            staleAuditIds,
            (chunk) => deleteSettingsAuditByIds(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        // 终态定时任务保留 30 天（仅清理 completed / failed / missed / cancelled）
        const thirtyDaysAgo = new Date(
            Date.now() - SCHEDULE_TERMINAL_RETENTION_DAYS * 24 * 60 * 60 * 1000
        );
        const staleScheduledTaskIds = await listStaleTerminalScheduledTaskIds(thirtyDaysAgo);
        const scheduledTaskResult = await mutateInChunks(
            staleScheduledTaskIds,
            (chunk) => deleteScheduledTasksByIds(chunk),
            signal
        );
        if (signal?.aborted) {
            logCleanupAborted(startedAt);
            return;
        }

        const elapsedMs = Date.now() - startedAt;
        const summary = `Cleared ${messageResult} messages, ${attachmentResult} attachments, ${revisionResult} revisions, ${reactionResult} message reactions, ${orphanReactionResult} orphaned message reactions, ${replyPartResult} reply part rows, ${orphanReplyPartResult} orphaned reply part rows, ${mediaResult} reply media rows, ${messageLinkResult} message links, ${botResponseResult} bot responses before ${oneWeekAgo.toISOString()}; dropped ${exclusionResult} orphaned context exclusions; cleared media bytes of ${mediaClearedCount} messages before ${oneWeekAgo.toISOString()}; deleted ${gcsRemovedCount} GCS refs; evicted ${mediaCacheResult} media cache entries (${budgetEvictedCount} over byte budget, ${orphanSweptCount} orphan blobs swept), ${emojiAssetResult} emoji assets, ${linkPreviewResult} link previews, ${tgLinkResult} tg message link snapshots, ${workspaceResult} workspace files, ${notepadResult} expired notepad entries; cleared ${settingsAuditResult} settings audit rows before ${oneYearAgo.toISOString()}, ${scheduledTaskResult} terminal scheduled tasks before ${thirtyDaysAgo.toISOString()} (${elapsedMs}ms)`;
        recordCleanupRun(summary, elapsedMs);
        if (elapsedMs > CLEANUP_SLOW_MS) {
            console.warn(`[autoClear] slow cleanup — ${summary}`);
        } else {
            console.log(summary);
        }
    } catch (error) {
        console.error('Error during message cleanup:', error);
    }
};

const BLOB_RECENT_PROTECTION_MS = 24 * 60 * 60 * 1000;
const ORPHAN_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

let lastOrphanSweepAtMs = 0;

/** Reset the 24h orphan-sweep throttle clock (tests only). */
export const resetOrphanBlobSweepClockForTests = (): void => {
    lastOrphanSweepAtMs = 0;
};

/** Best-effort unlink of on-disk blobs after their `media_cache` rows are deleted. */
const unlinkBlobPaths = async (blobPaths: readonly (string | null)[]): Promise<void> => {
    for (const relPath of blobPaths) {
        if (relPath === null || relPath === '') continue;
        try {
            await deleteBlob(relPath);
        } catch (error) {
            console.warn(`[autoClear] failed to unlink media blob ${relPath}:`, error);
        }
    }
};

/**
 * Enforce the total disk byte budget for externalized `media_cache` blobs.
 * Protects entries created or used within the last 24h and entries referenced
 * by active (non-revoked) `share_links`. Deletes DB rows before unlinking disk files.
 */
export const evictMediaBlobsOverBudget = async (signal?: AbortSignal): Promise<number> => {
    const budgetBytes = mediaBlobMaxBytes();
    let totalBytes = await getMediaBlobTotalBytes();
    if (totalBytes <= budgetBytes) return 0;

    const protectedAfter = new Date(Date.now() - BLOB_RECENT_PROTECTION_MS);
    const protectedKeys = await listProtectedShareMediaKeys();
    let evictedCount = 0;

    while (totalBytes > budgetBytes) {
        if (signal?.aborted) break;
        const candidates = await listLruBlobEvictionCandidates({
            protectedAfter,
            excludedKeys: protectedKeys,
            limit: CLEANUP_BATCH_SIZE,
        });
        if (candidates.length === 0) break;

        const chosen: typeof candidates = [];
        let plannedReclaim = 0;
        for (const candidate of candidates) {
            chosen.push(candidate);
            plannedReclaim += candidate.sizeBytes;
            if (totalBytes - plannedReclaim <= budgetBytes) break;
        }

        const deleted = await deleteMediaCacheByIds(chosen.map((row) => row.fileUniqueId));
        await unlinkBlobPaths(chosen.map((row) => row.blobPath));
        evictedCount += deleted;
        totalBytes = Math.max(0, totalBytes - plannedReclaim);
        if (deleted === 0) break;
        await new Promise((resolve) => setImmediate(resolve));
    }

    return evictedCount;
};

const maybeSweepOrphanBlobs = async (signal?: AbortSignal): Promise<number> => {
    const nowMs = Date.now();
    if (nowMs - lastOrphanSweepAtMs < ORPHAN_SWEEP_INTERVAL_MS) return 0;
    if (signal?.aborted) return 0;
    try {
        const activePaths = await listAllActiveBlobPaths();
        if (signal?.aborted) return 0;
        const result = await sweepOrphanBlobs(activePaths);
        lastOrphanSweepAtMs = nowMs;
        return result.removedBlobs + result.removedTemps;
    } catch (error) {
        console.warn('[autoClear] orphan blob sweep failed:', error);
        return 0;
    }
};

let autoClearTimer: ReturnType<typeof setInterval> | null = null;
let autoClearController: AbortController | null = null;

/** Start the hourly cleanup timer; subsequent calls are no-ops until stopped. */
export const autoClear = (): void => {
    if (autoClearTimer !== null) return;
    const controller = new AbortController();
    autoClearController = controller;
    autoClearTimer = setInterval(() => void clearExpiredData(controller.signal), 1000 * 60 * 60);
};

/** Stop the hourly cleanup timer and abort any in-flight sweep. Safe to call repeatedly. */
export const stopAutoClear = (): void => {
    if (autoClearTimer !== null) {
        clearInterval(autoClearTimer);
        autoClearTimer = null;
    }
    if (autoClearController !== null) {
        autoClearController.abort();
        autoClearController = null;
    }
};