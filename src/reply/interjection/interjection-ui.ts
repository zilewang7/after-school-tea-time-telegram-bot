/**
 * Transient Telegram UI, `[单独回复]` callback handling, and post-finalize
 * coalesced fallback dispatch for mid-reply interjections (design §5, §7).
 *
 * Notice messages NEVER go through `sendBotNotice` / `writeBotMessageRow`, so
 * they never enter the `messages` table or pollute future conversation context.
 */
import type { Context } from 'grammy';
import { match } from 'ts-pattern';
import type { InterjectionHook } from '../../ai/types.js';
import { isOwnerUser } from '../../config/owner.js';
import { deriveMessageImages } from '../../services/model-image/message-images.js';
import { saveMessageLinks } from '../../db/queries/context-queries.js';
import { to } from '../../shared/result.js';
import { runApiCall } from '../../telegram/edit-coordinator.js';
import { buildInterjectionButtons } from '../../telegram/interjection-buttons.js';
import {
    applyReplyMarkupSafe,
    EMPTY_REPLY_MARKUP,
} from '../../telegram/response-buttons.js';
import { isGroupChat } from '../../util.js';
import { isCallbackChatPaused, PAUSED_CALLBACK_NOTICE, stopIfChatPaused } from '../chat-pause.js';
import { drainInterjectionsForNextRound } from './interjection-delta.js';
import { findTargetInterjectionChannel } from './interjection-router.js';
import {
    areMessagesRecentlyAbsorbed,
    closeInterjectionChannel,
    hasPendingDrainedEdits,
    markClaimedInterjectionsInjected,
    takeFallbackInterjections,
    takeMissedContextOnlyInterjections,
    tryEnqueueInterjection,
    tryPromoteInterjectionToStandalone,
    type InterjectionChannel,
    type InterjectionEntry,
} from './interjection-store.js';

export const INTERJECTION_WAITING_TEXT = '⏳ 插话中，等待当前回复接入…';
export const INTERJECTION_INJECTED_STATUS = '💬 已接入新插话';
const INTERJECTION_MERGED_FALLBACK_TEXT = '✓ 已并入当前回复';
const INTERJECTION_ADDED_FALLBACK_TEXT = '✓ 已加入上下文';
const INTERJECTION_EXPIRED_NOTICE = '插话已结束或按钮已过期';
const INTERJECTION_FORBIDDEN_NOTICE = '仅原发送者可转为单独回复';

export interface StandaloneReplyOptions {
    readonly reusePlaceholderMessageId?: number;
}

export type StandaloneReplyRunner = (
    ctx: Context,
    options: StandaloneReplyOptions
) => Promise<void>;

let registeredStandaloneRunner: StandaloneReplyRunner | null = null;

/** Register the L3 standalone reply runner (wired once by replyLoad, avoids cycles) */
export const setStandaloneReplyRunner = (runner: StandaloneReplyRunner | null): void => {
    registeredStandaloneRunner = runner;
};

/** Retrieve the registered standalone reply runner, if any */
export const getStandaloneReplyRunner = (): StandaloneReplyRunner | null => registeredStandaloneRunner;

/** Build the L2 InterjectionHook backed by an open L3 InterjectionChannel */
export const createInterjectionHook = (channel: InterjectionChannel): InterjectionHook => ({
    // Drained once and replayed as is on later rounds: the pictures become their
    // model-facing derivatives here, so every platform sends the same bytes
    drainForNextRound: async (roundNumber) =>
        deriveMessageImages(
            await drainInterjectionsForNextRound(channel, roundNumber, {
                onEntriesAlreadyIncluded: (entries) => {
                    void cleanupInjectedInterjectionNotices(entries).catch((error: unknown) => {
                        console.warn('[interjection] failed to clean already-included notices:', error);
                    });
                },
                onEntriesCancelled: (entries) => {
                    void cleanupSupersededInterjectionNotices(entries).catch((error: unknown) => {
                        console.warn('[interjection] failed to clean cancelled notices:', error);
                    });
                },
            }),
            { label: 'interjection', signal: channel.signal }
        ),
    markInjected: () => {
        const hadEditDiffs = hasPendingDrainedEdits(channel);
        const prevInjectedCount = channel.injectedMessageIds.size;
        const prevActiveCount = channel.activeInterjectionAnchorIds.size;
        const injected = markClaimedInterjectionsInjected(channel);
        if (channel.injectedMessageIds.size > prevInjectedCount) {
            channel.onInjectedCommitted?.(
                [...channel.injectedMessageIds].sort((left, right) => left - right)
            );
        }
        if (channel.activeInterjectionAnchorIds.size > prevActiveCount) {
            channel.onActiveInterjectionCommitted?.(
                [...channel.activeInterjectionAnchorIds].sort((left, right) => left - right)
            );
        }
        if (injected.length > 0 || hadEditDiffs) {
            channel.onInjectedStatus?.();
        }
        if (injected.length > 0) {
            void cleanupInjectedInterjectionNotices(injected).catch((error: unknown) => {
                console.warn('[interjection] failed to clean injected notices:', error);
            });
        }
    },
    onLoopEnd: (outcome) => {
        closeInterjectionChannel(channel, outcome);
    },
});

