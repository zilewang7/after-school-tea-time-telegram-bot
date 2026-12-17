/**
 * Pure persistence layer for reply versions: derives stored media records from
 * `session.deliveredImages` (never `producedImages`), caches picture bytes,
 * writes BotResponse / message_media / Message rows, and reconciles interrupted
 * responses on startup.
 */
import type { Api } from 'grammy';
import { match } from 'ts-pattern';
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import { isMediaExternalWriteEnabled } from '../../config/media-store-config.js';
import {
    ButtonState,
    findProcessingResponses,
    getBotResponse,
    replaceMessageMedia,
    runInTransaction,
    writeBotMessageRow,
    type BotMessageRow,
    type BotResponse,
    type ResponseVersion,
    type StoredFile,
    type StoredMessageMedia,
    type StoredSticker,
} from '../../db/index.js';
import { STOPPED_RESPONSE_TEXT } from '../../shared/reply-copy.js';
import {
    replyFileMediaKeyOf,
    replyMediaKeyOf,
    replyWidgetMediaKeyOf,
    type DeliveredReplyImage,
    type StoredReplyMedia,
} from '../../shared/reply-media.js';
import { to } from '../../shared/result.js';
import { consumePendingEditWhileProcessing } from '../../state.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import {
    applyReplyMarkupSafe,
    buildResponseButtons,
    EMPTY_REPLY_MARKUP,
} from '../../telegram/response-buttons.js';
import { decideFinalButtonState } from '../final-button-state.js';
import { getCachedMedia, putCachedMedia } from '../media-cache-service.js';
import { enqueueTgMessageLinkAcquire } from '../tg-message-link-service.js';
import type { BotMessageSession, FinalizeOptions } from './session-store.js';

/** The pictures a reply actually delivered, ready for the version and the media cache */
export interface DeliveredReplyPictures {
    /** Version `media[]`: inline body pictures first, then trailing attachments */
    readonly stored: StoredReplyMedia[];
    /** Bytes to ensure in media_cache, one per stored picture */
    readonly writes: readonly {
        readonly mediaKey: string;
        readonly mimeType: string;
        readonly sizeBytes: number;
        readonly data: Buffer;
    }[];
    /** Telegram message ids of delivered trailing attachments, in delivery order */
    readonly attachmentMessageIds: readonly number[];
    /** Raw caption of the first delivered attachment (for legacy single-picture slot) */
    readonly firstAttachmentCaption: string | undefined;
}

const EMPTY_DELIVERED_PICTURES: DeliveredReplyPictures = {
    stored: [],
    writes: [],
    attachmentMessageIds: [],
    firstAttachmentCaption: undefined,
};

/**
 * The reply's pictures in delivery order, derived strictly from
 * `session.deliveredImages`. Inline pictures always precede trailing
 * attachments; duplicate inline ids keep only the first occurrence.
 */
export const deliveredReplyPicturesOf = (
    deliveredImages: readonly DeliveredReplyImage[]
): DeliveredReplyPictures => {
    const inlineStored: StoredReplyMedia[] = [];
    const inlineWrites: DeliveredReplyPictures['writes'][number][] = [];
    const attachmentStored: StoredReplyMedia[] = [];
    const attachmentWrites: DeliveredReplyPictures['writes'][number][] = [];
    const attachmentMessageIds: number[] = [];
    let firstAttachmentCaption: string | undefined;
    let sawAttachment = false;

    // A body id may be referenced several times; the version keeps one entry per id
    const seenInlineIds = new Set<string>();

    for (const picture of deliveredImages) {
        if (picture.data.length === 0) continue;

        match(picture)
            .with({ placement: 'inline' }, (inline) => {
                if (seenInlineIds.has(inline.id)) return;
                seenInlineIds.add(inline.id);
                inlineStored.push({
                    placement: 'inline',
                    id: inline.id,
                    mediaKey: inline.mediaKey,
                    mimeType: inline.mimeType,
                    sizeBytes: inline.data.length,
                    ...(inline.caption === undefined || inline.caption === '' ? {} : { caption: inline.caption }),
                    ...(inline.spoiler === true ? { spoiler: true } : {}),
                });
                inlineWrites.push({
                    mediaKey: inline.mediaKey,
                    mimeType: inline.mimeType,
                    sizeBytes: inline.data.length,
                    data: inline.data,
                });
            })
            .with({ placement: 'attachment' }, (attachment) => {
                if (!sawAttachment) {
                    sawAttachment = true;
                    firstAttachmentCaption = attachment.caption;
                }
                attachmentStored.push({
                    placement: 'attachment',
                    mediaKey: attachment.mediaKey,
                    mimeType: attachment.mimeType,
                    sizeBytes: attachment.data.length,
                    ...(attachment.caption === undefined || attachment.caption === ''
                        ? {}
                        : { caption: attachment.caption }),
                    ...(attachment.fileId === undefined ? {} : { fileId: attachment.fileId }),
                    ...(attachment.fileUniqueId === undefined ? {} : { fileUniqueId: attachment.fileUniqueId }),
                });
                attachmentWrites.push({
                    mediaKey: attachment.mediaKey,
                    mimeType: attachment.mimeType,
                    sizeBytes: attachment.data.length,
                    data: attachment.data,
                });
                attachmentMessageIds.push(attachment.messageId);
            })
            .exhaustive();
    }

    return {
        stored: [...inlineStored, ...attachmentStored],
        writes: [...inlineWrites, ...attachmentWrites],
        attachmentMessageIds,
        firstAttachmentCaption,
    };
};

