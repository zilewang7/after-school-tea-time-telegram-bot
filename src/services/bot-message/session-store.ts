/**
 * Session store for active bot replies: defines BotMessageSession and
 * StreamController, maintains activeSessions, creates sessions, handles stop
 * signals, and derives live thinking keys.
 */
import type { Api, Context } from 'grammy';
import type { AgentStats, FileDelivery, StickerDelivery, WidgetDelivery } from '../../ai/types.js';
import {
    ButtonState,
    createBotResponse,
    getBotResponse,
    type CommandType,
    type ResponseMetadata,
} from '../../db/index.js';
import type { ErrorKind } from '../../shared/error-kind.js';
import { INITIAL_STREAM_STATUS } from '../../shared/reply-copy.js';
import type {
    DeliveredReplyImage,
    ProducedReplyImage,
    ReplyImageDeliveryMode,
} from '../../shared/reply-media.js';
import { isErr, to } from '../../shared/result.js';
import type { SearchPageLink } from '../../shared/search-page.js';
import { thinkingAttemptKeyOf, type ThinkingLinkRef } from '../../shared/thinking-page.js';
import type { ToolLogPageLink } from '../../shared/tool-log-page.js';
import {
    findFirstMessageIdByContinuation,
    registerBotReplyInFlight,
    registerReplyInFlight,
} from '../../state.js';
import {
    createMessageEditor,
    replyParametersOf,
    replyTransportFromContext,
    runApiCall,
    threadOptionOf,
    type ReplyTransport,
} from '../../telegram/index.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import { createReplyMetricsDraft, type ReplyMetricsDraft } from '../reply-metrics-draft.js';
import { emitOpsStatusEvent, emitReplyLifecycleEvent } from '../panel-event-bus.js';
import { finalizeSession, handleSessionError } from './finalize-coordinator.js';
import { bookReplyPart } from './version-replay-helpers.js';

/**
 * The long-thinking link of a reply being generated, once its streaming loop
 * activated the link mode (design §4.2). `key` is the live-stream key of the
 * attempt; `emitted` means the message already went out as the pure link and the
 * body continues in another message.
 */
export type SessionThinkingLink = ThinkingLinkRef & { key: string; emitted: boolean };

/**
 * The folded GoogleSearch footer link of a reply being delivered: the public
 * search page of the version the delivery stores (design §3.8). Its token is
 * what the version keeps, so a replay shows the same link message without
 * re-deciding the fold.
 */
export type SessionSearchLink = SearchPageLink;

/**
 * The folded Tools block link of a reply being delivered: the public tool-log
 * page of the version the delivery stores (design 2026-1119-1835 §13.1). Its
 * token is what the version keeps, so a replay shows the same link message
 * without re-deciding the fold.
 */
export type SessionToolLogLink = ToolLogPageLink;

/**
 * Stream controller for aborting streams
 */
export interface StreamController {
    /** Abort the stream */
    abort: () => void;
    /** Check if aborted */
    isAborted: () => boolean;
    /** Get abort signal for async operations */
    signal: AbortSignal;
}

/**
 * Create a stream controller
 */
export const createStreamController = (): StreamController => {
    const abortController = new AbortController();
    return {
        abort: () => abortController.abort(),
        isAborted: () => abortController.signal.aborted,
        signal: abortController.signal,
    };
};

/**
 * Finalize options
 */
export interface FinalizeOptions {
    modelParts?: any;
    wasStoppedByUser?: boolean;
    errorMessage?: string;
    /** What kind of failure errorMessage is, for the reply metrics */
    errorKind?: ErrorKind;
    /** Caption the reply's image went out with */
    imageCaption?: string;
}

/**
 * Bot message session - represents an active bot response
 */
export interface BotMessageSession {
    // Identifiers
    chatId: number;
    userMessageId: number;
    /**
     * Explicit `replyToId` written to `telegram_messages` on finalize when
     * `userMessageId` is synthetic (e.g. `0` for scheduled agent replies).
     * Absent falls back to `userMessageId` (or null when `userMessageId <= 0`).
     */
    replyToMessageId?: number | null;
    firstMessageId: number;
    /** Command type that created this reply ('chat', 'picbanana', etc.) */
    commandType: CommandType;
    /** Reply-tree root id of the trigger message when known */
    rootId?: number;
    /** All reply-tree root ids represented in this session's context */
    conversationRootIds?: readonly number[];

    /** The model this version is generated with, as the caller chose it */
    model: string;

    // Message management
    messageIds: number[];
    currentMessageId: number;

