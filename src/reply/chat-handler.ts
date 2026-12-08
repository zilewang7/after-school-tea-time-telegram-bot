/**
 * Main chat handler
 * Handles incoming messages and coordinates AI responses
 */
import type { Bot, Context } from 'grammy';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { getTimeZone } from '../config/runtime.js';
import { to, isErr } from '../shared/result.js';
import { getMessage, rewriteMessageText } from '../db/index.js';
import {
    findChildMessageIds,
    type ContextMessage,
} from '../db/queries/context-queries.js';
import { getRepliesHistory } from '../services/context-history-service.js';
import { boldText, codeText, plainText } from '../telegram/formatters/entity-text.js';
import {
    renderExpandableBlock,
    replyMarkdown,
    type MarkdownContent,
} from '../telegram/markdown-message.js';
import {
    getMediaGroupIdTemp,
    isAsyncFileSavePending,
    isAsyncPreviewPending,
    isAsyncOcrPending,
    tryMarkUserMessageHandling,
} from '../state.js';
import { getFailedCustomEmojiAttachments } from '../db/queries/message-attachment-queries.js';
import { checkIfMentioned, isGroupChat } from '../util.js';
import { saveMessageLinks } from '../db/queries/context-queries.js';
import { resolveContextRoot } from './context-root.js';
import { executeReplyTurn } from './execute-reply-turn.js';
import { tryRouteAndEnqueueInterjection } from './interjection/index.js';
import { submitToMentionBatch } from './mention-batcher.js';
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
    listJailbreakSessions,
    registerJailbreakSession,
} from '../services/jailbreak-session-service.js';
import { findCatalogRow } from '../services/model-catalog-service.js';
import { formatMediaFailureForUser, isFailedMediaHint } from './media-hint.js';
import { stopIfChatPaused } from './chat-pause.js';

