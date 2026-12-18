/**
 * Terminal reply delivery orchestrator: prepares footers/links/inline media,
 * computes the delivery plan, executes one of the 4 text-delivery branches,
 * sends trailing media, finalizes the session, and applies final buttons.
 */
import { match } from 'ts-pattern';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import type { AIResponse } from '../../ai/types.js';
import { ButtonState, getBotResponse, type BotResponse } from '../../db/index.js';
import { beginSearchLink } from '../../panel/search/search-link-service.js';
import { beginThinkingLink } from '../../panel/thinking/thinking-link-service.js';
import { beginToolLogLink } from '../../panel/tool-log/tool-log-link-service.js';
import {
    persistFailedButtonStateOf,
    type FinalizeOptions,
} from '../../services/bot-message-service.js';
import { liveThinkingKeyOf } from '../../services/index.js';
import { forgetReplyPart } from '../../services/reply-part-registry.js';
import {
    EMPTY_FALLBACK_TEXT,
    NO_IMAGE_RESPONSE_TEXT,
    STOPPED_RESPONSE_TEXT,
} from '../../shared/reply-copy.js';
import {
    MAX_REPLY_IMAGES,
    MAX_REPLY_IMAGE_TOTAL_BYTES,
    replyMediaKeyOf,
    type DeliveredReplyImage,
} from '../../shared/reply-media.js';
import { isErr, to } from '../../shared/result.js';
import {
    showsResumableVersion,
    unregisterBotReplyInFlight,
    unregisterContinuation,
} from '../../state.js';
import { toApiEntities } from '../../telegram/api-entities.js';
import { followUpReplyParametersOf, threadOptionOf } from '../../telegram/reply-transport.js';
import { runApiCall, submitEdit } from '../../telegram/edit-coordinator.js';
import { chunkPartsOf, layOutChunks } from '../../telegram/final-message-layout.js';
import type { ContextLinkResolver } from '../../telegram/formatters/context-links.js';
import { plainText } from '../../telegram/formatters/entity-text.js';
import { buildInterjectionRedirectMessage } from '../../telegram/message-link.js';
import {
    buildFinalMessages,
    type FinalMessageChunk,
} from '../../telegram/formatters/final-message-builder.js';
import {
    buildGoogleSearchDocument,
    googleSearchFooterPlanOfDocument,
    type GoogleSearchDocument,
} from '../../telegram/formatters/google-search-document.js';
import { TELEGRAM_MAX_LENGTH } from '../../telegram/formatters/message-budget.js';
import {
    buildToolLogDocument,
    type ToolLogDocument,
} from '../../telegram/formatters/tool-log-document.js';
import { toolLogPlanOfDocument } from '../../telegram/formatters/tool-records-formatter.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import { buildFinalChunks, renderedCoTLength, shouldLinkCoT } from '../final-layout.js';
import {
    fillStoppedToolUsage,
    keepPreparedCheckpoint,
    prepareCheckpointKeep,
} from '../resume/keep-checkpoint.js';
import {
    deliverRichFinal,
    prepareInlineReply,
    type RichFinalResult,
} from '../rich-delivery.js';
import { parseMediaRef, resolveMediaRef } from '../tools/media-ref-resolver.js';
import {
    contextLinkResolverFor,
    hasActiveInterjectionSplit,
    isContinuationMessage,
    type ChatContext,
} from './chat-context.js';
import {
    deliverReplyMedia,
    editCurrentMessageButtons,
    healEditDetectedButtons,
    layoutLedgerCallbacksOf,
    recordChunkPart,
} from './media-deliverer.js';
import {
    decideTextDeliveryShape,
    planSettledPictures,
    replyCaptionsOf,
    replyMediaPresenceOf,
    type PicturePruneDiagnostics,
    type ReplyCaptions,
} from './reply-delivery-plan.js';

/** One inline marker's ref resolved to uploadable bytes; null = leave the caption text */
const resolveInlineRef = async (
    chatContext: ChatContext,
    ref: string
): Promise<{ readonly data: Buffer; readonly mimeType: string } | null> => {
    const { mediaState, contextIndex } = chatContext;
    if (mediaState === undefined || contextIndex === undefined) return null;
    const parsed = parseMediaRef(ref);
    if (parsed === null) return null;
    const resolution = await resolveMediaRef(parsed, {
        state: mediaState,
        chatId: chatContext.chatId,
        contextIndex,
        signal: chatContext.session.streamController.signal,
    });
    // A GIF never embeds: the rich body takes static pictures only
    if (!resolution.ok || resolution.mimeType === 'image/gif') return null;
    return { data: resolution.data, mimeType: resolution.mimeType };
};

