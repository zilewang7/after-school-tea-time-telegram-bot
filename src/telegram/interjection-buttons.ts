/**
 * Pure InlineKeyboard builders and callback_data parser for mid-reply
 * interjection status notices (`单独回复` button). Lives in L2 telegram/ so
 * L3 reply/ and cmd/menus/ share the protocol without circular imports.
 */
import { InlineKeyboard } from 'grammy';

/** Callback data prefix shared with the interjection callback handler */
export const INTERJECTION_CALLBACK_PREFIX = 'itj:';

/** Telegram Bot API hard limit on callback_data UTF-8 length */
const MAX_CALLBACK_DATA_BYTES = 64;

export type InterjectionAction = 'solo';

export interface InterjectionCallback {
    readonly action: InterjectionAction;
    readonly entryId: string;
}

/** Build the single-row `[ 单独回复 ]` keyboard for an awaiting interjection notice */
export const buildInterjectionButtons = (entryId: string): InlineKeyboard => {
    const callbackData = `${INTERJECTION_CALLBACK_PREFIX}solo:${entryId}`;
    if (Buffer.byteLength(callbackData, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
        throw new Error(`Interjection callback_data exceeds ${MAX_CALLBACK_DATA_BYTES} bytes: ${entryId}`);
    }
    return new InlineKeyboard().text('单独回复', callbackData);
};

/** Parse `itj:solo:<entryId>`, or return null when the payload is not ours or invalid */
export const parseInterjectionCallback = (data: string): InterjectionCallback | null => {
    if (!data.startsWith(INTERJECTION_CALLBACK_PREFIX)) return null;
    if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) return null;

    const rest = data.slice(INTERJECTION_CALLBACK_PREFIX.length);
    const separator = rest.indexOf(':');
    if (separator === -1) return null;

    const action = rest.slice(0, separator);
    const entryId = rest.slice(separator + 1);
    if (action !== 'solo' || entryId.length === 0) return null;

    return { action: 'solo', entryId };
};
