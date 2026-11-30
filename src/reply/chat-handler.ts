/**
 * Main chat handler
 * Handles incoming messages and coordinates AI responses
 */
import type { Bot, Context } from 'grammy';
import { countCodePoints } from '../shared/code-points.js';
import { to, isErr } from '../shared/result.js';
import { getMessage, rewriteMessageText } from '../db/index.js';
import {
    getRepliesHistory,
    findChildMessageIds,
    type ContextMessage,
} from '../db/queries/context-queries.js';
import {
    sendMessage,
    buildStaticSystemPrompt,
    capabilitiesOf,
    logReplyTraits,
    resolveRuntimeTraits,
    isOpenCodeGoModel,
    openCodeGoSessionId,
} from '../ai/index.js';
import {
    getContextNumbering,
    getMediaGroupIdTemp,
    isAsyncFileSavePending,
    isAsyncPreviewPending,
    isAsyncOcrPending,
    tryMarkUserMessageHandling,
} from '../state.js';
import { getFailedCustomEmojiAttachments } from '../db/queries/message-attachment-queries.js';
import { checkIfMentioned, isGroupChat } from '../util.js';
import { saveMessageLinks } from '../db/queries/context-queries.js';
import { buildContext } from './context-builder.js';
import { appendWorkspaceTailForReply } from './workspace/workspace-tail.js';
import { resolveContextRoot } from './context-root.js';
import { submitToMentionBatch } from './mention-batcher.js';
import { buildReplyToolContext, createReplyTools } from './tools/index.js';
import {
    createChatContext,
    processStream,
    sendFinalResponse,
    handleResponseError,
} from './response-handler.js';
import { handlePicbananaCommand, checkPicbananaCommand } from './commands/picbanana-handler.js';
import { handlePicgptCommand, checkPicgptCommand } from './commands/picgpt-handler.js';
import { handlePicgrokCommand, checkPicgrokCommand } from './commands/picgrok-handler.js';
import { handlePicCommand } from './commands/pic-command.js';
import { isPicCommandText } from './commands/pic-command-parser.js';
import { handleVidCommand } from './commands/vid-command.js';
import { isVidCommandText } from './commands/vid-command-parser.js';
import { dealChatCommand } from './commands/chat-command.js';
import { isChatCommandText } from './commands/chat-command-parser.js';
import { isJbCommandText, parseJbCommand, resolveJbPolicyTemplate, type JbCommand } from './commands/jb-command.js';
import {
    clearJailbreakSession,
    jailbreakPolicyText,
    listJailbreakSessions,
    readJailbreakSession,
    registerJailbreakSession,
} from '../services/jailbreak-session-service.js';
import { findCatalogRow } from '../services/model-catalog-service.js';
import { chatTitleOf } from '../telegram/chat-title.js';
import { snapshotReplySettings } from '../services/chat-settings-service.js';
import { resolveReplyAddendum } from '../services/prompt-templates-service.js';
import { effectiveReplyModel, resolveAccessTier, resolveTriggerAccess, type AccessTier } from '../services/access-tier.js';
import { checkTrialQuota } from '../services/trial-quota.js';
import { formatUserDisplayName } from '../shared/user-display-name.js';
import { buildStaticPromptOptions } from './static-prompt-options.js';
import { formatMediaFailureForUser, isFailedMediaHint } from './media-hint.js';
import { refuseTrialGeneration, refuseTrialQuota } from './commands/trial-refusal.js';
import { refuseImageChatModel } from './image-model-refusal.js';
import { triggerAccessNoteOf } from './trigger-access-note.js';
import { stopIfChatPaused } from './chat-pause.js';
import {
    markRequestStarted,
    recordContextSize,
    recordImageGeneration,
    recordThinkingEffort,
    setCatalogVersion,
} from '../services/reply-metrics-draft.js';
import { checkpointSinkFor } from './resume/keep-checkpoint.js';
import { captureResumeFacts } from './resume/resume-facts.js';
import { priorityRequestOf } from './priority-request.js';
import { thinkingRequestOf } from './thinking-request.js';

/** The generation command this text is, if any (denied ones are refused for trial users) */
const generationCommandName = (text: string): string | null => {
    const match = /^\/(picbanana|picgpt|picgrok|picunsafe|vidunsafe|pic|vid)(@\S+)?(\s|$)/.exec(text.trim());
    return match?.[1] ?? null;
};

