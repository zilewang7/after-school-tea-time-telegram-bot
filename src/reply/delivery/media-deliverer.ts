/**
 * Media delivery (images, files, stickers, widgets), reply-part ledger callbacks,
 * and terminal reply-markup button updates.
 */
import type { InlineKeyboardMarkup } from 'grammy/types';
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import type { AIResponse, FileDelivery, StickerDelivery, WidgetDelivery } from '../../ai/types.js';
import { getToolConfig } from '../../config/tool-config.js';
import { ButtonState, getBotResponse } from '../../db/index.js';
import { ensureSystemReplyShare, previewLinkUrlOf } from '../../panel/share/share-link-service.js';
import type { ShareLinkRecord } from '../../panel/share/share-types.js';
import { forgetReplyPart, registerReplyPart } from '../../services/reply-part-registry.js';
import { findStickerByPackIndex } from '../../services/sticker-catalog.js';
import { downloadStickerPreview } from '../../services/sticker-set-service.js';
import {
    replyMediaKeyOf,
    type DeliveredReplyImage,
} from '../../shared/reply-media.js';
import type { ReplyPartKind } from '../../shared/reply-part.js';
import { isErr, to } from '../../shared/result.js';
import {
    followUpReplyParametersOf,
    threadOptionOf,
    transportChatTitleOf,
} from '../../telegram/reply-transport.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import type { DeliveredChunk, ReplyChunkPart } from '../../telegram/final-message-layout.js';
import type { ImageCaptionFields } from '../../telegram/image-message.js';
import { sendReplyFileMessage } from '../../telegram/reply-file-send.js';
import { deliveryOrderOf, sendReplyImagesMessage } from '../../telegram/reply-images-send.js';
import {
    sendReplyWidgetLinkMessage,
    sendReplyWidgetMessage,
} from '../../telegram/reply-widget-send.js';
import { applyReplyMarkupSafe, buildResponseButtons } from '../../telegram/response-buttons.js';
import {
    buildWidgetLinkMessage,
    isWidgetNotAllowedError,
    miniAppShortName,
    resolveWidgetDelivery,
    widgetMiniAppLink,
} from '../../telegram/widget-link-fallback.js';
import { isWidgetRenderConfigured, renderWidgetPng } from '../../widget-image/index.js';
import type { ChatContext } from './chat-context.js';
import type { ReplyCaptions, ReplyImagePlan } from './reply-delivery-plan.js';

/**
 * The delivery ledger of the reply being sent (design 2026-1123-1610 §3): one
 * row per message the bot actually put in the chat, saying which part of the
 * reply it is. Written as soon as the message exists, so a reaction arriving
 * before the version is stored still resolves; every write is best-effort
 * (the service catches and warns), a lost row costs the next turn a part
 * label, never the reply.
 */
export const recordReplyPart = async (
    chatContext: ChatContext,
    messageId: number,
    part: ReplyPartKind,
    partIndex: number | null = null
): Promise<void> => {
    await registerReplyPart({
        chatId: chatContext.chatId,
        canonicalMessageId: chatContext.session.firstMessageId,
        messageId,
        part,
        partIndex,
    });
};

/** Book one hand-delivered chunk under the part the layout gave it */
export const recordChunkPart = async (
    chatContext: ChatContext,
    messageId: number,
    chunkPart: ReplyChunkPart
): Promise<void> => {
    await recordReplyPart(chatContext, messageId, chunkPart.part, chunkPart.partIndex);
};

/** `layOutChunks`' ledger callbacks for this reply: each delivered/deleted message */
export const layoutLedgerCallbacksOf = (chatContext: ChatContext) => ({
    onChunkDelivered: async (delivery: DeliveredChunk): Promise<void> => {
        await recordChunkPart(chatContext, delivery.messageId, delivery);
    },
    onMessageDeleted: async (messageId: number): Promise<void> => {
        await forgetReplyPart(chatContext.chatId, messageId);
    },
});

/**
 * A user edit can flip buttonState to EDIT_DETECTED while the final edits are
 * still in flight; the final edit (sent without markup) then wipes the retry
 * button autoUpdate just added. Re-check after delivery and re-apply it.
 */
export const healEditDetectedButtons = async (chatContext: ChatContext): Promise<void> => {
    const { chatId, session } = chatContext;
    const response = await getBotResponse(chatId, session.firstMessageId);
    if (response?.buttonState !== ButtonState.EDIT_DETECTED) return;
    const buttons = buildResponseButtons(ButtonState.EDIT_DETECTED);
    const applied = await editCurrentMessageButtons(chatContext, buttons, '[editMonitor]');
    if (applied) {
        console.log('[editMonitor] Re-applied edit-detected button after final edit');
    }
};