    // Content buffers
    textBuffer: string;
    thinkingBuffer: string;
    /**
     * Pictures produced by the model or tools during streaming. Written only by
     * the stream consumer; VersionStore and ReplyMetrics must never read this.
     */
    producedImages: readonly ProducedReplyImage[];
    /**
     * Pictures that actually reached Telegram (inline rich media and trailing
     * attachments). Single source of truth for VersionStore and ReplyMetrics.
     */
    deliveredImages: readonly DeliveredReplyImage[];
    /** How the inline pictures actually went out: rich body, fallback attachments, or nowhere */
    inlineDelivery?: ReplyImageDeliveryMode;
    /** The answer section exactly as the rich body delivered it (replay snapshot; C2 writes) */
    richAnswerMarkdown?: string;
    /** Rich assembly text with media sentinels (C2 writes; display only, never stored) */
    inlineAssemblyText?: string;
    /** The sticker this reply sent, when it chose one instead of an image */
    sticker?: StickerDelivery;
    /** The sticker's webp for storage and the next context; absent if download failed */
    stickerBytes?: Buffer;
    /** The file this reply sent, when it sent one instead of an image or sticker */
    file?: FileDelivery;
    /** The chat UI card this reply sent, when it sent one instead of other media */
    widget?: WidgetDelivery;
    /** Telegram message id of the widget message */
    widgetMessageId?: number;
    /** The 600px rendered card image (PNG, base64) for storage and the next context */
    widgetImageBase64?: string;
    /** How the card reached the chat: native widget (private) or the Mini App link fallback */
    widgetDeliveredAs?: 'widget' | 'link';
    /** Share page URL the link fallback's preview points at */
    widgetShareUrl?: string;
    groundingData: any[];
    agentStats?: AgentStats;
    /** Mid-reply interjection message IDs successfully injected during this attempt (sorted ascending) */
    interjectionMessageIds?: number[];
    /** Active trigger interjection anchor IDs committed into a model round (sorted ascending) */
    activeInterjectionAnchorIds?: number[];
    /** True once final delivery split the reply to fresh bottom message(s) with a redirect stub at firstMessageId */
    interjectionSplit?: boolean;

    /**
     * The long-thinking link this reply is showing instead of its thinking
     * quote. Set by the streaming loop when the thinking alone fills a message;
     * absent means the reply keeps the legacy split behaviour.
     */
    thinkingLink?: SessionThinkingLink;

    /**
     * The folded GoogleSearch footer this reply is showing as its last message.
     * Set by the final layout when the footer cannot fit one message; absent
     * means the reply keeps the inline footer.
     */
    searchLink?: SessionSearchLink;

    /**
     * The folded Tools block this reply is showing as its last message. Set by
     * the final layout when the block cannot fit one message; absent means the
     * reply keeps the inline block.
     */
    toolLogLink?: SessionToolLogLink;

    // Stream control
    streamController: StreamController;

    // Version info
    isRetry: boolean;
    versionCount: number;
    isFinalized: boolean;

    // Context
    api: Api;

    /** Timings, context size and usage of this attempt, written to reply_metrics at finalize */
    metrics: ReplyMetricsDraft;
    /** The tool status the editor shows right now; null while no tool runs */
    statusLine: string | null;

    // Operations
    finalize: (options?: FinalizeOptions) => Promise<void>;
    handleError: (error: Error) => Promise<void>;
    stop: () => Promise<void>;
}

/**
 * Session creation options
 */
export interface CreateSessionOptions {
    /**
     * The model generating this reply, recorded in the metadata and the
     * version. Passed in rather than looked up, so the record always names
     * the model the caller actually sent the request to.
     */
    model: string;
    isRetry?: boolean;
    existingFirstMessageId?: number;
    /** DB anchor ID — the BotResponse primary key. When set, session.firstMessageId uses this
     *  but a NEW processing message is sent instead of editing the existing one. */
    dbAnchorMessageId?: number;
    /** Command type for retry routing */
    commandType?: CommandType;
    /** Reply-tree root id of the trigger message */
    rootId?: number;
    /** All reply-tree roots represented in this session's context */
    conversationRootIds?: readonly number[];
    /** Existing transient status message (e.g. interjection notice) to edit in place as placeholder */
    reusePlaceholderMessageId?: number;
    /** Explicit `replyToId` written to `telegram_messages` (e.g. scheduled task target message) */
    replyToMessageId?: number | null;
    /** Optional error callback when placeholder send fails (allows error classification) */
    onPlaceholderError?: (error: unknown) => void;
}

/**
 * Active sessions map
 */
export const activeSessions = new Map<string, BotMessageSession>();

/**
 * Get session key
 */
const getSessionKey = (chatId: number, messageId: number): string => `${chatId}:${messageId}`;