/** A `/chat <link>` splice only gets a reaction back, never a message */
const acknowledgeSilently = async (ctx: Context): Promise<void> => {
    try {
        await ctx.react('👌');
    } catch (error) {
        console.error('[chat-handler] reaction on /chat link command failed:', error);
    }
};

// Slightly under the 70s acquisition backstop in autoSave: fresh link
// previews (Telegram-side embed generation) regularly take 30-60s
const MEDIA_WAIT_TIMEOUT_MS = 65000;

// Small media settles in well under a second; a silent grace period before the
// "downloading" notice keeps it from flashing on screen only to be deleted.
const NOTICE_GRACE_MS = 500;

/**
 * Whether the bot will actually reply to this message — used to gate the
 * "downloading media" feedback so unrelated group messages don't trigger it.
 */
const willReply = (ctx: Context): boolean => {
    const text = ctx.message?.text ?? ctx.message?.caption ?? '';
    if (/^\/(picbanana|picgpt|picgrok)(@\S+)?(\s|$)/.test(text)) return true;
    if (isPicCommandText(text)) return true;
    if (isVidCommandText(text)) return true;
    if (isChatCommandText(text)) return true;
    // `/jb` starts a jailbreak tree: it must run even without a mention, or a
    // group would need to mention the bot in the command line
    if (isJbCommandText(text)) return true;
    return checkIfMentioned(ctx, undefined);
};

/**
 * Collect the message ids whose media this reply depends on: the resolved
 * context tree (reply chain + /chat-added messages) plus every context
 * message's children. The children matter because media-group sub-images are
 * filtered out of the tree while their media still rides on it.
 *
 * A message whose media was left out (`/chat r` videos) is not waited for: its
 * bytes are never used, so waiting would only buy the delay the command
 * skipped. Such a message is always in the tree, so the ids dropped here cover
 * the children lookup as well.
 */
const collectContextMessageIds = async (
    chatId: number,
    history: ContextMessage[],
    selfId: number
): Promise<number[]> => {
    const omitted = new Set(
        history.filter((message) => message.mediaOmitted).map((message) => message.messageId)
    );
    const ids = new Set<number>([
        selfId,
        ...history
            .filter((message) => !omitted.has(message.messageId))
            .map((message) => message.messageId),
    ]);
    // Two bulk lookups (reply children + /chat links) instead of one query per node
    const children = await findChildMessageIds(chatId, [...ids]);
    children.forEach((id) => {
        if (!omitted.has(id)) ids.add(id);
    });
    return [...ids];
};

/** Immediate media ids for command paths: current message + reply target. */
const collectImmediateMediaIds = (ctx: Context): number[] => {
    const ids: number[] = [];
    if (ctx.message?.message_id) ids.push(ctx.message.message_id);
    if (ctx.message?.reply_to_message?.message_id) ids.push(ctx.message.reply_to_message.message_id);
    return ids;
};

const MEDIA_FAILURE_NOTICE_PREFIX = '⚠️ 以下媒体获取失败，不会纳入本次对话上下文：\n';

const formatMediaFailureNotice = (failures: readonly string[]): string =>
    `${MEDIA_FAILURE_NOTICE_PREFIX}${failures.map((failure) => `• ${failure}`).join('\n')}`;

/**
 * Collect user-facing Chinese failure lines for messages whose media could not
 * be fetched. Tasks that were in-flight during this wait (`pendingSet`) treat
 * any missing cached media as a failure, whereas already-persisted messages
 * require an explicit failed `mediaHint` so bot-sent files/widgets or legacy
 * rows never trigger false warnings.
 */
const collectMediaFailures = async (
    chatId: number,
    messageIds: readonly number[],
    pendingSet: ReadonlySet<number>,
    currentMessageId: number
): Promise<string[]> => {
    const failures: string[] = [];
    for (const id of messageIds) {
        const wasPending = pendingSet.has(id);
        const stuck = wasPending && isAsyncFileSavePending(chatId, id);
        const message = await getMessage(chatId, id);
        if (stuck) {
            failures.push(formatMediaFailureForUser(message?.mediaHint, { timedOut: true }));
            continue;
        }
        const hasMissingPrimaryMedia = Boolean(
            message?.mediaHint && !message.fileUniqueId && !message.file
        );
        if (hasMissingPrimaryMedia && (wasPending || isFailedMediaHint(message?.mediaHint))) {
            failures.push(formatMediaFailureForUser(message?.mediaHint));
        }
        if (wasPending || id === currentMessageId) {
            const failedEmoji = await getFailedCustomEmojiAttachments(chatId, id);
            if (failedEmoji.length > 0) {
                failures.push(`自定义 emoji：${failedEmoji.length} 个图像获取失败`);
            }
        }
    }
    return failures;
};

