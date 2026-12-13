/**
 * Per-chat edit coordinator - desired-state model for Telegram message edits
 *
 * Callers never issue editMessageText directly; they submit the latest desired
 * state of a message. One drain loop per chat flushes dirty messages
 * (desired !== sent) at a budgeted pace, always sending the newest state, so
 * intermediate versions are coalesced away and concurrent streams in the same
 * chat share the budget without thundering-herd bursts.
 *
 * - Priority: final > content > spinner (spinner starves first under load)
 * - 429: reads retry_after and pauses the whole chat; desired states keep
 *   accumulating and the newest one is sent after the penalty
 * - Final states are sticky: retried until delivered (bounded attempts)
 * - Sends (new messages / photos) share the same budget via runApiCall
 * - A rich state (rich_message markdown instead of text and entities) is
 *   never degraded here: a refusal goes back to its submitter, who decides
 * - A message Telegram says is gone (deleted, uneditable, bot removed) is
 *   remembered on the first refusal: later submits for it resolve false at
 *   once, without spending the chat's budget on doomed calls
 */
import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import type { Message } from 'grammy/types';
import type { MessageEntity as RenderedEntity } from 'telegram-md-entities';
import { getEditCoordinatorTimeScaleRaw } from '../config/tuning.js';
import { to } from '../shared/result.js';
import { toApiEntities } from './api-entities.js';
import type { LinkPreviewOptions } from './link-preview.js';
import {
    richMediaBytesOf,
    richMediaFieldOf,
    richMediaIdentityOf,
    type RichMediaPayload,
} from './formatters/rich-inline-media/payload.js';

export type EditPriority = 'final' | 'content' | 'spinner';

/** How a state is sent: text with entities, or a rich message (Bot API 10.1+) */
export type EditFormat = 'text' | 'rich';

export interface RichEditOptions {
    /**
     * Telegram refused the rich state (any API error but 429 and "message is
     * not modified"); called once per refused send. The state then counts as
     * failed: a rich state is never retried in another form here.
     */
    readonly onRejected?: (error: GrammyError) => void;
    /**
     * The pictures the markdown embeds, uploaded with the same request. A
     * state that carries them is not retried by the coordinator: each attempt
     * would upload every byte again (§5.8).
     */
    readonly media?: readonly RichMediaPayload[];
    /**
     * Telegram answered with the edited message (it can, for a rich edit): the
     * caller checks the delivered photo blocks, the one silent way a picture is
     * lost (a caption that breaks the media block line).
     */
    readonly onDelivered?: (message: Message) => void;
}

export interface SubmitEditOptions {
    /** Pre-rendered entities for the text (mutually exclusive with parseMode) */
    entities?: readonly RenderedEntity[];
    /** Server-side parsing, only for hand-written static UI text */
    parseMode?: 'MarkdownV2' | 'HTML' | 'Markdown';
    replyMarkup?: any;
    priority?: EditPriority;
    /** Final state: sticky-retried until delivered, entry removed on success */
    isFinal?: boolean;
    /** Link preview for this edit; undefined keeps Telegram's default */
    linkPreviewOptions?: LinkPreviewOptions;
    /**
     * Send the text as a rich message's markdown: entities, parse mode and
     * link preview options are not sent with it (a rich edit takes none)
     */
    rich?: RichEditOptions;
    /**
     * Telegram said the message is gone (see isMessageGoneError), on this
     * state's refusal or because an earlier one already found it gone. The
     * submit resolves false as well; this is for stopping whatever keeps
     * submitting (a spinner). May be called more than once.
     */
    onMessageGone?: () => void;
}

interface CoordinatorConfig {
    /** Max API calls per window per chat */
    maxCallsPerWindow: number;
    windowMs: number;
    /** First N calls in a window only need the burst interval between them */
    burstCount: number;
    burstIntervalMs: number;
    /** Attempt caps before giving up on a desired state */
    finalMaxAttempts: number;
    transientMaxAttempts: number;
    /** Penalty applied on network errors */
    transientPenaltyMs: number;
    /** Penalty when a 429 does not carry retry_after */
    fallback429PenaltyMs: number;
}