const ensureCachedAsset = async (
    fileUniqueId: string,
    mime: string,
    kind: string,
    data: Buffer
): Promise<boolean> => {
    try {
        const cached = await getCachedMedia(fileUniqueId);
        if (cached !== null) return true;
        await putCachedMedia({
            fileUniqueId,
            mime,
            kind,
            data,
            sizeBytes: data.length,
        });
        return true;
    } catch (error) {
        console.error('[bot-message-service] media cache write failed:', fileUniqueId, error);
        return false;
    }
};

/**
 * Put the delivered pictures in media_cache once (content-addressed): a hit
 * only refreshes the LRU stamp, a miss inserts the bytes. Never fails the
 * finalize; returns the set of mediaKeys confirmed persisted so the caller
 * never emits a dangling reference.
 */
export const cacheDeliveredReplyPictures = async (
    pictures: DeliveredReplyPictures
): Promise<ReadonlySet<string>> => {
    const cachedKeys = new Set<string>();
    for (const picture of pictures.writes) {
        if (await ensureCachedAsset(picture.mediaKey, picture.mimeType, 'photo', picture.data)) {
            cachedKeys.add(picture.mediaKey);
        }
    }
    return cachedKeys;
};

/** The message_media rows of the delivered pictures (ordinal is 1-based delivery order) */
export const messageMediaRowsOf = (stored: readonly StoredReplyMedia[]): StoredMessageMedia[] =>
    stored.map((media, index) => ({
        ordinal: index + 1,
        mediaKey: media.mediaKey ?? '',
        mimeType: media.mimeType,
        sizeBytes: media.sizeBytes,
        ...(media.caption === undefined ? {} : { caption: media.caption }),
        placement: media.placement,
    }));

/** The version delivery form the session's rich path reported, if any */
export const versionDeliveryOf = (session: BotMessageSession): 'rich' | 'rich-text' | undefined => {
    if (session.inlineDelivery === 'rich') return 'rich';
    // L2: the rich body went out without inline pictures; the snapshot marks it
    if (session.inlineDelivery === 'attachments' && session.richAnswerMarkdown !== undefined) return 'rich-text';
    return undefined;
};

/**
 * The bot's turn as later contexts read it: the reply text, the [stopped]
 * marker, then the image caption, in the order the chat shows them. null when
 * there is no text at all.
 *
 * `[Empty response]` is a display placeholder for a reply that produced no
 * text, and must not be stored: a context reading it back cannot tell an
 * interrupted reply from one that is still streaming (the in-flight note only
 * applies to turns with no text), and the model then reads the placeholder as
 * the content of its own message.
 */
export const botRowTextOf = (reply: {
    readonly text: string;
    readonly wasStoppedByUser: boolean;
    readonly hasImage: boolean;
    readonly imageCaption: string | undefined;
}): string | null => {
    const parts = [
        reply.text,
        reply.wasStoppedByUser ? STOPPED_RESPONSE_TEXT : '',
        reply.hasImage ? reply.imageCaption ?? '' : '',
    ].filter((part) => part.length > 0);

    return parts.length > 0 ? parts.join('\n\n') : null;
};

