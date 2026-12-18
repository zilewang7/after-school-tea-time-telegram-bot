/**
 * ChatContext construction for new and retried replies.
 * Uses a closed-over reference so StreamingEditor callbacks never need a placeholder cast.
 */
import type { Context, GrammyError } from 'grammy';
import type { ToolLoopCheckpoint } from '../../ai/tools/tool-loop-checkpoint.js';
import type { ResponseState, ToolChatAction } from '../../ai/types.js';
import { ButtonState, type CommandType } from '../../db/index.js';
import {
    createSessionFromTransport,
    type BotMessageSession,
} from '../../services/index.js';
import { INITIAL_STREAM_STATUS } from '../../shared/reply-copy.js';
import type { ReplyImageDelivery, ReplyImageDeliveryMode } from '../../shared/reply-media.js';
import type { ContextLinkResolver } from '../../telegram/formatters/context-links.js';
import {
    createStreamingEditor,
    createTypingIndicator,
    replyTransportFromContext,
    type ReplyTransport,
    type StreamingEditor,
    type TypingIndicator,
} from '../../telegram/index.js';
import { buildMessageLinkResolver } from '../../telegram/message-link.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import type { ContextIndex } from '../context-index.js';
import type { ReplyResumeFacts } from '../resume/reply-checkpoint.js';
import { demoteToEntities, initialDeliveryOf, type ReplyDelivery } from '../rich-delivery.js';
import type { ReplyMediaState } from '../tools/reply-media-state.js';
import { isImageGenerationCommand } from './reply-delivery-plan.js';

/**
 * Chat context for response handling
 */
export interface ChatContext {
    /** Present on inbound interactive replies; absent on proactive scheduled agent replies */
    ctx?: Context;
    /** Unified Telegram delivery transport (always present) */
    transport: ReplyTransport;
    chatId: number;
    userMessageId: number;
    /**
     * Optional override key for `contextNumbering` lookups (used by scheduled
     * turns so synthetic `userMessageId = 0` never collides with real message ids).
     */
    numberingKey?: number;
    editor: StreamingEditor;
    typing: TypingIndicator;
    /** Current response state for idle updates */
    currentState?: ResponseState;
    /** Bot message session for lifecycle management */
    session: BotMessageSession;
    /** Current button state for maintaining buttons during edits */
    currentButtonState: ButtonState;
    /** Flag to prevent idle updates after finalization */
    isFinalized: boolean;
    /** Command type for image generation context detection and retry routing */
    commandType: CommandType;
    /**
     * The last checkpoint the tool loop handed over (only the Gemini loop
     * does). A failure or stop with one at hand keeps it for "继续".
     */
    lastCheckpoint?: ToolLoopCheckpoint;
    /** What a kept checkpoint needs besides that, captured where the context and tools were built */
    resumeFacts?: ReplyResumeFacts;
    /**
     * How the body goes out: decided when the context is built, then only
     * ever demoted from rich to entities (see rich-delivery.ts)
     */
    delivery: ReplyDelivery;
    /** The form the reply started with; `delivery` may only demote from it */
    initialDelivery: ReplyDelivery;
    /**
     * Whether the answer's inline image markers are interpreted. Decided when
     * the context is built: only a reply that starts rich has a body to embed
     * pictures into.
     */
    inlineImagesEnabled: boolean;
    /**
     * The answer with inline picture markers replaced by sentinels, for the
     * rich body renderer. Set by prepareInlineReply; display only.
     */
    inlineAssemblyText?: string;
    /** Pictures parsed out of the inline markers (placement 'inline') */
    inlineImages?: ReplyImageDelivery[];
    /** How the reply's pictures were actually delivered, for version storage */
    inlineDelivery?: ReplyImageDeliveryMode;
    /** The answer section exactly as the rich body delivered it (replay snapshot) */
    richAnswerMarkdown?: string;
    /** This reply's tool state: `gN`/`imgN`/`sN` references resolve through it */
    mediaState?: ReplyMediaState;
    /** The context numbering the request used: `#N` references resolve through it */
    contextIndex?: ContextIndex;
}

