/**
 * Finalization coordinator for bot message sessions: prevents double
 * finalization, closes live thinking streams, delegates persistence to
 * VersionStore, cleans up in-flight state, and records reply metrics.
 *
 * The cleanup runs whether or not the version could be stored: a session left
 * in activeSessions after a failed write would keep the reply "in progress"
 * (stop button dead, deploy:check blocked) until the next restart.
 */
import {
    ButtonState,
    updateBotResponseButtonState,
    type ResponseVersion,
} from '../../db/index.js';
import { stripPerQueryResultCitations } from '../../shared/citation-markers.js';
import { stripContextLabel } from '../../shared/context-label.js';
import { classifyErrorKind, summarizeErrorMessage } from '../../shared/error-kind.js';
import { to } from '../../shared/result.js';
import { thinkingAttemptKeyOf, thinkingLinkEnabled } from '../../shared/thinking-page.js';
import {
    clearReplyResumable,
    unregisterBotReplyInFlight,
    unregisterContinuation,
    unregisterReplyInFlight,
} from '../../state.js';
import { emitOpsStatusEvent, emitReplyLifecycleEvent } from '../panel-event-bus.js';
import { pushRecentReplyError } from '../recent-reply-errors.js';
import { recordReplyMetric } from '../reply-metric-record.js';
import { thinkingStream } from '../thinking-stream.js';
import { createTgChatLookup, enqueueTgMessageLinkAcquire } from '../tg-message-link-service.js';
import type { BotMessageSession, FinalizeOptions } from './session-store.js';
import { persistFinalizedVersion } from './version-store.js';

/** Close the attempt's live thinking; a failure costs the page its status, not the reply */
const finishLiveThinkingOf = (session: BotMessageSession): void => {
    // The live stream is only written by the enabled feature
    if (!thinkingLinkEnabled()) return;
    try {
        thinkingStream.finish(
            thinkingAttemptKeyOf({
                chatId: session.chatId,
                firstMessageId: session.firstMessageId,
                versionId: session.versionCount + 1,
            })
        );
    } catch (error) {
        console.warn('[bot-message-service] finishing the live thinking failed:', error);
    }
};

/**
 * What the buttons of a reply whose version could not be stored show: 重试,
 * the one action that does not need the lost version. Scheduled replies have
 * no interactive retry and show none.
 */
export const persistFailedButtonStateOf = (commandType: BotMessageSession['commandType']): ButtonState =>
    commandType === 'scheduled' ? ButtonState.NONE : ButtonState.RETRY_ONLY;

/**
 * The stored response would otherwise stay PROCESSING: the startup repair and
 * deploy:check read it as a reply still being written. Best effort, the
 * database is what just failed.
 */
const markPersistFailed = async (session: BotMessageSession): Promise<void> => {
    const [markError] = await to(
        updateBotResponseButtonState(
            session.chatId,
            session.firstMessageId,
            persistFailedButtonStateOf(session.commandType)
        )
    );
    if (markError !== null) {
        console.error('[bot-message-service] marking the unsaved reply failed:', markError);
    }
};

/**
 * Everything a finished reply releases, stored or not: the active session,
 * the lifecycle and ops events, the in-flight marks and the resumable mark.
 */