/** Send an unpersisted transient waiting notice (carrying `[单独回复]` for trigger interjections) */
const sendTransientInterjectionNotice = async (
    ctx: Context,
    anchorMessageId: number,
    entryId: string,
    allowStandaloneFallback: boolean
): Promise<number | null> => {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return null;

    const [error, sent] = await to(
        runApiCall(chatId, () =>
            ctx.api.sendMessage(chatId, INTERJECTION_WAITING_TEXT, {
                reply_parameters: { message_id: anchorMessageId },
                ...(allowStandaloneFallback ? { reply_markup: buildInterjectionButtons(entryId) } : {}),
            })
        )
    );
    if (error !== null || sent === undefined) {
        console.warn('[interjection] failed to send waiting notice:', error?.message);
        return null;
    }
    return sent.message_id;
};

/** Remove a transient notice message, falling back to clearing its inline keyboard */
const dismissTransientNotice = async (
    entry: InterjectionEntry,
    fallbackText?: string
): Promise<void> => {
    const noticeId = await entry.noticeReady;
    if (noticeId === null) return;

    const { api } = entry.anchorCtx;
    const [deleteError] = await to(
        runApiCall(entry.chatId, () => api.deleteMessage(entry.chatId, noticeId))
    );
    if (deleteError === null) return;

    if (fallbackText !== undefined) {
        const [editError] = await to(
            runApiCall(entry.chatId, () =>
                api.editMessageText(entry.chatId, noticeId, fallbackText, {
                    reply_markup: EMPTY_REPLY_MARKUP,
                })
            )
        );
        if (editError === null) return;
    }

    await applyReplyMarkupSafe(api, entry.chatId, noticeId, EMPTY_REPLY_MARKUP, {
        logTag: '[interjection]',
    });
};

/** Give a lightweight 👀 reaction on an absorbed user trigger message */
const reactSeenOnAnchor = async (
    ctx: Context,
    chatId: number,
    anchorMessageId: number
): Promise<void> => {
    await to(
        ctx.api.setMessageReaction(chatId, anchorMessageId, [{ type: 'emoji', emoji: '👀' }])
    );
};

/**
 * Clean up UI for entries that were just injected into the next tool round:
 * delete their transient notices (or strip buttons if delete fails) and give
 * a lightweight 👀 reaction on the user's message.
 */
export const cleanupInjectedInterjectionNotices = async (
    entries: readonly InterjectionEntry[]
): Promise<void> => {
    await Promise.all(
        entries.map(async (entry) => {
            await dismissTransientNotice(entry, INTERJECTION_MERGED_FALLBACK_TEXT);
            await reactSeenOnAnchor(entry.anchorCtx, entry.chatId, entry.anchorMessageId);
        })
    );
};

/** Clean up transient notices for superseded/cancelled entries so no zombie buttons linger */
export const cleanupSupersededInterjectionNotices = async (
    entries: readonly InterjectionEntry[]
): Promise<void> => {
    await Promise.all(entries.map((entry) => dismissTransientNotice(entry)));
};

/** Clean up notices for context-only entries (`/add`) that missed the final round and react 👌 */
const settleMissedContextOnlyNotices = async (
    entries: readonly InterjectionEntry[]
): Promise<void> => {
    await Promise.all(
        entries.map(async (entry) => {
            await dismissTransientNotice(entry, INTERJECTION_ADDED_FALLBACK_TEXT);
            await to(
                entry.anchorCtx.api.setMessageReaction(entry.chatId, entry.anchorMessageId, [
                    { type: 'emoji', emoji: '👌' },
                ])
            );
        })
    );
};

