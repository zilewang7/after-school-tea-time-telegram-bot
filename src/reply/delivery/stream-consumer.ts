/**
 * Stream consumer for AI responses: folds chunks into ResponseState, drives
 * live Telegram message edits, continuation splits, thinking links, and heartbeats.
 */
import { match } from 'ts-pattern';
import { concatMessages, renderMarkdown, type RenderedMessage } from 'telegram-md-entities';
import { sniffMediaMime } from '../../ai/image-generation/image-mime.js';
import type {
    ActiveToolCommentary,
    AIResponse,
    ResponseState,
    StreamChunk,
    ToolStatus,
} from '../../ai/types.js';
import { touchProcessingBotResponse } from '../../db/queries/bot-response-heartbeat.js';
import {
    appendLiveThinking,
    beginThinkingLink,
    thinkingLinkEnabled,
    type ThinkingLinkRef,
} from '../../panel/thinking/thinking-link-service.js';
import { liveThinkingKeyOf, type BotMessageSession } from '../../services/index.js';
import { emitReplyLifecycleEvent } from '../../services/panel-event-bus.js';
import { noteStreamChunk } from '../../services/reply-metrics-draft.js';
import { registerBodyReplyPart, registerReplyPart } from '../../services/reply-part-registry.js';
import {
    CONTINUATION_PLACEHOLDER,
    formatCommentaryStatusText,
    formatReasoningTruncatedNotice,
    formatToolWithCommentaryStatusText,
} from '../../shared/reply-copy.js';
import type { ProducedReplyImage } from '../../shared/reply-media.js';
import { isErr, to } from '../../shared/result.js';
import { THINKING_MAX_CHARS, THINKING_TRUNCATION_MARK } from '../../shared/thinking-limits.js';
import {
    registerBotReplyInFlight,
    registerContinuation,
    registerReplyInFlight,
} from '../../state.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import {
    linkifyContextNumbers,
    type ContextLinkResolver,
} from '../../telegram/formatters/context-links.js';
import {
    STREAMING_MAX_ENTITIES,
    STREAMING_MAX_LENGTH,
} from '../../telegram/formatters/message-budget.js';
import { renderThinkingQuote } from '../../telegram/formatters/quoted-render.js';
import { stripInlineMarkersForDisplay } from '../../telegram/formatters/rich-inline-media/scan.js';
import { buildRichStreamingFrame } from '../../telegram/formatters/rich-reply-body.js';
import { splitAtLastNewline, splitRawByFits } from '../../telegram/formatters/smart-splitter.js';
import {
    formatThinkingForStreaming,
    formatThinkingPreviewForLink,
    thinkingOverflowsMessage,
} from '../../telegram/formatters/thinking-display.js';
import {
    renderThinkingLinkMessage,
    renderThinkingLinkStreaming,
    thinkingLinkPreviewOptions,
    thinkingLinkSummaryOf,
} from '../../telegram/formatters/thinking-link.js';
import {
    createStreamingEditor,
    followUpReplyParametersOf,
    threadOptionOf,
} from '../../telegram/index.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import { createContextLabelStripper } from '../context-label.js';
import { createReplayTracker } from '../resume/replay-tracker.js';
import { demoteToEntities, RICH_MAX_SOURCE_LENGTH } from '../rich-delivery.js';
import {
    contextLinkResolverFor,
    demoteOnRefusedFrame,
    hasActiveInterjectionSplit,
    isContinuationMessage,
    type ChatContext,
} from './chat-context.js';
import {
    cleanReplyBody,
    extractModelParts,
    extractRawOutputText,
} from './reply-delivery-plan.js';
import { emptyResponseState, resolveReplyBuffers, responseFromState } from './response-from-state.js';

/** Streaming budget; the final layout re-renders per message (TELEGRAM_MAX_LENGTH) */
const MESSAGE_LENGTH_LIMIT = STREAMING_MAX_LENGTH;
/** Per-message entity budget during streaming (server cap is ~100; the
 *  final pass re-renders per message so a little headroom is enough) */
const MESSAGE_ENTITY_LIMIT = STREAMING_MAX_ENTITIES;
const THINKING_BUFFER_LIMIT = 10000;
/** Link-mode trigger: the rendered thinking reaches the message budget minus the
 *  status-line headroom, exactly where the legacy split switch fires */
const THINKING_LINK_LENGTH_TRIGGER = MESSAGE_LENGTH_LIMIT - 50;
/** Below this remaining budget, move the whole text to the continuation
 *  instead of squeezing a tiny tail that would be chopped mid-sentence */
const MIN_TAIL_TEXT_BUDGET = 500;
/**
 * How much of the full thinking the link-mode preview reads from. Link mode
 * never splits the message, so the display buffer does reach its flood cap and
 * turns into its omission placeholder; the preview must show the real CoT tail
 * instead, and only the last two sections are rendered out of this window.
 */
const LINK_PREVIEW_TAIL_CHARS = 4000;

/**
 * Process stream chunk and update state.
 * Exported for the offline tests, which pin the label stripping to this seam.
 */
const archiveActiveCommentary = (state: ResponseState): readonly string[] | undefined => {
    const active = state.activeCommentary;
    if (active === undefined || active.text.trim() === '') return state.toolCommentary;
    return [...(state.toolCommentary ?? []), active.text];
};

