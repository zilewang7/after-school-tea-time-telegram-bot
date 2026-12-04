/**
 * What a share page shows, read from the database (design §5.7).
 *
 * A reply share is pinned to one version of one bot response; a conversation
 * share renders the whole reply tree as chat bubbles (user display names
 * included — only members may create one). Everything here is read-only: no
 * backfill, no process state, no media bytes for the page itself (the media
 * routes load the one attachment a page displays, on demand).
 */
import {
    findBotResponseInChat,
    getContextMessage,
    listBotResponsesByIds,
    type ContextMessage,
} from '../../db/queries/context-queries.js';
import { findRootMessage, getRepliesHistory } from '../../services/context-history-service.js';
import { findChat } from '../../db/queries/panel-registry.js';
import type { BotResponse, ResponseVersion } from '../../db/index.js';
import {
    loadLinkPreviewMediaDescriptors,
    loadMessageAlbumMedia,
    versionMediaDescriptorsOf,
    type MediaDescriptor,
    type MessageMediaItem,
} from '../media/media-content.js';
import { getLinkPreviewParts } from '../../services/luoxu-preview-service.js';
import { readCachedMediaBytes } from '../../services/media-cache-service.js';
import { listReactionsForMessages } from '../../db/queries/reaction-queries.js';
import { plainExcerptOf } from '../views/excerpt.js';
import { richAnswerSnapshotOf } from '../views/rich-snapshot.js';
import { redactShareContent } from './share-redaction.js';
import { groupReactionPillsByMessage, reactionPillsOf, type ShareReactionPill } from './share-reactions.js';
import type { PreviewSnapshot } from './share-types.js';

export interface ShareWidgetContent {
    html: string;
    caption: string | null;
    /** 600px render stored with the version; the share preview no longer uses it */
    imageBase64: string | null;
}

/** The attachment facts a share page renders; the media route serves the bytes */
export type ShareMedia = MediaDescriptor;

/** One attachment of a share bubble: the stored message that owns the file */
export interface ShareMediaItem extends ShareMedia {
    messageId: number;
    /**
     * 0-based picture position inside that message's media list; absent for the
     * first / only picture, which every URL before v5 already pointed at
     */
    index?: number;
}

export interface ShareReplyContent {
    kind: 'reply';
    chatId: number;
    chatTitle: string | null;
    firstMessageId: number;
    versionId: number;
    /** 1-based position among the reply's versions */
    versionNumber: number;
    createdAt: string;
    model: string | null;
    text: string;
    /**
     * The version's rendered answer body (v5.3): present when it delivered a
     * rich body with the v1 renderer, so the page lays the pictures out where
     * the model put them. Absent for entities and other renderers.
     */
    richAnswerMarkdown?: string;
    widget: ShareWidgetContent | null;
    /**
     * The version's pictures in delivery order (v5), or its legacy single image
     * / sticker / file; bytes via the media route, one index per picture
     */
    media: ShareMedia[];
    /** The reaction pills of the reply (public: emoji + count, never names) */
    reactions: ShareReactionPill[];
    /** Server-side only: the snapshot the preview image is rendered from */
    preview: PreviewSnapshot;
}

/** The message a bubble replies to, when that message is part of the same share */
export interface ShareReplyTarget {
    messageId: number;
    /** 'bot' on bot messages, the stored display name on user messages */
    authorName: string;
    /** One-line excerpt of the target's text; null when it has none */
    snippet: string | null;
    /** The target's media, when it has no text to quote */
    mediaHint: string | null;
}

export interface ShareUserBubble {
    kind: 'user';
    messageId: number;
    createdAt: string;
    /** Telegram no longer has the message (the deletion watcher marked it) */
    deleted: boolean;
    authorName: string;
    text: string;
    /** The part of the target message the author quoted */
    quote: string | null;
    /** Readable text of the web preview captured for the message's first URL */
    previewText: string | null;
    /** The message this one replies to; null when it is outside the share */
    replyTo: ShareReplyTarget | null;
    mediaHint: string | null;
    /**
     * Machine token of a non-text Telegram type (`service`, `poll`, …), when the
     * message carries no words. The public page shows one neutral category and
     * never the stored detail (a contact card's phone number must not leak).
     */
    messageKind: string | null;
    /**
     * Every attachment of this bubble in display order (own media first, then
     * the rest of its Telegram media group), when the retention still has it
     */
    media: ShareMediaItem[];
    /** Pictures / clips Telegram crawled for the message's first URL */
    previewMedia: ShareMedia[];
    /** The reaction pills of the message (public: emoji + count) */
    reactions: ShareReactionPill[];
}