/** Production pacing. The four durations are multiplied by the time scale below. */
const BASE_CONFIG: CoordinatorConfig = {
    maxCallsPerWindow: 20,
    windowMs: 60_000,
    burstCount: 10,
    burstIntervalMs: 500,
    finalMaxAttempts: 8,
    transientMaxAttempts: 10,
    transientPenaltyMs: 2_000,
    fallback429PenaltyMs: 30_000,
};

/**
 * Attempts a final rich state carrying pictures gets. One: every retry would
 * upload all bytes again (up to 40MB per package), and the delivery degrades to
 * the entities path instead of spending the reply's time on uploads. grammY's
 * auto-retry sits below this, so one attempt can still upload a few times.
 */
const MEDIA_FINAL_MAX_ATTEMPTS = 1;

/** The attempt cap of a state: a final state with pictures is not retried */
const attemptCapOf = (state: DesiredState, isFinalCap: number): number =>
    state.isFinal && (state.media?.length ?? 0) > 0 ? MEDIA_FINAL_MAX_ATTEMPTS : isFinalCap;

/**
 * Multiplier for the pacing durations (EDIT_COORDINATOR_TIME_SCALE), so the
 * offline suite does not sit through real 500ms gaps between calls.
 *
 * Anything but a finite positive number means 1: an empty string parses to 0,
 * which would switch pacing off in production, and a non-number would make the
 * drain loop spin.
 */
export const parseTimeScale = (raw: string | undefined): number => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
};

const scaledDuration = (durationMs: number, scale: number): number =>
    Math.max(1, Math.round(durationMs * scale));

/**
 * The config in force right now. Read on every use rather than once at import,
 * so a test can change the scale after this module is loaded. The durations are
 * scaled, not the sleeps: the pacing loop compares the clock against the next
 * allowed time, so shortening only the sleep would not shorten the wait.
 */
const currentConfig = (): CoordinatorConfig => {
    const scale = parseTimeScale(getEditCoordinatorTimeScaleRaw());
    if (scale === 1) return BASE_CONFIG;
    return {
        ...BASE_CONFIG,
        windowMs: scaledDuration(BASE_CONFIG.windowMs, scale),
        burstIntervalMs: scaledDuration(BASE_CONFIG.burstIntervalMs, scale),
        transientPenaltyMs: scaledDuration(BASE_CONFIG.transientPenaltyMs, scale),
        fallback429PenaltyMs: scaledDuration(BASE_CONFIG.fallback429PenaltyMs, scale),
    };
};

interface DesiredState {
    /** The message text, or the rich markdown of a rich state */
    text: string;
    format: EditFormat;
    entities?: readonly RenderedEntity[];
    /** Serialized entities ('[]' when none) for cheap dedup comparison */
    entitiesJson: string;
    parseMode?: 'MarkdownV2' | 'HTML' | 'Markdown';
    replyMarkup?: any;
    replyMarkupJson?: string;
    linkPreviewOptions?: LinkPreviewOptions;
    /** Serialized options for cheap dedup comparison ('none' when unset) */
    linkPreviewJson: string;
    priority: EditPriority;
    isFinal: boolean;
    /** Rich states only: the pictures the markdown embeds */
    media?: readonly RichMediaPayload[];
    /** Serialized media identity ('none' when the state carries no picture) */
    mediaJson: string;
    /** Rich states only: who hears about a refusal */
    onRichRejected?: (error: GrammyError) => void;
    /** Rich states only: who hears about the delivered message */
    onRichDelivered?: (message: Message) => void;
    /** Who hears that the message is gone */
    onMessageGone?: () => void;
}