const commentaryToolStatusOf = (
    raw: string,
    current: ToolStatus | undefined
): ToolStatus | undefined => {
    const text = formatCommentaryStatusText(raw);
    if (text === undefined) return current;
    if (current !== undefined && current.text === text && current.chatAction === 'typing') {
        return current;
    }
    return { text, chatAction: 'typing' };
};

const toolStatusWithCommentaryOf = (
    status: ToolStatus,
    active: ActiveToolCommentary | undefined
): ToolStatus => {
    if (active === undefined) return status;
    const text = formatToolWithCommentaryStatusText(status.text, active.text);
    return text === status.text ? status : { ...status, text };
};

export const processChunk = (
    chunk: StreamChunk,
    state: ResponseState,
    stripLeadingLabel: (chunk: string) => string
): ResponseState => {
    return match(chunk)
        .with({ type: 'text' }, ({ content }) => {
            // Drops a `[#N]` label the model copied from its own history; a
            // no-op for every reply that doesn't start with one
            const appended = stripLeadingLabel(content ?? '');
            // Once visible body text starts, any progress commentary currently on
            // the status line leaves the status bar and archives to the CoT tail.
            const leavingCommentary = appended !== '' && state.activeCommentary !== undefined;
            return {
                ...state,
                textBuffer: state.textBuffer + appended,
                fullText: state.fullText + appended,
                ...(leavingCommentary
                    ? {
                          toolCommentary: archiveActiveCommentary(state),
                          activeCommentary: undefined,
                          toolStatus: undefined,
                      }
                    : {}),
            };
        })
        .with({ type: 'thinking' }, ({ content }) => {
            const appended = content ?? '';
            let newThinkingBuffer = state.thinkingBuffer + appended;
            let truncatedChars = state.thinkingTruncatedChars;

            // Display buffer: bounded so a long CoT cannot flood the message
            if (newThinkingBuffer.length > THINKING_BUFFER_LIMIT) {
                truncatedChars += newThinkingBuffer.length;
                newThinkingBuffer = formatReasoningTruncatedNotice(truncatedChars);
            }

            // Full buffer: what the version stores and the thinking page reads.
            // Once the cap is hit, the truncation mark is appended and the rest
            // is dropped (the same cap the live stream keeps).
            let newFullThinking = state.fullThinking;
            if (newFullThinking.length < THINKING_MAX_CHARS) {
                newFullThinking += appended;
                if (newFullThinking.length > THINKING_MAX_CHARS) {
                    newFullThinking =
                        newFullThinking.slice(0, THINKING_MAX_CHARS) + THINKING_TRUNCATION_MARK;
                }
            }

            return {
                ...state,
                thinkingBuffer: newThinkingBuffer,
                fullThinking: newFullThinking,
                thinkingTruncatedChars: truncatedChars,
            };
        })
        .with({ type: 'image' }, ({ imageData, imageCaption, imageSpoiler, imageAsSticker }) => ({
            ...state,
            images: imageData ? [...state.images, imageData] : state.images,
            // One caption per picture, same order; a picture without one keeps an
            // undefined slot so the two lists stay aligned
            imageCaptions: imageData
                ? [...(state.imageCaptions ?? []), imageCaption]
                : state.imageCaptions,
            imageSpoilers: imageData
                ? [...(state.imageSpoilers ?? []), imageSpoiler === true ? true : undefined]
                : state.imageSpoilers,
            imageAsStickers: imageData
                ? [...(state.imageAsStickers ?? []), imageAsSticker === true ? true : undefined]
                : state.imageAsStickers,
            // Only the first image is delivered, so only its caption is kept here
            imageCaption:
                imageData && state.images.length === 0 ? imageCaption : state.imageCaption,
        }))
        .with({ type: 'sticker' }, ({ sticker }) => ({
            ...state,
            // One sticker per reply; a second call is ignored (the tool rejects it too)
            stickers:
                sticker && state.stickers.length === 0 ? [...state.stickers, sticker] : state.stickers,
        }))
        .with({ type: 'file' }, ({ file }) => ({
            ...state,
            // One file per reply: a later call carries the whole content, so it wins
            files: file ? [file] : state.files,
        }))
        .with({ type: 'widget' }, ({ widget }) => ({
            ...state,
            // One widget per reply: the last prepared card wins
            widgets: widget ? [widget] : state.widgets,
        }))
        .with({ type: 'grounding' }, ({ groundingMetadata }) => ({
            ...state,
            groundingData: groundingMetadata
                ? [...state.groundingData, groundingMetadata]
                : state.groundingData,
        }))
        // Status chunks drive the status line and the progress-commentary lifecycle:
        // - `commentary`: live progress note shown as the status line (`emoji + …`);
        //   same id updates in place, a new id archives the previous note to CoT tail.
        // - `foldRoundText`: fallback when a relay strips `phase: 'commentary'`,
        //   promoting the round's text to the active status-line commentary.
        // - tool status (`status !== undefined`): keeps active commentary visible alongside
        //   the tool label so short/folded commentary isn't coalesced away before Telegram
        //   renders it; clearing (`status === undefined`) archives commentary to the CoT tail.
        .with({ type: 'status' }, ({ status, commentary, foldRoundText }) => {
            if (commentary !== undefined) {
                const sameActive = state.activeCommentary?.id === commentary.id;
                const nextArchived = sameActive
                    ? state.toolCommentary
                    : archiveActiveCommentary(state);
                return {
                    ...state,
                    toolCommentary: nextArchived,
                    activeCommentary: commentary,
                    toolStatus: commentaryToolStatusOf(commentary.text, state.toolStatus),
                };
            }
            if (foldRoundText === true) {
                const shouldStash =
                    state.textBuffer.trim() !== '' && state.fullText === state.textBuffer;
                if (shouldStash) {
                    const archivedBefore = archiveActiveCommentary(state);
                    const promoted: ActiveToolCommentary = {
                        id: `fold:${archivedBefore?.length ?? 0}`,
                        text: state.textBuffer,
                    };
                    return {
                        ...state,
                        textBuffer: '',
                        fullText: '',
                        toolCommentary: archivedBefore,
                        activeCommentary: promoted,
                        toolStatus:
                            status !== undefined
                                ? toolStatusWithCommentaryOf(status, promoted)
                                : commentaryToolStatusOf(promoted.text, state.toolStatus),
                    };
                }
                if (status !== undefined) {
                    return {
                        ...state,
                        toolStatus: toolStatusWithCommentaryOf(status, state.activeCommentary),
                    };
                }
                return state;
            }
            if (status !== undefined) {
                return {
                    ...state,
                    toolStatus: toolStatusWithCommentaryOf(status, state.activeCommentary),
                };
            }
            return {
                ...state,
                toolCommentary: archiveActiveCommentary(state),
                activeCommentary: undefined,
                toolStatus: undefined,
            };
        })
        .with({ type: 'done' }, ({ rawResponse, agentStats }) => {
            const rawFinalText = extractRawOutputText(rawResponse);
            // This text bypassed the streaming stripper, so clean it here too
            const finalOutputText =
                rawFinalText !== undefined ? cleanReplyBody(rawFinalText) : undefined;
            const canSafelyReplaceBufferedText =
                finalOutputText !== undefined && state.fullText === state.textBuffer;

            const nextState: ResponseState = {
                ...state,
                textBuffer: canSafelyReplaceBufferedText ? finalOutputText : state.textBuffer,
                fullText: canSafelyReplaceBufferedText ? finalOutputText : state.fullText,
                toolCommentary: archiveActiveCommentary(state),
                activeCommentary: undefined,
                toolStatus: undefined,
            };
            const resolved = resolveReplyBuffers(nextState);
            let finalFullThinking = resolved.fullThinking;
            if (finalFullThinking.length > THINKING_MAX_CHARS) {
                finalFullThinking =
                    finalFullThinking.slice(0, THINKING_MAX_CHARS) + THINKING_TRUNCATION_MARK;
            }
            return {
                ...nextState,
                agentStats: agentStats ?? state.agentStats,
                textBuffer: resolved.textBuffer,
                fullText: resolved.fullText,
                thinkingBuffer: resolved.thinkingBuffer,
                fullThinking: finalFullThinking,
                toolCommentary: undefined,
                activeCommentary: undefined,
                isDone: true,
                modelParts: extractModelParts(rawResponse),
                rawResponse,
            };
        })
        .exhaustive();
};