/** Emit the `[rich-inline]` diagnostics computed by the pure picture planner */
const logPicturePruneDiagnostics = (
    chatId: number,
    diagnostics: PicturePruneDiagnostics | undefined
): void => {
    if (diagnostics === undefined) return;
    if (diagnostics.duplicates > 0) {
        console.log(
            `[rich-inline] ${diagnostics.duplicates} attachment picture(s) already ${diagnostics.where === 'inline body' ? 'in the body' : 'in the fallback list'}, skipped chat=${chatId}`
        );
    }
    if (diagnostics.overLimit > 0) {
        console.warn(
            `[rich-inline] ${diagnostics.overLimit} attachment picture(s) dropped over the reply limit ` +
                `chat=${chatId} inline=${diagnostics.placedCount} limit=${MAX_REPLY_IMAGES}`
        );
    }
    if (diagnostics.overBytes > 0) {
        console.warn(
            `[rich-inline] ${diagnostics.overBytes} attachment picture(s) dropped over the reply byte budget ` +
                `chat=${chatId} inline=${diagnostics.placedCount} bytes=${diagnostics.placedBytes} ` +
                `limit=${MAX_REPLY_IMAGE_TOTAL_BYTES}`
        );
    }
};

/**
 * Hand the finalize layer what the rich path produced (it only reads the
 * session). Only a body that actually embedded the pictures keeps them as
 * inline media: a demoted or fallback reply sends the same pictures as
 * attachments, and storing them there too would double every media row.
 */
const copyInlineToSession = (chatContext: ChatContext, richResult: RichFinalResult): void => {
    const { session } = chatContext;
    session.inlineAssemblyText = chatContext.inlineAssemblyText;
    session.richAnswerMarkdown = chatContext.richAnswerMarkdown;
    const embeddedInBody = richResult.kind === 'delivered' && chatContext.inlineDelivery === 'rich';
    if (embeddedInBody) {
        const seenInlineIds = new Set<string>();
        const inlineDelivered: DeliveredReplyImage[] = [];
        for (const image of chatContext.inlineImages ?? []) {
            if (image.id === undefined || image.data.length === 0 || seenInlineIds.has(image.id)) {
                continue;
            }
            seenInlineIds.add(image.id);
            inlineDelivered.push({
                placement: 'inline',
                id: image.id,
                mediaKey: replyMediaKeyOf(image.data),
                data: image.data,
                mimeType: image.mimeType,
                ...(image.caption === undefined ? {} : { caption: image.caption }),
                ...(image.spoiler === true ? { spoiler: true } : {}),
            });
        }
        if (inlineDelivered.length > 0) {
            session.deliveredImages = [...session.deliveredImages, ...inlineDelivered];
        }
    }
    session.inlineDelivery = chatContext.inlineDelivery ?? 'dropped';
};

/** How the finalization went: whether the version was stored */
export interface FinalizeOutcome {
    readonly persisted: boolean;
}

/**
 * Finalize the reply. A stopped reply with a checkpoint at hand keeps it (D10):
 * whether it is kept is decided before the finalization writes the metrics
 * row, and it is stored after it, because the finalization clears the
 * reply's earlier mark. A stop that landed after the stream had ended keeps
 * nothing: the answer is whole, and continuing would write its last round again.
 *
 * A finalization whose version could not be stored does not end the delivery:
 * the reply still gets its last edit, with 重试 for buttons, and keeps no
 * checkpoint (the version it would continue was never written).
 */
export const finalizeKeepingCheckpoint = async (
    chatContext: ChatContext,
    finalizeOptions: FinalizeOptions,
    streamEnded: boolean
): Promise<FinalizeOutcome> => {
    const kept =
        chatContext.commandType !== 'scheduled' &&
        finalizeOptions.wasStoppedByUser === true &&
        !streamEnded
            ? prepareCheckpointKeep(chatContext)
            : null;
    const [finalizeError] = await to(chatContext.session.finalize(finalizeOptions));
    if (finalizeError !== null) {
        console.error('[response-handler] The reply was not stored, it shows 重试:', finalizeError);
        return { persisted: false };
    }
    keepPreparedCheckpoint(kept);
    return { persisted: true };
};

/**
 * The buttons of a reply whose version was not stored. Built without reading
 * the database: it is what just failed, and the stored state is stale anyway.
 */
export const persistFailedButtonsOf = (chatContext: ChatContext) => {
    const buttonState = persistFailedButtonStateOf(chatContext.commandType);
    return buttonState === ButtonState.NONE ? undefined : buildResponseButtons(buttonState);
};

/** "继续" goes with the buttons only while the stored reply shows its resumable latest version */
export const showsResumable = (chatId: number, botResponse: BotResponse | null): boolean =>
    botResponse !== null &&
    showsResumableVersion(
        chatId,
        botResponse.messageId,
        botResponse.getVersions(),
        botResponse.currentVersionIndex
    );

/**
 * What the final delivery shows: the layout's chunks, and whether they replace
 * the messages the stream left behind.
 */
export interface ReplyFinalLayout {
    readonly chunks: FinalMessageChunk[];
    readonly reLayout: boolean;
    /**
     * The reply's first message is the already-delivered link message: the
     * chunks are laid out over the messages after it.
     */
    readonly skipFirstMessage?: boolean;
}

