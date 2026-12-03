/**
 * Rich version switcher: replays a rich-delivered reply version from its stored
 * snapshot (with inline pictures uploaded again), re-sends trailing pictures as
 * an album, converges lost cache entries, and persists the switch.
 */
import type { Context } from 'grammy';
import type { BotResponse, ResponseVersion } from '../../db/index.js';
import { to } from '../../shared/result.js';
import { thinkingLinkRefOfVersion } from '../../shared/thinking-page.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import { layOutChunks } from '../../telegram/final-message-layout.js';
import type { ContextLinkResolver } from '../../telegram/formatters/context-links.js';
import { buildRichLayoutOfVersion } from '../../telegram/formatters/rich-layout-of-version.js';
import { sendReplyImagesMessage } from '../../telegram/reply-images-send.js';
import type { buildResponseButtons } from '../../telegram/response-buttons.js';
import { forgetReplyPart } from '../reply-part-registry.js';
import {
    bookPictureMessages,
    bookReplyPart,
    inlineReplayMediaOf,
    mediaWithoutUnsentAttachments,
    pictureUploadsOf,
    reapplyButtonsOn,
    searchLinkOfVersion,
    toolLogLinkOfVersion,
    versionMediaMessageIdsOf,
    versionTextMessageIdsOf,
    type VersionPicture,
} from './version-replay-helpers.js';
import { persistVersionSwitch } from './version-store.js';

export interface SwitchToRichVersionInput {
    readonly ctx: Context;
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly userMessageId: number;
    readonly response: BotResponse;
    readonly versions: ResponseVersion[];
    readonly newIndex: number;
    readonly newVersion: ResponseVersion;
    readonly oldVersion: ResponseVersion;
    readonly versionButtons: ReturnType<typeof buildResponseButtons>;
    readonly pictures: readonly VersionPicture[];
    readonly resolveContextLink: ContextLinkResolver | undefined;
}

/**
 * Switch to a version that was delivered as a rich message: replay its body
 * from the stored snapshot (inline pictures uploaded again), re-send its
 * trailing pictures as an album after the body, and delete the old version's
 * picture messages. null when the snapshot cannot form a body (the caller then
 * replays the version with the entities layout).
 *
 * An album cannot carry an inline keyboard, so with trailing pictures the
 * buttons land on the rich body message (the reply's carrier).
 */
