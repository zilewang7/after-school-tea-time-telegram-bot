// Prompt addendum rules shared by the editor and the save logic (from src/shared/contracts/addendum.ts).

import {
    CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS,
    PROMPT_ADDENDUM_MAX_CODE_POINTS,
    estimateAddendumTokens,
    normalizePromptAddendumText,
    promptAddendumValueOf,
} from '../../src/shared/contracts/addendum.js';
import { countCodePoints } from '../../src/shared/contracts/text.js';
import { readStorage, removeStorage, writeStorage } from './storage';

export const ADDENDUM_MAX_CODE_POINTS = PROMPT_ADDENDUM_MAX_CODE_POINTS;

/**
 * The save limit of the composed addendum: the contents of the manually enabled
 * templates plus the custom text (prompt-template design D8). The server checks it too.
 */
export const CHAT_ADDENDUM_MAX_CODE_POINTS = CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS;

/** CRLF -> LF and trim; the server stores an empty result as NULL */
export const normalizeAddendum = normalizePromptAddendumText;

/** The value to store: normalized text, or null when empty */
export const addendumValueOf = promptAddendumValueOf;

export { countCodePoints, estimateAddendumTokens };

const draftKeyOf = (chatId: number): string => `draft:addendum:${chatId}`;

export interface AddendumStart {
    text: string;
    restoredFromDraft: boolean;
}

/** Initial editor text: an unsaved local draft wins over the saved value */
export const restoreAddendumDraft = (chatId: number, savedValue: string | null): AddendumStart => {
    const savedText = savedValue ?? '';
    const draft = readStorage(draftKeyOf(chatId));
    if (draft === null) return { text: savedText, restoredFromDraft: false };
    if (addendumValueOf(draft) === savedValue) {
        removeStorage(draftKeyOf(chatId));
        return { text: savedText, restoredFromDraft: false };
    }
    return { text: draft, restoredFromDraft: true };
};

/** Stores the draft, or drops it when it matches what is already saved */
export const storeAddendumDraft = (chatId: number, text: string, savedValue: string | null): void => {
    if (addendumValueOf(text) === savedValue) removeStorage(draftKeyOf(chatId));
    else writeStorage(draftKeyOf(chatId), text);
};

export const clearAddendumDraft = (chatId: number): void => removeStorage(draftKeyOf(chatId));