export interface RouteInterjectionOptions {
    /** Defaults to true; pass false for context-only commands (`/add`) that never spawn a new reply */
    readonly allowStandaloneFallback?: boolean;
}

/**
 * Route an incoming flushed trigger message (or `/add` context command) into an
 * accepting interjection channel if one matches. Returns true when absorbed as
 * an interjection.
 */
export const tryRouteAndEnqueueInterjection = async (
    anchorCtx: Context,
    earlierMessageIds: readonly number[],
    options?: RouteInterjectionOptions
): Promise<boolean> => {
    const anchorMessageId = anchorCtx.message?.message_id;
    const senderUserId = anchorCtx.from?.id;
    const chatId = anchorCtx.chat?.id;
    if (anchorMessageId === undefined || senderUserId === undefined || chatId === undefined) return false;

    const allowStandaloneFallback = options?.allowStandaloneFallback ?? true;

    // If a recently completed channel already committed and answered every
    // message in this trigger burst before mention-batcher flushed, treat it as
    // absorbed without spawning a duplicate standalone reply.
    if (
        allowStandaloneFallback &&
        areMessagesRecentlyAbsorbed(chatId, anchorMessageId, earlierMessageIds)
    ) {
        await reactSeenOnAnchor(anchorCtx, chatId, anchorMessageId);
        return true;
    }

    const targetChannel = await findTargetInterjectionChannel(anchorCtx, anchorMessageId);
    if (targetChannel === null) {
        if (
            allowStandaloneFallback &&
            areMessagesRecentlyAbsorbed(chatId, anchorMessageId, earlierMessageIds)
        ) {
            await reactSeenOnAnchor(anchorCtx, chatId, anchorMessageId);
            return true;
        }
        return false;
    }

    const outcome = tryEnqueueInterjection(targetChannel, {
        anchorCtx,
        anchorMessageId,
        earlierMessageIds,
        senderUserId,
        allowStandaloneFallback,
        startNoticeSend: (entryId) =>
            sendTransientInterjectionNotice(anchorCtx, anchorMessageId, entryId, allowStandaloneFallback),
    });

    if (outcome.accepted) {
        if (outcome.alreadyIncluded) {
            await reactSeenOnAnchor(anchorCtx, chatId, anchorMessageId);
        }
        return true;
    }

    // Channel may have closed normally during `await findTargetInterjectionChannel`
    // right after committing these messages.
    if (
        outcome.reason === 'closed' &&
        allowStandaloneFallback &&
        areMessagesRecentlyAbsorbed(chatId, anchorMessageId, earlierMessageIds)
    ) {
        await reactSeenOnAnchor(anchorCtx, chatId, anchorMessageId);
        return true;
    }

    return false;
};

/**
 * Dispatch all missed trigger interjections AFTER `finalizeSession` has
 * persisted the parent reply's `writeBotMessageRow`.
 *
 * Context-only entries (`/add`) that missed the last round never spawn a new AI
 * reply: their waiting notices are removed and replaced with a 👌 reaction.
 *
 * Multiple missed trigger entries are coalesced into ONE standalone reply
 * anchored on the newest message (linking earlier ones via `saveMessageLinks`),
 * reusing only the newest anchor's notice as placeholder and deleting all
 * earlier notices so zero zombie `[单独回复]` buttons remain.
 */