/** The real tail of the thinking, cut at a paragraph boundary */
const linkPreviewTailOf = (state: ResponseState): string => {
    if (state.fullThinking.length <= LINK_PREVIEW_TAIL_CHARS) return state.fullThinking;
    const tail = state.fullThinking.slice(-LINK_PREVIEW_TAIL_CHARS);
    const start = tail.indexOf('\n\n');
    return start === -1 ? tail : tail.slice(start + 2);
};

/**
 * Format current state for display (without status text - handled by
 * StreamingEditor). While processing, markdown renders in streaming mode
 * (unclosed constructs show as their intended formatting) and thinking shows
 * as a rolling preview (older segments collapse while streaming); the final
 * pass renders strict and collapses thinking entirely.
 */
const formatStateForDisplay = (
    state: ResponseState,
    isProcessing: boolean,
    resolveContextLink?: ContextLinkResolver,
    thinkingLink?: ThinkingLinkRef,
    suppressThinking = false,
    inlineImagesEnabled = false
): RenderedMessage => {
    const view = resolveReplyBuffers(state);
    // Link mode: the CoT lives behind the link, so the message only shows the
    // fixed-height link + last-two-sections preview instead of a quote
    if (thinkingLink !== undefined && !view.textBuffer) {
        return linkifyContextNumbers(
            renderThinkingLinkStreaming(
                thinkingLink,
                formatThinkingPreviewForLink(linkPreviewTailOf({ ...state, ...view }))
            ),
            resolveContextLink
        );
    }

    const parts: (RenderedMessage | string)[] = [];

    if (view.thinkingBuffer && !suppressThinking) {
        parts.push(
            isProcessing
                ? formatThinkingForStreaming(view.thinkingBuffer, {
                      answerStarted: Boolean(view.textBuffer),
                  })
                : renderThinkingQuote(view.thinkingBuffer, { expandable: true })
        );
        if (view.textBuffer) {
            parts.push('\n');
        }
    }

    if (view.textBuffer) {
        // The whole text is cleaned here, not just the opening: a label the
        // model dropped further down must not show up mid-stream and then
        // disappear in the final edit. Inline picture markers are hidden the
        // same way (a demoted reply shows the text, never a half-written ref).
        const displayText = inlineImagesEnabled
            ? stripInlineMarkersForDisplay(view.textBuffer, { embed: true })
            : view.textBuffer;
        parts.push(renderMarkdown(cleanReplyBody(displayText), { streaming: isProcessing }));
    }

    // Linkified here, before the caller measures length/entities, so the
    // continuation split sees the same entity count the message will carry
    return linkifyContextNumbers(concatMessages(...parts), resolveContextLink);
};