/**
 * The GoogleSearch footer of the final delivery, prepared once for whichever
 * layout delivers it (rich or entities).
 */
export const prepareFinalFooter = async (
    chatContext: ChatContext,
    response: AIResponse
): Promise<GoogleSearchDocument> => {
    const { session } = chatContext;

    // The layout and the stored version must describe the same footer: a
    // caller that never streamed only has the response.
    if (session.groundingData.length === 0 && (response.groundingData ?? []).length > 0) {
        session.groundingData = response.groundingData ?? [];
    }
    // The GoogleSearch footer as one document: the inline footer, the stats of
    // the folded link message, the fast page and the fold trigger all come from
    // this one parse.
    const groundingData = response.groundingData ?? [];
    const googleSearchDocument = buildGoogleSearchDocument(groundingData);
    // A footer too big for one message becomes a link message to the public
    // page: the page is generated once and stored before any message goes out,
    // because Telegram fetches the card once and never refreshes it (design
    // §3.6). Null means the reply keeps the inline footer.
    if (googleSearchFooterPlanOfDocument(googleSearchDocument) === 'overflows') {
        const link = await beginSearchLink({
            chatId: chatContext.chatId,
            firstMessageId: session.firstMessageId,
            versionId: session.versionCount + 1,
            model: session.model,
            createdAt: new Date().toISOString(),
            document: googleSearchDocument,
        });
        if (link !== null) session.searchLink = link;
    }
    return googleSearchDocument;
};

/**
 * The Tools block of the final delivery, prepared once for whichever layout
 * delivers it (rich or entities). A block too long for one Telegram message
 * becomes the public log page's link message (design 2026-1119-1835 §13.1):
 * the page is generated once and stored before any message goes out, because
 * Telegram's preview crawler fetches once and never refreshes the card.
 */
export const prepareFinalToolLog = async (
    chatContext: ChatContext,
    response: AIResponse
): Promise<ToolLogDocument> => {
    const { session } = chatContext;
    const document = buildToolLogDocument(response.agentStats, response.groundingData ?? []);
    if (toolLogPlanOfDocument(document) !== 'overflows') return document;
    const link = await beginToolLogLink({
        chatId: chatContext.chatId,
        firstMessageId: session.firstMessageId,
        versionId: session.versionCount + 1,
        model: session.model,
        createdAt: new Date().toISOString(),
        document,
    });
    if (link !== null) session.toolLogLink = link;
    return document;
};

/**
 * Render the reply's final layout from its complete text and thinking.
 *
 * The stream's messages are built from partial display buffers: the first one
 * closes at the streaming budget, so it holds the CoT as it stood at that
 * moment, and continuations never show thinking. The final layout is computed
 * again from the session's complete buffers, so the first message carries the
 * complete CoT — or, when the CoT renders to at least half a message and the
 * reply has to split, the long-CoT link message instead.
 */