/** Narrowed ChatContext guaranteed to carry the inbound grammY Context */
export interface InteractiveChatContext extends ChatContext {
    ctx: Context;
}

/**
 * Options for creating chat context
 */
export interface CreateChatContextOptions {
    /** Model generating this reply; recorded on the response and its version */
    model: string;
    /** Command type for retry routing */
    commandType?: CommandType;
    /** The chat's rich replies switch as the reply's settings snapshot has it; off when absent */
    richReplies?: boolean;
    /** Reply-tree root id of the trigger message */
    rootId?: number;
    /** All reply-tree roots represented in this session's context */
    conversationRootIds?: readonly number[];
    /** Existing transient status message (e.g. interjection notice) to edit in place as placeholder */
    reusePlaceholderMessageId?: number;
    /** Explicit `replyToId` written to `telegram_messages` (e.g. scheduled task target message) */
    replyToMessageId?: number | null;
    /** Optional error callback when placeholder creation fails */
    onPlaceholderError?: (error: unknown) => void;
}

/** A refused streaming rich frame hands the reply to the entities path */
export const demoteOnRefusedFrame = (chatContext: ChatContext) => (error: GrammyError): void => {
    demoteToEntities(chatContext, 'stream-rejected', error.description);
};

/**
 * Resolver that makes the `#N` context references in this reply clickable.
 * Built per render, not cached on the chat context: the numbering is published
 * by buildContext, which runs after the chat context already exists.
 */
export const contextLinkResolverFor = (
    chatContext: ChatContext
): ContextLinkResolver | undefined =>
    buildMessageLinkResolver(chatContext.chatId, chatContext.numberingKey ?? chatContext.userMessageId);

/**
 * Whether the editor is on a continuation message (the reply already split).
 * A continuation never shows the chain of thought: the reply's first message
 * owns the CoT quote, and thinking that arrives after the split stays in the
 * stored version. Rendering it here put a second, partial CoT quote at the top
 * of a body message, which read as if the answer restarted mid-reply.
 */
/** Whether an active trigger interjection was committed and final delivery will split to the bottom */
export const hasActiveInterjectionSplit = (session: BotMessageSession): boolean =>
    (session.activeInterjectionAnchorIds?.length ?? 0) > 0;

export const isContinuationMessage = (chatContext: ChatContext): boolean =>
    chatContext.session.messageIds.length > 1;

interface BuildChatContextInput {
    readonly ctx?: Context;
    readonly transport: ReplyTransport;
    readonly chatId: number;
    readonly userMessageId: number;
    readonly session: BotMessageSession;
    readonly typing: TypingIndicator;
    readonly commandType: CommandType;
    readonly richReplies: boolean;
}

/** Shared builder for fresh, retried and proactive reply contexts */
const buildChatContext = ({
    ctx,
    transport,
    chatId,
    userMessageId,
    session,
    typing,
    commandType,
    richReplies,
}: BuildChatContextInput): ChatContext => {
    // The form is decided once; the inline-picture gate follows it
    const initialDelivery = initialDeliveryOf(richReplies, commandType);

    // Closure binding lets editor callbacks see the finalized ChatContext without placeholder casts
    let chatContextRef: ChatContext | undefined;

    const editor = createStreamingEditor({
        api: transport.api,
        chatId,
        messageId: session.currentMessageId,
        idleInterval: 2500,
        initialContent: INITIAL_STREAM_STATUS, // Initial message content to avoid duplicate edits
        getButtons: () => {
            // Stop idle updates when finalized or stream aborted (stop button)
            if (
                chatContextRef === undefined ||
                chatContextRef.isFinalized ||
                session.streamController.isAborted()
            ) {
                return undefined;
            }
            return buildResponseButtons(chatContextRef.currentButtonState);
        },
        onRichRejected: (error: GrammyError): void => {
            if (chatContextRef !== undefined) {
                demoteToEntities(chatContextRef, 'stream-rejected', error.description);
            }
        },
    });

    const chatContext: ChatContext = {
        ...(ctx === undefined ? {} : { ctx }),
        transport,
        chatId,
        userMessageId,
        editor,
        typing,
        currentState: undefined,
        session,
        currentButtonState: ButtonState.PROCESSING,
        isFinalized: false,
        commandType,
        delivery: initialDelivery,
        initialDelivery,
        inlineImagesEnabled: initialDelivery === 'rich',
    };
    chatContextRef = chatContext;

    return chatContext;
};