/** Which reply assets have been confirmed persisted in `media_cache` */
export interface CachedVersionAssets {
    readonly pictureKeys: ReadonlySet<string>;
    readonly stickerCached: boolean;
    readonly fileCached: boolean;
    readonly widgetImageCached: boolean;
}

const EMPTY_CACHED_ASSETS: CachedVersionAssets = {
    pictureKeys: new Set(),
    stickerCached: false,
    fileCached: false,
    widgetImageCached: false,
};

interface BuiltVersionResult {
    readonly version: ResponseVersion;
    readonly pictureBuffer: Buffer | undefined;
    readonly rowPicture: Buffer | undefined;
    readonly rowFileUniqueId: string | null;
    readonly mediaMime: string | null;
    readonly imageCaption: string | undefined;
    readonly storedMessageMedia: readonly StoredReplyMedia[];
}

/** Build a ResponseVersion snapshot from a finalized session and its delivered pictures */
export const buildResponseVersion = (
    session: BotMessageSession,
    deliveredPictures: DeliveredReplyPictures,
    options?: FinalizeOptions,
    cachedAssets: CachedVersionAssets = EMPTY_CACHED_ASSETS
): BuiltVersionResult => {
    const externalWrite = isMediaExternalWriteEnabled();
    const inlinePictures = deliveredPictures.stored.filter((media) => media.placement === 'inline');
    // Only one static attachment and nothing inline keeps the legacy slots
    // (imageBase64 in the version, bytes in the message row) when external
    // writes are off (or when the cache write fails): old readers keep working
    // and no dangling mediaKey is emitted.
    const legacySinglePicture =
        deliveredPictures.stored.length === 1 &&
        deliveredPictures.stored[0]?.placement === 'attachment' &&
        inlinePictures.length === 0
            ? deliveredPictures.writes[0]
            : undefined;
    const singlePictureCached =
        legacySinglePicture !== undefined && cachedAssets.pictureKeys.has(legacySinglePicture.mediaKey);
    const attachmentPictures = deliveredPictures.stored.filter((media) => media.placement === 'attachment');

    const sticker = session.sticker;
    const file = session.file;
    const widget = session.widget;
    const widgetImage =
        session.widgetImageBase64 !== undefined
            ? Buffer.from(session.widgetImageBase64, 'base64')
            : undefined;
    // Picture bytes: an image, or the sticker's webp. A file has its own slot.
    // The row keeps picture bytes only: a file is named by its mediaHint, its
    // bytes live in the version/cache (for a version switch), never in the prompt.
    // A card's rendered PNG takes the same slot, so the next context sees it.
    const pictureBuffer = sticker ? session.stickerBytes : legacySinglePicture?.data;
    const rawRowPicture = pictureBuffer ?? widgetImage;
    const rawMediaMime = rawRowPicture ? sniffMediaMime(rawRowPicture) : null;

    // Only emit external media references when the asset is confirmed persisted
    // in media_cache (never emit dangling keys on cache failure or errored replies).
    const stickerExternalized =
        externalWrite &&
        cachedAssets.stickerCached &&
        sticker !== undefined &&
        session.stickerBytes !== undefined &&
        session.stickerBytes.length > 0;
    const stickerMediaEntry: StoredReplyMedia | undefined =
        stickerExternalized && session.stickerBytes !== undefined
            ? {
                  placement: 'attachment',
                  mediaKey: replyMediaKeyOf(session.stickerBytes),
                  mimeType: sniffMediaMime(session.stickerBytes) ?? 'image/webp',
                  sizeBytes: session.stickerBytes.length,
              }
            : undefined;
    const fileMediaKey =
        externalWrite && cachedAssets.fileCached && file !== undefined
            ? replyFileMediaKeyOf(file.data)
            : undefined;
    const widgetImageMediaKey =
        externalWrite && cachedAssets.widgetImageCached && widget !== undefined && widgetImage !== undefined
            ? replyWidgetMediaKeyOf(widgetImage)
            : undefined;

    const pictureExternalized =
        sticker !== undefined
            ? stickerExternalized
            : legacySinglePicture !== undefined
              ? externalWrite && singlePictureCached
              : false;

    const deliveredStoredWithVerifiedKeys: StoredReplyMedia[] =
        legacySinglePicture !== undefined && !singlePictureCached
            ? []
            : deliveredPictures.stored.map((media) => {
                  if (media.mediaKey !== undefined && !cachedAssets.pictureKeys.has(media.mediaKey)) {
                      const { mediaKey: _uncachedKey, ...restMedia } = media;
                      return restMedia;
                  }
                  return media;
              });

    const versionMedia: StoredReplyMedia[] =
        deliveredStoredWithVerifiedKeys.length > 0
            ? deliveredStoredWithVerifiedKeys
            : stickerMediaEntry !== undefined
              ? [stickerMediaEntry]
              : [];

    const storedMessageMedia = deliveredStoredWithVerifiedKeys.filter(
        (media) => media.mediaKey !== undefined && media.mediaKey !== ''
    );

    const firstVerifiedDelivered = deliveredStoredWithVerifiedKeys[0];
    const firstDeliveredKey = firstVerifiedDelivered?.mediaKey;

    let rowPicture: Buffer | undefined;
    let rowFileUniqueId: string | null = null;
    let mediaMime: string | null = null;

    if (deliveredPictures.stored.length > 0) {
        if (legacySinglePicture !== undefined) {
            if (externalWrite && singlePictureCached) {
                rowFileUniqueId = legacySinglePicture.mediaKey;
                mediaMime = firstVerifiedDelivered?.mimeType ?? legacySinglePicture.mimeType;
            } else {
                rowPicture = legacySinglePicture.data;
                mediaMime = rawMediaMime;
            }
        } else if (firstDeliveredKey !== undefined && firstDeliveredKey !== '') {
            if (externalWrite || rawRowPicture === undefined) {
                rowFileUniqueId = firstDeliveredKey;
                mediaMime = firstVerifiedDelivered?.mimeType ?? null;
            } else {
                rowPicture = rawRowPicture;
                mediaMime = rawMediaMime;
            }
        } else if (widgetImageMediaKey === undefined && rawRowPicture !== undefined) {
            rowPicture = rawRowPicture;
            mediaMime = rawMediaMime;
        }
    } else if (sticker !== undefined && session.stickerBytes !== undefined && session.stickerBytes.length > 0) {
        if (stickerMediaEntry?.mediaKey !== undefined) {
            rowFileUniqueId = stickerMediaEntry.mediaKey;
            mediaMime = stickerMediaEntry.mimeType;
        } else {
            rowPicture = session.stickerBytes;
            mediaMime = rawMediaMime;
        }
    } else if (widget !== undefined && widgetImage !== undefined) {
        if (widgetImageMediaKey !== undefined) {
            rowFileUniqueId = widgetImageMediaKey;
            mediaMime = 'image/png';
        } else {
            rowPicture = widgetImage;
            mediaMime = rawMediaMime;
        }
    }

    // Only the legacy single attachment has a caption in the legacy slots;
    // multi-image and inline versions keep every caption in `media[]`.
    const imageCaption =
        legacySinglePicture === undefined
            ? undefined
            : deliveredPictures.firstAttachmentCaption ?? options?.imageCaption;
    const fileCaption = file?.caption;

    // The rich delivery form the images went out as (absent = entities layout)
    const reportedDelivery = versionDeliveryOf(session);
    const richSnapshot = session.richAnswerMarkdown;
    const versionDelivery =
        reportedDelivery !== undefined && richSnapshot !== undefined
            ? reportedDelivery
            : undefined;
    if (reportedDelivery !== undefined && versionDelivery === undefined) {
        console.warn('[bot-message-service] rich delivery without an answer snapshot; replay degrades to entities');
    }

    // The ids of the picture messages that are part of this version; absent for
    // an inline-only reply (the pictures ride the body message itself).
    const attachmentMessageIds =
        attachmentPictures.length === 0
            ? []
            : deliveredPictures.attachmentMessageIds.filter((id) => session.messageIds.includes(id));
    if (attachmentPictures.length > 0 && attachmentMessageIds.length !== attachmentPictures.length) {
        console.warn(
            '[bot-message-service] picture messages and delivered pictures differ:',
            attachmentPictures.length,
            attachmentMessageIds.length
        );
    }

    const interjectionMessageIds = [
        ...new Set(
            (session.interjectionMessageIds ?? []).filter(
                (messageId) => Number.isSafeInteger(messageId) && messageId > 0
            )
        ),
    ].sort((left, right) => left - right);

    const version: ResponseVersion = {
        versionId: session.versionCount + 1,
        createdAt: new Date().toISOString(),
        model: session.model,
        messageIds: [...session.messageIds],
        currentMessageId: session.currentMessageId,
        text: session.textBuffer,
        thinkingText: session.thinkingBuffer || undefined,
        ...(session.thinkingLink === undefined
            ? {}
            : { thinkingLinkToken: session.thinkingLink.token }),
        ...(session.searchLink === undefined ? {} : { searchLinkToken: session.searchLink.token }),
        ...(session.toolLogLink === undefined ? {} : { toolLogLinkToken: session.toolLogLink.token }),
        groundingData: session.groundingData.length ? session.groundingData : undefined,
        agentStats: session.agentStats,
        ...(interjectionMessageIds.length > 0 ? { interjectionMessageIds } : {}),
        ...(session.interjectionSplit === true ? { interjectionSplit: true } : {}),
        errorMessage: options?.errorMessage,
        modelParts: options?.modelParts,
        wasStoppedByUser: options?.wasStoppedByUser ?? false,
        ...(widget === undefined
            ? {}
            : {
                  widget: {
                      mode: widget.mode,
                      html: widget.html,
                      ...(widget.caption !== undefined ? { caption: widget.caption } : {}),
                      ...(session.widgetMessageId !== undefined
                          ? { messageId: session.widgetMessageId }
                          : {}),
                      htmlBytes: widget.htmlBytes,
                      zlibBytes: widget.zlibBytes,
                      ...(widget.surface === undefined ? {} : { surface: widget.surface }),
                      ...(widgetImageMediaKey !== undefined
                          ? { imageMediaKey: widgetImageMediaKey }
                          : session.widgetImageBase64 !== undefined
                            ? { imageBase64: session.widgetImageBase64 }
                            : {}),
                      ...(session.widgetDeliveredAs !== undefined
                          ? { deliveredAs: session.widgetDeliveredAs }
                          : {}),
                      ...(session.widgetShareUrl !== undefined
                          ? { shareUrl: session.widgetShareUrl }
                          : {}),
                  },
              }),
        ...(pictureExternalized || pictureBuffer === undefined ? {} : { imageBase64: pictureBuffer.toString('base64') }),
        imageCaption: sticker !== undefined || file !== undefined ? undefined : imageCaption,
        // The rich layout this version went out as, plus the replay snapshot;
        // only a delivered rich body has them (see versionDeliveryOf)
        ...(versionDelivery === undefined || richSnapshot === undefined
            ? {}
            : {
                  delivery: versionDelivery,
                  richAnswerMarkdown: richSnapshot,
                  richRenderer: 'v1' as const,
              }),
        ...(versionMedia.length === 0 ? {} : { media: versionMedia }),
        ...(attachmentMessageIds.length === 0 ? {} : { mediaMessageIds: attachmentMessageIds }),
        ...(sticker === undefined
            ? {}
            : {
                  sticker: {
                      packIndex: sticker.packIndex,
                      label: sticker.label,
                      emoji: sticker.emoji,
                      fileId: sticker.fileId,
                      fileUniqueId: sticker.fileUniqueId,
                  } satisfies StoredSticker,
              }),
        ...(file === undefined
            ? {}
            : {
                  file: {
                      name: file.name,
                      mimeType: file.mimeType,
                      sizeBytes: file.data.length,
                      ...(fileCaption ? { caption: fileCaption } : {}),
                  } satisfies StoredFile,
                  ...(fileMediaKey !== undefined
                      ? { fileMediaKey }
                      : { fileBase64: file.data.toString('base64') }),
              }),
    };

    return { version, pictureBuffer, rowPicture, rowFileUniqueId, mediaMime, imageCaption, storedMessageMedia };
};