export const buildReplyFinalLayout = async (
    chatContext: ChatContext,
    response: AIResponse,
    resolveContextLink: ContextLinkResolver | undefined,
    wasStoppedByUser: boolean,
    googleSearchDocument: GoogleSearchDocument,
    toolLogDocument: ToolLogDocument
): Promise<ReplyFinalLayout> => {
    const { session } = chatContext;

    // The stream syncs the complete buffers on every chunk; a caller that never
    // streamed (a direct final delivery) only has the response.
    const fullText = session.textBuffer !== '' ? session.textBuffer : response.text;
    const fullThinking =
        session.thinkingBuffer !== '' ? session.thinkingBuffer : response.thinkingText;

    // Link mode decided while streaming: the link message leads the reply.
    if (session.thinkingLink !== undefined) {
        // The body is rendered from the complete text, not from the stream's
        // leftover buffer: a long body may have split across several
        // continuations, and each of them needs its final chunk.
        const builtChunks = buildFinalChunks({
            text: fullText,
            thinking: fullThinking,
            thinkingLink: session.thinkingLink,
            agentStats: response.agentStats,
            groundingData: response.groundingData,
            wasStoppedByUser,
            resolveContextLink,
            searchLink: session.searchLink,
            toolsLink: session.toolLogLink,
            toolLog: toolLogDocument,
            googleSearch: googleSearchDocument,
        });
        if (session.thinkingLink.emitted !== true) {
            // The link was never delivered: the existing final delivery replays
            // it as the first chunk and sends the body after it
            return { chunks: builtChunks, reLayout: false };
        }
        // The link message is already final: lay the body out over the messages
        // after it (the stream's body messages were built from partial buffers)
        return { chunks: builtChunks.slice(1), reLayout: true, skipFirstMessage: true };
    }
    // A CoT longer than one message cannot stay inline; measuring it would mean
    // rendering up to 500k characters for a decision that is already made.
    const inlineThinking = fullThinking.length <= TELEGRAM_MAX_LENGTH;
    const renderedThinking = inlineThinking ? renderedCoTLength(fullThinking) : 0;
    const inlineChunks = inlineThinking
        ? buildFinalChunks({
              text: fullText,
              thinking: fullThinking,
              agentStats: response.agentStats,
              groundingData: response.groundingData,
              wasStoppedByUser,
              resolveContextLink,
              searchLink: session.searchLink,
              toolsLink: session.toolLogLink,
              toolLog: toolLogDocument,
              googleSearch: googleSearchDocument,
          })
        : undefined;

    if (inlineChunks !== undefined) {
        const reLayout = inlineChunks.length > 1 || session.messageIds.length > 1;
        if (!reLayout) return { chunks: inlineChunks, reLayout };
        if (!shouldLinkCoT({ renderedThinking, chunkCount: inlineChunks.length })) {
            return { chunks: inlineChunks, reLayout };
        }
    }

    const ref = await beginThinkingLink({
        chatId: chatContext.chatId,
        firstMessageId: session.firstMessageId,
        versionId: session.versionCount + 1,
        model: session.model,
    });
    if (ref === null) {
        // No link available: keep the streamed layout as it is
        if (inlineChunks !== undefined) return { chunks: inlineChunks, reLayout: true };
        const streamedChunks = buildFinalMessages({
            text: response.text,
            // A continuation never shows the CoT quote, even in the fallback
            thinking: isContinuationMessage(chatContext) ? undefined : response.thinkingText,
            agentStats: response.agentStats,
            wasStoppedByUser,
            groundingData: response.groundingData,
            resolveContextLink,
            searchLink: session.searchLink,
            toolsLink: session.toolLogLink,
            toolLog: toolLogDocument,
            googleSearch: googleSearchDocument,
        });
        return { chunks: streamedChunks, reLayout: false };
    }

    // The link chunk is delivered by the re-layout, not during streaming
    session.thinkingLink = { ...ref, key: liveThinkingKeyOf(session), emitted: false };
    const linkedChunks = buildFinalChunks({
        text: fullText,
        thinking: fullThinking,
        thinkingLink: ref,
        agentStats: response.agentStats,
        groundingData: response.groundingData,
        wasStoppedByUser,
        resolveContextLink,
        searchLink: session.searchLink,
        toolsLink: session.toolLogLink,
        toolLog: toolLogDocument,
        googleSearch: googleSearchDocument,
    });
    return {
        chunks: linkedChunks,
        reLayout: linkedChunks.length > 1 || session.messageIds.length > 1,
    };
};

/**
 * The stored buttons of a single-message reply. An image request that brought
 * no image gets at least 重试, but keeps HAS_VERSIONS when already set.
 */
const storedFinalButtonsOf = async (chatContext: ChatContext, noImageInResponse: boolean) => {
    const { chatId, session } = chatContext;
    const botResponse = await getBotResponse(chatId, session.firstMessageId);
    const dbButtonState = botResponse?.buttonState ?? ButtonState.NONE;
    const finalButtonState =
        noImageInResponse && dbButtonState === ButtonState.NONE ? ButtonState.RETRY_ONLY : dbButtonState;
    const finalButtons =
        finalButtonState !== ButtonState.NONE
            ? buildResponseButtons(
                  finalButtonState,
                  botResponse?.currentVersionIndex ?? 0,
                  botResponse?.getVersions().length ?? 1,
                  { resumable: showsResumable(chatId, botResponse) }
              )
            : undefined;
    return { finalButtonState, finalButtons };
};

/** Apply terminal reply buttons to the current last message, or heal edit-detected markup */
const applyFinalButtonsToCurrentMessage = async (
    chatContext: ChatContext,
    outcome: FinalizeOutcome
): Promise<void> => {
    if (!outcome.persisted) {
        await editCurrentMessageButtons(chatContext, persistFailedButtonsOf(chatContext));
        return;
    }
    const { chatId, session } = chatContext;
    const botResponse = await getBotResponse(chatId, session.firstMessageId);
    const finalButtonState = botResponse?.buttonState ?? ButtonState.NONE;
    if (finalButtonState !== ButtonState.NONE) {
        const finalButtons = buildResponseButtons(
            finalButtonState,
            botResponse?.currentVersionIndex ?? 0,
            botResponse?.getVersions().length ?? 1,
            { resumable: showsResumable(chatId, botResponse) }
        );
        await editCurrentMessageButtons(chatContext, finalButtons);
    } else {
        await healEditDetectedButtons(chatContext);
    }
};

/**
 * Once the reply's text layout is in the chat: its attachment, the
 * finalization, then the buttons on the reply's last message (or the
 * edit-detected heal when it has none).
 */
