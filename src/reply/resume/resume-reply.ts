/**
 * A reply picked up from its kept checkpoint (design 2026-1112-1123 §6.5).
 * It runs like a retry, a new version in the same messages, with one
 * difference: nothing of the context is rebuilt. The request is the one the
 * checkpoint had ready, the tools get the state the interrupted version left,
 * and the platform replays what that version showed before it goes on.
 *
 * The checkpoint stays recoverable throughout. Until a new session exists, a
 * failure puts it back as it was. From then on the new ChatContext starts out
 * holding it, so a failure or a stop before the loop hands over a newer one
 * keeps the same checkpoint again, on the new version, through the normal
 * save paths.
 */
import type { Context } from 'grammy';
import {
    capabilitiesOf,
    isOpenCodeGoModel,
    logReplyTraits,
    openCodeGoSessionId,
    resolveRuntimeTraits,
} from '../../ai/index.js';
import { getMessage } from '../../db/index.js';
import type { BotMessageSession } from '../../services/bot-message-service.js';
import { startRetry } from '../../services/index.js';
import { chatTitleOf } from '../../telegram/chat-title.js';
import {
    addCapabilityEvent,
    recordContextSize,
    recordImageGeneration,
    recordResumedRounds,
    recordThinkingEffort,
    setCatalogVersion,
} from '../../services/reply-metrics-draft.js';
import { userFacingError } from '../../shared/errors.js';
import { to } from '../../shared/result.js';
import { setContextNumbering } from '../../state.js';
import { resolveContextRoot } from '../context-root.js';
import { executeReplyTurn, runStreamedAttempt } from '../execute-reply-turn.js';
import {
    closeInterjectionChannel,
    createInterjectionHook,
    dispatchFallbackInterjections,
    getStandaloneReplyRunner,
    INTERJECTION_INJECTED_STATUS,
    openInterjectionChannel,
    type InterjectionChannel,
    type StandaloneReplyRunner,
} from '../interjection/index.js';
import { priorityRequestOf } from '../priority-request.js';
import { thinkingRequestOf } from '../thinking-request.js';
import {
    createChatContextForRetry,
    handleResponseError,
    type ChatContext,
} from '../response-handler.js';
import { buildReplyToolContext, createReplyTools } from '../tools/index.js';
import type { CheckpointRegistry } from './checkpoint-registry.js';
import type { ResumePlan } from './continue-checks.js';
import { checkpointSinkFor } from './keep-checkpoint.js';
import { withDrainedContext } from './resume-facts.js';
import type { ReplyCheckpoint, ReplyResumeFacts } from './reply-checkpoint.js';

const factsOf = (entry: ReplyCheckpoint): ReplyResumeFacts => ({
    toolState: entry.toolState,
    context: entry.context,
    request: entry.request,
});

/**
 * The new attempt starts out as the interrupted one ended: its checkpoint at
 * hand, and on the metrics the rounds and tool calls that are not its own
 */
const seedFromCheckpoint = (chatContext: ChatContext, entry: ReplyCheckpoint): void => {
    chatContext.lastCheckpoint = entry.loop;
    chatContext.resumeFacts = factsOf(entry);
    recordResumedRounds(chatContext.session.metrics, entry.loop.completedRounds, entry.loop.toolUsage);
};