/**
 * Finalize current message during streaming (before switching to continuation)
 * Note: Database save is handled by session.finalize() at the end
 */
const finalizeCurrentMessage = async (
    chatContext: ChatContext,
    state: ResponseState
): Promise<void> => {
    const { editor } = chatContext;

    // Stop the editor first to prevent any race conditions with idle updates
    editor.stop();

    // Format final content (with collapse if needed)
    const finalContent = formatStateForDisplay(
        state,
        false,
        contextLinkResolverFor(chatContext),
        undefined,
        isContinuationMessage(chatContext),
        chatContext.inlineImagesEnabled
    );

    // Update message with final content (no status text - isFinal)
    await editor.updateContent(finalContent.text, {
        entities: finalContent.entities,
        isFinal: true,
    });
};

/**
 * Create continuation message for long responses.
 * Returns the new message ID.
 */
const createContinuationMessage = async (chatContext: ChatContext): Promise<number | null> => {
    const { transport, chatId, session } = chatContext;

    // Build processing button for continuation
    const buttons = buildResponseButtons(chatContext.currentButtonState);

    // Create new processing message with button
    // Use a simple status placeholder - StreamingEditor will manage actual status.
    // The reply is already under way: a question deleted meanwhile must not
    // cut it off here.
    const replyParameters = followUpReplyParametersOf(transport);
    const sendResult = await to(
        runApiCall(chatId, () =>
            transport.api.sendMessage(chatId, CONTINUATION_PLACEHOLDER, {
                ...(replyParameters === undefined ? {} : { reply_parameters: replyParameters }),
                ...threadOptionOf(transport),
                reply_markup: buttons,
            })
        )
    );

    if (isErr(sendResult)) {
        console.error('[response-handler] Failed to create continuation message:', sendResult[0]);
        return null;
    }

    const newMessage = sendResult[1];
    session.messageIds.push(newMessage.message_id);
    // The continuation is the reply's last message from now on: terminal buttons
    // (retry / version switch) and the stored `currentMessageId` belong to it,
    // not to the message that just closed
    session.currentMessageId = newMessage.message_id;
    registerContinuation(chatId, newMessage.message_id, session.firstMessageId);
    // A new body segment: the ledger numbers it after the body rows so far
    await registerBodyReplyPart(chatId, session.firstMessageId, newMessage.message_id);

    // Create new StreamingEditor for the continuation message
    const newEditor = createStreamingEditor({
        api: transport.api,
        chatId,
        messageId: newMessage.message_id,
        idleInterval: 2500,
        initialContent: CONTINUATION_PLACEHOLDER,
        getButtons: () => {
            // Stop idle updates when finalized or stream aborted (stop button)
            if (chatContext.isFinalized || session.streamController.isAborted()) {
                return undefined;
            }
            return buildResponseButtons(chatContext.currentButtonState);
        },
        onRichRejected: demoteOnRefusedFrame(chatContext),
    });

    // Replace the editor in context
    chatContext.editor = newEditor;

    return newMessage.message_id;
};

/**
 * Display-only: while a tool runs, its status line replaces the spinner word
 * and its chat action replaces "typing"; undefined restores both.
 */
const showToolStatus = (
    chatContext: ChatContext,
    status: ToolStatus | undefined,
    options?: { immediate?: boolean }
): void => {
    chatContext.editor.setStatus(status?.text, options);
    chatContext.typing.setAction(status?.chatAction ?? 'typing');
    // The panel's live status shows the same line
    const nextStatusLine = status?.text ?? null;
    if (chatContext.session.statusLine !== nextStatusLine) {
        chatContext.session.statusLine = nextStatusLine;
        const phase =
            chatContext.session.metrics.requestStartedAt === null
                ? 'preparing'
                : chatContext.session.metrics.firstChunkAt === null
                  ? 'waiting'
                  : 'streaming';
        emitReplyLifecycleEvent({
            chatId: chatContext.session.chatId,
            firstMessageId: chatContext.session.firstMessageId,
            rootId: chatContext.session.rootId ?? null,
            model: chatContext.session.model,
            phase,
            statusLine: nextStatusLine,
            finished: false,
        });
    }
};

/**
 * Where the link-mode decision stands for one chunk: still waiting for the
 * thinking to overflow, active, or no longer possible for this reply.
 */
type ThinkingLinkActivation = 'waiting' | 'active' | 'failed';

/**
 * Activate link mode when the thinking alone already fills a message: create
 * (or reuse) the version's link and remember it on the session. A disabled
 * switch is filtered by the caller; a failed row keeps the legacy split path.
 */