/**
 * Buttons on the last message; a widget message can only be edited through the
 * cloud client that sent it, so a local failure falls back once.
 */
export const editCurrentMessageButtons = async (
    chatContext: ChatContext,
    buttons: InlineKeyboardMarkup | undefined,
    logTag: string = '[response-handler]'
): Promise<boolean> => {
    if (buttons === undefined) return false;
    const { transport, chatId, session } = chatContext;
    const isNativeWidget = session.widget !== undefined && session.widgetDeliveredAs !== 'link';
    const outcome = await applyReplyMarkupSafe(transport.api, chatId, session.currentMessageId, buttons, {
        isNativeWidget,
        logTag,
    });
    return outcome === 'updated' || outcome === 'not_modified';
};

/**
 * Where an attachment goes: it follows the reply's text, so a question deleted
 * while the reply was written leaves it standalone instead of refused.
 */
const mediaTargetOf = (chatContext: ChatContext) => {
    const replyParameters = followUpReplyParametersOf(chatContext.transport);
    return {
        ...(replyParameters === undefined ? {} : { reply_parameters: replyParameters }),
        ...threadOptionOf(chatContext.transport),
    };
};

/**
 * Send the reply's pictures after its text: one album when there are several
 * stills, one message each otherwise, GIFs as separate animations after the
 * stills. The session keeps only the pictures that actually went out, plus the
 * ids the reply's messages list needs.
 *
 * Where the keyboard goes follows the album rules: one picture is its own last
 * message (as before); several keep the keyboard on the reply's text/body
 * message, or on the last picture when the reply has no text message at all.
 */
export const deliverReplyImages = async (
    chatContext: ChatContext,
    plan: ReplyImagePlan,
    hasTextMessage: boolean
): Promise<boolean> => {
    const { chatId, session, transport } = chatContext;
    const dropped = new Set<number>();
    const sent = await sendReplyImagesMessage({
        api: transport.api,
        chatId,
        images: plan.uploads,
        target: mediaTargetOf(chatContext),
        runApiCall: (operation) => runApiCall(chatId, operation),
        // An album takes no keyboard; a reply with no text message needs the
        // keyboard on the last picture instead, so it sends them one by one
        useAlbum: plan.uploads.length > 1 && hasTextMessage,
        onDropped: (index) => dropped.add(index),
    });
    if (isErr(sent)) {
        console.error('[response-handler] image send failed:', sent[0]);
        return false;
    }

    const messageIds = sent[1];
    session.messageIds.push(...messageIds);

    // Finalize stores only the pictures that reached the chat, in delivery
    // order (stills first, then animations), atomically paired with their
    // Telegram message ids. A mismatch books nothing and records no phantom.
    const deliveredIndexes = deliveryOrderOf(plan.uploads).filter((index) => !dropped.has(index));
    if (deliveredIndexes.length === messageIds.length) {
        const deliveredAttachments: DeliveredReplyImage[] = [];
        let pictureIndex = 0;
        for (let position = 0; position < deliveredIndexes.length; position += 1) {
            const index = deliveredIndexes[position];
            const messageId = messageIds[position];
            if (index === undefined || messageId === undefined) continue;
            const upload = plan.uploads[index];
            if (upload === undefined) continue;
            const mimeType = sniffMediaMime(upload.data) ?? 'image/png';
            const caption = plan.captions[index];
            deliveredAttachments.push({
                placement: 'attachment',
                messageId,
                mediaKey: replyMediaKeyOf(upload.data),
                data: upload.data,
                mimeType,
                ...(caption === undefined ? {} : { caption }),
            });
            if (upload.asSticker === true) {
                await recordReplyPart(chatContext, messageId, 'sticker');
            } else if (mimeType === 'image/gif') {
                await recordReplyPart(chatContext, messageId, 'gif');
            } else {
                pictureIndex += 1;
                await recordReplyPart(chatContext, messageId, 'picture', pictureIndex);
            }
        }
        if (deliveredAttachments.length > 0) {
            session.deliveredImages = [...session.deliveredImages, ...deliveredAttachments];
        }
    } else {
        console.warn(
            '[response-handler] picture messages and delivered pictures disagree; ledger not written:',
            messageIds.length,
            deliveredIndexes.length
        );
    }

    if (plan.uploads.length === 1 || !hasTextMessage) {
        // The last picture is where the keyboard goes in both cases
        const lastId = messageIds[messageIds.length - 1];
        if (lastId !== undefined) session.currentMessageId = lastId;
    }
    return true;
};

/**
 * Send the reply's file after its text. The same bytes stay on the session so
 * the stored version can re-upload them on a version switch; a failed send
 * leaves the reply without the file, as the image path does.
 */
