/**
 * Error and user-abort delivery handler.
 * Aborts route to normal final delivery; real errors persist via session.handleError
 * and render the visible error message (rich or entities) with retry/version buttons.
 */
import { ButtonState, getBotResponse } from '../../db/index.js';
import { formatErrorForUser } from '../../shared/errors.js';
import { buildErrorDisplay } from '../../telegram/formatters/error-display.js';
import { stripInlineMarkersForDisplay } from '../../telegram/formatters/rich-inline-media/scan.js';
import {
    thinkingLinkPreviewOptions,
    thinkingLinkSummaryOf,
} from '../../telegram/formatters/thinking-link.js';
import { buildResponseButtons } from '../../telegram/response-buttons.js';
import {
    keepPreparedCheckpoint,
    prepareErrorKeep,
    withKeptRoundsLine,
} from '../resume/keep-checkpoint.js';
import { deliverRichErrorDisplay } from '../rich-delivery.js';
import {
    contextLinkResolverFor,
    isContinuationMessage,
    type ChatContext,
} from './chat-context.js';
import { sendFinalResponse, showsResumable } from './final-deliverer.js';

/**
 * Handle error during response processing.
 *
 * Already-streamed partial content stays visible; the error is appended as a
 * display-only italic line (never persisted into message/version text). The
 * partial is read from the session buffers, which processStream syncs on
 * every chunk — pre-stream failures simply have empty buffers and degrade to
 * an error-only message. This is the single owner of the visible error edit;
 * session.handleError only persists.
 */
export const handleResponseError = async (
    chatContext: ChatContext,
    error: Error
): Promise<void> => {
    // Check if this is an abort (user clicked stop)
    const isAborted =
        error.message === 'Aborted' || chatContext.session.streamController.isAborted();

    if (isAborted) {
        // Treat abort as normal stop, not error
        // Build response from current state; the attachments earlier tool
        // rounds buffered go out with it, as on the normal stop path
        const response = {
            text: chatContext.currentState?.textBuffer || '',
            thinkingText: chatContext.currentState?.thinkingBuffer || '',
            images: chatContext.currentState?.images || [],
            imageCaption: chatContext.currentState?.imageCaption,
            imageCaptions: chatContext.currentState?.imageCaptions ?? [],
            stickers: chatContext.currentState?.stickers ?? [],
            files: chatContext.currentState?.files ?? [],
            widgets: chatContext.currentState?.widgets ?? [],
            groundingData: chatContext.currentState?.groundingData || [],
            agentStats: chatContext.currentState?.agentStats,
            modelParts: chatContext.currentState?.modelParts,
            rawResponse: chatContext.currentState?.rawResponse,
        };

        // Use normal final response flow with stopped flag
        await sendFinalResponse(chatContext, response);
        return;
    }

    // Immediately mark as finalized to prevent race conditions with idle updates
    chatContext.isFinalized = true;

    const { chatId, editor, typing, session } = chatContext;

    typing.stop();
    editor.stop();

    // The error edit below carries text only: producedImages keeps what the
    // stream emitted, while deliveredImages stays empty so no unsent picture is stored.

    // A reply that embeds pictures may have been cut inside a marker; the
    // version, the next context and the error display read the clean text
    if (chatContext.inlineImagesEnabled) {
        session.textBuffer = stripInlineMarkersForDisplay(session.textBuffer, { embed: true });
        if (chatContext.currentState !== undefined) {
            chatContext.currentState.textBuffer = stripInlineMarkersForDisplay(
                chatContext.currentState.textBuffer,
                { embed: true }
            );
        }
    }

    // Scheduled replies cannot be resumed/retried interactively, so skip checkpoint keeping
    const preparedCheckpoint =
        chatContext.commandType === 'scheduled' ? null : prepareErrorKeep(chatContext);

    // Finalize session with error first: persists partial text as the version
    // content and the error string in the separate errorMessage field
    await session.handleError(error);
    // After the finalization, which clears the reply's earlier mark
    const keptCheckpoint = keepPreparedCheckpoint(preparedCheckpoint);

    // Partial content shown to the user: the display buffers of the message
    // this editor owns (continuations reset them), falling back to session
    // buffers for callers that never entered processStream
    const partialText = chatContext.currentState?.textBuffer ?? session.textBuffer;
    const partialThinking = chatContext.currentState?.thinkingBuffer ?? session.thinkingBuffer;

    // A link message that has not gone out yet becomes the error message's
    // prefix; once it went out, the error belongs to the body message alone
    const pendingLink =
        session.thinkingLink !== undefined && !session.thinkingLink.emitted
            ? session.thinkingLink
            : undefined;

    const errorDisplay = buildErrorDisplay({
        text: partialText,
        // A continuation shows the error against its own text only, for the same
        // reason it never shows the CoT quote (see isContinuationMessage)
        thinking:
            pendingLink === undefined && !isContinuationMessage(chatContext)
                ? partialThinking
                : undefined,
        thinkingLink: pendingLink,
        // The stats line counts the full thinking, not the display buffer
        thinkingLinkSummary:
            pendingLink === undefined
                ? undefined
                : thinkingLinkSummaryOf(session.thinkingBuffer || partialThinking) ?? undefined,
        errorMessage: formatErrorForUser(error),
        resolveContextLink: contextLinkResolverFor(chatContext),
    });
    // Display only, like the error line itself
    const errorRendered =
        keptCheckpoint === null
            ? errorDisplay
            : withKeptRoundsLine(errorDisplay, keptCheckpoint.checkpoint.loop.completedRounds);

    // Get the correct button state after finalization (may be HAS_VERSIONS for retry errors).
    // Scheduled replies never leave broken retry buttons on screen.
    const botResponse = await getBotResponse(chatId, session.firstMessageId);
    const finalButtonState =
        chatContext.commandType === 'scheduled'
            ? ButtonState.NONE
            : botResponse?.buttonState === ButtonState.NONE
              ? ButtonState.RETRY_ONLY
              : (botResponse?.buttonState ?? ButtonState.RETRY_ONLY);
    const errorButtons =
        finalButtonState === ButtonState.NONE
            ? undefined
            : buildResponseButtons(
                  finalButtonState,
                  botResponse?.currentVersionIndex ?? 0,
                  botResponse?.getVersions().length ?? 1,
                  { resumable: showsResumable(chatId, botResponse) }
              );

    // A rich reply shows the error in rich form too, unless its link message
    // is still pending (that one stays entities). Not delivered: demoted, and
    // the entities error edit below runs as for any reply.
    if (chatContext.delivery === 'rich' && pendingLink === undefined) {
        const delivered = await deliverRichErrorDisplay(chatContext, {
            partialText,
            partialThinking: isContinuationMessage(chatContext) ? undefined : partialThinking,
            errorMessage: formatErrorForUser(error),
            keptRounds: keptCheckpoint?.checkpoint.loop.completedRounds,
            errorButtons,
            resolveContextLink: contextLinkResolverFor(chatContext),
            inlineImagesEnabled: chatContext.inlineImagesEnabled,
        });
        if (delivered) {
            console.error('[response-handler]', error);
            return;
        }
    }

    // Edit with retry button (delivery retries handled by the edit coordinator)
    const delivered = await editor.updateContent(errorRendered.text, {
        entities: errorRendered.entities,
        replyMarkup: errorButtons,
        ...(pendingLink === undefined
            ? {}
            : { linkPreviewOptions: thinkingLinkPreviewOptions(pendingLink) }),
        isFinal: true,
    });
    if (!delivered) {
        console.error('[response-handler] Failed to edit error message');
    }
    console.error('[response-handler]', error);
};