const activateThinkingLink = async (
    chatContext: ChatContext,
    state: ResponseState,
    resolveContextLink?: ContextLinkResolver
): Promise<ThinkingLinkActivation> => {
    const { chatId, session } = chatContext;
    // The display buffer loses its tail past its own limit; measure the full
    // thinking then, so a single big chunk cannot hide the overflow
    const measured = state.thinkingTruncatedChars > 0 ? state.fullThinking : state.thinkingBuffer;
    if (
        !thinkingOverflowsMessage(
            measured,
            { maxLength: THINKING_LINK_LENGTH_TRIGGER, maxEntities: MESSAGE_ENTITY_LIMIT },
            resolveContextLink
        )
    ) {
        return 'waiting';
    }

    const ref = await beginThinkingLink({
        chatId,
        firstMessageId: session.firstMessageId,
        versionId: session.versionCount + 1,
        model: session.model,
    });
    if (ref === null) {
        console.warn('[thinking-link] link creation failed, keeping the legacy thinking split');
        return 'failed';
    }

    session.thinkingLink = { ...ref, key: liveThinkingKeyOf(session), emitted: false };
    console.log(
        `[thinking-link] active chat=${chatId} first=${session.firstMessageId} version=${session.versionCount + 1}`
    );
    return 'active';
};

/**
 * The thinking is done: finalize the streaming message as the link plus the
 * italic line about the CoT it hides (its preview card included, no
 * reply_markup so the stop button goes away), then open the continuation the
 * body streams into.
 */
const emitThinkingLink = async (
    chatContext: ChatContext,
    shownToolStatus: ToolStatus | undefined,
    thinking: string
): Promise<boolean> => {
    const link = chatContext.session.thinkingLink;
    if (link === undefined) return false;

    const { editor } = chatContext;
    // The message this edit turns into the link; the final layout keeps it
    // untouched and treats everything after it as the body
    const linkMessageId = editor.getIds().messageId;
    // Stop the spinner before the final edit and drop the queued streaming state
    editor.stop();
    const message = renderThinkingLinkMessage(link, thinkingLinkSummaryOf(thinking) ?? undefined);
    const delivered = await editor.updateContent(message.text, {
        entities: message.entities,
        linkPreviewOptions: thinkingLinkPreviewOptions(link),
        isFinal: true,
    });
    if (!delivered) {
        console.warn('[thinking-link] the link message edit did not go through');
    }
    // From here on the reply's first message is the CoT link: the ledger says
    // what a reaction on it landed on, and the body restarting in the
    // continuation begins at segment 1 (booked before it is appended).
    await registerReplyPart({
        chatId: chatContext.chatId,
        canonicalMessageId: chatContext.session.firstMessageId,
        messageId: linkMessageId,
        part: 'cot-link',
        partIndex: null,
    });

    const continuationId = await createContinuationMessage(chatContext);
    if (continuationId === null) {
        // The link message is already final; the legacy final delivery still
        // replays the body, so the reply is not lost
        console.error(
            '[thinking-link] continuation message failed; the link stays the first message'
        );
        return false;
    }

    link.emitted = true;
    // A running tool's status line follows the body to the new message
    chatContext.editor.setStatus(shownToolStatus?.text);
    console.log(
        `[thinking-link] emitted chat=${chatContext.chatId} first=${chatContext.session.firstMessageId}`
    );
    return true;
};

/** Gap between two heartbeats of a reply being generated */
export const REPLY_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * The heartbeat of a reply that is still streaming; call it on every chunk.
 *
 * A reply can run far longer than the in-flight marks live (10 minutes) or
 * than `deploy:check` trusts a processing row (25 minutes). At most once per
 * interval it renews both marks and moves the row's updatedAt forward. A
 * finalized session is left alone, or a finished reply would be marked as
 * generating again. The row update is not awaited: a failed one only logs.
 * Exported for the offline tests, which drive it with their own clock.
 */
export const createReplyHeartbeat = (
    session: BotMessageSession,
    now: () => number = Date.now
): (() => void) => {
    let lastBeatAt = now();
    return () => {
        const beatAt = now();
        if (beatAt - lastBeatAt <= REPLY_HEARTBEAT_INTERVAL_MS) return;
        lastBeatAt = beatAt;
        if (session.isFinalized) return;

        registerReplyInFlight(session.chatId, session.userMessageId);
        // The first message is not in messageIds when a retry re-sent it
        for (const messageId of new Set([session.firstMessageId, ...session.messageIds])) {
            registerBotReplyInFlight(session.chatId, messageId);
        }
        void touchProcessingBotResponse(session.chatId, session.firstMessageId).catch(
            (error: unknown) => {
                console.warn('[response-handler] heartbeat could not touch the reply row:', error);
            }
        );
    };
};

interface OverflowSplit {
    readonly thinkingToSend: string;
    readonly remainingThinking: string;
    readonly textToSend: string;
    readonly remainingText: string;
}

