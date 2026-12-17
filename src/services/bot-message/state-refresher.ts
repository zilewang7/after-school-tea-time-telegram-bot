/**
 * State refresher: self-heals a reply whose final Telegram edit was lost by
 * re-laying out the stored version's chunks and re-applying its keyboard on the
 * authoritative button carrier.
 */
import type { Api } from 'grammy';
import { getBotResponse } from '../../db/index.js';
import { EMPTY_RESPONSE_TEXT } from '../../shared/reply-copy.js';
import { to } from '../../shared/result.js';
import { thinkingLinkRefOfVersion } from '../../shared/thinking-page.js';
import { showsResumableVersion } from '../../state.js';
import { submitEdit } from '../../telegram/edit-coordinator.js';
import { layOutChunks, type LayoutChunk } from '../../telegram/final-message-layout.js';
import { plainText } from '../../telegram/formatters/entity-text.js';
import { buildRichLayoutOfVersion } from '../../telegram/formatters/rich-layout-of-version.js';
import {
    buildInterjectionRedirectMessage,
    buildMessageLinkResolver,
} from '../../telegram/message-link.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import { editWidgetReplyMarkup } from '../../telegram/widget-api.js';
import { forgetReplyPart } from '../reply-part-registry.js';
import {
    bookReplyPart,
    buildVersionMessages,
    inlineReplayMediaOf,
    reapplyButtonsOn,
    searchLinkOfVersion,
    toolLogLinkOfVersion,
    versionMediaMessageIdsOf,
    versionPicturesOf,
    versionTextMessageIdsOf,
} from './version-replay-helpers.js';

/**
 * Refresh a response's messages to the final state saved in the database.
 * Self-correction for messages stuck in an intermediate state (e.g. the final
 * edit was lost to a 429): rebuilds the final text and re-edits, including
 * button state. Returns false when there is nothing to restore.
 */