interface MessageEntry {
    messageId: number;
    /** Latest desired state; null when the message is clean */
    desired: DesiredState | null;
    /** Last state successfully sent to Telegram */
    sentText?: string;
    /** Unset reads as 'text': only a rich state ever sets 'rich' */
    sentFormat?: EditFormat;
    sentEntitiesJson?: string;
    sentMediaJson?: string;
    sentMarkupJson?: string;
    sentLinkPreviewJson?: string;
    /** Flush attempts for the current desired state (reset on new submit) */
    attempts: number;
    submittedAt: number;
    waiters: Array<(delivered: boolean) => void>;
}

interface ChatCoordinator {
    chatId: number | string;
    api: Api | null;
    entries: Map<number, MessageEntry>;
    /** Timestamps of API calls in the current window (attempts count too) */
    callTimestamps: number[];
    lastCallAt: number;
    penaltyUntil: number;
    draining: boolean;
    /** Serializes actual API calls between drain loop and runApiCall */
    callMutex: Promise<void>;
    /** Messages Telegram said are gone, oldest first (bounded, see GONE_MESSAGE_LIMIT) */
    goneMessageIds: Set<number>;
}

const coordinators = new Map<string, ChatCoordinator>();

/**
 * Gone message ids remembered per chat. A message id is never reused in a
 * chat, so forgetting the oldest only costs one more doomed call should a
 * submitter still hold it.
 */
const GONE_MESSAGE_LIMIT = 512;

/**
 * Refusals that mean the message will never take an edit again. "can't be
 * edited" can in theory also mean the wrong edit kind, but every edit here
 * targets the bot's own text messages, so for them it means deleted or locked.
 */
const GONE_MESSAGE_DESCRIPTION = /message to edit not found|MESSAGE_ID_INVALID|message can't be edited/i;

/**
 * Whether Telegram's refusal says the message is permanently gone: a 400 that
 * names a missing or uneditable message, or any 403 (the bot was removed from
 * the chat or lost the right to write in it).
 */
export const isMessageGoneError = (error: unknown): boolean =>
    error instanceof GrammyError &&
    (error.error_code === 403 ||
        (error.error_code === 400 && GONE_MESSAGE_DESCRIPTION.test(error.description)));

const priorityRank: Record<EditPriority, number> = {
    final: 0,
    content: 1,
    spinner: 2,
};

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

const getCoordinator = (chatId: number | string): ChatCoordinator => {
    const key = String(chatId);
    let coordinator = coordinators.get(key);
    if (!coordinator) {
        coordinator = {
            chatId,
            api: null,
            entries: new Map(),
            callTimestamps: [],
            lastCallAt: 0,
            penaltyUntil: 0,
            draining: false,
            callMutex: Promise.resolve(),
            goneMessageIds: new Set(),
        };
        coordinators.set(key, coordinator);
    }
    return coordinator;
};

/** Whether Telegram already said this message is gone (see isMessageGoneError) */
export const isMessageGone = (chatId: number | string, messageId: number): boolean =>
    coordinators.get(String(chatId))?.goneMessageIds.has(messageId) ?? false;

/**
 * Acquire the per-chat API call mutex; returns the release function
 */
const acquireCallSlot = (coordinator: ChatCoordinator): Promise<() => void> => {
    const previous = coordinator.callMutex;
    let release!: () => void;
    coordinator.callMutex = new Promise<void>((resolve) => {
        release = resolve;
    });
    return previous.then(() => release);
};

/**
 * Earliest time the next API call is allowed, honoring window budget and penalty
 */
