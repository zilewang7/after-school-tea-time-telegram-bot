/**
 * Pure persistence layer for reply versions: derives stored media records from
 * `session.deliveredImages` (never `producedImages`), caches picture bytes,
 * writes BotResponse / message_media / Message rows, and reconciles interrupted
 * responses on startup.
 */
import type { Api } from 'grammy';
import { match } from 'ts-pattern';
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import {
    ButtonState,
    findProcessingResponses,
    getBotResponse,
    replaceMessageMedia,
    writeBotMessageRow,
    type BotResponse,
    type ResponseVersion,
    type StoredFile,
    type StoredMessageMedia,
    type StoredSticker,
} from '../../db/index.js';
import { STOPPED_RESPONSE_TEXT } from '../../shared/reply-copy.js';
import type { DeliveredReplyImage, StoredReplyMedia } from '../../shared/reply-media.js';
import { to } from '../../shared/result.js';
import { consumePendingEditWhileProcessing } from '../../state.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import { decideFinalButtonState } from '../final-button-state.js';
import { getCachedMedia, putCachedMedia } from '../media-cache-service.js';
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

/**
 * Put the delivered pictures in media_cache once (content-addressed): a hit
 * only refreshes the LRU stamp, a miss inserts the bytes. Never fails the
 * finalize; a missing row only degrades later replays/panel reads.
 */
export const cacheDeliveredReplyPictures = async (pictures: DeliveredReplyPictures): Promise<void> => {
    for (const picture of pictures.writes) {
        try {
            const cached = await getCachedMedia(picture.mediaKey);
            if (cached !== null) continue;
            await putCachedMedia({
                fileUniqueId: picture.mediaKey,
                mime: picture.mimeType,
                kind: 'photo',
                data: picture.data,
                sizeBytes: picture.sizeBytes,
            });
        } catch (error) {
            console.error('[bot-message-service] media cache write failed:', picture.mediaKey, error);
        }
    }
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

interface BuiltVersionResult {
    readonly version: ResponseVersion;
    readonly pictureBuffer: Buffer | undefined;
    readonly rowPicture: Buffer | undefined;
    readonly mediaMime: string | null;
    readonly imageCaption: string | undefined;
}

/** Build a ResponseVersion snapshot from a finalized session and its delivered pictures */
export const buildResponseVersion = (
    session: BotMessageSession,
    deliveredPictures: DeliveredReplyPictures,
    options?: FinalizeOptions
): BuiltVersionResult => {
    const inlinePictures = deliveredPictures.stored.filter((media) => media.placement === 'inline');
    // Only one static attachment and nothing inline keeps the legacy slots
    // (imageBase64 in the version, bytes in the message row): old readers and
    // old tests keep working for the single-image path.
    const legacySinglePicture =
        deliveredPictures.stored.length === 1 &&
        deliveredPictures.stored[0]?.placement === 'attachment' &&
        inlinePictures.length === 0
            ? deliveredPictures.writes[0]
            : undefined;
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
    // bytes live in the version (for a version switch), never in the prompt.
    // A card's rendered PNG takes the same slot, so the next context sees it.
    const pictureBuffer = sticker ? session.stickerBytes : legacySinglePicture?.data;
    const rowPicture = pictureBuffer ?? widgetImage;
    const mediaMime = rowPicture ? sniffMediaMime(rowPicture) : null;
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
                      ...(session.widgetImageBase64 !== undefined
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
        imageBase64: pictureBuffer?.toString('base64'),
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
        ...(deliveredPictures.stored.length === 0 ? {} : { media: deliveredPictures.stored }),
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
                  fileBase64: file.data.toString('base64'),
              }),
    };

    return { version, pictureBuffer, rowPicture, mediaMime, imageCaption };
};

/**
 * Persist a finalized reply session into media_cache, BotResponse,
 * message_media, and the canonical Message row.
 */
export const persistFinalizedVersion = async (
    session: BotMessageSession,
    options?: FinalizeOptions
): Promise<ResponseVersion> => {
    // The pictures this reply actually delivered, inline first then trailing
    // attachments; an errored reply keeps none.
    const deliveredPictures =
        options?.errorMessage === undefined
            ? deliveredReplyPicturesOf(session.deliveredImages)
            : EMPTY_DELIVERED_PICTURES;
    await cacheDeliveredReplyPictures(deliveredPictures);

    const { version, pictureBuffer, rowPicture, mediaMime, imageCaption } = buildResponseVersion(
        session,
        deliveredPictures,
        options
    );

    const sticker = session.sticker;
    const file = session.file;
    const widget = session.widget;
    const fileCaption = file?.caption;

    // Update BotResponse database
    const response = await getBotResponse(session.chatId, session.firstMessageId);
    if (response) {
        response.addVersion(version);

        // Determine button state; a user edit that arrived while we were
        // still generating means the retry offer should ship with the final
        // edit itself (adding it afterwards would race the final edit)
        const editedWhileProcessing = consumePendingEditWhileProcessing(
            session.chatId,
            session.userMessageId
        );
        response.buttonState = decideFinalButtonState({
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

        await response.save();
    }

    // The context/panel read source: the same delivered list the version keeps
    // (a switch or an error replaces it whole, so stale rows cannot survive)
    await replaceMessageMedia(
        session.chatId,
        session.firstMessageId,
        messageMediaRowsOf(deliveredPictures.stored)
    );

    // Also save to Message table for context building: the bot's reply is
    // ONE row with text + its first image, overwritten whole so nothing of an
    // earlier version survives in it.
    // Multi-image and inline versions keep their bytes in media_cache and point
    // the row at the first picture; the legacy single attachment keeps the BLOB.
    const rowFileUniqueId =
        (rowPicture === null || rowPicture === undefined) && deliveredPictures.stored.length > 0
            ? deliveredPictures.stored[0]?.mediaKey ?? null
            : null;
    await writeBotMessageRow({
        chatId: session.chatId,
        messageId: session.firstMessageId,
        replyToId: session.userMessageId,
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
        fileMime: mediaMime ?? (rowFileUniqueId === null ? null : deliveredPictures.stored[0]?.mimeType ?? null),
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

    await replaceMessageMedia(chatId, firstMessageId, messageMediaRowsOf(newVersion.media ?? []));

    const rowPicture = imageBuffer ?? widgetImage;
    // Multi-image and inline versions keep their bytes in media_cache and point
    // the row at the first picture; the legacy single attachment keeps the BLOB.
    const rowFileUniqueId =
        rowPicture === null && (newVersion.media?.length ?? 0) > 0
            ? newVersion.media?.[0]?.mediaKey ?? null
            : null;
    const storedFile = newVersion.file;
    const storedWidget = newVersion.widget;

    await writeBotMessageRow({
        chatId,
        messageId: firstMessageId,
        replyToId: userMessageId,
        date: new Date(),
        text: botRowTextOf({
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
        }),
        modelParts: newVersion.modelParts ?? null,
        file: rowPicture,
        fileMime: rowPicture
            ? sniffMediaMime(rowPicture)
            : rowFileUniqueId === null
              ? null
              : newVersion.media?.[0]?.mimeType ?? null,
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
        response.buttonState = ButtonState.RETRY_ONLY;
        const [saveErr] = await to(response.save());
        if (saveErr) {
            console.error('[bot-message-service] Failed to mark response retryable:', response.messageId, saveErr);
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