export const finishAfterTextLayout = async (
    chatContext: ChatContext,
    response: AIResponse,
    captions: ReplyCaptions,
    finalizeOptions: FinalizeOptions,
    hasTextMessage: boolean
): Promise<void> => {
    const { hasMedia } = replyMediaPresenceOf(response);

    if (hasMedia) {
        await deliverReplyMedia(chatContext, response, captions, hasTextMessage);
    }

    const outcome = await finalizeKeepingCheckpoint(chatContext, finalizeOptions, response.streamEnded === true);
    await applyFinalButtonsToCurrentMessage(chatContext, outcome);
};

/**
 * Turn the original placeholder message into a redirect stub pointing to the
 * first freshly delivered bottom message, clean up any stale pre-interjection
 * continuations, and record the split on the session.
 */
const finalizeInterjectionSplitStub = async (
    chatContext: ChatContext,
    stubMessageId: number,
    staleContinuationIds: readonly number[]
): Promise<boolean> => {
    const { transport, chatId, session } = chatContext;
    const targetMessageId = session.messageIds[0];
    if (targetMessageId === undefined || targetMessageId === stubMessageId) {
        return false;
    }

    const redirect = buildInterjectionRedirectMessage(chatId, targetMessageId);
    await submitEdit(transport.api, chatId, stubMessageId, redirect.text, {
        entities: redirect.entities,
        linkPreviewOptions: redirect.linkPreviewOptions,
        isFinal: true,
    });
    await forgetReplyPart(chatId, stubMessageId);

    for (const staleId of staleContinuationIds) {
        const [deleteError] = await to(
            runApiCall(chatId, () => transport.api.deleteMessage(chatId, staleId))
        );
        if (deleteError === null) {
            unregisterContinuation(chatId, staleId);
            unregisterBotReplyInFlight(chatId, staleId);
            await forgetReplyPart(chatId, staleId);
        } else {
            console.warn(
                '[response-handler] Failed to delete stale pre-interjection continuation:',
                staleId,
                deleteError
            );
        }
    }

    session.messageIds = [stubMessageId, ...session.messageIds];
    session.interjectionSplit = true;
    return true;
};

/**
 * Send final response (text and/or images).
 * Handles the last message in the chain (may be first or continuation).
 */