/** From the trigger read to the final delivery; every failure ends in handleResponseError */
const continueFromCheckpoint = async (
    ctx: Context,
    chatContext: ChatContext,
    entry: ReplyCheckpoint,
    plan: ResumePlan,
    channelRef: { current: InterjectionChannel | null }
): Promise<void> => {
    const { session } = chatContext;
    const { chatId, userMessageId } = entry;

    // The tools still act for the trigger's author
    const [msgErr, userMessage] = await to(getMessage(chatId, userMessageId));
    if (msgErr || !userMessage) {
        console.error('[resume] Failed to get user message:', msgErr);
        await handleResponseError(chatContext, msgErr ?? userFacingError('找不到原消息，请重新发送'));
        return;
    }
    const chat = ctx.chat;
    if (chat === undefined) {
        await handleResponseError(chatContext, userFacingError('无法识别当前会话，请重试'));
        return;
    }

    // The `#N` links of the replayed text and of what follows resolve
    // against the context the checkpoint was built on
    const displayNumbering = new Map(entry.context.numbering);
    const mutableContextIndex = new Map(entry.context.contextIndex);
    setContextNumbering(chatId, userMessageId, new Map(displayNumbering));
    recordContextSize(session.metrics, mutableContextIndex);

    const { model } = plan;
    const traits = resolveRuntimeTraits(model);
    logReplyTraits(traits);
    const capabilities = capabilitiesOf(traits);
    const rootId = await resolveContextRoot(chatId, userMessageId);
    const openCodeGoSession = isOpenCodeGoModel(model)
        ? openCodeGoSessionId(chatId, rootId)
        : null;

    // The checkpoint's tool state, this attempt's signal and Bot API. No
    // workspace manifest is added: round 1 of the checkpoint already carries it
    const signal = session.streamController.signal;
    const { tools, toolState } = createReplyTools(
        model,
        buildReplyToolContext({
            chat,
            triggerMessage: userMessage,
            contextIndex: mutableContextIndex,
            conversationRootIds: entry.context.conversationRootIds,
            signal,
            api: ctx.api,
            // A picture drawn (or failed) after the resume is tracked on this new attempt
            recordImageGeneration: (imageModel, usage, outcome) =>
                recordImageGeneration(session.metrics, imageModel, usage, outcome),
            onCapabilityEvent: (event) => addCapabilityEvent(session.metrics, event),
        }),
        plan.settings.toolOverrides,
        entry.toolState,
        capabilities,
        { notepadReadOnly: plan.settings.notepadReadOnly }
    );
    // The resumed version keeps the checkpoint's picture ids (gN/imgN/sN) alive
    // and resolves #N against the context it was built on
    chatContext.mediaState = toolState.media;
    chatContext.contextIndex = mutableContextIndex;
    session.rootId = rootId;
    session.conversationRootIds = entry.context.conversationRootIds;

    // The continue validated the setting against the checkpoint, so this is the
    // same thinking level the interrupted version asked for
    const thinking = thinkingRequestOf(model, plan.settings.thinkingEffort, traits);
    recordThinkingEffort(session.metrics, thinking.facts);
    setCatalogVersion(session.metrics, traits.catalogVersion);

    const canAcceptInterjections =
        chatContext.commandType === 'chat' &&
        tools.definitions.length > 0 &&
        capabilities.supportsClientTools === true;
    if (entry.context.interjectionMessageIds?.length) {
        session.interjectionMessageIds = [...entry.context.interjectionMessageIds];
    }
    if (entry.context.activeInterjectionAnchorIds?.length) {
        session.activeInterjectionAnchorIds = [...entry.context.activeInterjectionAnchorIds];
    }
    const interjectionChannel = canAcceptInterjections
        ? openInterjectionChannel({
              chatId,
              firstMessageId: session.firstMessageId,
              userMessageId,
              rootId,
              conversationRootIds: entry.context.conversationRootIds,
              capabilities,
              chatTitle: chatTitleOf(chat),
              signal,
              includedMessageIds: new Set(entry.context.contextMessageIds),
              ...(entry.context.interjectionMessageIds?.length
                  ? { initialInjectedMessageIds: entry.context.interjectionMessageIds }
                  : {}),
              ...(entry.context.activeInterjectionAnchorIds?.length
                  ? { initialActiveInterjectionAnchorIds: entry.context.activeInterjectionAnchorIds }
                  : {}),
              contextNumbering: {
                  numberOf: new Map(
                      [...mutableContextIndex.values()].map(
                          (item) => [item.messageId, item.number] as const
                      )
                  ),
                  byId: new Map(),
              },
              mutableContextIndex,
              displayNumbering,
              onInjectedStatus: () => {
                  chatContext.editor.setStatus(INTERJECTION_INJECTED_STATUS);
              },
              onInjectedCommitted: (ids) => {
                  session.interjectionMessageIds = [...ids];
              },
              onActiveInterjectionCommitted: (ids) => {
                  session.activeInterjectionAnchorIds = [...ids];
              },
              onResumeFactsSync: () => {
                  if (chatContext.resumeFacts === undefined) return;
                  chatContext.resumeFacts = withDrainedContext(
                      chatContext.resumeFacts,
                      displayNumbering,
                      mutableContextIndex
                  );
              },
          })
        : null;
    channelRef.current = interjectionChannel;
    const interjectionHook =
        interjectionChannel === null ? undefined : createInterjectionHook(interjectionChannel);

    await runStreamedAttempt(chatContext, {
        messages: [],
        config: {
            model,
            // Checked equal to what this click would build
            systemPrompt: entry.request.systemPrompt,
            ...(openCodeGoSession ? { sessionId: openCodeGoSession } : {}),
            signal,
            tools,
            usageSink: session.metrics.usage,
            checkpointSink: checkpointSinkFor(chatContext),
            ...(interjectionHook === undefined ? {} : { interjection: interjectionHook }),
            resumeFrom: entry.loop,
            traits,
            ...priorityRequestOf(plan.settings.geminiPriority),
            ...thinking.platform,
        },
        logTag: 'resume',
    });
};

