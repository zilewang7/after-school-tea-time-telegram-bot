/**
 * Shared helpers for replaying stored reply versions: media loading from
 * media_cache, layout chunk construction, delivery-ledger bookkeeping, and
 * keyboard re-application.
 */
import type { Api } from 'grammy';
import { isMediaExternalWriteEnabled } from '../../config/media-store-config.js';
import type { ResponseVersion } from '../../db/index.js';
import type { StoredWidget } from '../../db/botResponseDTO.js';
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import { formatErrorForUser } from '../../shared/errors.js';
import { replyWidgetMediaKeyOf, type ReplyMediaPlacement, type StoredReplyMedia } from '../../shared/reply-media.js';
import type { ReplyPartKind } from '../../shared/reply-part.js';
import { to } from '../../shared/result.js';
import { searchPageLinkOfToken, type SearchPageLink } from '../../shared/search-page.js';
import { thinkingLinkRefOfVersion } from '../../shared/thinking-page.js';
import { toolLogPageLinkOfToken, type ToolLogPageLink } from '../../shared/tool-log-page.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import type { ContextLinkResolver } from '../../telegram/formatters/context-links.js';
import { plainText } from '../../telegram/formatters/entity-text.js';
import { appendErrorLine } from '../../telegram/formatters/error-display.js';
import { buildFinalMessages, type FinalMessageChunk } from '../../telegram/formatters/final-message-builder.js';
import { buildGoogleSearchDocument } from '../../telegram/formatters/google-search-document.js';
import type { RichReplayMedia } from '../../telegram/formatters/rich-layout-of-version.js';
import { buildImageCaption } from '../../telegram/image-message.js';
import { deliveryOrderOf, type ReplyImageUpload } from '../../telegram/reply-images-send.js';
import type { buildResponseButtons } from '../../telegram/response-buttons.js';
import { isWidgetRenderConfigured, renderWidgetPng } from '../../widget-image/index.js';
import { getCachedMedia, putCachedMedia, readCachedMediaBytes } from '../media-cache-service.js';
import { registerReplyPart } from '../reply-part-registry.js';

/** One picture of a stored version, with its bytes loaded for re-delivery when the cache still has them */
export interface VersionPicture {
    readonly placement: ReplyMediaPlacement;
    readonly id?: string;
    /** media_cache key as stored in the version (absent for the legacy slot) */
    readonly mediaKey?: string;
    readonly mimeType: string;
    readonly caption?: string;
    readonly fileId?: string;
    readonly data?: Buffer;
}

/**
 * The delivery ledger of one message the service delivers (design 2026-1123-1610
 * §3). Every booking is best-effort: the registry catches and warns, so a
 * bookkeeping failure costs the next turn a part label, never the delivery.
 */
export const bookReplyPart = async (
    chatId: number,
    canonicalMessageId: number,
    messageId: number,
    part: ReplyPartKind,
    partIndex: number | null = null
): Promise<void> => {
    await registerReplyPart({ chatId, canonicalMessageId, messageId, part, partIndex });
};

/**
 * Book picture messages a sender delivered: the ids follow the sender's delivery
 * order (stills first, then animations), and a still is a numbered picture while
 * an animation is its own kind. A count mismatch books nothing, never a wrong part.
 */
export const bookPictureMessages = async (
    chatId: number,
    canonicalMessageId: number,
    messageIds: readonly number[],
    uploads: readonly ReplyImageUpload[],
    dropped: ReadonlySet<number>
): Promise<void> => {
    const deliveredIndexes = deliveryOrderOf(uploads).filter((index) => !dropped.has(index));
    if (deliveredIndexes.length !== messageIds.length) {
        console.warn(
            '[bot-message-service] picture messages and delivered pictures disagree; ledger not written:',
            messageIds.length,
            deliveredIndexes.length
        );
        return;
    }
    let pictureIndex = 0;
    for (let position = 0; position < deliveredIndexes.length; position += 1) {
        const upload = uploads[deliveredIndexes[position] ?? -1];
        const messageId = messageIds[position];
        if (upload === undefined || messageId === undefined) continue;
        if (sniffMediaMime(upload.data) === 'image/gif') {
            await bookReplyPart(chatId, canonicalMessageId, messageId, 'gif');
        } else {
            pictureIndex += 1;
            await bookReplyPart(chatId, canonicalMessageId, messageId, 'picture', pictureIndex);
        }
    }
};

/**
 * The search page a stored version replays. Only the token decides the fold: a
 * version that kept one shows the link message, a version from before the
 * feature has none and renders the inline footer as it always did.
 */
export const searchLinkOfVersion = (version: ResponseVersion): SearchPageLink | undefined => {
    const token = version.searchLinkToken;
    if (token === undefined || token === '') return undefined;
    return searchPageLinkOfToken(token) ?? undefined;
};

/**
 * The tool-log page a stored version replays. Only the token decides the fold:
 * a version that kept one shows the link message, a version from before the
 * feature has none and renders the inline block as it always did.
 */
