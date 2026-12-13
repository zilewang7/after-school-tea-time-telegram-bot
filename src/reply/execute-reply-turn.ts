/**
 * Unified chat reply turn pipeline for both fresh replies and retries.
 * Keeps settings/jailbreak resolution, model refusal ordering, context & tool
 * assembly, resume-fact capture, streamed execution and error finalization in
 * one place so fresh replies and retries cannot drift.
 */
import type { Context } from 'grammy';
import type { Chat } from 'grammy/types';
import { match } from 'ts-pattern';
import { countCodePoints } from '../shared/code-points.js';
import { userFacingError } from '../shared/errors.js';
import { isErr, to } from '../shared/result.js';
import { getMessage, type BotResponse } from '../db/index.js';
import { getContextNumbering } from '../state.js';
import {
    buildStaticSystemPrompt,
    capabilitiesOf,
    isOpenCodeGoModel,
    logReplyTraits,
    openCodeGoSessionId,
    resolveRuntimeTraits,
    sendMessage,
} from '../ai/index.js';
import type {
    ModelCapabilities,
    PlatformConfig,
    RuntimeTraits,
    UnifiedMessage,
} from '../ai/types.js';
import { chatTitleOf } from '../telegram/chat-title.js';
import {
    snapshotReplySettings,
    type ReplySettingsSnapshot,
} from '../services/chat-settings-service.js';
import {
    jailbreakPolicyText,
    readJailbreakSession,
} from '../services/jailbreak-session-service.js';
import { emitReplyLifecycleEvent } from '../services/panel-event-bus.js';
import { resolveReplyAddendum } from '../services/prompt-templates-service.js';
import {
    addCapabilityEvent,
    markRequestStarted,
    recordContextSize,
    recordImageGeneration,
    recordThinkingEffort,
    setCatalogVersion,
} from '../services/reply-metrics-draft.js';
import { startRetry } from '../services/index.js';
import { buildContext } from './context-builder.js';
import { resolveContextRoot } from './context-root.js';
import { refuseImageChatModel } from './image-model-refusal.js';
import {
    closeInterjectionChannel,
    createInterjectionHook,
    dispatchFallbackInterjections,
    getStandaloneReplyRunner,
    INTERJECTION_INJECTED_STATUS,
    openInterjectionChannel,
    type InterjectionChannel,
    type StandaloneReplyRunner,
} from './interjection/index.js';
import { priorityRequestOf } from './priority-request.js';
import {
    createChatContext,
    createChatContextForRetry,
    handleResponseError,
    processStream,
    sendFinalResponse,
    type ChatContext,
} from './response-handler.js';
import { checkpointSinkFor } from './resume/keep-checkpoint.js';
import { captureResumeFacts } from './resume/resume-facts.js';
import { buildStaticPromptOptions } from './static-prompt-options.js';
import { thinkingRequestOf } from './thinking-request.js';
import { buildReplyToolContext, createReplyTools } from './tools/index.js';
import { appendWorkspaceTailForReply } from './workspace/workspace-tail.js';

export type ReplyTurnMode =
    | {
          readonly kind: 'new';
          readonly userMessageId: number;
          /** `/jb` stripped prompt override so the command line never reaches the model */
          readonly triggerText?: string;
          /** Existing transient status message (e.g. interjection notice) to edit in place as placeholder */
          readonly reusePlaceholderMessageId?: number;
          /** Optional pre-session hook (e.g. awaiting pending media/OCR before placeholder) */
          readonly beforeSession?: (prepared: ReplyTurnPrepared) => Promise<void>;
      }
    | {
          readonly kind: 'retry';
          readonly botResponse: BotResponse;
      };

export interface ReplyTurnPrepared {
    readonly chatId: number;
    readonly userMessageId: number;
    readonly rootId: number;
    readonly model: string;
    readonly supportsImageInput: boolean;
}

export interface ReplyTurnInput {
    readonly ctx: Context;
    readonly mode: ReplyTurnMode;
    readonly logTag: string;
}