export const switchToRichVersion = async (input: SwitchToRichVersionInput): Promise<boolean | null> => {
    const { ctx, chatId, firstMessageId, newVersion, oldVersion, pictures, resolveContextLink } = input;
    const thinkingLink = thinkingLinkRefOfVersion(newVersion) ?? undefined;
    const searchLink = searchLinkOfVersion(newVersion);
    const toolsLink = toolLogLinkOfVersion(newVersion);
    const replay = buildRichLayoutOfVersion({
        version: newVersion,
        ...(thinkingLink === undefined ? {} : { thinkingLink }),
        ...(searchLink === undefined ? {} : { searchLink }),
        ...(toolsLink === undefined ? {} : { toolsLink }),
        media: inlineReplayMediaOf(pictures),
        ...(resolveContextLink === undefined ? {} : { resolveContextLink }),
    });
    if (replay.bodyMissing) return null;
    if (replay.missingInlineIds.length > 0) {
        console.warn(
            '[bot-message-service] rich replay without picture bytes, blocks removed:',
            replay.missingInlineIds.join(',')
        );
    }

    const attachmentPictures = pictures.filter((picture) => picture.placement === 'attachment');
    // Bytes a replay can send; a picture whose cache entry is gone is degraded
    // out of the version below, never silently listed as shown
    const replayableAttachments = attachmentPictures.filter((picture) => picture.data !== undefined);
    const hasAttachmentPictures = attachmentPictures.length > 0;
    const droppedAttachments = new Set<number>();

    // 1) Replay the rich body FIRST. The old version's pictures stay in the
    // chat until the new one is complete: a refused body must not lose them.
    const laidOut = await layOutChunks({
        api: ctx.api,
        chatId,
        userMessageId: input.userMessageId,
        firstMessageId,
        messageIds: versionTextMessageIdsOf(oldVersion),
        chunks: replay.chunks,
        // An inline-only rich reply keeps the live layout's last-chunk buttons;
        // trailing pictures place the keyboard after they are sent (M6 below)
        ...(hasAttachmentPictures ? {} : { replyMarkup: input.versionButtons }),
        // The delivery ledger follows the replay exactly like the first delivery
        onChunkDelivered: async ({ messageId, part, partIndex }) => {
            await bookReplyPart(chatId, firstMessageId, messageId, part, partIndex);
        },
        onMessageDeleted: async (messageId) => {
            await forgetReplyPart(chatId, messageId);
        },
    });
    if (!laidOut.allDelivered || !laidOut.richDelivered) {
        console.error(
            '[bot-message-service] rich version switch: the rich body was not delivered;',
            'messages may be changed but the version is not switched'
        );
        return false;
    }

    const newMessageIds = [...laidOut.messageIds];
    let currentMessageId = laidOut.currentMessageId;
    let mediaMessageIds: number[] = [];
    let replayedMedia = newVersion.media;
    let mediaConverged = false;
    const inlineMedia = (newVersion.media ?? []).filter((item) => item.placement === 'inline');
    if (hasAttachmentPictures && replayableAttachments.length === 0) {
        // Every trailing picture's bytes are gone from media_cache: the body
        // still switches, the version keeps only its inline pictures. A lost
        // cache entry must not make the version unswitchable forever.
        replayedMedia = inlineMedia;
        mediaConverged = true;
        console.warn(
            '[bot-message-service] rich version switch: no trailing picture bytes left; replaying the body only'
        );
    } else if (hasAttachmentPictures) {
        const uploads = pictureUploadsOf(replayableAttachments, resolveContextLink);
        const [mediaError, sentIds] = await sendReplyImagesMessage({
            api: ctx.api,
            chatId,
            images: uploads,
            target: { reply_parameters: { message_id: input.userMessageId } },
            runApiCall: (operation) => runApiCall(chatId, operation),
            onDropped: (index) => droppedAttachments.add(index),
        });
        if (mediaError !== null) {
            // The old pictures are still there; nothing was written (B3)
            console.error(
                '[bot-message-service] rich version switch: the pictures were not delivered;',
                'messages may be changed but the version is not switched:',
                mediaError.message
            );
            return false;
        }
        // The upload indexes map back to the attachment entry they came from
        const keptAttachmentIndexes = new Set<number>();
        let uploadIndex = 0;
        attachmentPictures.forEach((picture, attachmentIndex) => {
            if (picture.data === undefined) return;
            if (!droppedAttachments.has(uploadIndex)) keptAttachmentIndexes.add(attachmentIndex);
            uploadIndex += 1;
        });
        const keptCount = keptAttachmentIndexes.size;
        if (keptCount !== sentIds.length) {
            console.error(
                '[bot-message-service] rich version switch: picture sends and pictures disagree;',
                'messages may be changed but the version is not switched'
            );
            return false;
        }
        newMessageIds.push(...sentIds);
        mediaMessageIds = sentIds;
        // The re-sent pictures are new messages: book each as its part
        await bookPictureMessages(chatId, firstMessageId, sentIds, uploads, droppedAttachments);

        // The live carrier rule (response-handler.ts deliverReplyImages): one
        // picture — or a reply with no text message — puts the keyboard on the
        // picture; several keep the last layout chunk (the search link message
        // when the GoogleSearch footer is folded). A degraded replay keeps the
        // same rule for the pictures it can still show.
        currentMessageId = sentIds.length === 1 ? sentIds[0] ?? laidOut.currentMessageId : laidOut.currentMessageId;
        if (input.versionButtons !== undefined) {
            await reapplyButtonsOn(ctx.api, chatId, currentMessageId, input.versionButtons);
        }

        // m2: list only the pictures the chat really shows, so media[] and
        // mediaMessageIds always agree; the attachment ORDER picks the entries,
        // so two identical pictures can lose just one of them
        if (keptCount !== attachmentPictures.length) {
            const shownMedia = mediaWithoutUnsentAttachments(newVersion.media ?? [], keptAttachmentIndexes);
            const shownAttachments = shownMedia.filter((item) => item.placement === 'attachment').length;
            if (shownAttachments !== keptCount) {
                console.error(
                    '[bot-message-service] rich version switch: the version media cannot be reduced to the shown pictures;',
                    'messages may be changed but the version is not switched'
                );
                return false;
            }
            replayedMedia = shownMedia;
            mediaConverged = true;
            console.warn(
                '[bot-message-service] rich version switch: replaying',
                keptCount,
                'of',
                attachmentPictures.length,
                'pictures; the version now lists only the shown ones'
            );
        }
    }

    // 2) The new body and pictures are in the chat: replace the old pictures
    for (const mediaId of versionMediaMessageIdsOf(oldVersion)) {
        const [deleteError] = await to(ctx.api.deleteMessage(chatId, mediaId));
        if (deleteError !== null) {
            // Still in the chat (design §3): keep the row, a reaction on it can
            // still be normalized to the reply and its old part
            console.warn('[bot-message-service] rich version switch: old picture message not deleted:', deleteError.message);
            continue;
        }
        await forgetReplyPart(chatId, mediaId);
    }

    // 3) Persist only after every chat step succeeded (a failed switch leaves
    // the stored version where it was)
    newVersion.messageIds = newMessageIds;
    newVersion.currentMessageId = currentMessageId;
    if (mediaConverged) {
        newVersion.media = replayedMedia !== undefined && replayedMedia.length > 0 ? [...replayedMedia] : undefined;
    }
    if (newVersion.media !== undefined) {
        newVersion.mediaMessageIds = mediaMessageIds.length > 0 ? mediaMessageIds : undefined;
    } else if (mediaConverged) {
        newVersion.mediaMessageIds = undefined;
    }

    await persistVersionSwitch({
        chatId,
        firstMessageId,
        userMessageId: input.userMessageId,
        response: input.response,
        versions: input.versions,
        newIndex: input.newIndex,
        newVersion,
        hasMedia: (newVersion.media?.length ?? 0) > 0,
        imageBuffer: null,
        widgetImage: null,
        includeLegacyCaption: false,
    });
    return true;
};