/** Partition current display buffers when streaming exceeds message length or entity budget */
const splitOverflowingDisplay = (
    state: ResponseState,
    resolveContextLink: ContextLinkResolver | undefined
): OverflowSplit => {
    let thinkingToSend = state.thinkingBuffer;
    let remainingThinking = '';
    let textToSend = state.textBuffer;
    let remainingText = '';

    // Renderer used for thinking in the streaming (processing) view.
    // Linkified like the real display, so the measurements below match
    // the entity count the message actually carries.
    const renderThinkingForStreaming = (thinking: string): RenderedMessage =>
        linkifyContextNumbers(
            formatThinkingForStreaming(thinking, {
                answerStarted: Boolean(state.textBuffer),
            }),
            resolveContextLink
        );

    const thinkingRendered = state.thinkingBuffer
        ? renderThinkingForStreaming(state.thinkingBuffer)
        : concatMessages();

    // Case 1: Thinking alone can't fit in one message
    if (
        thinkingRendered.text.length >= MESSAGE_LENGTH_LIMIT ||
        thinkingRendered.entities.length >= MESSAGE_ENTITY_LIMIT
    ) {
        console.log('[response-handler] Thinking itself exceeds limit, splitting thinking...');
        // Exact-measure split: keeps everything already displayed
        const { currentPart, remaining } = splitRawByFits(state.thinkingBuffer, (prefix) => {
            const measured = renderThinkingForStreaming(prefix);
            return (
                measured.text.length <= MESSAGE_LENGTH_LIMIT &&
                measured.entities.length <= MESSAGE_ENTITY_LIMIT
            );
        });
        thinkingToSend = currentPart;
        remainingThinking = remaining;
        textToSend = ''; // Can't send any text in this message
        remainingText = state.textBuffer; // Keep all text for next message
        return { thinkingToSend, remainingThinking, textToSend, remainingText };
    }

    // Case 2: Thinking fits, but thinking + text is too long
    const newlineSpace = state.thinkingBuffer ? 1 : 0; // Newline between thinking and text
    const availableSpace = MESSAGE_LENGTH_LIMIT - thinkingRendered.text.length - newlineSpace;
    const availableEntities = MESSAGE_ENTITY_LIMIT - thinkingRendered.entities.length;
    const textFits = (prefix: string): boolean => {
        const measured = linkifyContextNumbers(
            renderMarkdown(prefix, { streaming: true }),
            resolveContextLink
        );
        return (
            measured.text.length <= availableSpace && measured.entities.length <= availableEntities
        );
    };

    if (state.textBuffer) {
        if (availableSpace < MIN_TAIL_TEXT_BUDGET) {
            // Thinking ate the budget: don't close this message with
            // a tiny text tail (even one that currently fits) —
            // start the text cleanly in the next message
            textToSend = '';
            remainingText = state.textBuffer;
        } else if (!textFits(state.textBuffer)) {
            // Exact-measure split, preferring paragraph/newline boundaries
            const { currentPart, remaining } = splitRawByFits(state.textBuffer, textFits);
            textToSend = currentPart;
            remainingText = remaining;
        } else {
            // Text fits, but the message is closing mid-stream: end
            // it at a paragraph/newline instead of wherever the last
            // stream chunk happened to land
            const { currentPart, remaining } = splitAtLastNewline(
                state.textBuffer,
                Math.floor(state.textBuffer.length / 4)
            );
            // Without thinking to carry the message, keep everything
            // rather than finalizing a near-empty message
            if (currentPart || state.thinkingBuffer) {
                textToSend = currentPart;
                remainingText = remaining;
            }
        }
    } else if (state.thinkingBuffer) {
        // Thinking-only message closing mid-stream: same rule, end
        // at a line boundary (keep whole when none qualifies)
        const { currentPart, remaining } = splitAtLastNewline(
            state.thinkingBuffer,
            Math.floor(state.thinkingBuffer.length / 4)
        );
        if (currentPart) {
            thinkingToSend = currentPart;
            remainingThinking = remaining;
        }
    }

    return { thinkingToSend, remainingThinking, textToSend, remainingText };
};

/**
 * Process AI stream and update message in real-time
 */