const nextAllowedAt = (coordinator: ChatCoordinator): number => {
    const config = currentConfig();
    const now = Date.now();
    const windowStart = now - config.windowMs;
    coordinator.callTimestamps = coordinator.callTimestamps.filter(
        (timestamp) => timestamp > windowStart
    );

    const calls = coordinator.callTimestamps;
    let allowedAt: number;

    if (calls.length < config.burstCount) {
        allowedAt = coordinator.lastCallAt + config.burstIntervalMs;
    } else if (calls.length >= config.maxCallsPerWindow) {
        // Window exhausted: wait until the oldest call leaves the window
        allowedAt = (calls[0] ?? now) + config.windowMs;
    } else {
        // Spread the remaining quota over the remaining window time
        const oldest = calls[0] ?? now;
        const remainingQuota = config.maxCallsPerWindow - calls.length;
        const remainingTime = oldest + config.windowMs - now;
        const spacing = Math.max(config.burstIntervalMs, remainingTime / remainingQuota);
        allowedAt = coordinator.lastCallAt + spacing;
    }

    return Math.max(allowedAt, coordinator.penaltyUntil);
};

/**
 * Sleep until an API call is allowed (penalty may grow while sleeping)
 */
const sleepUntilAllowed = async (coordinator: ChatCoordinator): Promise<void> => {
    for (;;) {
        const wait = nextAllowedAt(coordinator) - Date.now();
        if (wait <= 0) return;
        await sleep(wait);
    }
};

/**
 * Record an API call attempt (failures count too - Telegram counts them)
 */
const recordCall = (coordinator: ChatCoordinator): void => {
    const now = Date.now();
    coordinator.lastCallAt = now;
    coordinator.callTimestamps.push(now);
};

const is429 = (error: unknown): boolean =>
    error instanceof GrammyError && error.error_code === 429;

const getRetryPenaltyMs = (error: unknown): number => {
    if (error instanceof GrammyError) {
        const retryAfter = error.parameters?.retry_after;
        if (typeof retryAfter === 'number') {
            return (retryAfter + 1) * 1000;
        }
    }
    const message = error instanceof Error ? error.message : '';
    const matched = /retry after (\d+)/i.exec(message);
    if (matched?.[1]) {
        return (Number(matched[1]) + 1) * 1000;
    }
    return currentConfig().fallback429PenaltyMs;
};

const applyPenalty = (coordinator: ChatCoordinator, penaltyMs: number): void => {
    coordinator.penaltyUntil = Math.max(coordinator.penaltyUntil, Date.now() + penaltyMs);
};

const resolveWaiters = (entry: MessageEntry, delivered: boolean): void => {
    for (const resolve of entry.waiters) {
        resolve(delivered);
    }
    entry.waiters = [];
};

const matchesSentState = (entry: MessageEntry, state: DesiredState): boolean => {
    if (entry.sentText !== state.text) return false;
    // The same string as text and as rich markdown shows differently
    if ((entry.sentFormat ?? 'text') !== state.format) return false;
    // Same text but different entities is still a real change
    if (
        entry.sentEntitiesJson !== undefined &&
        entry.sentEntitiesJson !== state.entitiesJson
    ) {
        return false;
    }
    // Same text but different preview options is still a real change; only
    // compare once the options of the sent state are known
    if (
        entry.sentLinkPreviewJson !== undefined &&
        entry.sentLinkPreviewJson !== state.linkPreviewJson
    ) {
        return false;
    }
    // Same text and entities but other pictures is a real change
    if (entry.sentMediaJson !== undefined && entry.sentMediaJson !== state.mediaJson) {
        return false;
    }
    // Unknown sent markup (e.g. primed state) only compares text
    if (entry.sentMarkupJson === undefined) return true;
    return entry.sentMarkupJson === state.replyMarkupJson;
};

/** Stable comparison key for link preview options */
const serializeLinkPreview = (options?: LinkPreviewOptions): string =>
    options ? JSON.stringify(options) : 'none';

/** The message a rich edit answered with; null for the plain `true` an edit usually answers */
const editedMessageOf = (result: true | Message): Message | null =>
    typeof result === 'object' && result !== null ? result : null;

/**
 * Mark a state as delivered; remove the entry when a final state lands
 */