/**
 * Persist a finalized reply session into media_cache, BotResponse,
 * message_media, and the canonical Message row.
 *
 * The picture bytes go to media_cache first, outside the transaction (content
 * addressed, harmless when nothing refers to them). The three rows that
 * describe the version commit together: a failure halfway used to leave a
 * version whose message row or picture list belonged to the one before.
 */
export const persistFinalizedVersion = async (
    session: BotMessageSession,
    options?: FinalizeOptions
): Promise<ResponseVersion> => {
    const externalWrite = isMediaExternalWriteEnabled();
    // The pictures this reply actually delivered, inline first then trailing
    // attachments; an errored reply keeps none.
    const deliveredPictures =
        options?.errorMessage === undefined
            ? deliveredReplyPicturesOf(session.deliveredImages)
            : EMPTY_DELIVERED_PICTURES;
    const pictureKeys = await cacheDeliveredReplyPictures(deliveredPictures);

    let stickerCached = false;
    let fileCached = false;
    let widgetImageCached = false;

    if (externalWrite && options?.errorMessage === undefined) {
        if (session.sticker !== undefined && session.stickerBytes !== undefined && session.stickerBytes.length > 0) {
            const stickerMime = sniffMediaMime(session.stickerBytes) ?? 'image/webp';
            stickerCached = await ensureCachedAsset(
                replyMediaKeyOf(session.stickerBytes),
                stickerMime,
                'sticker',
                session.stickerBytes
            );
        }
        if (session.file !== undefined) {
            fileCached = await ensureCachedAsset(
                replyFileMediaKeyOf(session.file.data),
                session.file.mimeType,
                'reply-file',
                session.file.data
            );
        }
        if (session.widget !== undefined && session.widgetImageBase64 !== undefined) {
            const widgetPng = Buffer.from(session.widgetImageBase64, 'base64');
            widgetImageCached = await ensureCachedAsset(
                replyWidgetMediaKeyOf(widgetPng),
                'image/png',
                'widget',
                widgetPng
            );
        }
    }

    const {
        version,
        pictureBuffer,
        rowPicture,
        rowFileUniqueId,
        mediaMime,
        imageCaption,
        storedMessageMedia,
    } = buildResponseVersion(session, deliveredPictures, options, {
        pictureKeys,
        stickerCached,
        fileCached,
        widgetImageCached,
    });

    const sticker = session.sticker;
    const file = session.file;
    const widget = session.widget;
    const fileCaption = file?.caption;

    // Update BotResponse database
    const response = await getBotResponse(session.chatId, session.firstMessageId);
    if (response) {
        response.addVersion(version);

        // Determine button state; scheduled turns never show retry/edit buttons
        // (their synthetic userMessageId = 0 has no interactive retry path).
        const editedWhileProcessing =
            session.commandType === 'scheduled' || session.userMessageId <= 0
                ? false
                : consumePendingEditWhileProcessing(session.chatId, session.userMessageId);
        response.buttonState =
            session.commandType === 'scheduled'
                ? ButtonState.NONE
                : decideFinalButtonState({
                      versions: response.getVersions(),
                      hasError: Boolean(options?.wasStoppedByUser || options?.errorMessage),
                      editedWhileProcessing,
                  });

        // The metadata names the model of the latest version (a retry may
        // use another one) and whether the reply ever carried an attachment
        const carriesAttachment =
            deliveredPictures.stored.length > 0 ||
            sticker !== undefined ||
            file !== undefined ||
            widget !== undefined;
        response.setMetadata({
            ...response.getMetadata(),
            model: session.model,
            ...(carriesAttachment ? { hasImage: true } : {}),
            ...(sticker !== undefined ? { hasSticker: true } : {}),
            ...(file !== undefined ? { hasFile: true } : {}),
            ...(widget !== undefined ? { hasWidget: true } : {}),
        });
    }

    const storedReplyToId =
        session.replyToMessageId !== undefined
            ? session.replyToMessageId
            : session.userMessageId > 0
              ? session.userMessageId
              : null;

    // The Message table row for context building: the bot's reply is ONE row
    // with text + its first image, overwritten whole so nothing of an earlier
    // version survives in it.
    const botRow: BotMessageRow = {
        chatId: session.chatId,
        messageId: session.firstMessageId,
        replyToId: storedReplyToId,
        date: new Date(),
        text: botRowTextOf({
            text: session.textBuffer,
            wasStoppedByUser: options?.wasStoppedByUser ?? false,
            // "has an attachment": its caption joins the stored text
            hasImage:
                pictureBuffer !== undefined ||
                file !== undefined ||
                widget !== undefined ||
                deliveredPictures.stored.length > 0,
            imageCaption:
                sticker !== undefined
                    ? undefined
                    : file !== undefined
                      ? fileCaption
                      : widget !== undefined
                        ? widget.caption
                        : imageCaption,
        }),
        modelParts: options?.modelParts ?? null,
        file: rowPicture ?? null,
        fileMime: mediaMime,
        fileUniqueId: rowFileUniqueId,
        ...(sticker !== undefined
            ? { mediaHint: 'sticker' }
            : file !== undefined
              ? { mediaHint: `a file: ${file.name}, ${file.mimeType}` }
              : widget !== undefined
                ? { mediaHint: 'a widget' }
                : rowPicture !== undefined || rowFileUniqueId !== null
                  ? { mediaHint: 'a picture' }
                  : {}),
    };

    // The edit-while-processing flag consumed above is not given back when
    // this rolls back: the reply then shows 重试, which covers an edit too.
    await runInTransaction(async (transaction) => {
        if (response !== null) await response.save({ transaction });
        // The context/panel read source: the same delivered list the version keeps
        // (a switch or an error replaces it whole, so stale rows cannot survive)
        await replaceMessageMedia(
            session.chatId,
            session.firstMessageId,
            messageMediaRowsOf(storedMessageMedia),
            transaction
        );
        await writeBotMessageRow(botRow, transaction);
    });

    return version;
};