/**
 * Wait for the given messages' media to finish saving while keeping the user
 * informed: post a "downloading" notice up front; on success delete it so the
 * normal processing placeholder takes over seamlessly; on timeout/failure edit
 * it into a report of which media failed (and won't be in context).
 */
const awaitMediaWithFeedback = async (
    ctx: Context,
    ids: number[],
    options: { awaitOcr?: boolean } = {}
): Promise<void> => {
    if (!ctx.message || !ctx.chat) return;

    const chatId = ctx.chat.id;
    const currentMessageId = ctx.message.message_id;
    const idSet = new Set(ids);
    const immediateIds = collectImmediateMediaIds(ctx).filter((id) => idSet.has(id));

    const pending = ids.filter((id) => isAsyncFileSavePending(chatId, id));
    const pendingPreview = ids.filter((id) => isAsyncPreviewPending(chatId, id));
    // OCR is a fallback for models that can't see images; nobody else waits for it
    const pendingOcr = options.awaitOcr
        ? ids.filter((id) => isAsyncOcrPending(chatId, id))
        : [];
    const pendingSet = new Set(pending);
    const checkIds = [...new Set([...pending, ...immediateIds])];

    if (pending.length === 0 && pendingPreview.length === 0 && pendingOcr.length === 0) {
        // Nothing in flight: still check the immediate trigger and direct reply
        // target for already-persisted media failures (e.g. oversized or failed download).
        const failures = await collectMediaFailures(chatId, immediateIds, pendingSet, currentMessageId);
        if (failures.length > 0) {
            await to(
                ctx.reply(formatMediaFailureNotice(failures), {
                    reply_parameters: { message_id: currentMessageId },
                })
            );
        }
        return;
    }

    const allSettled = (): boolean =>
        pending.every((id) => !isAsyncFileSavePending(chatId, id)) &&
        pendingPreview.every((id) => !isAsyncPreviewPending(chatId, id)) &&
        pendingOcr.every((id) => !isAsyncOcrPending(chatId, id));

    // One shared deadline clock: the notice grace period spends the same budget
    // as the main wait, so the overall timeout is unchanged.
    const start = Date.now();
    const settledBefore = async (deadline: number): Promise<boolean> => {
        while (Date.now() < deadline && !allSettled()) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return allSettled();
    };
    const waitLoop = async (): Promise<void> => {
        await settledBefore(start + MEDIA_WAIT_TIMEOUT_MS);
    };

    // Silent grace: when everything settles fast (small media), skip the notice
    // entirely instead of flashing it and deleting it right away, while still
    // surfacing any fast-settling or persisted failure on the immediate target.
    if (await settledBefore(start + NOTICE_GRACE_MS)) {
        const failures = await collectMediaFailures(chatId, checkIds, pendingSet, currentMessageId);
        if (failures.length > 0) {
            await to(
                ctx.reply(formatMediaFailureNotice(failures), {
                    reply_parameters: { message_id: currentMessageId },
                })
            );
        }
        return;
    }

    // Post the notice; if it can't be sent, degrade to a silent wait.
    // Preview-only failures are silent (an enhancement, not core content), so
    // the notice text just reflects what is being waited on.
    const noticeText = pending.length
        ? '⏳ 正在获取消息中的媒体，请稍候…'
        : pendingPreview.length
            ? '⏳ 正在获取链接预览，请稍候…'
            : '⏳ 正在识别图片中的文字，请稍候…';
    const noticeResult = await to(
        ctx.reply(noticeText, {
            reply_parameters: { message_id: currentMessageId },
        })
    );
    if (isErr(noticeResult)) {
        await waitLoop();
        return;
    }
    const noticeId = noticeResult[1].message_id;

    await waitLoop();

    const failures = await collectMediaFailures(chatId, checkIds, pendingSet, currentMessageId);

    if (failures.length === 0) {
        // Seamless: drop the notice; the processing placeholder is sent next.
        await to(ctx.api.deleteMessage(chatId, noticeId));
    } else {
        // Keep the notice, turn it into a failure report.
        await to(
            ctx.api.editMessageText(chatId, noticeId, formatMediaFailureNotice(failures))
        );
    }
};