export const processStream = async (
    stream: AsyncIterable<StreamChunk>,
    chatContext: ChatContext,
    updateInterval: number = 500
): Promise<AIResponse> => {
    const { session } = chatContext;

    let state: ResponseState = emptyResponseState();

    let lastUpdateTime = Date.now();

    // The numbering is already published (buildContext ran before the stream)
    const resolveContextLink = contextLinkResolverFor(chatContext);
    // Per-stream, because the label can arrive split across the first chunks
    const stripLeadingLabel = createContextLabelStripper();
    // The tool status on screen; never synced to the session, so never stored
    let shownToolStatus: ToolStatus | undefined;
    let syncedProducedImagesRef: readonly Buffer[] = state.images;
    // Link mode is decided once per stream: the switch, the live-thinking key,
    // and whether an attempt already failed (then the legacy path owns the reply)
    const linkFeatureOn = thinkingLinkEnabled();
    const attemptKey = liveThinkingKeyOf(session);
    let linkActivationFailed = false;
    let linkEmitAttempted = false;
    const heartbeat = createReplyHeartbeat(session);
    const replay = createReplayTracker();
    const REPLY_PROGRESS_HEARTBEAT_MS = 10_000;
    let lastReplyProgressEmitMs = 0;

    for await (const chunk of stream) {
        // A resume first replays what the interrupted version showed. Those
        // chunks are processed like new ones, but a stop waits for the first
        // new chunk: the stopped version then holds the whole replay, and the
        // attachments at the end of it still go out.
        const replayed = chunk.replay === true;
        if (replayed) replay.note();
        else replay.end();

        // Check if stream was aborted (user clicked stop)
        if (!replayed && session.streamController.isAborted()) {
            console.log('[response-handler] Stream aborted by user');
            break;
        }

        // Any chunk counts, a status line included: a reply waiting on a
        // retry still shows that it is alive
        heartbeat();

        // First-chunk time and raw thinking length for the reply metrics
        const hadFirstChunk = session.metrics.firstChunkAt !== null;
        noteStreamChunk(session.metrics, chunk);
        const nowMs = Date.now();
        if (
            (!hadFirstChunk && session.metrics.firstChunkAt !== null) ||
            (session.metrics.firstChunkAt !== null && nowMs - lastReplyProgressEmitMs >= REPLY_PROGRESS_HEARTBEAT_MS)
        ) {
            lastReplyProgressEmitMs = nowMs;
            emitReplyLifecycleEvent({
                chatId: session.chatId,
                firstMessageId: session.firstMessageId,
                rootId: session.rootId ?? null,
                model: session.model,
                phase: 'streaming',
                statusLine: session.statusLine,
                finished: false,
            });
        }

        const prevFullThinking = state.fullThinking;
        const hadActiveCommentary = state.activeCommentary !== undefined;
        state = processChunk(chunk, state, stripLeadingLabel);
        // The full thinking goes to the in-memory stream from the very first
        // chunk: the page can be open before the version (and token) exists
        if (linkFeatureOn && state.fullThinking.length > prevFullThinking.length) {
            appendLiveThinking(attemptKey, state.fullThinking.slice(prevFullThinking.length));
        }
        const toolStatusChanged = state.toolStatus !== shownToolStatus;
        if (toolStatusChanged) {
            const clearingCommentary =
                chunk.type === 'text' &&
                hadActiveCommentary &&
                state.activeCommentary === undefined &&
                state.toolStatus === undefined;
            shownToolStatus = state.toolStatus;
            showToolStatus(
                chatContext,
                shownToolStatus,
                clearingCommentary ? { immediate: true } : undefined
            );
        }

        // Sync complete text to session buffers before any streaming UI decision
        const resolvedForSession = resolveReplyBuffers(state);
        session.textBuffer = resolvedForSession.fullText;
        session.thinkingBuffer = resolvedForSession.fullThinking;
        if (state.images !== syncedProducedImagesRef) {
            syncedProducedImagesRef = state.images;
            session.producedImages = state.images.map((data, index): ProducedReplyImage => {
                const caption = state.imageCaptions?.[index];
                const spoiler = state.imageSpoilers?.[index] === true;
                const asSticker = state.imageAsStickers?.[index] === true;
                return {
                    data,
                    mimeType: sniffMediaMime(data) ?? 'image/png',
                    ...(caption === undefined ? {} : { caption }),
                    ...(spoiler ? { spoiler: true } : {}),
                    ...(asSticker ? { asSticker: true } : {}),
                };
            });
        }
        session.groundingData = state.groundingData;
        session.agentStats = state.agentStats;

        // Update current state for idle updates
        chatContext.currentState = state;

        // Stream finished: let sendFinalResponse render the final layout directly
        // instead of creating a transient continuation or extra streaming edit
        if (state.isDone) continue;

        const hasVisibleBody = state.textBuffer.trim() !== '';
        const deferContinuations = hasActiveInterjectionSplit(session);

        // Link mode: the thinking itself fills a whole message when the answer
        // has not started yet (the legacy split keeps owning the started case)
        if (
            session.thinkingLink === undefined &&
            !linkActivationFailed &&
            !hasVisibleBody &&
            linkFeatureOn
        ) {
            const activation = await activateThinkingLink(chatContext, state, resolveContextLink);
            if (activation === 'failed') linkActivationFailed = true;
        }

        // Once the link message went out, later thinking only feeds the page and
        // the stored version: it must not reappear in the body message
        if (session.thinkingLink?.emitted === true && state.thinkingBuffer !== '') {
            state = { ...state, thinkingBuffer: '' };
        }

        // The first visible body chunk finalizes the message as the link and continues
        // in a new one, unless final delivery will replace everything at the bottom for
        // an active interjection. A failed attempt leaves final delivery to replay it.
        if (
            session.thinkingLink !== undefined &&
            !session.thinkingLink.emitted &&
            hasVisibleBody &&
            !linkEmitAttempted &&
            !deferContinuations
        ) {
            linkEmitAttempted = true;
            if (await emitThinkingLink(chatContext, shownToolStatus, state.fullThinking)) {
                state = { ...state, thinkingBuffer: '' };
                // Flush the already-received body onto the new continuation immediately
                lastUpdateTime = 0;
            }
        }

        // When an active interjection defers link emission, keep the preview card only
        // while thinking; once visible body arrives, stream body preview in place
        const suppressThinking =
            isContinuationMessage(chatContext) ||
            (deferContinuations && session.thinkingLink !== undefined && hasVisibleBody);

        // Format current display (without status - StreamingEditor handles it)
        const linkForDisplay =
            session.thinkingLink !== undefined && !session.thinkingLink.emitted && !suppressThinking
                ? session.thinkingLink
                : undefined;

        // A rich reply streams one rich frame per update and never splits; a
        // pending link message stays entities (it needs its preview card). The
        // frame is only built when an update is due. One over the budget
        // demotes the reply here, and the entities code below takes over from
        // this very chunk.
        if (chatContext.delivery === 'rich' && linkForDisplay === undefined) {
            const richUpdateDue =
                (resolvedForSession.textBuffer || resolvedForSession.thinkingBuffer) &&
                (toolStatusChanged || Date.now() - lastUpdateTime > updateInterval);
            if (!richUpdateDue) continue;
            const frame = buildRichStreamingFrame({
                thinking: suppressThinking ? '' : resolvedForSession.thinkingBuffer,
                text: cleanReplyBody(resolvedForSession.textBuffer),
                answerStarted: hasVisibleBody,
                resolveContextLink,
                inlineImagesEnabled: chatContext.inlineImagesEnabled,
            });
            if (frame.length <= RICH_MAX_SOURCE_LENGTH) {
                await chatContext.editor.updateRich(frame, {
                    replyMarkup: buildResponseButtons(chatContext.currentButtonState),
                });
                lastUpdateTime = Date.now();
                continue;
            }
            demoteToEntities(chatContext, 'overflow', frame.length);
        }

        const rendered = formatStateForDisplay(
            state,
            true,
            resolveContextLink,
            linkForDisplay,
            suppressThinking,
            chatContext.inlineImagesEnabled
        );

        // A pending link message is bounded by design: the message-budget split
        // only applies to the legacy shape (and to the body once the link is out)
        const linkPending = linkForDisplay !== undefined;

        // Check if we need to switch to a new message: both budgets matter —
        // some buffer for the status text; entities past ~100 are dropped
        if (
            !linkPending &&
            (rendered.text.length >= MESSAGE_LENGTH_LIMIT - 50 ||
                rendered.entities.length >= MESSAGE_ENTITY_LIMIT)
        ) {
            // Active interjection will deliver fresh bottom messages and delete any
            // streaming continuations, so hold the current preview instead of splitting
            if (deferContinuations) continue;

            const resolvedState: ResponseState = {
                ...state,
                ...resolvedForSession,
                toolCommentary: undefined,
            };
            const { thinkingToSend, remainingThinking, textToSend, remainingText } =
                splitOverflowingDisplay(resolvedState, resolveContextLink);

            // Only open a continuation when there is leftover content to move into it
            if (remainingThinking !== '' || remainingText !== '') {
                console.log('[response-handler] Message budget exceeded, switching to continuation...');
                // Finalize current message with what we can send
                await finalizeCurrentMessage(chatContext, {
                    ...resolvedState,
                    thinkingBuffer: thinkingToSend,
                    textBuffer: textToSend,
                });

                // Create continuation message (also switches editor to new message)
                const newMessageId = await createContinuationMessage(chatContext);
                if (!newMessageId) {
                    // The rest of the answer has nowhere to go. Ending the stream
                    // here would store the cut reply as a finished one (outcome
                    // 'ok'), and during a resume's replay lose the checkpoint too.
                    // As an error the version records the failure and offers 重试,
                    // or "继续" when a checkpoint is at hand.
                    throw new Error(
                        replayed
                            ? 'Failed to create a continuation message while replaying the kept rounds'
                            : 'Failed to create a continuation message'
                    );
                }
                // A running tool's status moves along to the new message
                chatContext.editor.setStatus(shownToolStatus?.text);

                // Update state with remaining content
                state.thinkingBuffer = remainingThinking;
                state.textBuffer = remainingText;
                state.toolCommentary = undefined;

                // Reset last update time
                lastUpdateTime = Date.now();
                continue;
            }
        }

        // Update message periodically. A tool status change flushes at once:
        // the text streamed right before a long tool call must not sit behind
        // the throttle until the tool is done.
        const shouldUpdate =
            (resolvedForSession.textBuffer || resolvedForSession.thinkingBuffer) &&
            (toolStatusChanged || Date.now() - lastUpdateTime > updateInterval);

        if (shouldUpdate) {
            const buttons = buildResponseButtons(chatContext.currentButtonState);
            await chatContext.editor.updateContent(rendered.text, {
                entities: rendered.entities,
                replyMarkup: buttons,
                // The link shape carries the Mini App deep link as a text_link:
                // left alone, Telegram renders its own bot-app card above the
                // text. Pin the fast-page card instead, so the reader sees where
                // the link leads while the CoT is still being generated.
                ...(linkForDisplay === undefined
                    ? {}
                    : { linkPreviewOptions: thinkingLinkPreviewOptions(linkForDisplay) }),
            });
            lastUpdateTime = Date.now();
        }
    }
    // A stream that ended with its replay still logs it
    replay.end();

    // The streaming stripper only guards the opening, so the assembled text is
    // cleaned once more: what the final edit displays, what finalize stores and
    // therefore what the next context reads never carries an imitated label or
    // a raw PerQueryResult citation marker.
    state.textBuffer = cleanReplyBody(state.textBuffer);
    state.fullText = cleanReplyBody(state.fullText);
    session.textBuffer = state.fullText;

    return responseFromState(state);
};