/** startRetry, with the checkpoint put back when no new session came of it */
const startResumedSession = async (
    ctx: Context,
    entry: ReplyCheckpoint,
    plan: ResumePlan,
    registry: CheckpointRegistry
): Promise<BotMessageSession | null> => {
    const [startErr, session] = await to(
        startRetry(ctx, entry.firstMessageId, { model: plan.model })
    );
    if (startErr || !session) {
        console.error('[resume] Failed to start the resumed version; the checkpoint is kept:', startErr);
        registry.putBack(entry);
        return null;
    }
    return session;
};

/**
 * Run a taken checkpoint to the end of its new version. It deletes the
 * interrupted version's other messages (a stopped version's attachments
 * among them) and streams into the first one, as a retry does.
 */
export const resumeReply = async (
    ctx: Context,
    entry: ReplyCheckpoint,
    plan: ResumePlan,
    registry: CheckpointRegistry
): Promise<void> => {
    console.log(
        `[resume] continuing chat=${entry.chatId} first=${entry.firstMessageId} version=${entry.failedVersionId} rounds=${entry.loop.completedRounds}`
    );
    const session = await startResumedSession(ctx, entry, plan, registry);
    if (session === null) return;

    // The switch as the click found it: presentation only, the checks never compare it
    const chatContext = createChatContextForRetry(ctx, session, 'chat', { richReplies: plan.settings.richReplies });
    seedFromCheckpoint(chatContext, entry);

    const channelRef: { current: InterjectionChannel | null } = { current: null };
    try {
        const [flowErr] = await to(continueFromCheckpoint(ctx, chatContext, entry, plan, channelRef));
        // Something the flow did not expect: still end the version, keeping the checkpoint
        if (flowErr && !chatContext.isFinalized) {
            if (channelRef.current !== null) closeInterjectionChannel(channelRef.current, { failed: true });
            console.error('[resume] Resumed reply failed unexpectedly:', flowErr);
            await handleResponseError(chatContext, flowErr);
        } else if (flowErr) {
            if (channelRef.current !== null) closeInterjectionChannel(channelRef.current, { failed: true });
            console.error('[resume] Resumed reply failed after its final delivery:', flowErr);
        }
    } finally {
        const channel = channelRef.current;
        if (channel !== null) {
            closeInterjectionChannel(channel);
            const fallbackRunner: StandaloneReplyRunner =
                getStandaloneReplyRunner() ??
                ((targetCtx, opts) =>
                    executeReplyTurn({
                        ctx: targetCtx,
                        logTag: 'resume',
                        mode: {
                            kind: 'new',
                            userMessageId: targetCtx.message?.message_id ?? 0,
                            ...(opts.reusePlaceholderMessageId === undefined
                                ? {}
                                : { reusePlaceholderMessageId: opts.reusePlaceholderMessageId }),
                        },
                    }));
            await dispatchFallbackInterjections(channel, fallbackRunner).catch(
                (fallbackErr: unknown) => {
                    console.error('[resume] Interjection fallback dispatch failed:', fallbackErr);
                }
            );
        }
    }
};