const settleDelivered = (
    coordinator: ChatCoordinator,
    entry: MessageEntry,
    state: DesiredState
): void => {
    entry.sentText = state.text;
    entry.sentFormat = state.format;
    entry.sentEntitiesJson = state.entitiesJson;
    entry.sentMediaJson = state.mediaJson;
    entry.sentMarkupJson = state.replyMarkupJson;
    entry.sentLinkPreviewJson = state.linkPreviewJson;
    if (entry.desired === state) {
        entry.desired = null;
        resolveWaiters(entry, true);
        if (state.isFinal) {
            coordinator.entries.delete(entry.messageId);
        }
    }
};

/**
 * Give up on a desired state permanently
 */
const settleFailed = (
    coordinator: ChatCoordinator,
    entry: MessageEntry,
    state: DesiredState
): void => {
    if (entry.desired === state) {
        entry.desired = null;
        resolveWaiters(entry, false);
        if (state.isFinal) {
            coordinator.entries.delete(entry.messageId);
        }
    }
};

/** Tell a gone message's submitter; a throwing listener must not end the drain loop */
const notifyMessageGone = (listener: (() => void) | undefined): void => {
    try {
        listener?.();
    } catch (error) {
        console.error('[edit-coordinator] onMessageGone listener failed:', error);
    }
};

const rememberGoneMessage = (coordinator: ChatCoordinator, messageId: number): void => {
    coordinator.goneMessageIds.add(messageId);
    if (coordinator.goneMessageIds.size <= GONE_MESSAGE_LIMIT) return;
    // A Set iterates in insertion order: the first id is the oldest
    const oldest = coordinator.goneMessageIds.values().next();
    if (oldest.done !== true) coordinator.goneMessageIds.delete(oldest.value);
};

/**
 * The message is gone for good: remember it, fail whatever is pending for it
 * and drop its entry, so neither the drain loop nor a later submit calls
 * Telegram for it again.
 */
const settleGone = (
    coordinator: ChatCoordinator,
    entry: MessageEntry,
    refused: DesiredState
): void => {
    rememberGoneMessage(coordinator, entry.messageId);
    // A newer state may have been submitted while the refused one was in flight
    const pending = entry.desired;
    entry.desired = null;
    resolveWaiters(entry, false);
    coordinator.entries.delete(entry.messageId);
    notifyMessageGone(refused.onMessageGone);
    if (pending !== null && pending !== refused) notifyMessageGone(pending.onMessageGone);
};