export interface PersistVersionSwitchInput {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly userMessageId: number;
    readonly response: BotResponse;
    readonly versions: ResponseVersion[];
    readonly newIndex: number;
    readonly newVersion: ResponseVersion;
    readonly hasMedia: boolean;
    readonly imageBuffer: Buffer | null;
    readonly widgetImage: Buffer | null;
    readonly includeLegacyCaption: boolean;
}

/**
 * Persist a completed version switch across BotResponse, message_media, and the
 * canonical bot Message row so later context assembly and panel views match
 * what is now visible in Telegram.
 */
export const persistVersionSwitch = async (input: PersistVersionSwitchInput): Promise<void> => {
    const {
        chatId,
        firstMessageId,
        userMessageId,
        response,
        versions,
        newIndex,
        newVersion,
        hasMedia,
        imageBuffer,
        widgetImage,
        includeLegacyCaption,
    } = input;

    response.currentVersionIndex = newIndex;
    response.setVersions(versions);
    await response.save();

    await replaceMessageMedia(
        chatId,
        firstMessageId,
        newVersion.sticker !== undefined ? [] : messageMediaRowsOf(newVersion.media ?? [])
    );

    const externalWrite = isMediaExternalWriteEnabled();
    const storedFile = newVersion.file;
    const storedWidget = newVersion.widget;
    let rowPicture: Buffer | null = null;
    let rowFileUniqueId: string | null = null;
    let rowFileMime: string | null = null;

    if (externalWrite) {
        const firstMedia = newVersion.media?.[0];
        if (firstMedia?.mediaKey !== undefined && firstMedia.mediaKey !== '') {
            rowFileUniqueId = firstMedia.mediaKey;
            rowFileMime = firstMedia.mimeType;
        } else if (imageBuffer !== null) {
            const mime = sniffMediaMime(imageBuffer) ?? (newVersion.sticker !== undefined ? 'image/webp' : 'image/png');
            const key = replyMediaKeyOf(imageBuffer);
            const cached = await ensureCachedAsset(
                key,
                mime,
                newVersion.sticker !== undefined ? 'sticker' : 'photo',
                imageBuffer
            );
            if (cached) {
                rowFileUniqueId = key;
                rowFileMime = mime;
            } else {
                rowPicture = imageBuffer;
                rowFileMime = mime;
            }
        } else if (storedWidget !== undefined) {
            if (typeof storedWidget.imageMediaKey === 'string' && storedWidget.imageMediaKey !== '') {
                rowFileUniqueId = storedWidget.imageMediaKey;
                rowFileMime = 'image/png';
            } else if (widgetImage !== null) {
                const key = replyWidgetMediaKeyOf(widgetImage);
                const cached = await ensureCachedAsset(key, 'image/png', 'widget', widgetImage);
                if (cached) {
                    rowFileUniqueId = key;
                    rowFileMime = 'image/png';
                } else {
                    rowPicture = widgetImage;
                    rowFileMime = 'image/png';
                }
            }
        }
    } else {
        rowPicture = imageBuffer ?? widgetImage;
        // Multi-image, inline, or externalized versions keep their bytes in
        // media_cache and point the row at the cache key; legacy single copies keep the BLOB.
        if (rowPicture !== null) {
            rowFileMime = sniffMediaMime(rowPicture);
        } else if ((newVersion.media?.length ?? 0) > 0 && newVersion.media?.[0]?.mediaKey) {
            rowFileUniqueId = newVersion.media[0].mediaKey;
            rowFileMime = newVersion.media[0].mimeType ?? null;
        } else if (typeof storedWidget?.imageMediaKey === 'string' && storedWidget.imageMediaKey !== '') {
            rowFileUniqueId = storedWidget.imageMediaKey;
            rowFileMime = 'image/png';
        }
    }

    const switchedText = botRowTextOf({
        text: newVersion.text || '',
        wasStoppedByUser: newVersion.wasStoppedByUser,
        hasImage: hasMedia,
        imageCaption: !includeLegacyCaption
            ? undefined
            : newVersion.sticker !== undefined
              ? undefined
              : storedFile !== undefined
                ? storedFile.caption
                : storedWidget !== undefined
                  ? storedWidget.caption
                  : newVersion.imageCaption,
    });

    await writeBotMessageRow({
        chatId,
        messageId: firstMessageId,
        replyToId: userMessageId,
        date: new Date(),
        text: switchedText,
        modelParts: newVersion.modelParts ?? null,
        file: rowPicture,
        fileMime: rowFileMime,
        fileUniqueId: rowFileUniqueId,
        ...(newVersion.sticker !== undefined
            ? { mediaHint: 'sticker' }
            : storedFile !== undefined
              ? { mediaHint: `a file: ${storedFile.name}, ${storedFile.mimeType}` }
              : storedWidget !== undefined
                ? { mediaHint: 'a widget' }
                : imageBuffer !== null || rowFileUniqueId !== null
                  ? { mediaHint: 'a picture' }
                  : {}),
    });

    if (switchedText !== null) {
        enqueueTgMessageLinkAcquire(null, {
            chatId,
            chatTitle: null,
            messageId: firstMessageId,
            text: switchedText,
        });
    }
};