export const deliverReplyFile = async (
    chatContext: ChatContext,
    file: FileDelivery | undefined,
    captionFields: ImageCaptionFields
): Promise<boolean> => {
    const { session } = chatContext;
    if (!file) return false;

    const sent = await sendReplyFileMessage({
        api: chatContext.transport.api,
        chatId: chatContext.chatId,
        file,
        captionFields,
        target: mediaTargetOf(chatContext),
        runApiCall: (operation) => runApiCall(chatContext.chatId, operation),
    });
    if (isErr(sent)) {
        console.error('[response-handler] file send failed:', sent[0]);
        return false;
    }

    session.messageIds.push(sent[1]);
    session.currentMessageId = sent[1];
    session.file = file;
    await recordReplyPart(chatContext, sent[1], 'file');
    return true;
};

/**
 * Send the reply's sticker after its text. The webp is downloaded too, so the
 * stored version and the next context can show what went out; a failed
 * download is only a missing preview, never a failed send.
 */
export const deliverReplySticker = async (
    chatContext: ChatContext,
    sticker: StickerDelivery
): Promise<boolean> => {
    const { transport, chatId, session } = chatContext;
    // An attachment after the text: a deleted question leaves it standalone
    const replyParameters = followUpReplyParametersOf(transport);

    const sent = await to(
        runApiCall(chatId, () =>
            transport.api.sendSticker(chatId, sticker.fileId, {
                ...(replyParameters === undefined ? {} : { reply_parameters: replyParameters }),
                ...threadOptionOf(transport),
            })
        )
    );
    if (isErr(sent)) {
        console.error('[response-handler] sticker send failed:', sent[0]);
        return false;
    }

    const messageId = sent[1].message_id;
    session.messageIds.push(messageId);
    session.currentMessageId = messageId;
    session.sticker = sticker;
    await recordReplyPart(chatContext, messageId, 'sticker');

    const setName = sticker.setName ?? getToolConfig().stickerSetName;
    const entry = findStickerByPackIndex(sticker.packIndex, setName);
    if (entry && setName !== '') {
        try {
            const preview = await downloadStickerPreview(transport.api, setName, entry, 'thumbnail');
            session.stickerBytes = preview.data;
        } catch (error) {
            console.warn('[response-handler] sticker preview for storage failed:', error);
        }
    }
    return true;
};

/**
 * The 600px card image, when the renderer is configured. Failure is never
 * fatal: the card itself still goes out, and the image is only what a later
 * context and the share preview get from it.
 */
const renderWidgetImage = async (widget: WidgetDelivery): Promise<Buffer | null> => {
    if (!isWidgetRenderConfigured()) return null;
    const rendered = await renderWidgetPng(widget.html, { width: 600 });
    return rendered?.png ?? null;
};

/**
 * The reply's share page, created (or reused) for the version being delivered.
 * The preview snapshot travels with the call: the version is not stored yet,
 * so the share service cannot read it from the database. null = no share page;
 * the link still goes out without the large preview and with the reply's own
 * deep link.
 */
const ensureWidgetShare = async (
    chatContext: ChatContext,
    widget: WidgetDelivery
): Promise<ShareLinkRecord | null> => {
    const { transport, chatId, session } = chatContext;
    const [error, share] = await to(
        ensureSystemReplyShare({
            chatId,
            firstMessageId: session.firstMessageId,
            versionId: session.versionCount + 1,
            preview: {
                widgetHtml: widget.html,
                ...(session.widgetImageBase64 !== undefined
                    ? { widgetImageBase64: session.widgetImageBase64 }
                    : {}),
                caption: widget.caption ?? null,
                chatTitle: transportChatTitleOf(transport.chat) ?? null,
            },
        })
    );
    if (error !== null) {
        console.error('[response-handler] widget share page failed:', error);
        return null;
    }
    return share;
};

/**
 * The group form of a widget: one text message whose Mini App link opens the
 * reply's public share (or the reply itself when the share page failed), with
 * the share page as its large preview. A message Telegram refuses with the
 * preview is retried without it by the sender.
 */