/**
 * Get an active session
 */
export const getActiveSession = (chatId: number, firstMessageId: number): BotMessageSession | null => {
    const key = getSessionKey(chatId, firstMessageId);
    return activeSessions.get(key) ?? null;
};

/** Every reply still being generated, for the panel's live status (read only) */
export const listActiveSessions = (): readonly BotMessageSession[] => [...activeSessions.values()];

/**
 * Look up a live session by ANY of its Telegram message IDs (its first message,
 * a streamed continuation chunk registered in continuationRegistry, or any
 * message recorded in session.messageIds).
 */
export const findActiveSessionByBotMessageId = (
    chatId: number,
    messageId: number
): BotMessageSession | null => {
    const direct = activeSessions.get(getSessionKey(chatId, messageId));
    if (direct !== undefined) return direct;

    const firstFromContinuation = findFirstMessageIdByContinuation(chatId, messageId);
    if (firstFromContinuation !== undefined) {
        const mapped = activeSessions.get(getSessionKey(chatId, firstFromContinuation));
        if (mapped !== undefined) return mapped;
    }

    for (const session of activeSessions.values()) {
        if (session.chatId === chatId && session.messageIds.includes(messageId)) {
            return session;
        }
    }
    return null;
};

/**
 * The live-thinking key of the version this session is about to store. The same
 * key the panel reads: chat, first message and the 1-based version id.
 */
export const liveThinkingKeyOf = (session: BotMessageSession): string =>
    thinkingAttemptKeyOf({
        chatId: session.chatId,
        firstMessageId: session.firstMessageId,
        versionId: session.versionCount + 1,
    });

/**
 * Stop session - abort stream only, let normal flow handle finalization.
 * The normal processStream flow will detect abort and handle [stopped] marker and buttons.
 */
const stopSession = async (session: BotMessageSession): Promise<void> => {
    session.streamController.abort();
    emitReplyLifecycleEvent({
        chatId: session.chatId,
        firstMessageId: session.firstMessageId,
        rootId: session.rootId ?? null,
        model: session.model,
        phase: 'stopping',
        statusLine: session.statusLine,
        finished: false,
    });
};

/**
 * Create a new bot message session from a transport (supports both inbound
 * interactive replies and detached proactive scheduled agent replies).
 */