const releaseFinishedSession = (
    session: BotMessageSession,
    options: FinalizeOptions | undefined,
    persisted: boolean,
    onFinalized: (() => void) | undefined
): void => {
    // Remove from active sessions; stored or not, the reply is no longer
    // "still being written" for contexts assembled later
    onFinalized?.();
    const outcome =
        !persisted || (options?.errorMessage !== undefined && options.errorMessage !== '')
            ? 'error'
            : options?.wasStoppedByUser === true
              ? 'stopped'
              : 'ok';
    emitReplyLifecycleEvent({
        chatId: session.chatId,
        firstMessageId: session.firstMessageId,
        rootId: session.rootId ?? null,
        model: session.model,
        phase: 'finished',
        statusLine: null,
        finished: true,
        outcome,
        ...(options?.errorKind === undefined ? {} : { errorKind: options.errorKind }),
    });
    emitOpsStatusEvent({
        kind: 'active_replies',
        summary: `finished ${session.chatId}:${session.firstMessageId} (${outcome})`,
    });
    if (session.userMessageId > 0) {
        unregisterReplyInFlight(session.chatId, session.userMessageId);
    }

    // The first message is not among messageIds when a retry replaced a
    // media-only version, yet createSession marked it in flight
    for (const msgId of new Set([session.firstMessageId, ...session.messageIds])) {
        unregisterBotReplyInFlight(session.chatId, msgId);
        if (msgId !== session.firstMessageId) {
            unregisterContinuation(session.chatId, msgId);
        }
    }

    // Any finalization ends what an earlier failure kept for "继续": the
    // version on screen changes, a retry starts over. A failed or stopped
    // finalization that keeps a new checkpoint marks the reply again after this.
    clearReplyResumable(session.chatId, session.firstMessageId);
};

/**
 * Finalize session - persist version, clean up active state, and record metrics.
 * Rejects when the version could not be stored, after the cleanup: the caller
 * then shows 重试 instead of the stored buttons.
 */
export const finalizeSession = async (
    session: BotMessageSession,
    options?: FinalizeOptions,
    onFinalized?: () => void
): Promise<void> => {
    // Prevent double finalization
    if (session.isFinalized) {
        console.log('[bot-message-service] Session already finalized, skipping');
        return;
    }
    session.isFinalized = true;
    const finishedAt = new Date();

    // The page of a link opened during generation must stop showing "generating"
    // even when the reply ends in an error or a stop
    finishLiveThinkingOf(session);

    // Last line of defense before the reply is versioned and stored: text that
    // never went through the stream processor loses its imitated `[#N]` labels
    // and raw PerQueryResult markers here too
    session.textBuffer = stripPerQueryResultCitations(stripContextLabel(session.textBuffer));

    let version: ResponseVersion | null = null;
    try {
        version = await persistFinalizedVersion(session, options);
    } catch (error) {
        console.error(
            `[bot-message-service] persist failed chat=${session.chatId} msg=${session.firstMessageId}:`,
            error
        );
        await markPersistFailed(session);
        throw error;
    } finally {
        releaseFinishedSession(session, options, version !== null, onFinalized);
    }

    // Prewarm any t.me message links cited in the persisted reply so the next
    // turn reads them from cache without blocking.
    enqueueTgMessageLinkAcquire(
        typeof session.api?.getChat === 'function' ? createTgChatLookup(session.api) : null,
        {
            chatId: session.chatId,
            chatTitle: null,
            messageId: session.firstMessageId,
            text: version.text,
        }
    );

    // After the cleanup, and never throwing: a failed metrics write costs the
    // panel one row, not the reply its finalize. An unsaved reply has no
    // version id to record.
    await recordReplyMetric(session, {
        versionId: version.versionId,
        errorMessage: options?.errorMessage,
        errorKind: options?.errorKind,
        wasStoppedByUser: options?.wasStoppedByUser ?? false,
        finishedAt,
    });
};

/**
 * Handle session error — persistence only. The partial text is saved as the
 * version/message content and the error string goes into the separate
 * version.errorMessage field. The visible "partial + error line" edit is
 * owned by response-handler's handleResponseError (single owner: avoids the
 * old double-edit where two different messages got conflicting error text).
 */
export const handleSessionError = async (
    session: BotMessageSession,
    error: Error,
    onFinalized?: () => void
): Promise<void> => {
    console.error('[bot-message-service] Session error:', error);

    // No request out yet means the reply failed while reading or building
    const errorKind = classifyErrorKind(error, { beforeRequest: session.metrics.requestStartedAt === null });
    pushRecentReplyError({
        at: new Date(),
        chatId: session.chatId,
        model: session.model,
        errorKind,
        errorSummary: summarizeErrorMessage(error.message),
        firstMessageId: session.firstMessageId,
    });

    await finalizeSession(
        session,
        {
            errorMessage: error.message,
            errorKind,
        },
        onFinalized
    );
};
