/**
 * Pure InlineKeyboard builders and safe reply-markup application helpers for
 * bot response messages (stop, retry, continue, dismiss, version navigation).
 * Lives in L2 telegram/ so services and delivery layers can build and apply
 * keyboards without importing L3 cmd/menus.
 */
import { InlineKeyboard, type Api } from 'grammy';
import type { InlineKeyboardMarkup } from 'grammy/types';
import { match } from 'ts-pattern';
import { ButtonState } from '../db/index.js';
import { to } from '../shared/result.js';
import { runApiCall } from './edit-coordinator.js';
import { editWidgetReplyMarkup } from './widget-api.js';

/** Callback data prefix shared with the response callback handler */
export const RESPONSE_CALLBACK_PREFIX = 'resp:';

/** Explicit empty inline keyboard that reliably clears buttons across Bot API, local server, and widget API */
export const EMPTY_REPLY_MARKUP: InlineKeyboardMarkup = { inline_keyboard: [] };

export interface ResponseButtonOptions {
    /**
     * The version on screen is a failed or stopped latest version whose
     * checkpoint is kept: offer "继续" next to "重试"
     */
    readonly resumable?: boolean;
}

export interface ApplyReplyMarkupOptions {
    /** True when the target message was delivered as a native Telegram widget (private chat) */
    readonly isNativeWidget?: boolean;
    /** Log prefix for real (non-benign) edit failures */
    readonly logTag?: string;
}

export type ApplyReplyMarkupOutcome = 'updated' | 'not_modified' | 'not_found' | 'failed';

/** Whether a stored response version was delivered as a native widget (needs the cloud widget client to edit) */
export const isNativeWidgetVersion = (
    version: { readonly widget?: { readonly deliveredAs?: 'widget' | 'link' } } | null | undefined
): boolean => version?.widget !== undefined && version.widget.deliveredAs !== 'link';

const isNotModifiedError = (error: Error): boolean =>
    /message is not modified/i.test(error.message);

const isMessageGoneOrUneditableError = (error: Error): boolean =>
    /message to edit not found|message can't be edited/i.test(error.message);

/**
 * Apply or clear a message's inline keyboard through the per-chat API budget,
 * falling back to the cloud widget client for native widget messages and
 * silencing benign Telegram states (`message is not modified`, deleted/uneditable).
 */
export const applyReplyMarkupSafe = async (
    api: Api,
    chatId: number,
    messageId: number,
    replyMarkup: InlineKeyboardMarkup | undefined,
    options: ApplyReplyMarkupOptions = {}
): Promise<ApplyReplyMarkupOutcome> => {
    const effectiveMarkup = replyMarkup ?? EMPTY_REPLY_MARKUP;
    const [error] = await to(
        runApiCall(chatId, () =>
            api.editMessageReplyMarkup(chatId, messageId, {
                reply_markup: effectiveMarkup,
            })
        )
    );
    if (error === null) return 'updated';
    if (isNotModifiedError(error)) return 'not_modified';

    // Native widget messages cannot be edited through a local Bot API server
    if (options.isNativeWidget === true) {
        const [widgetError] = await editWidgetReplyMarkup(chatId, messageId, effectiveMarkup);
        if (widgetError === null) return 'updated';
        if (isNotModifiedError(widgetError)) return 'not_modified';
        if (isMessageGoneOrUneditableError(widgetError)) return 'not_found';
        console.warn(
            `${options.logTag ?? '[reply-markup]'} Failed to update widget markup on ${chatId}/${messageId}:`,
            widgetError.message
        );
        return 'failed';
    }

    if (isMessageGoneOrUneditableError(error)) return 'not_found';
    console.warn(
        `${options.logTag ?? '[reply-markup]'} Failed to update markup on ${chatId}/${messageId}:`,
        error.message
    );
    return 'failed';
};

/** "继续" in front of the rest of the row, when the version can be continued */
const keyboardStartingWithContinue = (resumable: boolean): InlineKeyboard => {
    const keyboard = new InlineKeyboard();
    if (resumable) keyboard.text('继续', `${RESPONSE_CALLBACK_PREFIX}continue`);
    return keyboard;
};

/**
 * Build InlineKeyboard based on button state.
 * Uses simple callback_data format: resp:action
 */
export const buildResponseButtons = (
    buttonState: ButtonState,
    currentVersionIndex: number = 0,
    totalVersions: number = 1,
    options: ResponseButtonOptions = {}
): InlineKeyboard | undefined => {
    const resumable = options.resumable === true;
    return match(buttonState)
        .with(ButtonState.PROCESSING, () =>
            new InlineKeyboard().text('停止', `${RESPONSE_CALLBACK_PREFIX}stop`)
        )
        .with(ButtonState.RETRY_ONLY, () =>
            keyboardStartingWithContinue(resumable).text('重试', `${RESPONSE_CALLBACK_PREFIX}retry`)
        )
        // An edit does not block continuing (D11): keep single row when not resumable
        // to avoid equal-width truncation, and put "移除" on a second row when "继续" is present.
        .with(ButtonState.EDIT_DETECTED, () => {
            const keyboard = keyboardStartingWithContinue(resumable)
                .text('已编辑，重试', `${RESPONSE_CALLBACK_PREFIX}retry`);
            if (resumable) keyboard.row();
            return keyboard.text('移除', `${RESPONSE_CALLBACK_PREFIX}dismiss`);
        })
        .with(ButtonState.HAS_VERSIONS, () => {
            const kb = new InlineKeyboard();

            if (currentVersionIndex > 0) {
                kb.text('<', `${RESPONSE_CALLBACK_PREFIX}prev`);
            }

            if (resumable) {
                kb.text('继续', `${RESPONSE_CALLBACK_PREFIX}continue`);
            }

            kb.text('重试', `${RESPONSE_CALLBACK_PREFIX}retry`);

            if (currentVersionIndex < totalVersions - 1) {
                kb.text('>', `${RESPONSE_CALLBACK_PREFIX}next`);
            }

            return kb;
        })
        .otherwise(() => undefined);
};