export const createSessionFromTransport = async (
    transport: ReplyTransport,
    userMessageId: number,
    options: CreateSessionOptions
): Promise<BotMessageSession | null> => {
    const chatId = transport.chat.id;
    const api = transport.api;
    // Taken first: the attempt's clock includes the placeholder and the context build
    const metrics = createReplyMetricsDraft({
        model: options.model,
        commandType: options.commandType ?? 'chat',
        triggerUserId: transport.triggerUserId,
    });

    // For retry, we reuse the existing first message
    let firstMessageId = options.dbAnchorMessageId ?? options.existingFirstMessageId;
    let processingMsgId: number;

    // Initial status text (single-source constant shared with streaming-editor)
    const initialStatus = INITIAL_STREAM_STATUS;

    // Build stop button for processing state
    const stopButton = buildResponseButtons(ButtonState.PROCESSING);

    if (options.isRetry && options.existingFirstMessageId) {
        // Edit existing first message with stop button
        processingMsgId = options.existingFirstMessageId;
        const editor = createMessageEditor(api, chatId, processingMsgId);
        await editor.edit(initialStatus, {
            replyMarkup: stopButton,
        });
    } else {
        let reusedId: number | undefined;
        if (options.reusePlaceholderMessageId !== undefined) {
            const candidateId = options.reusePlaceholderMessageId;
            const [reuseErr] = await to(
                runApiCall(chatId, () =>
                    api.editMessageText(chatId, candidateId, initialStatus, {
                        reply_markup: stopButton,
                    })
                )
            );
            if (reuseErr === null) {
                reusedId = candidateId;
            }
        }

        if (reusedId !== undefined) {
            processingMsgId = reusedId;
            if (!firstMessageId) {
                firstMessageId = reusedId;
            }
        } else {
            // Send new processing message with stop button. The first message
            // follows the transport: an interactive reply stays strict, so a
            // question withdrawn before it went out gets no model call. Later
            // sends use followUpReplyParametersOf.
            const replyParameters = replyParametersOf(transport);
            const sendResult = await to(
                runApiCall(chatId, () =>
                    transport.sendInitialMessage !== undefined
                        ? transport.sendInitialMessage(initialStatus, {
                              ...(replyParameters === undefined
                                  ? {}
                                  : { reply_parameters: replyParameters }),
                              reply_markup: stopButton,
                          })
                        : api.sendMessage(chatId, initialStatus, {
                              ...(replyParameters === undefined
                                  ? {}
                                  : { reply_parameters: replyParameters }),
                              ...threadOptionOf(transport),
                              reply_markup: stopButton,
                          })
                )
            );

            if (isErr(sendResult)) {
                console.error('[bot-message-service] Failed to create processing message:', sendResult[0]);
                options.onPlaceholderError?.(sendResult[0]);
                return null;
            }

            processingMsgId = sendResult[1].message_id;
            if (!firstMessageId) {
                firstMessageId = processingMsgId;
            }
        }
    }

    const streamController = createStreamController();

    // Get existing version count if retry
    let versionCount = 0;
    const dbLookupId = options.dbAnchorMessageId ?? options.existingFirstMessageId;
    if (options.isRetry && dbLookupId) {
        const existing = await getBotResponse(chatId, dbLookupId);
        if (existing) {
            versionCount = existing.getVersions().length;
        }
    }

    // At this point firstMessageId is always set (either from options or new message)
    const resolvedFirstMessageId = firstMessageId ?? processingMsgId;
    const sessionKey = getSessionKey(chatId, resolvedFirstMessageId);
    const removeFromActive = (): void => {
        activeSessions.delete(sessionKey);
    };

    // Create session object
    const session: BotMessageSession = {
        chatId,
        userMessageId,
        ...(options.replyToMessageId === undefined
            ? {}
            : { replyToMessageId: options.replyToMessageId }),
        firstMessageId: resolvedFirstMessageId,
        commandType: options.commandType ?? 'chat',
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        ...(options.conversationRootIds === undefined
            ? {}
            : { conversationRootIds: options.conversationRootIds }),
        model: options.model,
        messageIds: [processingMsgId],
        currentMessageId: processingMsgId,
        textBuffer: '',
        thinkingBuffer: '',
        producedImages: [],
        deliveredImages: [],
        groundingData: [],
        agentStats: undefined,
        streamController,
        isRetry: options.isRetry ?? false,
        versionCount,
        isFinalized: false,
        api,
        metrics,
        statusLine: null,

        finalize: async (opts?: FinalizeOptions) => finalizeSession(session, opts, removeFromActive),
        handleError: async (error: Error) => handleSessionError(session, error, removeFromActive),
        stop: async () => stopSession(session),
    };

    // Store in active sessions
    activeSessions.set(sessionKey, session);
    emitReplyLifecycleEvent({
        chatId,
        firstMessageId: resolvedFirstMessageId,
        rootId: session.rootId ?? null,
        model: session.model,
        phase: 'preparing',
        statusLine: null,
        finished: false,
    });
    emitOpsStatusEvent({
        kind: 'active_replies',
        summary: `started ${chatId}:${resolvedFirstMessageId} (active=${activeSessions.size})`,
    });

    // Another trigger may assemble its context while this reply streams: mark
    // both the user message (when real, > 0) as answered and the reply itself
    // as still being written, so a context that includes either can say so.
    if (userMessageId > 0) {
        registerReplyInFlight(chatId, userMessageId);
    }
    registerBotReplyInFlight(chatId, resolvedFirstMessageId);

    // The delivery ledger: the reply's first message is its body's first segment.
    // A retry reusing the message books it again; a media-only retry's new
    // placeholder hangs on the anchored reply (firstMessageId is the anchor).
    await bookReplyPart(chatId, resolvedFirstMessageId, processingMsgId, 'body', 1);

    // Initialize database record for new response (not retry)
    if (!options.isRetry) {
        const metadata: ResponseMetadata = {
            model: options.model,
            hasImage: false,
            commandType: options.commandType,
        };
        await createBotResponse(chatId, resolvedFirstMessageId, userMessageId, metadata);
    } else {
        // Update button state to processing for retry
        const response = await getBotResponse(chatId, resolvedFirstMessageId);
        if (response) {
            response.buttonState = ButtonState.PROCESSING;
            await response.save();
        }
    }

    return session;
};

/**
 * Create a new bot message session from an inbound grammY Context.
 */
export const createSession = async (
    ctx: Context,
    userMessageId: number,
    options: CreateSessionOptions
): Promise<BotMessageSession | null> => {
    const transport = replyTransportFromContext(ctx, { replyToMessageId: userMessageId });
    if (transport === null) return null;
    return createSessionFromTransport(transport, userMessageId, options);
};

/**
 * Stop an active response
 */
export const stopResponse = async (chatId: number, firstMessageId: number): Promise<boolean> => {
    const session = getActiveSession(chatId, firstMessageId);
    if (!session) return false;

    await session.stop();
    return true;
};