export interface StreamedAttemptRequest {
    readonly messages: UnifiedMessage[];
    readonly config: PlatformConfig;
    readonly logTag: string;
}

const toError = (error: unknown): Error =>
    error instanceof Error ? error : new Error(String(error));

/** Shared stream execution primitive reused by executeReplyTurn and resume-reply. */
export const runStreamedAttempt = async (
    chatContext: ChatContext,
    request: StreamedAttemptRequest
): Promise<void> => {
    markRequestStarted(chatContext.session.metrics);
    emitReplyLifecycleEvent({
        chatId: chatContext.session.chatId,
        firstMessageId: chatContext.session.firstMessageId,
        rootId: chatContext.session.rootId ?? null,
        model: chatContext.session.model,
        phase: 'waiting',
        statusLine: chatContext.session.statusLine,
        finished: false,
    });
    const streamResult = await to(sendMessage(request.messages, request.config));
    if (isErr(streamResult)) {
        request.config.interjection?.onLoopEnd?.({ failed: true });
        console.error(`[${request.logTag}] Failed to send message:`, streamResult[0]);
        await handleResponseError(chatContext, toError(streamResult[0]));
        return;
    }

    const processResult = await to(processStream(streamResult[1], chatContext));
    if (isErr(processResult)) {
        // Close (or revoke recently-absorbed records if tool loop already closed) before error handling
        request.config.interjection?.onLoopEnd?.({ failed: true });
        console.error(`[${request.logTag}] Failed to process stream:`, processResult[0]);
        await handleResponseError(chatContext, toError(processResult[0]));
        return;
    }
    // Close the interjection window synchronously before finalizeSession starts
    request.config.interjection?.onLoopEnd?.();

    const sendResult = await to(sendFinalResponse(chatContext, processResult[1]));
    if (isErr(sendResult)) {
        request.config.interjection?.onLoopEnd?.({ failed: true });
        console.error(`[${request.logTag}] Failed to send final response:`, sendResult[0]);
    }
};

interface TurnBodyInput {
    readonly ctx: Context;
    readonly chat: Chat;
    readonly chatContext: ChatContext;
    readonly mode: ReplyTurnMode;
    readonly logTag: string;
    readonly settings: ReplySettingsSnapshot;
    readonly rootId: number;
    readonly userMessageId: number;
    readonly model: string;
    readonly jbPolicy: string | null;
    readonly addendumText: string | null;
    readonly traits: RuntimeTraits;
    readonly capabilities: ModelCapabilities;
    readonly channelRef: { current: InterjectionChannel | null };
}