export const refreshToFinalState = async (
    api: Api,
    chatId: number,
    firstMessageId: number
): Promise<boolean> => {
    const response = await getBotResponse(chatId, firstMessageId);
    if (!response) return false;

    const versions = response.getVersions();
    const version = versions[response.currentVersionIndex];
    if (!version) return false;

    const resolveContextLink = buildMessageLinkResolver(chatId, response.userMessageId);
    // A rich version is replayed from its snapshot (with its pictures), never
    // re-rendered; an unbuildable snapshot still falls back to the entities layout
    const replayPictures = version.delivery === undefined ? [] : await versionPicturesOf(version);
    const thinkingLink = thinkingLinkRefOfVersion(version);
    const searchLink = searchLinkOfVersion(version);
    const toolsLink = toolLogLinkOfVersion(version);
    const richReplay =
        version.delivery === undefined
            ? null
            : buildRichLayoutOfVersion({
                  version,
                  ...(thinkingLink === null ? {} : { thinkingLink }),
                  ...(searchLink === undefined ? {} : { searchLink }),
                  ...(toolsLink === undefined ? {} : { toolsLink }),
                  media: inlineReplayMediaOf(replayPictures),
                  ...(resolveContextLink === undefined ? {} : { resolveContextLink }),
              });

    // Errored versions keep their error line across refreshes (display-only)
    const chunks: LayoutChunk[] =
        richReplay !== null && !richReplay.bodyMissing
            ? [...richReplay.chunks]
            : buildVersionMessages(version, resolveContextLink);
    if (chunks.length === 0) {
        chunks.push(plainText(EMPTY_RESPONSE_TEXT));
    }

    const buttons = buildResponseButtons(response.buttonState, response.currentVersionIndex, versions.length, {
        resumable: showsResumableVersion(chatId, firstMessageId, versions, response.currentVersionIndex),
    });

    // Picture messages and the other attachments cannot be edited to text:
    // pair the chunks with the version's text/body messages only. The stored
    // order keeps the text first, then the picture messages (single image or
    // album) exactly as the delivery wrote them.
    const mediaMessageIds = versionMediaMessageIdsOf(version);
    const hasMedia =
        mediaMessageIds.length > 0 || Boolean(version.fileBase64 || version.sticker || version.widget);
    const textMessageIds = versionTextMessageIdsOf(version);

    // A text-less picture version has no chunk to lay out: refreshing it only
    // re-applies the buttons (the pictures themselves cannot be edited).
    const pictureOnly =
        hasMedia && mediaMessageIds.length > 0 && !version.text.trim() && version.delivery === undefined;
    if (pictureOnly) {
        if (buttons) {
            await reapplyButtonsOn(api, chatId, version.currentMessageId, buttons);
        }
        return true;
    }

    // An interjection-split version keeps its redirect stub at textMessageIds[0];
    // lay the reply's chunks out over the body messages after it and refresh the stub.
    const splitStubId =
        version.interjectionSplit === true && textMessageIds.length > 1
            ? textMessageIds[0]
            : undefined;
    const layoutMessageIds =
        splitStubId !== undefined ? textMessageIds.slice(1) : textMessageIds;

    // Lay the stored layout over the reply's text messages: edits in order, sends
    // the missing chunks, deletes the ones the final layout no longer needs. The
    // final delivery uses the same helper, so a replay matches the live layout.
    const laidOut = await layOutChunks({
        api,
        chatId,
        userMessageId: response.userMessageId,
        firstMessageId,
        messageIds: layoutMessageIds,
        chunks,
        replyMarkup: hasMedia ? undefined : buttons,
        // A refresh re-delivers the same layout: the ledger follows it, and a
        // surplus message it deletes stops being bookable
        onChunkDelivered: async ({ messageId, part, partIndex }) => {
            await bookReplyPart(chatId, firstMessageId, messageId, part, partIndex);
        },
        onMessageDeleted: async (messageId) => {
            await forgetReplyPart(chatId, messageId);
        },
    });
    let allDelivered = laidOut.allDelivered;

    if (splitStubId !== undefined) {
        const targetMessageId = laidOut.messageIds[0];
        if (targetMessageId !== undefined) {
            const redirect = buildInterjectionRedirectMessage(chatId, targetMessageId);
            const stubDelivered = await submitEdit(api, chatId, splitStubId, redirect.text, {
                entities: redirect.entities,
                linkPreviewOptions: redirect.linkPreviewOptions,
                isFinal: true,
            });
            if (!stubDelivered) allDelivered = false;
        }
    }

    // The text/body messages come first in the stored order, then the picture
    // messages the delivery appended (a single image or the album's ids).
    const currentIsMedia = mediaMessageIds.includes(version.currentMessageId);
    const bodyMessageIds =
        splitStubId !== undefined ? [splitStubId, ...laidOut.messageIds] : laidOut.messageIds;
    const nextMessageIds = hasMedia
        ? [...bodyMessageIds, ...mediaMessageIds]
        : bodyMessageIds;
    // Live carrier rule (response-handler.ts deliverReplyImages): one picture
    // puts the keyboard on that picture (rich-text fallbacks included); several
    // keep the last layout message — the search link message when the footer is
    // folded. A sticker / file / widget version keeps its media message carrier.
    const nextCurrentMessageId = !hasMedia
        ? laidOut.currentMessageId
        : mediaMessageIds.length > 0
          ? mediaMessageIds.length === 1
              ? mediaMessageIds[0] ?? laidOut.currentMessageId
              : laidOut.currentMessageId
          : currentIsMedia
            ? version.currentMessageId
            : laidOut.currentMessageId;
    const messageIdsChanged =
        nextMessageIds.length !== version.messageIds.length ||
        nextMessageIds.some((messageId, index) => messageId !== version.messageIds[index]) ||
        nextCurrentMessageId !== version.currentMessageId;
    if (messageIdsChanged) {
        version.messageIds = nextMessageIds;
        version.currentMessageId = nextCurrentMessageId;
        response.setVersions(versions);
        await response.save();
    }

    // An album takes no inline keyboard: the buttons land on the reply's
    // carrier (last text/body message, or the last picture of a text-less
    // reply). The single-image legacy path keeps them on the picture message.
    if (hasMedia && buttons) {
        const markupDelivered = await reapplyButtonsOn(api, chatId, version.currentMessageId, buttons);
        if (!markupDelivered && version.widget !== undefined && version.widget.deliveredAs !== 'link') {
            // A native widget message can only be edited through the client that sent it
            const [widgetErr] = await to(
                editWidgetReplyMarkup(chatId, version.currentMessageId, buttons)
            );
            if (widgetErr !== null) {
                console.warn('[bot-message-service] Refresh: widget markup update failed:', widgetErr);
                allDelivered = false;
            }
        } else if (!markupDelivered) {
            allDelivered = false;
        }
    }

    return allDelivered;
};