export interface ShareBotBubble {
    kind: 'bot';
    messageId: number;
    createdAt: string;
    /** Telegram no longer has the message (the deletion watcher marked it) */
    deleted: boolean;
    text: string;
    /** The current version's rendered answer body, same gate as a reply share */
    richAnswerMarkdown?: string;
    widget: ShareWidgetContent | null;
    /** The message this reply answers; null when it is outside the share */
    replyTo: ShareReplyTarget | null;
    /** The current version's attachment(s), when it has one */
    media: ShareMediaItem[];
    /** The model that generated the current version; null when the version did not record one */
    model: string | null;
    /** The reaction pills of the message (public: emoji + count) */
    reactions: ShareReactionPill[];
}

export type ShareBubble = ShareUserBubble | ShareBotBubble;

export interface ShareConversationContent {
    kind: 'conversation';
    chatId: number;
    chatTitle: string | null;
    rootId: number;
    bubbles: ShareBubble[];
    /** Server-side only: the newest bot reply that has something to draw */
    preview: PreviewSnapshot;
}

export type ShareContent = ShareReplyContent | ShareConversationContent;

const widgetOf = async (version: ResponseVersion): Promise<ShareWidgetContent | null> => {
    const widget = version.widget;
    if (widget === undefined) return null;
    let imageBase64: string | null = null;
    if (typeof widget.imageMediaKey === 'string' && widget.imageMediaKey !== '') {
        const bytes = await readCachedMediaBytes(widget.imageMediaKey);
        if (bytes !== null) imageBase64 = bytes.toString('base64');
    }
    if (imageBase64 === null && widget.imageBase64 !== undefined && widget.imageBase64 !== '') {
        imageBase64 = widget.imageBase64;
    }
    return {
        html: widget.html,
        caption: widget.caption ?? null,
        imageBase64,
    };
};

const previewImageBase64Of = async (version: ResponseVersion): Promise<string> => {
    for (const item of version.media ?? []) {
        if (typeof item.mediaKey !== 'string' || item.mediaKey === '') continue;
        if (!item.mimeType.startsWith('image/')) continue;
        const bytes = await readCachedMediaBytes(item.mediaKey);
        if (bytes !== null) return bytes.toString('base64');
    }
    if (typeof version.imageBase64 === 'string' && version.imageBase64 !== '') {
        return version.imageBase64;
    }
    return '';
};

/** The author name a bot bubble carries on the share pages */
const BOT_AUTHOR_NAME = 'k-on-bot';

/** One-line cap of a reply target's excerpt */
const REPLY_SNIPPET_MAX = 120;
/** Cap of the captured web-preview text a share bubble shows */
const PREVIEW_TEXT_MAX = 1200;

/** The text a bubble shows for a stored message: its version's text for bot replies */
const messageTextOf = (message: ContextMessage, response: BotResponse | undefined): string | null => {
    if (message.fromBotSelf) {
        const version = response?.getCurrentVersion() ?? null;
        return typeof version?.text === 'string' && version.text !== '' ? version.text : message.text;
    }
    return message.text;
};

const authorNameOf = (message: ContextMessage): string =>
    message.fromBotSelf ? BOT_AUTHOR_NAME : message.userName;

/**
 * The message a bubble answers, resolved inside the share only: a reply to a
 * message outside the shared tree is not shown, so the share never reveals
 * content it does not display.
 */
const replyTargetOf = (
    message: ContextMessage,
    messageById: ReadonlyMap<number, ContextMessage>,
    responseById: ReadonlyMap<number, BotResponse>
): ShareReplyTarget | null => {
    if (message.replyToId === null) return null;
    const target = messageById.get(message.replyToId);
    if (target === undefined) return null;
    return {
        messageId: target.messageId,
        authorName: authorNameOf(target),
        snippet: plainExcerptOf(messageTextOf(target, responseById.get(target.messageId)), REPLY_SNIPPET_MAX),
        mediaHint: target.mediaHint,
    };
};

/** The `[system]` marker the model sees is noise on a public page */
const humanizePreviewText = (text: string): string => {
    const lines = text
        .split('\n')
        .filter((line) => line !== '[system] 链接预览：')
        .map((line) => (line.startsWith('[system] ') ? line.slice('[system] '.length) : line));
    const joined = lines.join('\n').trim();
    return joined.length <= PREVIEW_TEXT_MAX ? joined : `${joined.slice(0, PREVIEW_TEXT_MAX - 1)}…`;
};

/** Readable captured web-preview text per user message; only the URL preview, never t.me snapshots */
const loadPreviewTexts = async (messages: readonly ContextMessage[]): Promise<Map<number, string>> => {
    const texts = new Map<number, string>();
    for (const message of messages) {
        const parts = await getLinkPreviewParts(message.text, { withMedia: false });
        const joined = parts.flatMap((part) => (part.type === 'text' && part.text ? [part.text] : [])).join('\n\n');
        const humanized = humanizePreviewText(joined);
        if (humanized !== '') texts.set(message.messageId, humanized);
    }
    return texts;
};