/**
 * Check if message should be skipped (duplicate media group)
 */
const shouldSkipMessage = (ctx: Context): boolean => {
    // Any media-group member (photo / video / document / ...) other than the
    // first one should be skipped — the first member carries the whole group.
    const mediaGroupId = ctx.update?.message?.media_group_id;
    if (!mediaGroupId) return false;

    const mediaGroupTemp = getMediaGroupIdTemp();

    return (
        mediaGroupTemp.chatId === ctx.chat?.id &&
        mediaGroupTemp.mediaGroupId === mediaGroupId &&
        mediaGroupTemp.messageId !== ctx.message?.message_id
    );
};

/**
 * Main reply handler
 */
export const handleReply = async (
    ctx: Context,
    options?: { mention?: boolean; jbPrompt?: string }
): Promise<void> => {
    if (!ctx.message || !ctx.chat) return;

    // Check if bot was mentioned
    if (!checkIfMentioned(ctx, options?.mention)) return;

    // Skip duplicate media group messages (any media type, not just photos)
    if (shouldSkipMessage(ctx)) return;

    const chatId = ctx.chat.id;
    const userMessageId = ctx.message.message_id;
    // Taken once: a settings change during the media wait or the stream only
    // affects later replies. The trigger user decides the tier and, for a trial
    // user, replaces the chat's model with the cheap one (design D1-C/D2).
    const settings = snapshotReplySettings(chatId);
    const triggerAccess = await resolveTriggerAccess(
        ctx.from?.id ?? null,
        ctx.from ? formatUserDisplayName({ firstName: ctx.from.first_name, lastName: ctx.from.last_name }) : null,
        chatId
    );
    const access = triggerAccess.tier;
    // The reply tree this turn belongs to; a `/jb` root makes the tree run under
    // its policy (design 2026-1128-0045). Trial users never get it: the command
    // itself is refused for them, and a session is re-checked here so a tier
    // change cannot leak a policy into their turns.
    const rootId = await resolveContextRoot(chatId, userMessageId);
    const jbSession = access === 'trial' ? null : await readJailbreakSession(chatId, rootId);
    const jbPolicy = jbSession === null ? null : await jailbreakPolicyText(jbSession);
    const model =
        jbSession?.model !== null && jbSession?.model !== undefined && jbPolicy !== null
            ? jbSession.model
            : effectiveReplyModel(access, settings.model);
    // The addendum is frozen here with the other settings: templates can change
    // mid-reply (and the session auto switch can pull more of them in), but this
    // attempt keeps the combination it started with.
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
            `[chat-handler] addendum templates: ${addendum.applied.map((template) => template.name).join(', ')} (chat ${chatId}, model ${model})`
        );
    }
    // The trial spend cap, decided before the media wait, the typing indicator
    // and the placeholder: a used-up quota costs the user one notice and
    // nothing else (design 2026-1116-1500 §D7 #1). The same value fills the
    // runtime tail of a reply that is allowed to start.
    const trialSpend = await checkTrialQuota(access, ctx.from?.id ?? null);
    if (await refuseTrialQuota(ctx, trialSpend)) return;
    const traits = resolveRuntimeTraits(model);
    // Before the media wait and the placeholder: nothing about this reply starts
    if (await refuseImageChatModel(ctx, model, traits)) return;
    logReplyTraits(traits);
    const capabilities = capabilitiesOf(traits);

    // Resolve the context tree (reply chain + any messages /chat pulled in)
    // to learn which media this reply depends on, then wait for any
    // still downloading — with feedback — before the placeholder. buildContext
    // re-walks the tree AFTER this wait so freshly-downloaded files are read.
    const contextTree = await getRepliesHistory(chatId, userMessageId, { excludeSelf: false });
    await awaitMediaWithFeedback(
        ctx,
        await collectContextMessageIds(chatId, contextTree, userMessageId),
        // Only a model that can't see images has anything to gain from the OCR
        { awaitOcr: !capabilities.supportsImageInput }
    );

    // Create chat context (includes processing message and typing indicator)
    const chatContext = await createChatContext(ctx, {
        model,
        richReplies: settings.richReplies,
        accessTier: access,
    });
    if (!chatContext) {
        console.error('[chat-handler] Failed to create chat context');
        return;
    }

    // Get message from database
    const msgResult = await to(getMessage(chatId, userMessageId));
    if (isErr(msgResult)) {
        await handleResponseError(chatContext, msgResult[0]);
        return;
    }
    const msg = msgResult[1];
    if (!msg) {
        await handleResponseError(chatContext, new Error('读取消息失败'));
        return;
    }

    // Build AI context (buildContext walks the reply tree itself, post-wait, so
    // media downloaded during the wait is now included).
    const ctxResult = await to(buildContext(msg, {
        capabilities,
        model,
        chatTitle: chatTitleOf(ctx.chat),
        chatAddendum: addendum.text,
        triggerAccess: triggerAccessNoteOf(triggerAccess, trialSpend),
        ...(options?.jbPrompt === undefined ? {} : { triggerText: options.jbPrompt }),
    }));
    if (isErr(ctxResult)) {
        await handleResponseError(chatContext, ctxResult[0]);
        return;
    }
    const built = ctxResult[1];
    const builtAt = Date.now();
    const { messages: chatContents, contextIndex } = built;
    recordContextSize(chatContext.session.metrics, contextIndex);

    // Argon rides the OpenCode Go subscription, which wants one stable session id
    // per conversation: the reply-tree root identifies exactly that.
    const openCodeGoSession = isOpenCodeGoModel(model)
        ? openCodeGoSessionId(chatId, rootId)
        : null;

    const signal = chatContext.session.streamController.signal;
    const { tools, availability, workspaceState, toolState, availableSkills } = createReplyTools(
        model,
        buildReplyToolContext({
            chat: ctx.chat,
            triggerMessage: msg,
            contextIndex,
            conversationRootIds: built.conversationRootIds,
            signal,
            api: ctx.api,
            // A picture drawn inside this reply is billed to the same attempt
            recordImageGeneration: (imageModel, usage) =>
                recordImageGeneration(chatContext.session.metrics, imageModel, usage),
        }),
        settings.toolOverrides,
        access,
        undefined,
        capabilities
    );
    // The reply's picture references resolve through its tool state (gN/imgN/sN)
    // and the context numbering the request just used (#N)
    chatContext.mediaState = toolState.media;
    chatContext.contextIndex = contextIndex;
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
    });

    const staticPrompt = buildStaticSystemPrompt(model, buildStaticPromptOptions(availability), capabilities);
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
        promptAddendum: addendum.text,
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

    // Send to AI and get stream
    markRequestStarted(chatContext.session.metrics);
    const streamResult = await to(
        sendMessage(chatContents, {
            model,
            systemPrompt,
            ...(openCodeGoSession ? { sessionId: openCodeGoSession } : {}),
            signal,
            tools,
            usageSink: chatContext.session.metrics.usage,
            checkpointSink: checkpointSinkFor(chatContext),
            traits,
            ...priorityRequestOf(access, settings.geminiPriority),
            ...thinking.platform,
        })
    );
    if (isErr(streamResult)) {
        await handleResponseError(chatContext, streamResult[0]);
        return;
    }
    const stream = streamResult[1];

    // Process stream and update message
    const processResult = await to(processStream(stream, chatContext));
    if (isErr(processResult)) {
        await handleResponseError(chatContext, processResult[0]);
        return;
    }
    const response = processResult[1];

    // Send final response
    const sendResult = await to(sendFinalResponse(chatContext, response));
    if (isErr(sendResult)) {
        console.error('[chat-handler] Failed to send final response:', sendResult[0]);
    }
};