export const toolLogLinkOfVersion = (version: ResponseVersion): ToolLogPageLink | undefined => {
    const token = version.toolLogLinkToken;
    if (token === undefined || token === '') return undefined;
    return toolLogPageLinkOfToken(token) ?? undefined;
};

/**
 * The messages a stored version shows: the final layout of its text,
 * thinking and records, plus an errored version's error line (display-only,
 * never stored).
 */
export const buildVersionMessages = (
    version: ResponseVersion,
    resolveContextLink?: ContextLinkResolver
): FinalMessageChunk[] => {
    const chunks = buildFinalMessages({
        text: version.text || '',
        thinking: version.thinkingText,
        // A version that showed the link replays it as the reply's first message;
        // a version from before the feature has no token and renders as it always did
        thinkingLink: thinkingLinkRefOfVersion(version) ?? undefined,
        // A folded GoogleSearch footer replays as the reply's last message
        searchLink: searchLinkOfVersion(version),
        // A folded Tools block replays the same way, before the search link
        toolsLink: toolLogLinkOfVersion(version),
        // The same footer document the live layout had, so the replay assembles
        // the same chunks (attached tail, own message, or folded link)
        googleSearch: buildGoogleSearchDocument(version.groundingData ?? []),
        agentStats: version.agentStats,
        groundingData: version.groundingData,
        wasStoppedByUser: version.wasStoppedByUser,
        resolveContextLink,
    });
    if (version.errorMessage) {
        const lastIndex = Math.max(0, chunks.length - 1);
        const lastChunk: FinalMessageChunk = chunks[lastIndex] ?? plainText('');
        chunks[lastIndex] = {
            ...appendErrorLine(
                lastChunk,
                formatErrorForUser({ message: version.errorMessage })
            ),
            linkPreviewOptions: lastChunk.linkPreviewOptions,
        };
    }
    return chunks;
};

/**
 * The version went out as its image alone. Judged by what it shows, as the
 * final delivery does: a reply without model text still shows its thinking
 * or tool records above the image, in a text message that can be edited.
 */
export const isMediaOnlyVersion = (version: ResponseVersion): boolean => {
    // A rich body is an editable message even when pictures ride inside it
    if (version.delivery !== undefined) return false;
    // An interjection-split version keeps an editable redirect stub at messageIds[0]
    if (version.interjectionSplit === true) return false;
    const hasPictures = (version.media?.length ?? 0) > 0;
    const hasLegacyMedia = Boolean(
        version.imageBase64 ||
        version.fileBase64 ||
        version.fileMediaKey ||
        version.file ||
        version.sticker ||
        version.widget
    );
    return (hasPictures || hasLegacyMedia) && !buildVersionMessages(version)[0]?.text;
};

/**
 * The rendered 600px card image of a stored widget version.
 * Read priority: `widget.imageMediaKey` (media_cache) -> `widget.imageBase64`
 * (legacy inline) -> live render fallback. Lazy backfill writes `imageMediaKey`
 * when external writes are enabled, or legacy `imageBase64` otherwise.
 */
export const widgetImageOf = async (widget: StoredWidget): Promise<Buffer | null> => {
    if (typeof widget.imageMediaKey === 'string' && widget.imageMediaKey !== '') {
        try {
            const cachedBytes = await readCachedMediaBytes(widget.imageMediaKey);
            if (cachedBytes !== null) return cachedBytes;
        } catch (error) {
            console.error('[bot-message-service] widget image cache read failed:', widget.imageMediaKey, error);
        }
    }
    if (typeof widget.imageBase64 === 'string' && widget.imageBase64 !== '') {
        return Buffer.from(widget.imageBase64, 'base64');
    }
    if (!isWidgetRenderConfigured()) return null;
    const rendered = await renderWidgetPng(widget.html, { width: 600 });
    if (rendered === null) return null;
    if (isMediaExternalWriteEnabled()) {
        const mediaKey = replyWidgetMediaKeyOf(rendered.png);
        try {
            await putCachedMedia({
                fileUniqueId: mediaKey,
                mime: 'image/png',
                kind: 'widget',
                data: rendered.png,
                sizeBytes: rendered.png.length,
            });
            widget.imageMediaKey = mediaKey;
        } catch (error) {
            console.error('[bot-message-service] widget image cache write failed:', mediaKey, error);
        }
    } else {
        widget.imageBase64 = rendered.png.toString('base64');
    }
    return rendered.png;
};

/**
 * Bytes of a stored `send_file` attachment.
 * Read priority: `version.fileMediaKey` (media_cache) -> `version.fileBase64` (legacy).
 */
export const versionFileBytesOf = async (version: ResponseVersion): Promise<Buffer | null> => {
    if (typeof version.fileMediaKey === 'string' && version.fileMediaKey !== '') {
        try {
            const cachedBytes = await readCachedMediaBytes(version.fileMediaKey);
            if (cachedBytes !== null) return cachedBytes;
        } catch (error) {
            console.error('[bot-message-service] file cache read failed:', version.fileMediaKey, error);
        }
    }
    if (typeof version.fileBase64 === 'string' && version.fileBase64 !== '') {
        return Buffer.from(version.fileBase64, 'base64');
    }
    return null;
};