/** The pinned version, or the current one when the pinned id no longer exists */
export const selectVersion = (response: BotResponse, versionId: number | null): { version: ResponseVersion; number: number } | null => {
    const versions = response.getVersions();
    if (versionId !== null) {
        const index = versions.findIndex((version) => version.versionId === versionId);
        const pinned = index < 0 ? undefined : versions[index];
        if (pinned !== undefined) return { version: pinned, number: index + 1 };
    }
    const current = response.getCurrentVersion();
    if (current === null) return null;
    return { version: current, number: response.currentVersionIndex + 1 };
};

const previewSnapshotOfReply = async (
    chatTitle: string | null,
    version: ResponseVersion,
    widget: ShareWidgetContent | null
): Promise<PreviewSnapshot> => {
    const widgetImageBase64 = widget?.imageBase64 ?? null;
    const imageBase64 = await previewImageBase64Of(version);
    return {
        chatTitle,
        createdAt: version.createdAt,
        text: typeof version.text === 'string' ? version.text : '',
        ...(widget === null ? {} : { widgetHtml: widget.html }),
        ...(widgetImageBase64 === null ? {} : { widgetImageBase64 }),
        ...(imageBase64 === '' ? {} : { imageBase64 }),
        caption: widget?.caption ?? version.imageCaption ?? version.media?.[0]?.caption ?? null,
    };
};

/** One reply's pinned version; null when the response or every version is missing */
export const loadReplyShareContent = async (
    chatId: number,
    firstMessageId: number,
    versionId: number | null
): Promise<ShareReplyContent | null> => {
    const response = await findBotResponseInChat(chatId, firstMessageId);
    if (response === null) return null;
    const selected = selectVersion(response, versionId);
    if (selected === null) return null;
    const { version, number } = selected;
    const chat = await findChat(chatId);
    const chatTitle = chat?.title ?? null;
    const widget = await widgetOf(version);
    const snapshot = richAnswerSnapshotOf(version);
    const reactions = reactionPillsOf(await listReactionsForMessages(chatId, [firstMessageId]));
    return {
        kind: 'reply',
        chatId,
        chatTitle,
        firstMessageId,
        versionId: version.versionId,
        versionNumber: number,
        createdAt: version.createdAt,
        model: typeof version.model === 'string' && version.model !== '' ? version.model : null,
        text: typeof version.text === 'string' ? version.text : '',
        ...(snapshot === undefined ? {} : { richAnswerMarkdown: snapshot }),
        widget,
        media: versionMediaDescriptorsOf(version),
        reactions,
        preview: await previewSnapshotOfReply(chatTitle, version, widget),
    };
};

/** One bubble attachment as a share page renders it: the descriptor plus its owner */
const shareMediaItemOf = (item: MessageMediaItem): ShareMediaItem => ({
    messageId: item.messageId,
    ...item.descriptor,
});

const userBubbleOf = (
    message: ContextMessage,
    media: readonly ShareMediaItem[],
    previewMedia: readonly ShareMedia[],
    previewText: string | null,
    replyTo: ShareReplyTarget | null,
    reactions: readonly ShareReactionPill[]
): ShareUserBubble => ({
    kind: 'user',
    messageId: message.messageId,
    createdAt: message.date.toISOString(),
    deleted: message.deletedAt !== null,
    authorName: message.userName,
    text: message.text ?? '',
    quote: message.quoteText,
    previewText,
    replyTo,
    mediaHint: message.mediaHint,
    messageKind: message.messageKind,
    media: [...media],
    previewMedia: [...previewMedia],
    reactions: [...reactions],
});

const botBubbleOf = async (
    message: ContextMessage,
    response: BotResponse | undefined,
    replyTo: ShareReplyTarget | null,
    reactions: readonly ShareReactionPill[]
): Promise<ShareBotBubble> => {
    const version = response?.getCurrentVersion() ?? null;
    const descriptors = version === null ? [] : versionMediaDescriptorsOf(version);
    const snapshot = richAnswerSnapshotOf(version);
    return {
        kind: 'bot',
        messageId: message.messageId,
        createdAt: message.date.toISOString(),
        deleted: message.deletedAt !== null,
        text: version !== null && typeof version.text === 'string' ? version.text : (message.text ?? ''),
        ...(snapshot === undefined ? {} : { richAnswerMarkdown: snapshot }),
        widget: version === null ? null : await widgetOf(version),
        replyTo,
        media: descriptors.map((descriptor, index) => ({
            messageId: message.messageId,
            ...(index === 0 ? {} : { index }),
            ...descriptor,
        })),
        model: version !== null && typeof version.model === 'string' && version.model !== '' ? version.model : null,
        reactions: [...reactions],
    };
};