const JB_USAGE_TEXT =
    '用法：\n' +
    '/jb [policy:<名称>] [model:<模型>] <提示词> — 把这条消息所在的会话树切成破甲会话\n' +
    '/jb off — 在当前树内撤销\n' +
    '/jb list — 列出本聊天里还在生效的破甲会话';

const JB_NO_PERMISSION_TEXT = '破甲会话只对 owner 与完整权限用户开放。';

const replyToTrigger = async (ctx: Context, text: string): Promise<void> => {
    const messageId = ctx.message?.message_id;
    await ctx.reply(text, messageId === undefined ? {} : { reply_parameters: { message_id: messageId } });
};

/** `/jb …`: register (or clear) this message's tree and, for a start, run the reply */
export const handleJbCommand = async (ctx: Context, command: JbCommand, access: AccessTier): Promise<void> => {
    if (!ctx.chat || !ctx.message) return;
    const chatId = ctx.chat.id;
    const messageId = ctx.message.message_id;
    const userId = ctx.from?.id ?? 0;
    // A `/jb` sent as a reply lands in the existing tree: the scope is the tree's
    // root, not this message, or the lookup would never match that tree
    const rootId = await resolveContextRoot(chatId, messageId);

    if (command.kind === 'help') {
        await replyToTrigger(ctx, JB_USAGE_TEXT);
        return;
    }
    if (access === 'trial') {
        await replyToTrigger(ctx, JB_NO_PERMISSION_TEXT);
        return;
    }
    if (command.kind === 'off') {
        const removed = await clearJailbreakSession(chatId, rootId);
        await replyToTrigger(ctx, removed ? '已撤销这棵树的破甲策略。' : '这条消息不是破甲会话的根。');
        return;
    }
    if (command.kind === 'list') {
        const sessions = await listJailbreakSessions(chatId);
        if (sessions.length === 0) {
            await replyToTrigger(ctx, '本聊天没有生效中的破甲会话。');
            return;
        }
        const lines = sessions.map((session) => {
            const expires = new Date(session.expiresAt).toLocaleString('zh-CN', { hour12: false });
            return `#${session.rootMessageId} · 策略 ${session.profileId}${session.model ? ` · ${session.model}` : ''} · 到期 ${expires}`;
        });
        await replyToTrigger(ctx, lines.join('\n'));
        return;
    }

    const template = await resolveJbPolicyTemplate(command.policyName, userId);
    if (template === null) {
        await replyToTrigger(
            ctx,
            command.policyName === null
                ? '面板里还没有名字以 policy: 开头的策略模板，先建一个再用 /jb。'
                : `没有找到可用的策略模板：${command.policyName}`
        );
        return;
    }
    if (command.model !== null) {
        const entry = await findCatalogRow(command.model);
        if (entry === null || !entry.enabled) {
            await replyToTrigger(ctx, `目录里没有启用中的模型：${command.model}`);
            return;
        }
    }
    // The command line leaves the stored message: the prompt is what the tree's
    // history should carry, and the immediate reply builds from that same row
    await rewriteMessageText(chatId, messageId, command.prompt);
    await registerJailbreakSession({
        chatId,
        rootMessageId: rootId,
        profileId: template.id,
        model: command.model,
        createdBy: userId,
    });
    console.log(`[jb] chat=${chatId} root=${rootId} profile=${template.id} model=${command.model ?? 'chat'}`);
    // The command message itself is the tree root; the reply runs on the prompt
    // that followed the options, with the command line left out of the context
    await handleReply(ctx, { mention: true, jbPrompt: command.prompt });
};