/**
 * A restart kills the stream it was in the middle of: the reply keeps a stop
 * button no session answers any more, and a retry finds no stored version.
 * Nothing can be streaming while starting up, so every row still marked as
 * processing is stale. Make them retryable and take the stop button off their
 * message, so the chat shows what the bot can actually do with them.
 */
export const reconcileInterruptedResponses = async (api: Api): Promise<number> => {
    const [findErr, found] = await to(findProcessingResponses());
    if (findErr || !found) {
        console.error('[bot-message-service] Failed to list interrupted responses:', findErr);
        return 0;
    }

    for (const response of found) {
        const isScheduled = response.getMetadata().commandType === 'scheduled';
        const nextButtonState = isScheduled ? ButtonState.NONE : ButtonState.RETRY_ONLY;
        response.buttonState = nextButtonState;
        const [saveErr] = await to(response.save());
        if (saveErr) {
            console.error('[bot-message-service] Failed to mark response retryable:', response.messageId, saveErr);
            continue;
        }

        if (isScheduled) {
            await applyReplyMarkupSafe(api, response.chatId, response.messageId, EMPTY_REPLY_MARKUP, {
                logTag: '[bot-message-service]',
            });
            continue;
        }

        const [editErr] = await to(
            runApiCall(response.chatId, () =>
                api.editMessageReplyMarkup(response.chatId, response.messageId, {
                    reply_markup: buildResponseButtons(ButtonState.RETRY_ONLY),
                })
            )
        );
        // A deleted message is already clean; anything else is worth a look
        if (editErr && !/message is not modified|message to edit not found/i.test(editErr.message)) {
            console.warn('[bot-message-service] Interrupted message keeps its buttons:', response.messageId, editErr.message);
        }
    }

    if (found.length > 0) {
        console.log(`[bot-message-service] ${found.length} interrupted response(s) made retryable`);
    }
    return found.length;
};