/** The preview snapshot of a conversation: its newest bot reply that has a widget */
const previewSnapshotOfConversation = async (
    chatTitle: string | null,
    ordered: readonly ContextMessage[],
    responses: ReadonlyMap<number, BotResponse>
): Promise<PreviewSnapshot> => {
    for (const message of [...ordered].reverse()) {
        if (!message.fromBotSelf) continue;
        const version = responses.get(message.messageId)?.getCurrentVersion() ?? null;
        if (version === null) continue;
        const widget = await widgetOf(version);
        if (widget !== null) return previewSnapshotOfReply(chatTitle, version, widget);
    }
    // No widget anywhere: the snapshot is text only, so the page has no image
    const newestText = [...ordered].reverse().find((message) => (message.text ?? '') !== '');
    return {
        chatTitle,
        createdAt: (newestText ?? ordered[ordered.length - 1])?.date.toISOString() ?? new Date(0).toISOString(),
        text: newestText?.text ?? '',
    };
};

/**
 * The whole reply tree rooted at `rootId`, oldest first; null unless `rootId`
 * is a stored message and the root of its own chain (same rule as the panel's
 * conversation endpoints).
 */
export const loadConversationShareContent = async (
    chatId: number,
    rootId: number
): Promise<ShareConversationContent | null> => {
    const root = await getContextMessage(chatId, rootId);
    if (root === null) return null;
    const chainRoot = await findRootMessage(chatId, rootId, { recover: false });
    if (chainRoot?.messageId !== rootId) return null;

    // Excluded messages must never enter a share: keep the defaults that leave them out.
    const messages = await getRepliesHistory(chatId, rootId, { recover: false });
    const ordered = [...messages].sort((a, b) => a.messageId - b.messageId);
    const botMessageIds = ordered.filter((message) => message.fromBotSelf).map((message) => message.messageId);
    const responses = await listBotResponsesByIds(chatId, botMessageIds);
    const responseById = new Map(responses.map((response) => [response.messageId, response]));
    const userMessages = ordered.filter((message) => !message.fromBotSelf);
    const userAlbumMedia = await loadMessageAlbumMedia(chatId, userMessages);
    const userPreviewMedia = await loadLinkPreviewMediaDescriptors(userMessages);

    const chat = await findChat(chatId);
    const chatTitle = chat?.title ?? null;
    const messageById = new Map(ordered.map((message) => [message.messageId, message]));
    const previewTexts = await loadPreviewTexts(userMessages);
    const reactionsByMessageId = groupReactionPillsByMessage(
        await listReactionsForMessages(chatId, ordered.map((message) => message.messageId))
    );
    const bubbles = await Promise.all(
        ordered.map(async (message): Promise<ShareBubble> => {
            const replyTo = replyTargetOf(message, messageById, responseById);
            const reactions = reactionsByMessageId.get(message.messageId) ?? [];
            return message.fromBotSelf
                ? botBubbleOf(message, responseById.get(message.messageId), replyTo, reactions)
                : userBubbleOf(
                    message,
                    (userAlbumMedia.get(message.messageId) ?? []).map(shareMediaItemOf),
                    userPreviewMedia.get(message.messageId) ?? [],
                    previewTexts.get(message.messageId) ?? null,
                    replyTo,
                    reactions
                );
        })
    );
    return {
        kind: 'conversation',
        chatId,
        chatTitle,
        rootId,
        bubbles,
        preview: await previewSnapshotOfConversation(chatTitle, ordered, responseById),
    };
};

/** A share's page content, by its stored target; ids inside Telegram links are redacted */
export const loadShareContent = async (input: {
    kind: 'reply' | 'conversation';
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
}): Promise<ShareContent | null> => {
    const content = await loadRawShareContent(input);
    return content === null ? null : redactShareContent(content);
};

const loadRawShareContent = async (input: {
    kind: 'reply' | 'conversation';
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
}): Promise<ShareContent | null> => {
    if (input.kind === 'reply') {
        if (input.firstMessageId === null) return null;
        return loadReplyShareContent(input.chatId, input.firstMessageId, input.versionId);
    }
    if (input.rootId === null) return null;
    return loadConversationShareContent(input.chatId, input.rootId);
};

/** The widgets a page shows, in iframe order (`/s/<token>/widget/<index>`) */
export const widgetsOfContent = (content: ShareContent): ShareWidgetContent[] => {
    if (content.kind === 'reply') return content.widget === null ? [] : [content.widget];
    return content.bubbles.flatMap((bubble) =>
        bubble.kind === 'bot' && bubble.widget !== null ? [bubble.widget] : []
    );
};