const handleEditError = (
    coordinator: ChatCoordinator,
    entry: MessageEntry,
    state: DesiredState,
    error: Error
): void => {
    const message = error.message || '';

    if (message.includes('message is not modified')) {
        settleDelivered(coordinator, entry, state);
        return;
    }

    if (is429(error)) {
        const penaltyMs = getRetryPenaltyMs(error);
        applyPenalty(coordinator, penaltyMs);
        entry.attempts++;
        const cap = attemptCapOf(state, state.isFinal ? BASE_CONFIG.finalMaxAttempts : BASE_CONFIG.transientMaxAttempts);
        console.warn(
            `[edit-coordinator] 429 on edit (chat ${coordinator.chatId}, msg ${entry.messageId}), ` +
            `backing off ${Math.round(penaltyMs / 1000)}s, attempt ${entry.attempts}/${cap}`
        );
        if (entry.attempts >= cap) {
            console.error('[edit-coordinator] Giving up after repeated 429s');
            settleFailed(coordinator, entry, state);
        }
        // else: entry stays dirty, drain retries the newest state after penalty
        return;
    }

    // Before the entity degrade below: a deleted message refuses the plain
    // retries just the same, each one spending the chat's edit budget
    if (error instanceof GrammyError && isMessageGoneError(error)) {
        console.warn(
            `[edit-coordinator] message gone chat=${coordinator.chatId} msg=${entry.messageId}: ${error.description}`
        );
        // A rich submitter still hears the refusal, so its demotion bookkeeping
        // sees the same outcome as for any other refused rich state
        if (state.format === 'rich') state.onRichRejected?.(error);
        settleGone(coordinator, entry, state);
        return;
    }

    if (state.format === 'rich' && error instanceof GrammyError) {
        // Not degraded here: the submitter decides what replaces a refused
        // rich state (a reply demotes itself to entities)
        console.error('[edit-coordinator] Rich edit rejected:', message);
        state.onRichRejected?.(error);
        settleFailed(coordinator, entry, state);
        return;
    }

    if (
        error instanceof GrammyError &&
        error.error_code === 400 &&
        state.entities?.length
    ) {
        // Dead-man switch: offline validation should make rejected entities
        // impossible, but if the server refuses them, deliver the plain text
        // over delivering nothing. Links are what the server's budgets
        // usually reject (ENTITIES_TOO_LONG is driven by URL bytes), so drop
        // them first: the collapsed blocks and styles survive, which is the
        // difference between a readable reply and a wall of bare text.
        const linkless = state.entities.filter((entity) => !entity.url);
        if (linkless.length !== state.entities.length && entry.desired === state) {
            console.error(
                '[edit-coordinator] Edit with entities rejected, retrying without links:',
                message
            );
            entry.desired = {
                ...state,
                entities: linkless.length ? linkless : undefined,
                entitiesJson: linkless.length ? JSON.stringify(linkless) : '[]',
            };
            return;
        }

        console.error('[edit-coordinator] Edit with entities rejected, degrading to plain text:', message);
        if (entry.desired === state) {
            entry.desired = { ...state, entities: undefined, entitiesJson: '[]' };
            return;
        }
        settleFailed(coordinator, entry, state);
        return;
    }

    if (error instanceof GrammyError) {
        // Other API errors are permanent for this state (the message itself
        // may still take another one)
        console.error('[edit-coordinator] Edit failed:', message);
        settleFailed(coordinator, entry, state);
        return;
    }

    // Network / unknown errors: transient, retry with a small penalty
    entry.attempts++;
    applyPenalty(coordinator, currentConfig().transientPenaltyMs);
    const cap = attemptCapOf(state, state.isFinal ? BASE_CONFIG.finalMaxAttempts : BASE_CONFIG.transientMaxAttempts);
    console.warn(
        `[edit-coordinator] Edit network error (attempt ${entry.attempts}/${cap}):`,
        message
    );
    if (entry.attempts >= cap) {
        settleFailed(coordinator, entry, state);
    }
};

/**
 * Pick the highest-priority dirty entry (ties: oldest submit first)
 */
const pickNextDirty = (coordinator: ChatCoordinator): MessageEntry | null => {
    let best: MessageEntry | null = null;
    for (const entry of coordinator.entries.values()) {
        if (!entry.desired) continue;
        if (!best || !best.desired) {
            best = entry;
            continue;
        }
        const bestRank = priorityRank[best.desired.priority];
        const rank = priorityRank[entry.desired.priority];
        if (rank < bestRank || (rank === bestRank && entry.submittedAt < best.submittedAt)) {
            best = entry;
        }
    }
    return best;
};