const runTurnBody = async (input: TurnBodyInput): Promise<void> => {
    const {
        ctx,
        chat,
        chatContext,
        mode,
        logTag,
        settings,
        rootId,
        userMessageId,
        model,
        jbPolicy,
        addendumText,
        traits,
        capabilities,
        channelRef,
    } = input;
    const chatId = chat.id;

    // Load trigger message from database
    const msgResult = await to(getMessage(chatId, userMessageId));
    if (isErr(msgResult)) {
        console.error(`[${logTag}] Failed to get user message:`, msgResult[0]);
        await handleResponseError(chatContext, toError(msgResult[0]));
        return;
    }
    const userMessage = msgResult[1];
    if (!userMessage) {
        const missingMessage = match(mode)
            .with({ kind: 'new' }, () => userFacingError('读取消息失败，请重新发送'))
            .with({ kind: 'retry' }, () => userFacingError('找不到原消息，请重新发送'))
            .exhaustive();
        await handleResponseError(chatContext, missingMessage);
        return;
    }

    // Build AI context (for new replies, post-wait so freshly downloaded media is included;
    // for retries, exclude the bot response being retried)
    const modeContextOptions = match(mode)
        .with({ kind: 'new' }, (newMode) =>
            newMode.triggerText === undefined ? {} : { triggerText: newMode.triggerText }
        )
        .with({ kind: 'retry' }, (retryMode) => ({
            excludeMessageIds: [retryMode.botResponse.messageId],
        }))
        .exhaustive();

    const ctxResult = await to(
        buildContext(userMessage, {
            capabilities,
            model,
            chatTitle: chatTitleOf(chat),
            chatAddendum: addendumText,
            signal: chatContext.session.streamController.signal,
            ...modeContextOptions,
        })
    );
    if (isErr(ctxResult)) {
        console.error(`[${logTag}] Failed to build context:`, ctxResult[0]);
        await handleResponseError(chatContext, toError(ctxResult[0]));
        return;
    }
    const built = ctxResult[1];
    const builtAt = Date.now();
    const { messages: chatContents, contextIndex } = built;
    recordContextSize(chatContext.session.metrics, contextIndex);

    // Argon rides the OpenCode Go subscription, which wants one stable session id
    // per conversation: reuse the reply-tree root resolved above.
    const openCodeGoSession = isOpenCodeGoModel(model)
        ? openCodeGoSessionId(chatId, rootId)
        : null;

    const signal = chatContext.session.streamController.signal;
    const { tools, availability, workspaceState, toolState, availableSkills } = createReplyTools(
        model,
        buildReplyToolContext({
            chat,
            triggerMessage: userMessage,
            threadId: ctx.message?.message_thread_id ?? null,
            contextIndex,
            conversationRootIds: built.conversationRootIds,
            signal,
            api: ctx.api,
            // A picture drawn (or failed) inside this reply is tracked on this attempt
            recordImageGeneration: (imageModel, usage, outcome) =>
                recordImageGeneration(chatContext.session.metrics, imageModel, usage, outcome),
            onCapabilityEvent: (event) => addCapabilityEvent(chatContext.session.metrics, event),
        }),
        settings.toolOverrides,
        undefined,
        capabilities,
        { notepadReadOnly: settings.notepadReadOnly }
    );
    // Picture references (gN/imgN/sN) and context numbers (#N) resolve through this turn's state
    chatContext.mediaState = toolState.media;
    chatContext.contextIndex = contextIndex;
    chatContext.session.rootId = rootId;
    chatContext.session.conversationRootIds = built.conversationRootIds;

    // The skill catalog, workspace manifest and rich-reply notes are volatile,
    // so they ride the trigger message after the tool snapshot is known (the
    // static prompt stays byte-identical).
    const tail = await appendWorkspaceTailForReply({
        messages: chatContents,
        triggerTurnIndex: built.triggerTurnIndex,
        workspaceState,
        conversationRootIds: built.conversationRootIds,
        contextIndex,
        enabled: availability.workspace,
        handoff: availability.handoff,
        fileTools: availability.file,
        widgetTools: availability.widget,
        // A rich reply may embed pictures; the note is volatile, like the manifest
        richInlineImages: settings.richReplies === true && availability.sendImage,
        richReplies: settings.richReplies,
        availableSkills,
        notepad: availability.notepad,
        notepadReadOnly: availability.notepadReadOnly,
    });

    const staticPrompt = buildStaticSystemPrompt(
        model,
        buildStaticPromptOptions(availability),
        capabilities
    );
    // The jailbreak policy leads the system instruction: it states the operating
    // policy this tree runs under, and the bot's own rules follow as usual
    const systemPrompt = jbPolicy === null ? staticPrompt : `${jbPolicy}\n\n${staticPrompt}`;
    console.log(
        `[prompt] model=${model} head=${countCodePoints(systemPrompt)} ` +
            `legend=${built.legendChars} catalog=${tail.catalogChars} ` +
            `tools=${countCodePoints(JSON.stringify(tools.definitions))}`
    );

    // The chat's thinking level against this attempt's model: an empty fragment
    // for a model without data (the platform keeps its current request shape)
    const thinking = thinkingRequestOf(model, settings.thinkingEffort, traits);
    // Taken now, so a failure only adds the last checkpoint to keep it
    chatContext.resumeFacts = captureResumeFacts({
        model,
        systemPrompt,
        tools,
        toolState,
        contextIndex,
        // A continued reply renders its `#N` links with the same numbering
        numbering: getContextNumbering(chatId, userMessageId),
        conversationRootIds: built.conversationRootIds,
        promptAddendum: addendumText,
        promptAddendumCustom: settings.promptAddendum,
        promptTemplateIds: settings.promptTemplateIds,
        promptTemplatesAuto: settings.promptTemplatesAuto,
        thinkingEffort: settings.thinkingEffort,
        thinkingEffortSent: thinking.facts.sent,
        traits,
        builtAt,
    });

    recordThinkingEffort(chatContext.session.metrics, thinking.facts);
    setCatalogVersion(chatContext.session.metrics, traits.catalogVersion);

    // Strictly gate InterjectionChannel: only chat turns with active client tools
    // can ever pause between tool rounds; tool-less turns never open a channel.
    const canAcceptInterjections =
        chatContext.commandType === 'chat' &&
        tools.definitions.length > 0 &&
        capabilities.supportsClientTools === true;
    const displayNumbering = new Map(getContextNumbering(chatId, userMessageId) ?? []);
    const interjectionChannel = canAcceptInterjections
        ? openInterjectionChannel({
              chatId,
              firstMessageId: chatContext.session.firstMessageId,
              userMessageId,
              rootId,
              conversationRootIds: built.conversationRootIds,
              capabilities,
              chatTitle: chatTitleOf(chat),
              signal,
              includedMessageIds: built.includedMessageIds,
              contextNumbering: built.contextNumbering,
              mutableContextIndex: built.mutableContextIndex,
              displayNumbering,
              onInjectedStatus: () => {
                  chatContext.editor.setStatus(INTERJECTION_INJECTED_STATUS);
              },
              onInjectedCommitted: (ids) => {
                  chatContext.session.interjectionMessageIds = [...ids];
              },
              onResumeFactsSync: () => {
                  if (chatContext.resumeFacts === undefined) return;
                  chatContext.resumeFacts = {
                      ...chatContext.resumeFacts,
                      context: {
                          ...chatContext.resumeFacts.context,
                          numbering: new Map(displayNumbering),
                          contextIndex: built.mutableContextIndex,
                          contextMessageIds: [...built.mutableContextIndex.values()].map(
                              (entry) => entry.messageId
                          ),
                          ...(chatContext.session.interjectionMessageIds?.length
                              ? { interjectionMessageIds: [...chatContext.session.interjectionMessageIds] }
                              : {}),
                      },
                  };
              },
          })
        : null;
    channelRef.current = interjectionChannel;
    const interjectionHook =
        interjectionChannel === null ? undefined : createInterjectionHook(interjectionChannel);

    await runStreamedAttempt(chatContext, {
        messages: chatContents,
        config: {
            model,
            systemPrompt,
            ...(openCodeGoSession ? { sessionId: openCodeGoSession } : {}),
            signal,
            tools,
            usageSink: chatContext.session.metrics.usage,
            checkpointSink: checkpointSinkFor(chatContext),
            ...(interjectionHook === undefined ? {} : { interjection: interjectionHook }),
            traits,
            ...priorityRequestOf(settings.geminiPriority),
            ...thinking.platform,
        },
        logTag,
    });
};