/**
 * Create a chat context from a detached ReplyTransport (used by proactive
 * scheduled agent turns without an inbound grammY Context).
 */
const initialChatActionOf = (commandType: CommandType | undefined): ToolChatAction =>
    commandType !== undefined && isImageGenerationCommand(commandType) ? 'upload_photo' : 'typing';

export const createChatContextFromTransport = async (
    transport: ReplyTransport,
    userMessageId: number,
    options: CreateChatContextOptions
): Promise<ChatContext | null> => {
    const chatId = transport.chat.id;
    const typing = createTypingIndicator(transport.api, chatId, undefined, initialChatActionOf(options.commandType));
    typing.start();

    const session = await createSessionFromTransport(transport, userMessageId, {
        model: options.model,
        commandType: options.commandType,
        rootId: options.rootId,
        conversationRootIds: options.conversationRootIds,
        reusePlaceholderMessageId: options.reusePlaceholderMessageId,
        replyToMessageId: options.replyToMessageId,
        onPlaceholderError: options.onPlaceholderError,
    });
    if (!session) {
        typing.stop();
        console.error('[response-handler] Failed to create bot message session');
        return null;
    }

    return buildChatContext({
        transport,
        chatId,
        userMessageId,
        session,
        typing,
        commandType: options.commandType ?? 'chat',
        richReplies: options.richReplies === true,
    });
};

/**
 * Create chat context from grammy context
 */
export const createChatContext = async (
    ctx: Context,
    options: CreateChatContextOptions
): Promise<InteractiveChatContext | null> => {
    if (!ctx.message || !ctx.chat) return null;

    const userMessageId = ctx.message.message_id;
    const transport = replyTransportFromContext(ctx, { replyToMessageId: userMessageId });
    if (transport === null) return null;

    const created = await createChatContextFromTransport(transport, userMessageId, options);
    if (created === null) return null;

    // Preserve the exact object identity referenced by `editor.onRichRejected`
    return Object.assign(created, { ctx });
};

/**
 * Create chat context for retry from existing session.
 * Reuses the same processStream and sendFinalResponse as normal flow.
 */
export const createChatContextForRetry = (
    ctx: Context,
    session: BotMessageSession,
    commandType: CommandType = 'chat',
    options: { readonly richReplies?: boolean } = {}
): InteractiveChatContext => {
    const chatId = session.chatId;
    const transport = replyTransportFromContext(ctx, { replyToMessageId: session.userMessageId }) ?? {
        api: ctx.api,
        chat: { id: chatId, type: chatId > 0 ? 'private' : 'supergroup' },
        triggerUserId: ctx.from?.id ?? null,
        replyToMessageId: session.userMessageId,
        allowSendingWithoutReply: false,
        threadId: null,
        botUsername: ctx.me?.username,
        sendInitialMessage: (text, sendOptions) => ctx.reply(text, sendOptions),
    };

    // Create typing indicator
    const typing = createTypingIndicator(transport.api, chatId, undefined, initialChatActionOf(commandType));
    typing.start();

    const built = buildChatContext({
        ctx,
        transport,
        chatId,
        userMessageId: session.userMessageId,
        session,
        typing,
        commandType,
        // The switch as the click found it, not as the first version had it
        richReplies: options.richReplies === true,
    });
    // Preserve the exact object identity referenced by `editor.onRichRejected`
    return Object.assign(built, { ctx });
};
