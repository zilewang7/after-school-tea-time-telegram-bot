/**
 * Entities (and general) version switcher: delegates pure rich versions to
 * rich-version-switcher, handles text / media-only / type-changed transitions,
 * re-sends pictures/files/stickers/widgets (link widgets via WidgetSharePort),
 * and persists the switch.
 */
import type { Context } from 'grammy';
import { match } from 'ts-pattern';
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import type { StoredWidget } from '../../db/botResponseDTO.js';
import { ButtonState, getBotResponse } from '../../db/index.js';
import { miniAppShortName } from '../../shared/public-url.js';
import { EMPTY_RESPONSE_TEXT } from '../../shared/reply-copy.js';
import { isErr, to, type Result } from '../../shared/result.js';
import { showsResumableVersion } from '../../state.js';
import { toApiEntities } from '../../telegram/api-entities.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import { chunkPartsOf } from '../../telegram/final-message-layout.js';
import { plainText } from '../../telegram/formatters/entity-text.js';
import type { FinalMessageChunk } from '../../telegram/formatters/final-message-builder.js';
import { buildImageCaption } from '../../telegram/image-message.js';
import { createMessageEditor, type MessageEditor } from '../../telegram/index.js';
import { buildMessageLinkResolver } from '../../telegram/message-link.js';
import { sendReplyFileMessage } from '../../telegram/reply-file-send.js';
import { sendReplyImageMessage } from '../../telegram/reply-image-send.js';
import { sendReplyImagesMessage } from '../../telegram/reply-images-send.js';
import { sendReplyWidgetLinkMessage, sendReplyWidgetMessage } from '../../telegram/reply-widget-send.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import { buildWidgetLinkMessage, widgetMiniAppLink } from '../../telegram/widget-link-fallback.js';
import { forgetReplyPart } from '../reply-part-registry.js';
import { resolveWidgetShare } from '../widget-share-port.js';
import { switchToRichVersion } from './rich-version-switcher.js';
import {
    bookPictureMessages,
    bookReplyPart,
    buildVersionMessages,
    isMediaOnlyVersion,
    mediaWithoutUnsentAttachments,
    pictureUploadsOf,
    versionFileBytesOf,
    versionMediaMessageIdsOf,
    versionPicturesOf,
    widgetImageOf,
} from './version-replay-helpers.js';
import { persistVersionSwitch } from './version-store.js';

/**
 * Switch to a different version
 */