/**
 * Register chat handler on bot
 */
export const registerChatHandler = (bot: Bot): void => {
    bot.on(['msg:text', 'msg:photo', 'msg:sticker', 'msg:voice', 'msg:audio', 'msg:video', 'msg:video_note', 'msg:document'], async (ctx, next) => {
        // Call next middleware first
        next();

        // Process message after middleware chain.
        // NOTE: this runs detached from grammy's middleware chain, so errors here
        // do NOT reach bot.catch — they must be caught here or they crash the process.
        setTimeout(async () => {
            try {
                if (!ctx.message || !ctx.chat) return;

                // Only proceed for messages we'll actually reply to, so the
                // "downloading media" feedback never fires on unrelated messages.
                if (!willReply(ctx)) return;

                // Idempotency (covers all reply paths; also prevents a duplicate
                // trigger from posting two "downloading" notices).
                if (!tryMarkUserMessageHandling(ctx.chat.id, ctx.message.message_id)) return;

                // A paused chat generates nothing on any path below (replies,
                // /chat summons and splices, /pic, /vid, /picbanana, /picgpt, /picgrok)
                if (await stopIfChatPaused(ctx)) return;

                const text = ctx.message.text ?? ctx.message.caption ?? '';

                // `/jb` is a command that produces an AI reply, so it runs on the
                // reply path (like /chat) rather than as a grammy command
                const jbCommand = parseJbCommand(text);
                if (jbCommand !== null) {
                    const jbAccess = await resolveAccessTier(ctx.from?.id ?? null, ctx.chat?.id ?? null);
                    await handleJbCommand(ctx, jbCommand, jbAccess);
                    return;
                }
                const isGenerationCommand =
                    /^\/(picbanana|picgpt|picgrok)(@\S+)?(\s|$)/.test(text) ||
                    isPicCommandText(text) ||
                    isVidCommandText(text);

                if (isGenerationCommand) {
                    // The trigger user's tier decides both the trial spend cap
                    // and the denied commands; both stop before the media wait
                    const access = await resolveAccessTier(ctx.from?.id ?? null, ctx.chat?.id ?? null);
                    // The cap first: a used-up quota is the trial user's current
                    // situation, and it also stops the commands they may not run
                    if (await refuseTrialQuota(ctx, await checkTrialQuota(access, ctx.from?.id ?? null))) return;
                    const generationCommand = generationCommandName(text);
                    if (generationCommand !== null && (await refuseTrialGeneration(ctx, access, generationCommand))) return;
                    // These read reference images during the check, so wait for
                    // the current + reply target media first (with feedback).
                    await awaitMediaWithFeedback(ctx, collectImmediateMediaIds(ctx));

                    if (isPicCommandText(text)) {
                        await handlePicCommand(ctx);
                        return;
                    }

                    if (isVidCommandText(text)) {
                        await handleVidCommand(ctx);
                        return;
                    }

                    const [, picbananaData] = await checkPicbananaCommand(ctx);
                    if (picbananaData) {
                        await handlePicbananaCommand(ctx, picbananaData, access);
                        return;
                    }
                    const [, picgptData] = await checkPicgptCommand(ctx);
                    if (picgptData) {
                        await handlePicgptCommand(ctx, picgptData, access);
                        return;
                    }
                    const [, picgrokData] = await checkPicgrokCommand(ctx);
                    if (picgrokData) {
                        await handlePicgrokCommand(ctx, picgrokData, access);
                        return;
                    }
                    return;
                }

                // /chat extends the context tree (writes message_links); run it
                // BEFORE the wait (which happens inside handleReply, before
                // buildContext) so the wait covers the messages /chat pulls in.
                const outcome = await dealChatCommand(ctx);
                if (
                    outcome.type === 'help-shown' ||
                    outcome.type === 'too-many' ||
                    outcome.type === 'declined'
                ) {
                    return;
                }
                if (outcome.type === 'linked') {
                    // Splicing conversations is not a summon: acknowledge and stop
                    await acknowledgeSilently(ctx);
                    return;
                }
                if (outcome.type === 'ready') {
                    // A /chat summon is a request to reply even without an
                    // @mention; it never joins a batch window.
                    await handleReply(ctx, { mention: true });
                    return;
                }

                // Skip duplicate media-group members BEFORE batching so an
                // album contributes exactly one batch member (its first).
                if (shouldSkipMessage(ctx)) return;

                // A burst of trigger messages from the same user — a forwarded
                // run, an album + typed question, or a long paste the client
                // split into several messages — merges into one trigger; the
                // earlier members ride into the context as links on the anchor,
                // exactly like the bystanders /chat pulls in.
                //
                // In a group the trigger is explicit, so the batch is keyed by
                // the context instead: A and B answering in the same reply tree
                // moments apart merge into one reply that sees both.
                const contextKey = isGroupChat(ctx) && ctx.chat
                    ? await resolveContextRoot(ctx.chat.id, ctx.message.message_id)
                    : undefined;

                submitToMentionBatch(ctx, {
                    contextKey,
                    onFlush: async (anchorCtx, earlierMessageIds) => {
                        if (earlierMessageIds.length && anchorCtx.chat && anchorCtx.message) {
                            await saveMessageLinks(
                                anchorCtx.chat.id,
                                anchorCtx.message.message_id,
                                earlierMessageIds
                            );
                        }
                        // The anchor passed checkIfMentioned before entering the
                        // batch, so the re-check is skipped via mention: true.
                        await handleReply(anchorCtx, { mention: true });
                    },
                });
            } catch (error) {
                console.error('[chat-handler] Unhandled error in deferred reply processing:', error);
            }
        });
    });
};

// Re-export for backward compatibility
export { handleReply as reply };