export const deliverReplyWidgetLink = async (
    chatContext: ChatContext,
    widget: WidgetDelivery,
    captionFields: ImageCaptionFields,
    share: ShareLinkRecord | null
): Promise<boolean> => {
    const { transport, chatId, session } = chatContext;
    const botUsername = transport.botUsername;
    if (botUsername === undefined || botUsername.length === 0) {
        console.warn('[response-handler] widget link fallback needs the bot username, card not sent');
        return false;
    }

    const previewUrl = share === null ? null : previewLinkUrlOf(share);
    const message = buildWidgetLinkMessage({
        caption: captionFields,
        ...(previewUrl === null ? {} : { previewUrl }),
        miniAppLink: widgetMiniAppLink({
            botUsername,
            shortName: miniAppShortName(),
            chatId,
            firstMessageId: session.firstMessageId,
            shareToken: share?.token ?? null,
        }),
        replyToMessageId: transport.replyToMessageId,
        // An attachment after the text: a deleted question leaves it standalone
        allowSendingWithoutReply: true,
        threadId: transport.threadId,
    });
    const sent = await sendReplyWidgetLinkMessage({ chatId, api: transport.api, message });
    if (isErr(sent)) return false;

    session.messageIds.push(sent[1]);
    session.currentMessageId = sent[1];
    if (session.widget === undefined) session.widget = widget;
    session.widgetMessageId = sent[1];
    session.widgetDeliveredAs = 'link';
    if (share !== null) session.widgetShareUrl = share.url;
    await recordReplyPart(chatContext, sent[1], 'widget-link');
    return true;
};

/**
 * Send the reply's chat UI card after its text.
 *
 * A private chat takes the native widget. Groups (and a private chat whose
 * server refuses widgets) take the link fallback: the same card rendered into
 * a 600px PNG for storage, then a text message that opens the card in the Mini
 * App and previews its share page. The widget HTML is final and cannot be
 * edited later, so the exact bytes are kept on the session for the stored
 * version and for version switching; a failed send costs the reply only the
 * card, like a failed image.
 */
export const deliverReplyWidget = async (
    chatContext: ChatContext,
    widget: WidgetDelivery | undefined,
    captionFields: ImageCaptionFields
): Promise<boolean> => {
    const { transport, session } = chatContext;
    if (!widget) return false;

    const config = getToolConfig();
    // Rendered first: the image is part of the version and the bot row in
    // either shape, and a render failure only drops the image
    const image = await renderWidgetImage(widget);
    const chatType = transport.chat.type;
    const initialPlan = resolveWidgetDelivery({
        chatType,
        groupFallback: config.widgetGroupFallback,
        shareEnabled: config.shareEnabled,
        renderOk: image !== null,
        shareOk: false,
    });
    if (initialPlan.kind === 'none') {
        console.warn('[response-handler] no widget delivery path for this chat, card not sent');
        return false;
    }
    if (initialPlan.keepImage && image !== null) {
        session.widgetImageBase64 = image.toString('base64');
    }

    let serverRejected = false;
    if (initialPlan.kind === 'widget') {
        const sent = await sendReplyWidgetMessage({
            chatId: chatContext.chatId,
            widget,
            captionFields,
            target: mediaTargetOf(chatContext),
        });
        if (!isErr(sent)) {
            session.messageIds.push(sent[1]);
            session.currentMessageId = sent[1];
            if (session.widget === undefined) session.widget = widget;
            session.widgetMessageId = sent[1];
            session.widgetDeliveredAs = 'widget';
            await recordReplyPart(chatContext, sent[1], 'widget');
            return true;
        }
        if (!isWidgetNotAllowedError(sent[0])) return false;
        // The server no longer takes widgets here: fall through to the link
        serverRejected = true;
        console.warn(
            '[response-handler] server refused the widget, falling back to a Mini App link'
        );
    }

    const share = await ensureWidgetShare(chatContext, widget);
    const linkPlan = resolveWidgetDelivery({
        chatType,
        groupFallback: config.widgetGroupFallback,
        shareEnabled: config.shareEnabled,
        renderOk: image !== null,
        shareOk: share !== null,
        serverRejected,
    });
    if (linkPlan.kind !== 'link') {
        console.warn('[response-handler] widget link fallback is not configured, card not sent');
        return false;
    }
    return deliverReplyWidgetLink(
        chatContext,
        widget,
        captionFields,
        linkPlan.withPreview ? share : null
    );
};

/**
 * Send the reply's attachment: its widget, file, sticker or its pictures. The
 * tools keep the categories exclusive, so the order only decides the unlikely
 * case of a stored response carrying two. Returns whether anything went out.
 */
export const deliverReplyMedia = async (
    chatContext: ChatContext,
    response: AIResponse,
    captions: ReplyCaptions,
    hasTextMessage: boolean
): Promise<boolean> => {
    const widget = response.widgets?.[0];
    if (widget) return deliverReplyWidget(chatContext, widget, captions.widget);
    const file = response.files?.[0];
    if (file) return deliverReplyFile(chatContext, file, captions.file);
    const sticker = response.stickers?.[0];
    if (sticker) return deliverReplySticker(chatContext, sticker);
    if (response.images.length > 0) {
        return deliverReplyImages(chatContext, captions.images, hasTextMessage);
    }
    return false;
};
