/**
 * What a reply-layer tool knows about the turn it serves.
 */
import type { Api } from 'grammy';
import type { Chat } from 'grammy/types';
import type { RoundUsage } from '../../ai/usage/usage-types.js';
import type { ImageGenerationRecordOutcome } from '../../services/reply-metrics-draft.js';
import type { CapabilityEvent } from '../../shared/capability-event.js';
import type { ReplyTransportChat } from '../../telegram/reply-transport.js';
import type { ContextIndex } from '../context-index.js';

export type RecordImageGeneration = (
    model: string,
    usage: RoundUsage | null,
    outcome?: ImageGenerationRecordOutcome
) => void;

export interface ToolRequester {
    /** Null on rows stored before author ids were recorded */
    readonly userId: number | null;
    readonly name: string;
}

export interface ReplyToolContext {
    readonly chatId: number;
    /** Group title; undefined in private chats */
    readonly chatTitle: string | undefined;
    /** The user message this reply answers */
    readonly triggerMessageId: number;
    /** Optional Telegram Forum Supergroup topic thread id */
    readonly threadId?: number | null;
    /** Author of the trigger message — never whoever pressed retry */
    readonly requester: ToolRequester;
    /** `#N` → message of this turn's context */
    readonly contextIndex: ContextIndex;
    /**
     * Reply-tree roots represented in this context, the trigger's own
     * conversation first. The workspace tools address one of these; absent in
     * callers that never offer the workspace tools (tests of other tools).
     */
    readonly conversationRootIds?: readonly number[];
    /** Aborts when the reply is stopped */
    readonly signal: AbortSignal;
    /** Bot API client; sticker tools resolve the pack through it */
    readonly api: Api;
    /**
     * One generate_image call outcome: the image model id and its round usage
     * (null for call-billed models or failures), plus optional failure outcome.
     * The reply's metrics draft collects these; absent = nothing prices/tracks.
     */
    readonly recordImageGeneration?: RecordImageGeneration;
    /** Forwards capability fallback events observed inside tool sub-requests */
    readonly onCapabilityEvent?: (event: CapabilityEvent) => void;
}

/** The stored row of the trigger message, as far as tools care */
export interface TriggerMessageRow {
    readonly messageId: number;
    readonly userId: number | null;
    readonly userName: string;
    readonly text: string | null;
}

export const buildReplyToolContext = (input: {
    readonly chat: Chat | ReplyTransportChat;
    readonly triggerMessage: TriggerMessageRow;
    readonly threadId?: number | null;
    readonly contextIndex: ContextIndex;
    readonly conversationRootIds?: readonly number[];
    readonly signal: AbortSignal;
    readonly api: Api;
    readonly recordImageGeneration?: RecordImageGeneration;
    readonly onCapabilityEvent?: (event: CapabilityEvent) => void;
}): ReplyToolContext => ({
    chatId: input.chat.id,
    chatTitle: input.chat.type === 'private' ? undefined : ('title' in input.chat ? input.chat.title : undefined),
    triggerMessageId: input.triggerMessage.messageId,
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    requester: {
        userId: input.triggerMessage.userId,
        name: input.triggerMessage.userName,
    },
    contextIndex: input.contextIndex,
    conversationRootIds: input.conversationRootIds,
    signal: input.signal,
    api: input.api,
    ...(input.recordImageGeneration === undefined
        ? {}
        : { recordImageGeneration: input.recordImageGeneration }),
    ...(input.onCapabilityEvent === undefined
        ? {}
        : { onCapabilityEvent: input.onCapabilityEvent }),
});
