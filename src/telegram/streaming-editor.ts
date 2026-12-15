/**
 * StreamingEditor - Manages real-time message editing with status updates
 *
 * Thin layer over the per-chat edit coordinator: every update submits the
 * latest desired state of the message (plain text + pre-rendered entities).
 * Pacing, coalescing, 429 backoff and final-state retries are all handled by
 * the coordinator, so this module only tracks the current content and rotates
 * the status line.
 *
 * The content is either text with entities or a rich message's markdown
 * (updateRich); the status line follows whichever form the content has.
 *
 * A message Telegram reports gone (deleted mid-stream) stops the editor: the
 * spinner and the status refreshes end, later streaming updates are not even
 * submitted. Generation goes on; whether a gone message should abort it is
 * left to the owner of the reply.
 */
import type { Api, GrammyError, RawApi } from 'grammy';
import type { InlineKeyboardMarkup } from 'grammy/types';
import type { MessageEntity as RenderedEntity } from 'telegram-md-entities';
import { INITIAL_STREAM_STATUS, STREAM_STATUS_FRAMES } from '../shared/reply-copy.js';
import { to } from '../shared/result.js';

export { INITIAL_STREAM_STATUS, STREAM_STATUS_FRAMES };
import {
    submitEdit,
    primeSentState,
    discardPendingEdit,
    dropMessageState,
    runApiCall,
    type EditFormat,
} from './edit-coordinator.js';
import { withRichStatusLine } from './formatters/rich-blocks.js';
import type { LinkPreviewOptions } from './link-preview.js';

/** Minimum time between status rotations */
const STATUS_ROTATE_MS = 3000;

/**
 * How long a finished tool's status line stays before the spinner returns.
 * Clearing it at once made the fast tools (workspace reads/writes run in
 * milliseconds) flash by unseen; the line now lingers until this timer, a new
 * status, or new content replaces it.
 */
const STATUS_LINGER_MS = 3_000;

/**
 * Options for creating a StreamingEditor
 */
export interface StreamingEditorOptions {
    api: Api<RawApi>;
    chatId: number;
    messageId: number;
    /** Base interval for idle status updates (default 2500ms) */
    idleInterval?: number;
    /** How long a cleared tool status stays on screen (default 3000ms) */
    statusLingerMs?: number;
    /** Callback for buttons during updates; undefined result = finalized */
    getButtons?: () => any;
    /** Initial content of the message (to skip identical first edits) */
    initialContent?: string;
    /**
     * Telegram refused a streaming rich frame (updateRich or its status
     * refresh). Final rich updates report to their own callback instead.
     */
    onRichRejected?: (error: GrammyError) => void;
}

/**
 * Options for updateContent
 */
export interface UpdateContentOptions {
    /** Entities matching the content (offsets stay valid: status is appended after) */
    entities?: readonly RenderedEntity[];
    replyMarkup?: any;
    /** Link preview for the content (streaming updates keep it); undefined keeps Telegram's default */
    linkPreviewOptions?: LinkPreviewOptions;
    /** If true, don't append status text (for final messages) */
    isFinal?: boolean;
}

/**
 * Options for updateRich
 */
export interface UpdateRichOptions {
    replyMarkup?: InlineKeyboardMarkup;
    /** If true, don't append the status line (for final messages) */
    isFinal?: boolean;
    /** Final updates only: Telegram refused this state */
    onRejected?: (error: GrammyError) => void;
}

/**
 * StreamingEditor interface
 */
export interface StreamingEditor {
    /**
     * Update message content (status text appended unless final).
     * Non-final updates are accepted immediately and flushed by the
     * coordinator; final updates resolve once actually delivered.
     */
    updateContent: (content: string, options?: UpdateContentOptions) => Promise<boolean>;

    /**
     * Update the message as a rich message: `markdown` is the whole content,
     * the status line is appended as its own italic paragraph unless final.
     * Same delivery rules as updateContent. A refused streaming frame pauses
     * the status refreshes until the next content update.
     */
    updateRich: (markdown: string, options?: UpdateRichOptions) => Promise<boolean>;

    /**
     * Update with just status text (no content yet)
     */
    updateStatusOnly: (options?: { replyMarkup?: any }) => Promise<boolean>;

    /**
     * Show a fixed status line (e.g. the running tool) instead of the rotating
     * spinner word; undefined restores the spinner. Display only: final
     * updates never carry a status line.
     */
    setStatus: (statusText: string | undefined, options?: { immediate?: boolean }) => void;

    /**
     * Stop the editor - clears timers, discards pending non-final edits
     */
    stop: () => void;

    /**
     * Check if editor is stopped
     */
    isStopped: () => boolean;

    /**
     * Delete the message
     */
    delete: () => Promise<boolean>;

