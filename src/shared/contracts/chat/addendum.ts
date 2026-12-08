/**
 * Prompt addendum limits, normalization, and token estimation shared by chat
 * settings rules, preview routes, and the Mini App addendum editor.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { AppliedPromptTemplate } from './prompt-templates.js';
import { countCodePoints, normalizeLineEndings } from '../core/text.js';

/** A chat's own addendum text, stored in `promptAddendum` */
export const PROMPT_ADDENDUM_MAX_CODE_POINTS = 2000;

/**
 * Maximum composed addendum length a chat may save: manually enabled templates
 * plus the chat's custom addendum text.
 */
export const CHAT_PROMPT_ADDENDUM_MAX_CODE_POINTS = 8000;

/** Upper-bound token estimate multiplier shared by preview API and editor */
export const ADDENDUM_TOKENS_PER_CODE_POINT = 1.3;

export type PromptAddendumNormalization =
    | { readonly ok: true; readonly value: string | null }
    | { readonly ok: false; readonly message: string };

/** CRLF -> LF and trim */
export const normalizePromptAddendumText = (text: string): string => normalizeLineEndings(text).trim();

/** Normalized text, or null when blank */
export const promptAddendumValueOf = (text: string): string | null => {
    const normalized = normalizePromptAddendumText(text);
    return normalized === '' ? null : normalized;
};

/**
 * Validate and normalize a raw PATCH / preview `promptAddendum` value.
 * Too long is an error, never a silent truncation.
 */
export const normalizePromptAddendum = (raw: unknown): PromptAddendumNormalization => {
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: '附加提示词必须是字符串或 null' };
    const normalized = normalizePromptAddendumText(raw);
    if (normalized.length === 0) return { ok: true, value: null };
    const length = countCodePoints(normalized);
    if (length > PROMPT_ADDENDUM_MAX_CODE_POINTS) {
        return {
            ok: false,
            message: `附加提示词不能超过 ${PROMPT_ADDENDUM_MAX_CODE_POINTS} 字（当前 ${length} 字）`,
        };
    }
    return { ok: true, value: normalized };
};

/** Upper-bound token estimate from a code-point count */
export const estimateAddendumTokens = (codePoints: number): number =>
    Math.ceil(codePoints * ADDENDUM_TOKENS_PER_CODE_POINT);

/** Upper-bound token estimate from normalized addendum text (null -> 0) */
export const estimateAddendumTokensOfText = (text: string | null): number =>
    text === null ? 0 : estimateAddendumTokens(countCodePoints(text));

// ---- Preview API DTOs -----------------------------------------------------

/** POST /api/chats/:chatId/settings/preview: every key optional, absent = the chat's current value */
export interface AddendumPreviewRequest {
    promptAddendum?: string | null;
    promptTemplateIds?: number[] | null;
    promptTemplatesAuto?: boolean;
}

export interface AddendumPreviewResponse {
    runtimeBlock: string;
    appliedTemplates: AppliedPromptTemplate[];
    composedCodePoints: number;
    estimatedTokens: number;
    injected: boolean;
}