export const switchVersion = async (
    ctx: Context,
    firstMessageId: number,
    direction: 'prev' | 'next'
): Promise<boolean> => {
    if (!ctx.chat) return false;

    const chatId = ctx.chat.id;

    const response = await getBotResponse(chatId, firstMessageId);
    if (!response) return false;

    const versions = response.getVersions();
    const currentIndex = response.currentVersionIndex;

    const newIndex = match(direction)
        .with('prev', () => currentIndex - 1)
        .with('next', () => currentIndex + 1)
        .exhaustive();
    if (newIndex < 0 || newIndex >= versions.length) return false;

    const oldVersion = versions[currentIndex];
    const newVersion = versions[newIndex];

    if (!oldVersion || !newVersion) return false;

    const resolveContextLink = buildMessageLinkResolver(chatId, response.userMessageId);
    // Pictures this version delivered (v5 media[], or the legacy single slot);
    // the trailing ones are re-sent as messages after the text, inline ones
    // only belong to a rich body.
    const newPictures = await versionPicturesOf(newVersion);
    const pictureAttachments =
        newVersion.sticker !== undefined
            ? []
            : newPictures.filter((picture) => picture.placement === 'attachment');
    // Pictures whose bytes media_cache still has; the rest cannot be replayed
    const replayableAttachments = pictureAttachments.filter((picture) => picture.data !== undefined);

    // "继续" only on the failed latest version, never on an older one
    const versionButtons = buildResponseButtons(ButtonState.HAS_VERSIONS, newIndex, versions.length, {
        resumable: showsResumableVersion(chatId, firstMessageId, versions, newIndex),
    });

    // A version delivered as a rich message replays its rich body (stored
    // snapshot, inline pictures uploaded again). A rich version that also
    // carries a non-picture attachment (sticker / file / widget) takes the
    // entities replay instead: that path re-sends the attachment and writes the
    // row slot, which the rich replay does not (BL1). The body becomes the
    // entities layout on the switch — an accepted degradation.
    const hasNonPictureAttachment =
        newVersion.sticker !== undefined ||
        newVersion.file !== undefined ||
        newVersion.widget !== undefined;
    if (newVersion.delivery !== undefined && hasNonPictureAttachment) {
        console.warn(
            '[bot-message-service] version switch: the rich version carries a non-picture attachment;',
            'replaying it with the entities layout (the rich layout is not replayed)'
        );
    }
    if (newVersion.delivery !== undefined && !hasNonPictureAttachment) {
        const switched = await switchToRichVersion({
            ctx,
            chatId,
            firstMessageId,
            userMessageId: response.userMessageId,
            response,
            versions,
            newIndex,
            newVersion,
            oldVersion,
            versionButtons,
            pictures: newPictures,
            resolveContextLink,
        });
        if (switched !== null) return switched;
        console.warn('[bot-message-service] rich replay unavailable; using the entities layout');
    }

    // Format content using formatters; errored versions re-show their error line
    const contentChunks = buildVersionMessages(newVersion, resolveContextLink);
    let content: FinalMessageChunk = contentChunks[0] ?? plainText('');
    // What each text chunk of the version is, for the delivery ledger: the same
    // numbering the live delivery's layout produced
    const contentChunkParts = chunkPartsOf(contentChunks);

    if (
        !content.text &&
        !newVersion.imageBase64 &&
        !newVersion.fileBase64 &&
        !newVersion.fileMediaKey &&
        newVersion.file === undefined &&
        (newVersion.media?.length ?? 0) === 0 &&
        newVersion.sticker === undefined &&
        newVersion.widget === undefined
    ) {
        content = plainText(EMPTY_RESPONSE_TEXT);
    }

    const imageBuffer = newVersion.imageBase64
        ? Buffer.from(newVersion.imageBase64, 'base64')
        : newVersion.sticker !== undefined
          ? newPictures[0]?.data ?? null
          : null;
    const sticker = newVersion.sticker;
    const storedFile = newVersion.file;
    const storedWidget = newVersion.widget;
    const fileBuffer = await versionFileBytesOf(newVersion);
    // The card's rendered PNG is part of the version (the bot row replays it);
    // a version stored without one renders now, and the switch fails if it
    // cannot — the alternative is a version whose card the next turn cannot see.
    const widgetImage = storedWidget === undefined ? null : await widgetImageOf(storedWidget);
    if (storedWidget !== undefined && widgetImage === null) {
        console.error('[bot-message-service] widget version has no image and the renderer is unavailable');
        return false;
    }

    // A re-sent image keeps the caption it first went out with
    const captionFields = buildImageCaption(newVersion.imageCaption, resolveContextLink);
    const fileCaptionFields = buildImageCaption(storedFile?.caption, resolveContextLink);
    const widgetCaptionFields = buildImageCaption(storedWidget?.caption, resolveContextLink);
    // Same sender as the first delivery: a GIF version switch stays an animation
    const sendVersionImage = (image: Buffer) =>
        sendReplyImageMessage({
            api: ctx.api,
            chatId,
            image,
            captionFields,
            target: {
                reply_parameters: { message_id: response.userMessageId },
                reply_markup: versionButtons,
            },
            runApiCall: (operation) => runApiCall(chatId, operation),
        });
    // A sticker version goes back out as a sticker, not as the stored webp photo
    const sendVersionSticker = async (): Promise<Result<number>> => {
        if (sticker === undefined) return [new Error('version has no sticker'), undefined];
        const [error, message] = await to(
            runApiCall(chatId, () =>
                ctx.api.sendSticker(chatId, sticker.fileId, {
                    reply_parameters: { message_id: response.userMessageId },
                    reply_markup: versionButtons,
                })
            )
        );
        return error ? [error, undefined] : [null, message.message_id];
    };
    // A file version re-uploads the stored bytes with its original name
    const sendVersionFile = (): Promise<Result<number>> => {
        if (storedFile === undefined || fileBuffer === null) {
            return Promise.resolve([new Error('version has no file'), undefined]);
        }
        return sendReplyFileMessage({
            api: ctx.api,
            chatId,
            file: {
                name: storedFile.name,
                mimeType: storedFile.mimeType,
                data: fileBuffer,
                ...(storedFile.caption ? { caption: storedFile.caption } : {}),
            },
            captionFields: fileCaptionFields,
            target: {
                reply_parameters: { message_id: response.userMessageId },
                reply_markup: versionButtons,
            },
            runApiCall: (operation) => runApiCall(chatId, operation),
        });
    };
    // The link fallback again: reuse the stored share page (its token is what
    // the Mini App link needs), or make the share now. A stored page without a
    // widget render is refreshed, so the link can preview the card image.
    const sendVersionWidgetLink = async (widget: StoredWidget): Promise<Result<number>> => {
        const botUsername = ctx.me.username;
        if (botUsername === undefined || botUsername.length === 0) {
            return [new Error('no bot username for the Mini App link'), undefined];
        }
        const share = await resolveWidgetShare({
            chatId,
            firstMessageId,
            versionId: newVersion.versionId,
            ...(widget.shareUrl === undefined ? {} : { storedShareUrl: widget.shareUrl }),
        });
        const previewUrl = share?.previewUrl ?? null;
        const message = buildWidgetLinkMessage({
            caption: widgetCaptionFields,
            ...(previewUrl === null ? {} : { previewUrl }),
            miniAppLink: widgetMiniAppLink({
                botUsername,
                shortName: miniAppShortName(),
                chatId,
                firstMessageId,
                shareToken: share?.token ?? null,
            }),
            replyToMessageId: response.userMessageId,
        });
        return sendReplyWidgetLinkMessage({
            chatId,
            api: ctx.api,
            message,
            replyMarkup: versionButtons,
        });
    };
    // A widget version re-sends the stored card: the native widget in a private
    // chat, the Mini App link in a group (or after a server refusal)
    const sendVersionWidget = async (): Promise<Result<number>> => {
        if (storedWidget === undefined) {
            return [new Error('version has no widget'), undefined];
        }
        if (storedWidget.deliveredAs === 'link') return sendVersionWidgetLink(storedWidget);
        return sendReplyWidgetMessage({
            chatId,
            widget: {
                mode: storedWidget.mode,
                html: storedWidget.html,
                ...(storedWidget.caption !== undefined ? { caption: storedWidget.caption } : {}),
                htmlBytes: storedWidget.htmlBytes,
                zlibBytes: storedWidget.zlibBytes,
                ...(storedWidget.surface === undefined ? {} : { surface: storedWidget.surface }),
            },
            captionFields: widgetCaptionFields,
            target: {
                reply_parameters: { message_id: response.userMessageId },
                reply_markup: versionButtons,
            },
        });
    };
    // The trailing pictures of a v5 version: single stays the old photo path
    // (the button rides the picture), several become one album (or one message
    // per picture when the reply has no text to carry the keyboard, per the
    // album probe decision).
    const sentPictureMessageIds: number[] = [];
    const droppedPictureIndexes = new Set<number>();
    const sendVersionPictures = async (useAlbum: boolean): Promise<Result<number[]>> => {
        const uploads = pictureUploadsOf(replayableAttachments, resolveContextLink);
        if (uploads.length === 0) return [new Error('version has no picture bytes'), undefined];
        // The buttons belong to a single-picture version; a multi-picture one
        // that lost pictures is still a multi-picture version (the caller puts
        // the keyboard on the text carrier)
        const single = pictureAttachments.length === 1;
        const sent = await sendReplyImagesMessage({
            api: ctx.api,
            chatId,
            images: uploads,
            target: {
                reply_parameters: { message_id: response.userMessageId },
                ...(single ? { reply_markup: versionButtons } : {}),
            },
            runApiCall: (operation) => runApiCall(chatId, operation),
            useAlbum: single ? undefined : useAlbum,
            onDropped: (index) => droppedPictureIndexes.add(index),
        });
        if (!isErr(sent)) {
            sentPictureMessageIds.push(...sent[1]);
            // The re-sent pictures are new messages: book each as its part
            await bookPictureMessages(chatId, firstMessageId, sent[1], uploads, droppedPictureIndexes);
        }
        return sent;
    };
    // The visual media of the version as message ids: a widget/file/sticker or
    // one message, or the pictures' messages (album ids or one per picture)
    const sendVersionMediaMessages = async (useAlbum: boolean): Promise<Result<number[]>> => {
        if (storedWidget !== undefined) {
            const [error, messageId] = await sendVersionWidget();
            if (error) return [error, undefined];
            await bookReplyPart(
                chatId,
                firstMessageId,
                messageId,
                storedWidget.deliveredAs === 'link' ? 'widget-link' : 'widget'
            );
            return [null, [messageId]];
        }
        if (fileBuffer !== null) {
            const [error, messageId] = await sendVersionFile();
            if (error) return [error, undefined];
            await bookReplyPart(chatId, firstMessageId, messageId, 'file');
            return [null, [messageId]];
        }
        if (sticker !== undefined) {
            const [error, messageId] = await sendVersionSticker();
            if (error) return [error, undefined];
            await bookReplyPart(chatId, firstMessageId, messageId, 'sticker');
            return [null, [messageId]];
        }
        if (pictureAttachments.length > 0) return sendVersionPictures(useAlbum);
        if (imageBuffer !== null) {
            const [error, messageId] = await sendVersionImage(imageBuffer);
            if (error) return [error, undefined];
            const animated = sniffMediaMime(imageBuffer) === 'image/gif';
            await bookReplyPart(chatId, firstMessageId, messageId, animated ? 'gif' : 'picture', animated ? null : 1);
            return [null, [messageId]];
        }
        return [new Error('version has no media'), undefined];
    };

    const hasMedia =
        imageBuffer !== null ||
        newPictures.length > 0 ||
        fileBuffer !== null ||
        sticker !== undefined ||
        storedWidget !== undefined;
    const hasContent = Boolean(content.text);
    const newIsMediaOnly = hasMedia && !hasContent;
    const oldIsMediaOnly = isMediaOnlyVersion(oldVersion);

    // Determine if first message type changes (text <-> media-only)
    const firstMessageTypeChanged = newIsMediaOnly !== oldIsMediaOnly;

    const oldFirstMsgId = oldVersion.messageIds[0] ?? firstMessageId;
    // The old version's media messages — and the old first message when its type
    // changes — are deleted only once the new version is fully in the chat
    // (B3: a failed switch must not take the old content with it).
    const deferredOldMediaIds = new Set<number>(versionMediaMessageIdsOf(oldVersion));
    const deferredOldMessageIds = new Set<number>(deferredOldMediaIds);
    if (oldIsMediaOnly || firstMessageTypeChanged) deferredOldMessageIds.add(oldFirstMsgId);
    /** Delete the old version's replaced messages after the new one is in the chat */
    const deleteDeferredOldMessages = async (): Promise<void> => {
        for (const messageId of deferredOldMessageIds) {
            const [error] = await to(ctx.api.deleteMessage(chatId, messageId));
            if (error !== null && !error.message.includes('message to delete not found')) {
                console.warn('[bot-message-service] version switch: old message not deleted:', error.message);
                continue;
            }
            // Gone from the chat (or already gone): nothing of it stays bookable
            await forgetReplyPart(chatId, messageId);
        }
    };

    // Delete old version's extra text messages (keep the first one; media
    // messages wait for the new version, see above)
    for (let i = 1; i < oldVersion.messageIds.length; i++) {
        const msgId = oldVersion.messageIds[i];
        if (msgId === undefined || deferredOldMediaIds.has(msgId)) continue;
        const [deleteError] = await to(ctx.api.deleteMessage(chatId, msgId));
        if (deleteError === null) await forgetReplyPart(chatId, msgId);
    }

    const newMessageIds: number[] = [];
    let currentMessageId = firstMessageId;
    // The buttons are placed by the sender for one attachment; an album (or a
    // multi-picture version that lost pictures) takes none, so the last
    // text/body message — or the last single picture of a text-less reply —
    // gets them after the switch.
    let buttonsPlaced = false;
    /** How many separate picture messages the version expects: one keeps the buttons */
    const mediaCarriesButtons = pictureAttachments.length <= 1;
    /** Append sent media messages and keep the button carrier right */
    const recordSentMedia = (
        ids: readonly number[],
        textCarrier: number | null,
        carriesButtons: boolean
    ): void => {
        if (ids.length === 0) return;
        newMessageIds.push(...ids);
        if (carriesButtons && ids.length === 1) {
            currentMessageId = ids[0] ?? currentMessageId;
            buttonsPlaced = true;
            return;
        }
        currentMessageId = textCarrier ?? ids[ids.length - 1] ?? currentMessageId;
    };

    const editMessage = async (
        editor: MessageEditor,
        message: FinalMessageChunk,
        replyMarkup?: ReturnType<typeof buildResponseButtons>
    ): Promise<boolean> => {
        const delivered = await editor.edit(message.text, {
            entities: message.entities,
            replyMarkup,
            linkPreviewOptions: message.linkPreviewOptions,
        });
        if (!delivered) {
            console.error('[bot-message-service] Failed to edit message');
        }
        return delivered;
    };

    if (firstMessageTypeChanged) {
        // Type mismatch: the old first message is deleted only after the new
        // version is in the chat (a refused send must keep the old content)
        if (newIsMediaOnly) {
            // Old was text → new is media-only: several pictures go out one by
            // one (an album has no text message to carry the keyboard)
            const [sendErr, sentIds] = await sendVersionMediaMessages(false);
            if (!sendErr) {
                recordSentMedia(sentIds, null, mediaCarriesButtons);
            } else {
                console.error('[bot-message-service] Failed to send media:', sendErr);
                return false;
            }
        } else {
            // Old was image-only → new has text: send text message
            const firstText: FinalMessageChunk = content.text ? content : plainText(EMPTY_RESPONSE_TEXT);
            const [sendErr, sentMsg] = await to(
                ctx.api.sendMessage(chatId, firstText.text, {
                    entities: toApiEntities(firstText.entities),
                    reply_parameters: { message_id: response.userMessageId },
                    reply_markup: hasMedia ? undefined : versionButtons,
                    link_preview_options: firstText.linkPreviewOptions,
                })
            );
            if (sendErr) {
                console.error('[bot-message-service] Failed to send text:', sendErr);
                return false;
            }
            newMessageIds.push(sentMsg.message_id);
            currentMessageId = sentMsg.message_id;
            const firstChunkPart = contentChunkParts[0];
            await bookReplyPart(
                chatId,
                firstMessageId,
                sentMsg.message_id,
                firstChunkPart?.part ?? 'body',
                firstChunkPart?.partIndex ?? 1
            );

            // Send remaining chunks if multi-chunk
            for (let i = 1; i < contentChunks.length; i++) {
                const chunk = contentChunks[i];
                if (!chunk) continue;
                const isLast = i === contentChunks.length - 1 && !hasMedia;
                const [chunkErr, chunkMsg] = await to(
                    ctx.api.sendMessage(chatId, chunk.text, {
                        entities: toApiEntities(chunk.entities),
                        reply_parameters: { message_id: response.userMessageId },
                        reply_markup: isLast ? versionButtons : undefined,
                        link_preview_options: chunk.linkPreviewOptions,
                    })
                );
                if (chunkErr) break;
                newMessageIds.push(chunkMsg.message_id);
                currentMessageId = chunkMsg.message_id;
                const chunkPart = contentChunkParts[i];
                if (chunkPart !== undefined) {
                    await bookReplyPart(
                        chatId,
                        firstMessageId,
                        chunkMsg.message_id,
                        chunkPart.part,
                        chunkPart.partIndex
                    );
                }
            }

            // Send the version's pictures after the text (several pictures as
            // one album: the keyboard stays on the last text message)
            if (hasMedia) {
                const [mediaErr, mediaIds] = await sendVersionMediaMessages(true);
                if (!mediaErr) {
                    recordSentMedia(mediaIds, currentMessageId, mediaCarriesButtons);
                } else {
                    // A half-version (media[] with no delivered picture messages)
                    // must never be saved (m2); the fallback text stays in the chat
                    console.error(
                        '[bot-message-service] version switch: the media was not delivered;',
                        'messages may be changed but the version is not switched:',
                        mediaErr.message
                    );
                    return false;
                }
            }
        }
    } else if (newIsMediaOnly) {
        // Both old and new are media-only: send the new media first, the old
        // media messages go after the switch is complete (see below)
        const [sendErr, sentIds] = await sendVersionMediaMessages(false);
        if (!sendErr) {
            recordSentMedia(sentIds, null, mediaCarriesButtons);
        } else {
            console.error('[bot-message-service] Failed to send image:', sendErr);
            return false;
        }
    } else {
        // Both old and new have text: edit first message in place
        newMessageIds.push(oldFirstMsgId);
        currentMessageId = oldFirstMsgId;

        if (contentChunks.length > 1) {
            const editor = createMessageEditor(ctx.api, chatId, oldFirstMsgId);
            const firstDelivered = await editMessage(editor, content);
            const firstChunkPart = contentChunkParts[0];
            if (firstDelivered && firstChunkPart !== undefined) {
                await bookReplyPart(
                    chatId,
                    firstMessageId,
                    oldFirstMsgId,
                    firstChunkPart.part,
                    firstChunkPart.partIndex
                );
            }

            for (let i = 1; i < contentChunks.length; i++) {
                const chunk = contentChunks[i];
                if (!chunk) continue;
                const isLast = i === contentChunks.length - 1 && !hasMedia;
                const [sendErr, sentMsg] = await to(
                    ctx.api.sendMessage(chatId, chunk.text, {
                        entities: toApiEntities(chunk.entities),
                        reply_parameters: { message_id: response.userMessageId },
                        reply_markup: isLast ? versionButtons : undefined,
                        link_preview_options: chunk.linkPreviewOptions,
                    })
                );
                if (sendErr) break;
                newMessageIds.push(sentMsg.message_id);
                currentMessageId = sentMsg.message_id;
                const chunkPart = contentChunkParts[i];
                if (chunkPart !== undefined) {
                    await bookReplyPart(
                        chatId,
                        firstMessageId,
                        sentMsg.message_id,
                        chunkPart.part,
                        chunkPart.partIndex
                    );
                }
            }
        } else {
            const editor = createMessageEditor(ctx.api, chatId, oldFirstMsgId);
            const delivered = await editMessage(
                editor,
                content.text ? content : plainText(EMPTY_RESPONSE_TEXT),
                hasMedia ? undefined : versionButtons
            );
            const chunkPart = contentChunkParts[0];
            if (delivered && chunkPart !== undefined) {
                await bookReplyPart(
                    chatId,
                    firstMessageId,
                    oldFirstMsgId,
                    chunkPart.part,
                    chunkPart.partIndex
                );
            }
        }

        // Send the version's pictures after the text; an album keeps the
        // buttons on the last text message (see recordSentMedia)
        if (hasMedia) {
            const [sendErr, sentIds] = await sendVersionMediaMessages(true);
            if (!sendErr) {
                recordSentMedia(sentIds, currentMessageId, mediaCarriesButtons);
            } else {
                console.error(
                    '[bot-message-service] version switch: the media was not delivered;',
                    'messages may be changed but the version is not switched:',
                    sendErr.message
                );
                return false;
            }
        }
    }

    // A picture the replay cannot show (its bytes are gone from media_cache, or
    // the send dropped it) leaves the stored list (m2): media[] and
    // mediaMessageIds must describe the same pictures. The text still switches,
    // so the version is trimmed rather than the whole switch refused. The
    // attachment ORDER picks the entries, so two identical pictures can lose
    // exactly the dropped one.
    let replayedMedia = newVersion.media;
    if (pictureAttachments.length > 0 && newVersion.media !== undefined) {
        const keptAttachmentIndexes = new Set<number>();
        let uploadIndex = 0;
        pictureAttachments.forEach((picture, attachmentIndex) => {
            if (picture.data === undefined) return;
            if (!droppedPictureIndexes.has(uploadIndex)) keptAttachmentIndexes.add(attachmentIndex);
            uploadIndex += 1;
        });
        const keptCount = keptAttachmentIndexes.size;
        if (keptCount !== sentPictureMessageIds.length) {
            console.error(
                '[bot-message-service] version switch: picture sends and pictures disagree;',
                'messages may be changed but the version is not switched'
            );
            return false;
        }
        if (keptCount !== pictureAttachments.length) {
            const shownMedia = mediaWithoutUnsentAttachments(newVersion.media, keptAttachmentIndexes);
            if (shownMedia.filter((item) => item.placement === 'attachment').length !== keptCount) {
                console.error(
                    '[bot-message-service] version switch: the version media cannot be reduced to the shown pictures;',
                    'messages may be changed but the version is not switched'
                );
                return false;
            }
            replayedMedia = shownMedia;
            console.warn(
                '[bot-message-service] version switch: replaying',
                keptCount,
                'of',
                pictureAttachments.length,
                'pictures; the version now lists only the shown ones'
            );
            // One remaining picture is a single-picture version now: the live
            // rule puts the keyboard on it (refresh normalizes the same way)
            if (!newIsMediaOnly && keptCount === 1 && sentPictureMessageIds[0] !== undefined) {
                currentMessageId = sentPictureMessageIds[0];
                buttonsPlaced = false;
            }
        }
    }

    // An album cannot carry an inline keyboard: put the buttons on the switch's
    // carrier (last text/body message, or the last single picture when textless)
    if (versionButtons !== undefined && hasMedia && !buttonsPlaced) {
        const [markupError] = await to(
            runApiCall(chatId, () =>
                ctx.api.editMessageReplyMarkup(chatId, currentMessageId, { reply_markup: versionButtons })
            )
        );
        if (markupError !== null && !markupError.message.includes('message is not modified')) {
            console.warn('[bot-message-service] version switch: buttons update failed:', markupError.message);
        }
    }

    // The new version is fully in the chat: the old replaced messages go now
    await deleteDeferredOldMessages();

    // Update messageIds in the version (they may have changed due to re-sending)
    newVersion.messageIds = newMessageIds;
    newVersion.currentMessageId = currentMessageId;
    if (replayedMedia !== undefined) newVersion.media = replayedMedia;
    if (newVersion.media !== undefined) {
        // Only the pictures actually re-sent can be listed as messages
        newVersion.mediaMessageIds =
            sentPictureMessageIds.length > 0 ? [...sentPictureMessageIds] : undefined;
    }

    await persistVersionSwitch({
        chatId,
        firstMessageId,
        userMessageId: response.userMessageId,
        response,
        versions,
        newIndex,
        newVersion,
        hasMedia,
        imageBuffer,
        widgetImage,
        includeLegacyCaption: true,
    });

    return true;
};