    /**
     * Get chat and message IDs
     */
    getIds: () => { chatId: number; messageId: number };
}

/**
 * Internal editor state
 */
interface EditorState {
    stopped: boolean;
    statusIndex: number;
    lastStatusRotateTime: number;
    /** Fixed status line replacing the spinner word while set */
    statusOverride: string | undefined;
    /** Latest submitted content, without the status line */
    currentContent: string | null;
    currentEntities: readonly RenderedEntity[] | undefined;
    /** Link preview the latest content carries (kept by the status refreshes) */
    currentLinkPreview: LinkPreviewOptions | undefined;
    /** Whether the latest content is text with entities or rich markdown */
    contentFormat: EditFormat;
    /** Telegram refused the latest rich frame: the spinner must not send it again */
    richPaused: boolean;
    spinnerTimer: ReturnType<typeof setInterval> | null;
    /** Pending lazy clear of a finished tool's status line */
    statusClearTimer: ReturnType<typeof setTimeout> | null;
    /** Telegram said the message is gone; logged once */
    messageGone: boolean;
}

/**
 * Create a StreamingEditor instance
 */
export const createStreamingEditor = (options: StreamingEditorOptions): StreamingEditor => {
    const { api, chatId, messageId, idleInterval = 2500, statusLingerMs = STATUS_LINGER_MS, getButtons, initialContent } = options;

    const state: EditorState = {
        stopped: false,
        statusIndex: 0,
        lastStatusRotateTime: Date.now(),
        statusOverride: undefined,
        currentContent: null,
        currentEntities: undefined,
        currentLinkPreview: undefined,
        contentFormat: 'text',
        richPaused: false,
        spinnerTimer: null,
        statusClearTimer: null,
        messageGone: false,
    };

    /** A refused streaming rich frame: stop re-sending it, tell the owner */
    const rejectRichFrame = (error: GrammyError): void => {
        state.richPaused = true;
        options.onRichRejected?.(error);
    };

    if (initialContent) {
        primeSentState(chatId, messageId, initialContent);
    }

    /**
     * Get the plain status line: the fixed one when set, else the spinner word,
     * rotating when due
     */
    const getStatusText = (): string => {
        if (state.statusOverride !== undefined) return state.statusOverride;
        const now = Date.now();
        if (now - state.lastStatusRotateTime >= STATUS_ROTATE_MS) {
            state.statusIndex = (state.statusIndex + 1) % STREAM_STATUS_FRAMES.length;
            state.lastStatusRotateTime = now;
        }
        return STREAM_STATUS_FRAMES[state.statusIndex] ?? INITIAL_STREAM_STATUS;
    };

    const stopSpinner = (): void => {
        if (state.spinnerTimer) {
            clearInterval(state.spinnerTimer);
            state.spinnerTimer = null;
        }
    };

    /** Drop a pending lazy status clear; a new status or content superseded it */
    const cancelStatusClear = (): void => {
        if (state.statusClearTimer !== null) {
            clearTimeout(state.statusClearTimer);
            state.statusClearTimer = null;
        }
    };

    /**
     * The message is gone (deleted, or the bot lost the chat): every further
     * spinner tick or status refresh would be refused again, so stop them all.
     * Final updates still go to the coordinator, which answers false at once.
     */
    const handleMessageGone = (): void => {
        state.stopped = true;
        cancelStatusClear();
        stopSpinner();
        if (state.messageGone) return;
        state.messageGone = true;
        console.warn(`[streaming-editor] message gone chat=${chatId} msg=${messageId}: status refreshes stopped`);
    };

    /**
     * Re-submit the latest content with a fresh status line.
     * Submitting is free (desired-state overwrite); under load the
     * coordinator starves spinner refreshes in favor of content/final edits.
     */
    const submitStatusRefresh = (priority: 'content' | 'spinner'): void => {
        if (state.stopped) {
            stopSpinner();
            return;
        }

        const buttons = getButtons?.();
        if (buttons === undefined) {
            // Message finalized upstream - stop idle updates for good
            state.stopped = true;
            stopSpinner();
            return;
        }

        if (state.contentFormat === 'rich') {
            // A refused frame stays refused with any status line under it
            if (state.richPaused) return;
            void submitEdit(api, chatId, messageId, withRichStatusLine(state.currentContent ?? '', getStatusText()), {
                replyMarkup: buttons,
                priority,
                rich: { onRejected: rejectRichFrame },
                onMessageGone: handleMessageGone,
            });
            return;
        }

        const statusText = getStatusText();
        const text = state.currentContent
            ? `${state.currentContent}\n${statusText}`
            : statusText;

        void submitEdit(api, chatId, messageId, text, {
            entities: state.currentEntities,
            replyMarkup: buttons,
            linkPreviewOptions: state.currentLinkPreview,
            priority,
            onMessageGone: handleMessageGone,
        });
    };

    /** Spinner tick: the lowest-priority status refresh */
    const spinnerTick = (): void => submitStatusRefresh('spinner');

    state.spinnerTimer = setInterval(spinnerTick, idleInterval);

    return {
        updateContent: async (content: string, opts?: UpdateContentOptions): Promise<boolean> => {
            if (state.stopped && !opts?.isFinal) return false;

            if (opts?.isFinal) {
                cancelStatusClear();
                stopSpinner();
                // Final: await actual delivery (sticky-retried by coordinator)
                return submitEdit(api, chatId, messageId, content, {
                    entities: opts.entities,
                    replyMarkup: opts.replyMarkup,
                    linkPreviewOptions: opts.linkPreviewOptions,
                    isFinal: true,
                    onMessageGone: handleMessageGone,
                });
            }

            state.currentContent = content;
            state.currentEntities = opts?.entities;
            state.currentLinkPreview = opts?.linkPreviewOptions;
            state.contentFormat = 'text';
            const text = `${content}\n${getStatusText()}`;

            // Fire-and-forget: the coordinator always flushes the newest state
            void submitEdit(api, chatId, messageId, text, {
                entities: opts?.entities,
                replyMarkup: opts?.replyMarkup,
                linkPreviewOptions: opts?.linkPreviewOptions,
                priority: 'content',
                onMessageGone: handleMessageGone,
            });
            return true;
        },

        updateRich: async (markdown: string, opts?: UpdateRichOptions): Promise<boolean> => {
            if (state.stopped && !opts?.isFinal) return false;

            if (opts?.isFinal) {
                cancelStatusClear();
                stopSpinner();
                // Final: await actual delivery; a refusal goes to the caller only
                return submitEdit(api, chatId, messageId, markdown, {
                    replyMarkup: opts.replyMarkup,
                    isFinal: true,
                    rich: { onRejected: opts.onRejected },
                    onMessageGone: handleMessageGone,
                });
            }

            state.currentContent = markdown;
            state.currentEntities = undefined;
            state.currentLinkPreview = undefined;
            state.contentFormat = 'rich';
            state.richPaused = false;

            // Fire-and-forget, like updateContent
            void submitEdit(api, chatId, messageId, withRichStatusLine(markdown, getStatusText()), {
                replyMarkup: opts?.replyMarkup,
                priority: 'content',
                rich: { onRejected: rejectRichFrame },
                onMessageGone: handleMessageGone,
            });
            return true;
        },

        updateStatusOnly: async (opts?: { replyMarkup?: any }): Promise<boolean> => {
            if (state.stopped) return false;

            void submitEdit(api, chatId, messageId, getStatusText(), {
                replyMarkup: opts?.replyMarkup,
                priority: 'spinner',
                onMessageGone: handleMessageGone,
            });
            return true;
        },

        setStatus: (statusText: string | undefined, options?: { immediate?: boolean }): void => {
            if (state.stopped) return;
            // A status arriving while a finished one lingers supersedes it
            if (state.statusClearTimer !== null) cancelStatusClear();
            if (statusText === state.statusOverride) return;
            if (statusText === undefined) {
                if (options?.immediate === true) {
                    state.statusOverride = undefined;
                    state.lastStatusRotateTime = Date.now();
                    submitStatusRefresh('spinner');
                    return;
                }
                // Clearing is lazy: the finished tool's line stays on screen a
                // moment longer (fast tools would otherwise flash by unseen),
                // then the spinner returns on its own.
                state.statusClearTimer = setTimeout(() => {
                    state.statusClearTimer = null;
                    state.statusOverride = undefined;
                    // The spinner resumes with a full interval rather than jumping a word
                    state.lastStatusRotateTime = Date.now();
                    submitStatusRefresh('spinner');
                }, statusLingerMs);
                return;
            }
            state.statusOverride = statusText;
            // The spinner resumes with a full interval rather than jumping a word
            state.lastStatusRotateTime = Date.now();
            // A status change is news to the user: shown now, not at the next tick
            submitStatusRefresh('content');
        },

        stop: (): void => {
            state.stopped = true;
            cancelStatusClear();
            stopSpinner();
            // Drop stale streaming content; a final state usually follows
            discardPendingEdit(chatId, messageId);
        },

        isStopped: (): boolean => state.stopped,

        delete: async (): Promise<boolean> => {
            state.stopped = true;
            cancelStatusClear();
            stopSpinner();
            dropMessageState(chatId, messageId);

            const [err] = await to(
                runApiCall(chatId, () => api.deleteMessage(chatId, messageId))
            );
            if (err) {
                console.error('[streaming-editor] Delete failed:', err.message);
                return false;
            }
            return true;
        },

        getIds: () => ({ chatId, messageId }),
    };
};