/** Unified chat reply turn pipeline for both fresh replies and retries. */
export const executeReplyTurn = async (input: ReplyTurnInput): Promise<void> => {
    const { ctx, mode, logTag } = input;
    const chat = ctx.chat;
    if (!chat) return;

    const chatId = chat.id;
    const userMessageId = match(mode)
        .with({ kind: 'new' }, (newMode) => newMode.userMessageId)
        .with({ kind: 'retry' }, (retryMode) => retryMode.botResponse.userMessageId)
        .exhaustive();

    // Taken once: a settings change during the media wait or the stream only
    // affects later replies.
    const settings = snapshotReplySettings(chatId);
    // The reply tree this turn belongs to; a `/jb` root makes the tree run under
    // its policy (design 2026-1128-0045), including retries inside the tree.
    const rootId = await resolveContextRoot(chatId, userMessageId);
    const jbSession = await readJailbreakSession(chatId, rootId);
    const jbPolicy = jbSession === null ? null : await jailbreakPolicyText(jbSession);
    const model =
        jbSession?.model !== null && jbSession?.model !== undefined && jbPolicy !== null
            ? jbSession.model
            : settings.model;

    // The addendum is frozen here with the other settings: templates can change
    // mid-reply, but this attempt keeps the combination it started with.
    const addendum = await resolveReplyAddendum(
        chatId,
        {
            custom: settings.promptAddendum,
            templateIds: settings.promptTemplateIds,
            auto: settings.promptTemplatesAuto,
        },
        model
    );
    if (addendum.applied.length > 0) {
        console.log(
            `[${logTag}] addendum templates: ${addendum.applied.map((template) => template.name).join(', ')} (chat ${chatId}, model ${model})`
        );
    }

    const traits = resolveRuntimeTraits(model);
    // Before media wait, placeholder, or retry mutation: an image model refuses cleanly
    if (await refuseImageChatModel(ctx, model, traits)) return;
    logReplyTraits(traits);
    const capabilities = capabilitiesOf(traits);

    const prepared: ReplyTurnPrepared = {
        chatId,
        userMessageId,
        rootId,
        model,
        supportsImageInput: capabilities.supportsImageInput,
    };

    const chatContext = await match(mode)
        .with({ kind: 'new' }, async (newMode) => {
            if (newMode.beforeSession) {
                await newMode.beforeSession(prepared);
            }
            const created = await createChatContext(ctx, {
                model,
                richReplies: settings.richReplies,
                rootId,
                ...(newMode.reusePlaceholderMessageId === undefined
                    ? {}
                    : { reusePlaceholderMessageId: newMode.reusePlaceholderMessageId }),
            });
            if (!created) {
                console.error(`[${logTag}] Failed to create chat context`);
            }
            return created;
        })
        .with({ kind: 'retry' }, async (retryMode) => {
            const session = await startRetry(ctx, retryMode.botResponse.messageId, { model });
            if (!session) {
                console.error(`[${logTag}] Failed to create retry session`);
                return null;
            }
            return createChatContextForRetry(ctx, session, 'chat', {
                richReplies: settings.richReplies,
            });
        })
        .exhaustive();

    if (!chatContext) return;

    const channelRef: { current: InterjectionChannel | null } = { current: null };

    // Full-lifecycle safety net: any unexpected error thrown between session
    // creation and stream completion still finalizes the session and stops typing/editor.
    try {
        await runTurnBody({
            ctx,
            chat,
            chatContext,
            mode,
            logTag,
            settings,
            rootId,
            userMessageId,
            model,
            jbPolicy,
            addendumText: addendum.text,
            traits,
            capabilities,
            channelRef,
        });
    } catch (error) {
        if (channelRef.current !== null) {
            closeInterjectionChannel(channelRef.current, { failed: true });
        }
        const failure = toError(error);
        if (!chatContext.isFinalized) {
            console.error(`[${logTag}] Reply turn failed unexpectedly:`, failure);
            await handleResponseError(chatContext, failure);
        } else {
            console.error(`[${logTag}] Reply turn failed after its final delivery:`, failure);
        }
    } finally {
        const channel = channelRef.current;
        if (channel !== null) {
            // Double safety net: ensure channel is closed before dispatching fallbacks
            closeInterjectionChannel(channel);
            const fallbackRunner: StandaloneReplyRunner =
                getStandaloneReplyRunner() ??
                ((targetCtx, opts) =>
                    executeReplyTurn({
                        ctx: targetCtx,
                        logTag,
                        mode: {
                            kind: 'new',
                            userMessageId: targetCtx.message?.message_id ?? 0,
                            ...(opts.reusePlaceholderMessageId === undefined
                                ? {}
                                : { reusePlaceholderMessageId: opts.reusePlaceholderMessageId }),
                        },
                    }));
            // Runs strictly AFTER finalizeSession persisted writeBotMessageRow
            await dispatchFallbackInterjections(channel, fallbackRunner).catch(
                (fallbackErr: unknown) => {
                    console.error(`[${logTag}] Interjection fallback dispatch failed:`, fallbackErr);
                }
            );
        }
    }
};