/** A `/chat <link>` splice or idle `/add` only gets a reaction back, never a reply */
const acknowledgeSilently = async (ctx: Context): Promise<void> => {
    try {
        await ctx.react('👌');
    } catch (error) {
        console.error('[chat-handler] reaction on context command failed:', error);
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
    options?: {
        mention?: boolean;
        jbPrompt?: string;
        bypassInterjection?: boolean;
        reusePlaceholderMessageId?: number;
    }
): Promise<void> => {
    if (!ctx.message || !ctx.chat) return;

    // Check if bot was mentioned
    if (!checkIfMentioned(ctx, options?.mention)) return;

    // Skip duplicate media group messages (any media type, not just photos)
    if (shouldSkipMessage(ctx)) return;

    const userMessageId = ctx.message.message_id;
    await executeReplyTurn({
        ctx,
        logTag: 'chat-handler',
        mode: {
            kind: 'new',
            userMessageId,
            ...(options?.jbPrompt === undefined ? {} : { triggerText: options.jbPrompt }),
            ...(options?.reusePlaceholderMessageId === undefined
                ? {}
                : { reusePlaceholderMessageId: options.reusePlaceholderMessageId }),
            beforeSession: async ({ chatId, supportsImageInput }) => {
                // Resolve the context tree (reply chain + any messages /chat pulled in)
                // to learn which media this reply depends on, then wait for any
                // still downloading — with feedback — before the placeholder. buildContext
                // re-walks the tree AFTER this wait so freshly-downloaded files are read.
                const contextTree = await getRepliesHistory(chatId, userMessageId, { excludeSelf: false });
                await awaitMediaWithFeedback(
                    ctx,
                    await collectContextMessageIds(chatId, contextTree, userMessageId),
                    // Only a model that can't see images has anything to gain from the OCR
                    { awaitOcr: !supportsImageInput }
                );
            },
        },
    });
};

const JB_USAGE_MARKDOWN = [
    '**破甲会话用法**',
    '- `/jb [policy:<名称>] [model:<模型>] <提示词>` — 把当前消息所在的会话树切为破甲会话',
    '- `/jb off` — 在当前会话树内撤销破甲策略',
    '- `/jb list` — 列出本聊天里生效中的破甲会话',
].join('\n');

const JB_LIST_COLLAPSE_THRESHOLD = 5;

const replyToTrigger = async (ctx: Context, text: string): Promise<void> => {
    const messageId = ctx.message?.message_id;
    await ctx.reply(text, messageId === undefined ? {} : { reply_parameters: { message_id: messageId } });
};

const replyMarkdownToTrigger = async (ctx: Context, content: MarkdownContent): Promise<void> => {
    const messageId = ctx.message?.message_id;
    await replyMarkdown(
        ctx,
        content,
        messageId === undefined ? {} : { reply_parameters: { message_id: messageId } }
    );
};

/** `/jb …`: register (or clear) this message's tree and, for a start, run the reply */
export const handleJbCommand = async (ctx: Context, command: JbCommand): Promise<void> => {
    if (!ctx.chat || !ctx.message) return;
    const chatId = ctx.chat.id;
    const messageId = ctx.message.message_id;
    const userId = ctx.from?.id ?? 0;
    // A `/jb` sent as a reply lands in the existing tree: the scope is the tree's
    // root, not this message, or the lookup would never match that tree
    const rootId = await resolveContextRoot(chatId, messageId);

    if (command.kind === 'help') {
        await replyMarkdownToTrigger(ctx, JB_USAGE_MARKDOWN);
        return;
    }
    if (command.kind === 'off') {
        const removed = await clearJailbreakSession(chatId, rootId);
        await replyToTrigger(ctx, removed ? '已撤销这棵树的破甲策略。' : '当前会话树没有生效中的破甲策略。');
        return;
    }
    if (command.kind === 'list') {
        const sessions = await listJailbreakSessions(chatId);
        if (sessions.length === 0) {
            await replyToTrigger(ctx, '本聊天没有生效中的破甲会话。');
            return;
        }
        const timeZone = getTimeZone();
        const sessionLines: RenderedMessage = concatMessages(
            ...sessions.flatMap((session, index) => {
                const expires = new Date(session.expiresAt).toLocaleString('zh-CN', {
                    hour12: false,
                    timeZone,
                });
                return [
                    ...(index > 0 ? ['\n'] : []),
                    plainText('• '),
                    codeText(`#${session.rootMessageId}`),
                    plainText(` · 策略 ${session.profileId}`),
                    ...(session.model ? [plainText(' · '), codeText(session.model)] : []),
                    plainText(` · 到期 ${expires}`),
                ];
            })
        );
        const header = boldText(`生效中的破甲会话（${sessions.length}）`);
        const listMessage: RenderedMessage =
            sessions.length > JB_LIST_COLLAPSE_THRESHOLD
                ? concatMessages(header, '\n', renderExpandableBlock(sessionLines))
                : concatMessages(header, '\n', sessionLines);
        await replyMarkdownToTrigger(ctx, listMessage);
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
                // /chat summons and splices, /add, /pic, /vid, /picbanana, /picgpt, /picgrok)
                if (await stopIfChatPaused(ctx)) return;

                const text = ctx.message.text ?? ctx.message.caption ?? '';

                // `/jb` is a command that produces an AI reply, so it runs on the
                // reply path (like /chat) rather than as a grammy command
                const jbCommand = parseJbCommand(text);
                if (jbCommand !== null) {
                    await handleJbCommand(ctx, jbCommand);
                    return;
                }
                const isGenerationCommand =
                    /^\/(picbanana|picgpt|picgrok)(@\S+)?(\s|$)/.test(text) ||
                    isPicCommandText(text) ||
                    isVidCommandText(text);

                if (isGenerationCommand) {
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
                        await handlePicbananaCommand(ctx, picbananaData);
                        return;
                    }
                    const [, picgptData] = await checkPicgptCommand(ctx);
                    if (picgptData) {
                        await handlePicgptCommand(ctx, picgptData);
                        return;
                    }
                    const [, picgrokData] = await checkPicgrokCommand(ctx);
                    if (picgrokData) {
                        await handlePicgrokCommand(ctx, picgrokData);
                        return;
                    }
                    return;
                }

                // /chat and /add extend the context tree (write message_links);
                // run them BEFORE any media wait or interjection routing so the
                // links are already persisted for both handleReply and tool rounds.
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
                if (outcome.type === 'added') {
                    // `/add` never starts a new AI reply: inject into an active
                    // reply in the same context when one is running, else react 👌.
                    if (
                        await tryRouteAndEnqueueInterjection(ctx, [], {
                            allowStandaloneFallback: false,
                        })
                    ) {
                        return;
                    }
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
                        if (await tryRouteAndEnqueueInterjection(anchorCtx, earlierMessageIds)) {
                            return;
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