export const sendFinalResponse = async (
    chatContext: ChatContext,
    response: AIResponse
): Promise<void> => {
    // Immediately mark as finalized to prevent race conditions with idle updates
    chatContext.isFinalized = true;

    const { transport, chatId, userMessageId, editor, typing, session } = chatContext;

    const wantsInterjectionSplit = hasActiveInterjectionSplit(session);
    const stubMessageId = session.firstMessageId;
    const staleContinuationIds = wantsInterjectionSplit
        ? session.messageIds.filter((id) => id !== stubMessageId)
        : [];
    if (wantsInterjectionSplit) {
        // Deliver the entire final reply fresh at the bottom of the chat
        session.messageIds = [];
        if (session.thinkingLink?.emitted === true) {
            session.thinkingLink.emitted = false;
        }
    }

    typing.stop();
    editor.stop();

    // Check if stopped by user
    const wasStoppedByUser = session.streamController.isAborted();
    const resolveContextLink = contextLinkResolverFor(chatContext);
    // A stop with a checkpoint at hand shows and stores the kept rounds' tools
    if (wasStoppedByUser) fillStoppedToolUsage(chatContext);
    const agentStats = wasStoppedByUser
        ? session.agentStats ?? response.agentStats
        : response.agentStats;
    // A stopped reply shows the tools of its kept rounds
    const finalResponse: AIResponse = { ...response, agentStats };
    const googleSearchDocument = await prepareFinalFooter(chatContext, finalResponse);
    // The Tools block folds into the public log page before anything is sent
    const toolLogDocument = await prepareFinalToolLog(chatContext, finalResponse);

    // Inline pictures: the answer is scanned once, before any delivery decision,
    // so the clean text is what the entities fallback and the storage read and
    // the body keeps the sentinel text its renderer needs. A reply that started
    // as entities has nothing to embed (zero change for every other reply).
    if (chatContext.inlineImagesEnabled) {
        await prepareInlineReply(chatContext, {
            resolveRef: (ref) => resolveInlineRef(chatContext, ref),
            ...(session.textBuffer === '' ? { text: response.text } : {}),
        });
    }

    // A rich reply lays its body out as one rich message; a body that did not
    // go through is demoted and laid out again below over the messages it left
    const richResult: RichFinalResult =
        chatContext.delivery === 'rich'
            ? await deliverRichFinal(chatContext, {
                  response: finalResponse,
                  googleSearch: googleSearchDocument,
                  wasStoppedByUser,
                  resolveContextLink,
              })
            : { kind: 'not-attempted' };

    // Pictures the body did not keep go out as trailing messages; a delivered
    // body keeps them inside (attachments dedupe and fill the rest of the
    // count and byte budget), L2/L3 (and a demoted reply) lead the attachment
    // list instead. Only real deliveries append to session.deliveredImages.
    const settledPlan = planSettledPictures({
        response: finalResponse,
        richResult,
        inlineDelivery: chatContext.inlineDelivery,
        inlineImages: chatContext.inlineImages,
    });
    logPicturePruneDiagnostics(chatId, settledPlan.diagnostics);
    copyInlineToSession(chatContext, richResult);

    const settledResponse = settledPlan.response;
    // The captions are rendered after the rich outcome: a body that fell back
    // to attachments hands its pictures over here as well
    const captions = replyCaptionsOf(settledResponse, resolveContextLink);
    const finalizeOptions: FinalizeOptions = {
        modelParts: settledResponse.modelParts,
        wasStoppedByUser,
        imageCaption: settledResponse.imageCaption ?? settledResponse.imageCaptions?.[0],
    };

    // Branch 1: rich delivery succeeded
    if (richResult.kind === 'delivered') {
        if (wantsInterjectionSplit) {
            if (session.messageIds.length === 0) {
                session.messageIds = [stubMessageId, ...staleContinuationIds];
            } else {
                await finalizeInterjectionSplitStub(
                    chatContext,
                    stubMessageId,
                    staleContinuationIds
                );
            }
        }
        await finishAfterTextLayout(chatContext, settledResponse, captions, finalizeOptions, true);
        return;
    }

    // The final layout is rendered from the complete reply, not from the
    // stream's leftover display buffers: see buildReplyFinalLayout.
    const layout = await buildReplyFinalLayout(
        chatContext,
        settledResponse,
        resolveContextLink,
        wasStoppedByUser,
        googleSearchDocument,
        toolLogDocument
    );
    const finalChunks = layout.chunks;
    // What each chunk is in the ledger; the hand-delivered branches below book
    // with the same numbering the layout callback uses
    const chunkParts = chunkPartsOf(finalChunks);
    const initialFinalMessage: FinalMessageChunk = finalChunks[0] ?? { text: '', entities: [] };

    if (settledResponse.groundingData?.length) {
        console.log(
            '[response-handler] Grounding metadata:',
            JSON.stringify(settledResponse.groundingData)
        );
    }

    const shape = decideTextDeliveryShape({
        richResultKind: richResult.kind,
        chunkCount: finalChunks.length,
        reLayout: layout.reLayout,
        skipFirstMessage: layout.skipFirstMessage,
        firstChunkHasText: Boolean(initialFinalMessage.text),
        response: settledResponse,
        commandType: chatContext.commandType,
        wasStoppedByUser,
    });

    if (wantsInterjectionSplit) {
        if (shape.kind === 'single-message' && shape.media.hasMedia && !shape.hasText) {
            const mediaDelivered = await deliverReplyMedia(
                chatContext,
                settledResponse,
                captions,
                false
            );
            if (mediaDelivered && session.messageIds.length > 0) {
                await finalizeInterjectionSplitStub(
                    chatContext,
                    stubMessageId,
                    staleContinuationIds
                );
            } else {
                session.messageIds = [stubMessageId, ...staleContinuationIds];
                session.currentMessageId =
                    session.messageIds[session.messageIds.length - 1] ?? stubMessageId;
                await submitEdit(transport.api, chatId, stubMessageId, shape.notSentText, {
                    isFinal: true,
                });
            }
            const outcome = await finalizeKeepingCheckpoint(
                chatContext,
                finalizeOptions,
                settledResponse.streamEnded === true
            );
            await applyFinalButtonsToCurrentMessage(chatContext, outcome);
            return;
        }

        const chunksToSend: FinalMessageChunk[] = match(shape)
            .with({ kind: 'single-message' }, (single) => {
                const finalMessage: FinalMessageChunk = single.noImageInResponse
                    ? {
                          ...concatMessages(
                              initialFinalMessage,
                              initialFinalMessage.text
                                  ? `\n\n${NO_IMAGE_RESPONSE_TEXT}`
                                  : NO_IMAGE_RESPONSE_TEXT
                          ),
                          linkPreviewOptions: initialFinalMessage.linkPreviewOptions,
                      }
                    : initialFinalMessage;
                if (single.hasText || single.noImageInResponse) return [finalMessage];
                if (wasStoppedByUser) return [plainText(STOPPED_RESPONSE_TEXT)];
                return [plainText(EMPTY_FALLBACK_TEXT)];
            })
            .with({ kind: 'relayout' }, { kind: 'multi-chunk' }, () => finalChunks)
            .with({ kind: 'rich-delivered' }, () => finalChunks)
            .exhaustive();

        const replyParameters = followUpReplyParametersOf(transport);
        const laidOut = await layOutChunks({
            api: transport.api,
            chatId,
            userMessageId,
            ...(replyParameters === undefined ? {} : { replyParameters }),
            threadId: transport.threadId,
            firstMessageId: session.firstMessageId,
            messageIds: session.messageIds,
            chunks: chunksToSend,
            ...layoutLedgerCallbacksOf(chatContext),
        });
        if (laidOut.messageIds.length > 0) {
            session.messageIds = laidOut.messageIds;
            session.currentMessageId = laidOut.currentMessageId;
            if (!laidOut.allDelivered) {
                console.warn('[response-handler] Interjection split layout did not fully deliver');
            }
            await finalizeInterjectionSplitStub(chatContext, stubMessageId, staleContinuationIds);
            await finishAfterTextLayout(
                chatContext,
                settledResponse,
                captions,
                finalizeOptions,
                true
            );
            return;
        }

        // Send failed completely: restore original messages and fall back to in-place delivery
        session.messageIds = [stubMessageId, ...staleContinuationIds];
        session.currentMessageId =
            session.messageIds[session.messageIds.length - 1] ?? stubMessageId;
    }

    await match(shape)
        .with({ kind: 'rich-delivered' }, async () => {
            await finishAfterTextLayout(
                chatContext,
                settledResponse,
                captions,
                finalizeOptions,
                true
            );
        })
        // Branch 2: reLayout replaces the messages the stream left behind
        .with({ kind: 'relayout' }, async ({ skipFirstMessage }) => {
            console.log(
                `[response-handler] Final layout replaces the streamed messages: chunks=${finalChunks.length} messages=${session.messageIds.length}`
            );
            // A delivered link message leads the reply and stays untouched; the body
            // chunks are laid out over the messages after it.
            const layoutMessageIds = skipFirstMessage
                ? session.messageIds.slice(1)
                : session.messageIds;
            // The overflow chunks follow the reply's first message: a question
            // deleted meanwhile must not cut them off
            const replyParameters = followUpReplyParametersOf(transport);
            const laidOut = await layOutChunks({
                api: transport.api,
                chatId,
                userMessageId,
                ...(replyParameters === undefined ? {} : { replyParameters }),
                threadId: transport.threadId,
                firstMessageId: session.firstMessageId,
                messageIds: layoutMessageIds,
                chunks: finalChunks,
                ...layoutLedgerCallbacksOf(chatContext),
            });
            session.messageIds = skipFirstMessage
                ? [...session.messageIds.slice(0, 1), ...laidOut.messageIds]
                : laidOut.messageIds;
            session.currentMessageId = laidOut.currentMessageId;
            if (!laidOut.allDelivered) {
                console.warn('[response-handler] Final layout did not fully deliver');
            }

            await finishAfterTextLayout(
                chatContext,
                settledResponse,
                captions,
                finalizeOptions,
                true
            );
        })
        // Branch 3: multi-chunk direct send
        .with({ kind: 'multi-chunk' }, async () => {
            console.log('[response-handler] Final message exceeds limit, splitting by sections...');

            // Send current part first (no buttons on split messages)
            const firstChunkPart = chunkParts[0];
            const firstDelivered = await editor.updateContent(initialFinalMessage.text, {
                entities: initialFinalMessage.entities,
                linkPreviewOptions: initialFinalMessage.linkPreviewOptions,
                isFinal: true,
            });
            if (firstDelivered && firstChunkPart !== undefined) {
                // The first chunk may be the CoT link when the stream never emitted
                // it; the hand delivery books the same part the layout would have
                await recordChunkPart(chatContext, editor.getIds().messageId, firstChunkPart);
            }

            // Like every send after the first message: a deleted question must not cut them off
            const replyParameters = followUpReplyParametersOf(transport);
            const threadOption = threadOptionOf(transport);
            for (let index = 1; index < finalChunks.length; index += 1) {
                const chunk = finalChunks[index];
                if (chunk === undefined) continue;
                const continuationResult = await to(
                    runApiCall(chatId, () =>
                        transport.api.sendMessage(chatId, chunk.text, {
                            entities: toApiEntities(chunk.entities),
                            ...(replyParameters === undefined
                                ? {}
                                : { reply_parameters: replyParameters }),
                            ...threadOption,
                            link_preview_options: chunk.linkPreviewOptions,
                        })
                    )
                );

                if (isErr(continuationResult)) {
                    console.error(
                        '[response-handler] Failed to send continuation:',
                        continuationResult[0]
                    );
                    break;
                }

                const contMsg = continuationResult[1];
                session.messageIds.push(contMsg.message_id);
                session.currentMessageId = contMsg.message_id;
                const chunkPart = chunkParts[index];
                if (chunkPart !== undefined) {
                    await recordChunkPart(chatContext, contMsg.message_id, chunkPart);
                }
            }

            await finishAfterTextLayout(
                chatContext,
                settledResponse,
                captions,
                finalizeOptions,
                true
            );
        })
        // Branch 4: single message (with media or text-only)
        .with(
            { kind: 'single-message' },
            async ({
                hasText,
                media,
                isImageGenerationContext,
                noImageInResponse,
                notSentText,
            }) => {
                // Add no-image marker for image generation without images
                const finalMessage: FinalMessageChunk = noImageInResponse
                    ? {
                          ...concatMessages(
                              initialFinalMessage,
                              initialFinalMessage.text
                                  ? `\n\n${NO_IMAGE_RESPONSE_TEXT}`
                                  : NO_IMAGE_RESPONSE_TEXT
                          ),
                          linkPreviewOptions: initialFinalMessage.linkPreviewOptions,
                      }
                    : initialFinalMessage;

                console.log('[response-handler] Final response:', {
                    hasText,
                    hasImages: media.hasImages,
                    hasStickers: media.hasStickers,
                    hasFile: media.hasFile,
                    hasWidget: media.hasWidget,
                    imageCount: settledResponse.images.length,
                    stickerCount: settledResponse.stickers?.length ?? 0,
                    fileName: settledResponse.files?.[0]?.name,
                    fileBytes: settledResponse.files?.[0]?.data.length,
                    widgetMode: settledResponse.widgets?.[0]?.mode,
                    widgetZlibBytes: settledResponse.widgets?.[0]?.zlibBytes,
                    widgetDeliveredAs: session.widgetDeliveredAs,
                    textLength: settledResponse.text.length,
                    thinkingLength: settledResponse.thinkingText.length,
                    messageCount: session.messageIds.length,
                    wasStoppedByUser,
                    isImageGenerationContext,
                    noImageInResponse,
                });

                if (media.hasMedia) {
                    // Update text message first (no buttons - intermediate message)
                    if (hasText) {
                        const textDelivered = await editor.updateContent(finalMessage.text, {
                            entities: finalMessage.entities,
                            linkPreviewOptions: finalMessage.linkPreviewOptions,
                            isFinal: true,
                        });
                        const textChunkPart = chunkParts[0];
                        if (textDelivered && textChunkPart !== undefined) {
                            await recordChunkPart(
                                chatContext,
                                editor.getIds().messageId,
                                textChunkPart
                            );
                        }
                    }

                    // Send the attachment as last message (buttons will be added after finalize)
                    const mediaDelivered = await deliverReplyMedia(
                        chatContext,
                        settledResponse,
                        captions,
                        hasText
                    );

                    if (!hasText) {
                        if (mediaDelivered) {
                            // No text: the attachment takes the processing message's place
                            const processingMessageId = editor.getIds().messageId;
                            const deleted = await editor.delete();
                            // The placeholder is gone: nothing of it stays bookable
                            if (deleted) await forgetReplyPart(chatId, processingMessageId);
                            session.messageIds = session.messageIds.filter(
                                (id) => id !== processingMessageId
                            );
                        } else {
                            // Nothing went out: the processing message stays and says so
                            await editor.updateContent(notSentText, { isFinal: true });
                        }
                    }

                    // Finalize session AFTER sending all messages (so image message ID is included)
                    const outcome = await finalizeKeepingCheckpoint(
                        chatContext,
                        finalizeOptions,
                        settledResponse.streamEnded === true
                    );

                    // Edit the last message (the attachment, unless it did not go out) to add buttons
                    await applyFinalButtonsToCurrentMessage(chatContext, outcome);
                    return;
                }

                // Finalize session first to determine button state (no media case)
                const outcome = await finalizeKeepingCheckpoint(
                    chatContext,
                    finalizeOptions,
                    settledResponse.streamEnded === true
                );

                // The buttons after finalization: 重试 when nothing was stored,
                // else the stored state
                const { finalButtonState, finalButtons } = outcome.persisted
                    ? await storedFinalButtonsOf(chatContext, noImageInResponse)
                    : {
                          finalButtonState: persistFailedButtonStateOf(chatContext.commandType),
                          finalButtons: persistFailedButtonsOf(chatContext),
                      };

                if (hasText || wasStoppedByUser || noImageInResponse) {
                    // Text response, stopped, or no image in image generation context
                    const displayMessage: RenderedMessage = finalMessage.text
                        ? finalMessage
                        : { text: STOPPED_RESPONSE_TEXT, entities: [] };
                    const displayed = await editor.updateContent(displayMessage.text, {
                        entities: displayMessage.entities,
                        linkPreviewOptions: finalMessage.linkPreviewOptions,
                        replyMarkup: finalButtons,
                        isFinal: true,
                    });
                    const displayedChunkPart = chunkParts[0];
                    if (displayed && displayedChunkPart !== undefined) {
                        await recordChunkPart(
                            chatContext,
                            editor.getIds().messageId,
                            displayedChunkPart
                        );
                    }
                } else {
                    // No content and not stopped - show neutral empty fallback
                    await editor.updateContent(EMPTY_FALLBACK_TEXT, {
                        replyMarkup: finalButtons,
                        isFinal: true,
                    });
                }

                if (finalButtonState === ButtonState.NONE && outcome.persisted) {
                    await healEditDetectedButtons(chatContext);
                }
            }
        )
        .exhaustive();
};