const flushEntry = async (
    coordinator: ChatCoordinator,
    entry: MessageEntry
): Promise<void> => {
    const api = coordinator.api;
    if (!api) {
        // No API captured yet: nothing we can do, drop the state
        const state = entry.desired;
        if (state) settleFailed(coordinator, entry, state);
        return;
    }

    // Dedup without spending budget
    const desired = entry.desired;
    if (!desired) return;
    if (coordinator.goneMessageIds.has(entry.messageId)) {
        settleGone(coordinator, entry, desired);
        return;
    }
    if (matchesSentState(entry, desired)) {
        settleDelivered(coordinator, entry, desired);
        return;
    }

    const release = await acquireCallSlot(coordinator);
    try {
        await sleepUntilAllowed(coordinator);

        // Re-read after waiting: a newer state may have been submitted
        const state = entry.desired;
        if (!state) return;
        if (matchesSentState(entry, state)) {
            settleDelivered(coordinator, entry, state);
            return;
        }

        recordCall(coordinator);
        if (state.media !== undefined && state.media.length > 0) {
            // Every attempt uploads the whole package again: make the cost visible
            console.log(
                `[rich-inline] media payload chat=${coordinator.chatId} msg=${entry.messageId} ` +
                `pictures=${state.media.length} bytes=${richMediaBytesOf(state.media)} attempt=${entry.attempts + 1}`
            );
        }
        const [error, result] = await to(
            state.format === 'rich'
                ? api.editMessageText(
                      coordinator.chatId,
                      entry.messageId,
                      { markdown: state.text, ...richMediaFieldOf(state.media) },
                      { reply_markup: state.replyMarkup }
                  )
                : api.editMessageText(coordinator.chatId, entry.messageId, state.text, {
                      entities: state.entities?.length
                          ? toApiEntities(state.entities)
                          : undefined,
                      parse_mode: state.parseMode,
                      reply_markup: state.replyMarkup,
                      link_preview_options: state.linkPreviewOptions,
                  })
        );

        if (!error) {
            settleDelivered(coordinator, entry, state);
            // A rich edit may answer with the message: the caller checks its blocks
            const delivered = editedMessageOf(result);
            if (delivered !== null) state.onRichDelivered?.(delivered);
            return;
        }
        handleEditError(coordinator, entry, state, error);
    } finally {
        release();
    }
};

const ensureDraining = (coordinator: ChatCoordinator): void => {
    if (coordinator.draining) return;
    coordinator.draining = true;

    void (async () => {
        try {
            for (;;) {
                const entry = pickNextDirty(coordinator);
                if (!entry) break;
                await flushEntry(coordinator, entry);
            }
        } catch (error) {
            console.error('[edit-coordinator] Drain loop error:', error);
        } finally {
            coordinator.draining = false;
            // A submit may have raced with loop exit
            if (pickNextDirty(coordinator)) {
                ensureDraining(coordinator);
            }
        }
    })();
};

/**
 * Submit the latest desired state for a message.
 * Resolves true when this state (or a superseding one) is accepted/delivered,
 * false when it is permanently dropped.
 */
export const submitEdit = (
    api: Api,
    chatId: number | string,
    messageId: number,
    text: string,
    options?: SubmitEditOptions
): Promise<boolean> => {
    const coordinator = getCoordinator(chatId);
    coordinator.api = api;

    // Telegram already refused this message for good: no entry, no call
    if (coordinator.goneMessageIds.has(messageId)) {
        notifyMessageGone(options?.onMessageGone);
        return Promise.resolve(false);
    }

    let entry = coordinator.entries.get(messageId);
    if (!entry) {
        entry = {
            messageId,
            desired: null,
            attempts: 0,
            submittedAt: Date.now(),
            waiters: [],
        };
        coordinator.entries.set(messageId, entry);
    }

    const isFinal = options?.isFinal ?? false;

    // Never let a non-final submit displace a pending final state
    if (entry.desired?.isFinal && !isFinal) {
        return Promise.resolve(false);
    }

    // Superseded states count as accepted: the newest state carries the intent
    if (entry.desired) {
        resolveWaiters(entry, true);
    }
    const rich = options?.rich;
    // A rich edit carries none of these: the markdown is the whole message
    const entities = rich === undefined && options?.entities?.length ? options.entities : undefined;
    const linkPreviewOptions = rich === undefined ? options?.linkPreviewOptions : undefined;
    const media = rich?.media;
    const state: DesiredState = {
        text,
        format: rich === undefined ? 'text' : 'rich',
        entities,
        entitiesJson: entities ? JSON.stringify(entities) : '[]',
        parseMode: rich === undefined ? options?.parseMode : undefined,
        replyMarkup: options?.replyMarkup,
        replyMarkupJson:
            options?.replyMarkup === undefined
                ? undefined
                : JSON.stringify(options.replyMarkup),
        linkPreviewOptions,
        linkPreviewJson: serializeLinkPreview(linkPreviewOptions),
        priority: isFinal ? 'final' : options?.priority ?? 'content',
        isFinal,
        media,
        mediaJson: richMediaIdentityOf(media),
        onRichRejected: rich?.onRejected,
        onRichDelivered: rich?.onDelivered,
        onMessageGone: options?.onMessageGone,
    };

    if (matchesSentState(entry, state)) {
        entry.desired = null;
        if (isFinal) {
            coordinator.entries.delete(messageId);
        }
        return Promise.resolve(true);
    }

    entry.desired = state;
    entry.attempts = 0;
    entry.submittedAt = Date.now();

    const promise = new Promise<boolean>((resolve) => {
        entry.waiters.push(resolve);
    });
    ensureDraining(coordinator);
    return promise;
};

