/**
 * The attachments of a batch of context messages (one context build, one
 * interjection drain). Every source is read once for the whole batch, so the
 * cost of a context no longer grows with a query per message.
 */
import type { ModelCapabilities } from '../ai/types.js';
import type { StoredMessageMedia } from '../db/messageMediaDTO.js';
import {
    listSubImageMessages,
    type ContextMessage,
    type SubImageMessage,
} from '../db/queries/context-queries.js';
import { listMessageMediaForMessages } from '../db/queries/message-media-queries.js';
import { getMessageFileContents, type MessageFileContents } from '../services/context-media-service.js';

/** What a batch reads once for all of its messages' attachments */
export interface MessageFileBatch {
    /**
     * A v5 reply's stored pictures are rows of their own and decide whether its
     * attachment turn exists at all. Authoritative: a message it does not name
     * has none.
     */
    readonly storedMediaByMessageId: ReadonlyMap<number, readonly StoredMessageMedia[]>;
    /**
     * Album items of the messages that carry a file of their own, by parent id.
     * Authoritative for those messages: a parent it does not name has none.
     */
    readonly subImagesByParentId: ReadonlyMap<number, readonly SubImageMessage[]>;
    /** false: the model cannot take full non-image media, so non-audio media are described, not read */
    readonly loadNonImageMedia: boolean;
    /** true: the model accepts native inline audio even when loadNonImageMedia is false */
    readonly loadAudioMedia: boolean;
}

/** No attachments: shared by every message that has none */
const NO_MESSAGE_FILES: MessageFileContents = { parts: [], captions: [] };

const carriesOwnFile = (message: ContextMessage): boolean => Boolean(message.file || message.fileUniqueId);

/**
 * One read per source for these messages. The context rows come from whole-row
 * reads (getContextMessage, the tree walk), so their file columns can stand in
 * for the per-message row read.
 */
export const loadMessageFileBatch = async (
    chatId: number,
    messages: readonly ContextMessage[],
    capabilities: ModelCapabilities
): Promise<MessageFileBatch> => {
    const albumParentIds = messages
        .filter((message) => !message.mediaOmitted && carriesOwnFile(message))
        .map((message) => message.messageId);
    const [storedMediaByMessageId, subImagesByParentId] = await Promise.all([
        listMessageMediaForMessages(
            chatId,
            messages.map((message) => message.messageId)
        ),
        listSubImageMessages(chatId, albumParentIds, { blobs: 'all' }),
    ]);
    return {
        storedMediaByMessageId,
        subImagesByParentId,
        loadNonImageMedia: capabilities.supportsMediaInput === true,
        loadAudioMedia: capabilities.supportsAudioInput === true,
    };
};

/**
 * The message's own attachments (its file plus album sub-images, or a v5 bot
 * reply's stored pictures) as context parts, unfiltered by model capabilities.
 * A message whose media was left out (`/chat r` videos) contributes no part at
 * all — the bytes are never loaded, whatever the other sources say.
 *
 * A v5 reply's pictures are `message_media` rows of their own, so the batch's
 * rows for this message count as a source too: a reply whose row lost its file
 * slot (an interrupted write, a future path that skips the mirror) still
 * replays them. Such a row, with no file of its own, was not in the album
 * batch and reads its row as before.
 */
export const loadMessageFiles = async (
    message: ContextMessage,
    batch: MessageFileBatch
): Promise<MessageFileContents> => {
    if (message.mediaOmitted) return NO_MESSAGE_FILES;
    const storedMediaRows = batch.storedMediaByMessageId.get(message.messageId) ?? [];
    const ownFile = carriesOwnFile(message);
    if (!ownFile && storedMediaRows.length === 0) return NO_MESSAGE_FILES;
    return getMessageFileContents(message.chatId, message.messageId, storedMediaRows, {
        loadNonImageMedia: batch.loadNonImageMedia,
        loadAudioMedia: batch.loadAudioMedia,
        ...(ownFile
            ? {
                  prefetched: {
                      message,
                      subImages: batch.subImagesByParentId.get(message.messageId) ?? [],
                  },
              }
            : {}),
    });
};