/** The version's pictures: `media[]` when present, else the legacy single-image slot */
export const versionPicturesOf = async (version: ResponseVersion): Promise<VersionPicture[]> => {
    const pictures: VersionPicture[] = [];
    for (const media of version.media ?? []) {
        let bytes: Buffer | null = null;
        if (media.mediaKey !== undefined) {
            try {
                const cached = await getCachedMedia(media.mediaKey);
                bytes = cached?.data ?? null;
            } catch (error) {
                console.error('[bot-message-service] media cache read failed:', media.mediaKey, error);
            }
        }
        pictures.push({
            placement: media.placement,
            ...(media.id === undefined ? {} : { id: media.id }),
            ...(media.mediaKey === undefined ? {} : { mediaKey: media.mediaKey }),
            mimeType: media.mimeType,
            ...(media.caption === undefined ? {} : { caption: media.caption }),
            ...(media.fileId === undefined ? {} : { fileId: media.fileId }),
            ...(bytes === null ? {} : { data: bytes }),
        });
    }
    if (pictures.length === 0 && version.imageBase64 !== undefined) {
        const data = Buffer.from(version.imageBase64, 'base64');
        pictures.push({
            placement: 'attachment',
            mimeType: sniffMediaMime(data) ?? 'image/png',
            ...(version.imageCaption === undefined ? {} : { caption: version.imageCaption }),
            data,
        });
    }
    return pictures;
};

/** The version's picture messages: stored ids, or the legacy single image message */
export const versionMediaMessageIdsOf = (version: ResponseVersion): number[] => {
    if (version.mediaMessageIds !== undefined) return [...version.mediaMessageIds];
    // A legacy attachment slot (picture, file, sticker or widget) is a separate
    // message: a media-only version has it as its only message, one with text
    // carries it after the text. Without this the refresh laid the text over it
    // and deleted it (BL2), for v5-era and pre-v5 versions alike.
    const hasLegacyAttachment =
        version.imageBase64 !== undefined ||
        version.fileBase64 !== undefined ||
        version.fileMediaKey !== undefined ||
        version.file !== undefined ||
        version.sticker !== undefined ||
        version.widget !== undefined;
    if (hasLegacyAttachment) {
        if (version.messageIds.length === 1) return [version.currentMessageId];
        if (version.currentMessageId !== version.messageIds[0]) return [version.currentMessageId];
    }
    return [];
};

/** The version's text/body messages: `messageIds` without the picture messages */
export const versionTextMessageIdsOf = (version: ResponseVersion): number[] => {
    const mediaIds = new Set(versionMediaMessageIdsOf(version));
    return version.messageIds.filter((messageId) => !mediaIds.has(messageId));
};

/** Uploads for a replay: `sendReplyImagesMessage` takes rendered captions, one per picture */
export const pictureUploadsOf = (
    pictures: readonly VersionPicture[],
    resolveContextLink: ContextLinkResolver | undefined
): ReplyImageUpload[] =>
    pictures.flatMap((picture) =>
        picture.data === undefined
            ? []
            : [
                  {
                      data: picture.data,
                      captionFields: buildImageCaption(picture.caption, resolveContextLink),
                  },
              ]
    );

/**
 * The version media list without the attachments that were not replayed. The
 * attachment order inside `media[]` is the delivery order, so an attachment
 * index (its position among the attachment entries) picks exactly one entry —
 * a key set cannot: two identical pictures share one key and one of them may
 * still be shown.
 */
export const mediaWithoutUnsentAttachments = (
    media: readonly StoredReplyMedia[],
    keptAttachmentIndexes: ReadonlySet<number>
): StoredReplyMedia[] => {
    let attachmentIndex = 0;
    return media.filter((item) => {
        if (item.placement !== 'attachment') return true;
        const kept = keptAttachmentIndexes.has(attachmentIndex);
        attachmentIndex += 1;
        return kept;
    });
};

/** Inline pictures of a stored version, ready for the rich replay layout */
export const inlineReplayMediaOf = (pictures: readonly VersionPicture[]): RichReplayMedia[] =>
    pictures.flatMap((picture) =>
        picture.placement !== 'inline' || picture.id === undefined || picture.data === undefined
            ? []
            : [{ id: picture.id, data: picture.data, mimeType: picture.mimeType }]
    );

/**
 * Put the reply's buttons on a message again after a layout; an album cannot
 * carry a keyboard, so its carrier is a text/body message (or the last picture
 * of a text-less reply). Returns false on a real failure.
 */
export const reapplyButtonsOn = async (
    api: Api,
    chatId: number,
    messageId: number,
    buttons: ReturnType<typeof buildResponseButtons>
): Promise<boolean> => {
    if (buttons === undefined) return true;
    const [error] = await to(
        runApiCall(chatId, () => api.editMessageReplyMarkup(chatId, messageId, { reply_markup: buttons }))
    );
    if (error === null) return true;
    if (error.message.includes('message is not modified')) return true;
    console.warn('[bot-message-service] buttons update failed:', error.message);
    return false;
};