/**
 * Seed the "already sent" state so identical submits are skipped
 * (e.g. the initial processing message content)
 */
export const primeSentState = (
    chatId: number | string,
    messageId: number,
    text: string
): void => {
    const coordinator = getCoordinator(chatId);
    let entry = coordinator.entries.get(messageId);
    if (!entry) {
        entry = {
            messageId,
            desired: null,
            attempts: 0,
            submittedAt: Date.now(),
            waiters: [],
        };
        coordinator.entries.set(messageId, entry);
    }
    entry.sentText = text;
    entry.sentFormat = 'text';
    // Primed content is always plain text; an entity-carrying submit with the
    // same text must still be treated as a change
    entry.sentEntitiesJson = '[]';
    entry.sentMediaJson = 'none';
    entry.sentMarkupJson = undefined;
    // The priming send carried no preview options
    entry.sentLinkPreviewJson = 'none';
};

/**
 * Drop a pending non-final desired state (used when a stream stops and a
 * final state is about to be submitted)
 */
export const discardPendingEdit = (
    chatId: number | string,
    messageId: number
): void => {
    const coordinator = coordinators.get(String(chatId));
    const entry = coordinator?.entries.get(messageId);
    if (!entry?.desired || entry.desired.isFinal) return;
    entry.desired = null;
    resolveWaiters(entry, false);
};

/**
 * Remove all coordinator state for a message (used on message deletion)
 */
export const dropMessageState = (
    chatId: number | string,
    messageId: number
): void => {
    const coordinator = coordinators.get(String(chatId));
    const entry = coordinator?.entries.get(messageId);
    if (!entry) return;
    resolveWaiters(entry, false);
    coordinator?.entries.delete(messageId);
};

/**
 * Run a raw API call (sendMessage/sendPhoto/deleteMessage/...) under the same
 * per-chat budget as edits. Flood-wait (429) retries are handled globally by
 * the @grammyjs/auto-retry transformer; if one still escapes it, record the
 * penalty so subsequent calls in this chat pace down, then rethrow.
 */
export const runApiCall = async <T>(
    chatId: number | string,
    apiCall: () => Promise<T>
): Promise<T> => {
    const coordinator = getCoordinator(chatId);
    const release = await acquireCallSlot(coordinator);
    try {
        await sleepUntilAllowed(coordinator);
        recordCall(coordinator);
        return await apiCall();
    } catch (error) {
        if (is429(error)) {
            const penaltyMs = getRetryPenaltyMs(error);
            applyPenalty(coordinator, penaltyMs);
            console.warn(
                `[edit-coordinator] 429 escaped auto-retry (chat ${chatId}), ` +
                `pacing down ${Math.round(penaltyMs / 1000)}s`
            );
        }
        throw error;
    } finally {
        release();
    }
};