export const dispatchFallbackInterjections = async (
    channel: InterjectionChannel,
    runStandaloneReply: StandaloneReplyRunner
): Promise<void> => {
    const missedContextOnly = takeMissedContextOnlyInterjections(channel);
    const fallbacks = takeFallbackInterjections(channel);

    if (missedContextOnly.length > 0) {
        await settleMissedContextOnlyNotices(missedContextOnly);
    }
    if (fallbacks.length === 0) return;

    const sorted = [...fallbacks].sort((left, right) => left.anchorMessageId - right.anchorMessageId);
    const newest = sorted.at(-1);
    if (newest === undefined) return;
    const earlier = sorted.slice(0, -1);

    // Respect chat pause before spawning any fallback reply
    if (await stopIfChatPaused(newest.anchorCtx)) {
        for (const entry of sorted) {
            entry.status = 'cancelled';
        }
        await cleanupSupersededInterjectionNotices(sorted);
        return;
    }

    // Link all earlier missed triggers (and any missed context-only `/add`
    // anchors) onto the newest anchor so one reply covers all
    const linkedEarlierIds = new Set<number>();
    for (const entry of [...earlier, ...missedContextOnly]) {
        for (const earlierId of entry.earlierMessageIds) {
            if (earlierId !== newest.anchorMessageId) linkedEarlierIds.add(earlierId);
        }
        if (entry.anchorMessageId !== newest.anchorMessageId) {
            linkedEarlierIds.add(entry.anchorMessageId);
        }
    }
    if (linkedEarlierIds.size > 0) {
        await saveMessageLinks(channel.chatId, newest.anchorMessageId, [...linkedEarlierIds]);
    }

    // Delete all superseded notices first so zero zombie buttons remain
    if (earlier.length > 0) {
        await cleanupSupersededInterjectionNotices(earlier);
    }

    const reusePlaceholderMessageId = await newest.noticeReady;
    await runStandaloneReply(
        newest.anchorCtx,
        reusePlaceholderMessageId === null ? {} : { reusePlaceholderMessageId }
    );
};

/** Handle a `[单独回复]` button press (`itj:solo:<entryId>`) */
export const handleInterjectionSoloClick = async (
    ctx: Context,
    entryId: string,
    runStandaloneReply: StandaloneReplyRunner
): Promise<void> => {
    const callbackMessage = ctx.callbackQuery?.message;
    const chatId = callbackMessage?.chat.id ?? ctx.chat?.id;
    const clickerId = ctx.from?.id;

    // Paused chat check happens only if promotion would actually start a reply;
    // expired/forbidden clicks still answer accurately and clean zombie markup.
    const isGroup = isGroupChat(ctx);
    const isOwner = clickerId !== undefined && isOwnerUser(clickerId);

    // Pause guard before mutating state if the chat is paused
    if (isCallbackChatPaused(ctx)) {
        await ctx.answerCallbackQuery({ text: PAUSED_CALLBACK_NOTICE });
        return;
    }

    const outcome = tryPromoteInterjectionToStandalone(entryId, clickerId, isGroup, isOwner);

    await match(outcome)
        .with({ kind: 'expired' }, async () => {
            await ctx.answerCallbackQuery({ text: INTERJECTION_EXPIRED_NOTICE });
            if (chatId !== undefined && callbackMessage !== undefined) {
                await applyReplyMarkupSafe(
                    ctx.api,
                    chatId,
                    callbackMessage.message_id,
                    EMPTY_REPLY_MARKUP,
                    { logTag: '[interjection]' }
                );
            }
        })
        .with({ kind: 'forbidden' }, async () => {
            await ctx.answerCallbackQuery({ text: INTERJECTION_FORBIDDEN_NOTICE });
        })
        .with({ kind: 'already_handled' }, async ({ status, entry }) => {
            const toast = match(status)
                .with('claimed', 'injected', () => '已并入当前回复，无法拆出')
                .with('promoted_standalone', 'fallback_standalone', () => '已转为单独回复')
                .with('cancelled', () => '插话已取消')
                .exhaustive();
            await ctx.answerCallbackQuery({ text: toast });
            if (chatId !== undefined && callbackMessage !== undefined) {
                await applyReplyMarkupSafe(
                    ctx.api,
                    chatId,
                    callbackMessage.message_id,
                    EMPTY_REPLY_MARKUP,
                    { logTag: '[interjection]' }
                );
            } else {
                await dismissTransientNotice(entry);
            }
        })
        .with({ kind: 'promoted' }, async ({ entry }) => {
            await ctx.answerCallbackQuery({ text: '已转为单独回复' });
            setImmediate(() => {
                void (async () => {
                    const noticeId = await entry.noticeReady;
                    const reusePlaceholderMessageId =
                        noticeId ?? callbackMessage?.message_id ?? undefined;
                    await runStandaloneReply(
                        entry.anchorCtx,
                        reusePlaceholderMessageId === undefined
                            ? {}
                            : { reusePlaceholderMessageId }
                    );
                })().catch((error: unknown) => {
                    console.error('[interjection] standalone promotion failed:', error);
                });
            });
        })
        .exhaustive();
};
