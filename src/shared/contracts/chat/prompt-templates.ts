/**
 * Prompt template validation rules, limits, visibility labels, model-pattern
 * matching, and per-chat template-id list normalization shared by the backend
 * and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import { countCodePoints, hasForbiddenControlChars, normalizeLineEndings } from '../core/text.js';

/** A template name: 1-40 code points, unique per creator */
export const TEMPLATE_NAME_MAX_CODE_POINTS = 40;
/** Template content: 1-4000 code points */
export const TEMPLATE_CONTENT_MAX_CODE_POINTS = 4000;
/** Loading rules per template, and the length of one rule */
export const MODEL_PATTERN_MAX_COUNT = 20;
export const MODEL_PATTERN_MAX_LENGTH = 64;
/** Composition order range; smaller loads first */
export const TEMPLATE_SORT_ORDER_MAX = 100000;
/** A chat may manually enable at most this many templates */
export const MAX_TEMPLATE_SELECTIONS = 10;

export const PROMPT_TEMPLATE_VISIBILITIES = ['global', 'group', 'private'] as const;

/** Who may see and enable a template: everyone, the creator's groups, or the creator alone */
export type PromptTemplateVisibility = (typeof PROMPT_TEMPLATE_VISIBILITIES)[number];

export const PROMPT_TEMPLATE_VISIBILITY_LABELS: Readonly<Record<PromptTemplateVisibility, string>> = {
    global: '全局可见',
    group: '同群可见',
    private: '完全隐藏',
};

export type TemplateFieldNormalization<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly message: string };

const INVALID_NAME: TemplateFieldNormalization<string> = {
    ok: false,
    message: `模板名必须是 1–${TEMPLATE_NAME_MAX_CODE_POINTS} 个字符，且不能包含换行`,
};
const INVALID_CONTENT: TemplateFieldNormalization<string> = {
    ok: false,
    message: `模板内容必须是 1–${TEMPLATE_CONTENT_MAX_CODE_POINTS} 个字符`,
};
const INVALID_PATTERNS: TemplateFieldNormalization<string[]> = {
    ok: false,
    message: `加载规则必须是每行一个模型匹配式、每个不超过 ${MODEL_PATTERN_MAX_LENGTH} 个字符；只支持 * 通配`,
};

/** Trimmed 1-40 code points, no newline or other control character */
export const normalizeTemplateName = (raw: unknown): TemplateFieldNormalization<string> => {
    if (typeof raw !== 'string') return INVALID_NAME;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || countCodePoints(trimmed) > TEMPLATE_NAME_MAX_CODE_POINTS) return INVALID_NAME;
    if (hasForbiddenControlChars(trimmed, { newlineAndTab: false })) {
        return { ok: false, message: '模板名不能包含换行或控制字符' };
    }
    return { ok: true, value: trimmed };
};

/**
 * CRLF becomes LF, surrounding whitespace goes, blank is refused. Only newline
 * and tab are allowed as control characters; too long is an error, never a cut.
 */
export const normalizeTemplateContent = (raw: unknown): TemplateFieldNormalization<string> => {
    if (typeof raw !== 'string') return INVALID_CONTENT;
    const normalized = normalizeLineEndings(raw).trim();
    if (normalized.length === 0) return INVALID_CONTENT;
    if (countCodePoints(normalized) > TEMPLATE_CONTENT_MAX_CODE_POINTS) return INVALID_CONTENT;
    if (hasForbiddenControlChars(normalized, { newlineAndTab: true })) {
        return { ok: false, message: '模板内容包含不支持的字符' };
    }
    return { ok: true, value: normalized };
};

/**
 * Loading rules: each rule is trimmed and lowercased, blank entries are
 * dropped, duplicates go, 20 rules at most. Only `*` is a wildcard; every other
 * character matches literally.
 */
export const normalizeModelPatterns = (raw: unknown): TemplateFieldNormalization<string[]> => {
    if (!Array.isArray(raw)) return INVALID_PATTERNS;
    const patterns = new Set<string>();
    for (const entry of raw) {
        if (typeof entry !== 'string') return INVALID_PATTERNS;
        const pattern = entry.trim().toLowerCase();
        if (pattern.length === 0) continue;
        if (countCodePoints(pattern) > MODEL_PATTERN_MAX_LENGTH || /\s/.test(pattern)) return INVALID_PATTERNS;
        patterns.add(pattern);
    }
    if (patterns.size > MODEL_PATTERN_MAX_COUNT) return INVALID_PATTERNS;
    return { ok: true, value: [...patterns] };
};

/** The stored form: canonical JSON; `[]` means the author set no loading rule */
export const canonicalModelPatternsJson = (patterns: readonly string[]): string => JSON.stringify(patterns);

export const normalizeTemplateVisibility = (
    raw: unknown
): TemplateFieldNormalization<PromptTemplateVisibility> => {
    if (raw === 'global' || raw === 'group' || raw === 'private') return { ok: true, value: raw };
    return { ok: false, message: '可见性只能是全局可见、同群群聊用户可见或完全隐藏' };
};

/** Integer 0-100000, absent means 0 */
export const normalizeSortOrder = (raw: unknown): TemplateFieldNormalization<number> => {
    if (raw === undefined || raw === null) return { ok: true, value: 0 };
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > TEMPLATE_SORT_ORDER_MAX) {
        return { ok: false, message: `排序必须是 0–${TEMPLATE_SORT_ORDER_MAX} 的整数` };
    }
    return { ok: true, value: raw };
};

/** The author's master switch; a new template starts enabled */
export const normalizeTemplateEnabled = (raw: unknown): TemplateFieldNormalization<boolean> => {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    return { ok: false, message: '模板级启用必须是布尔值' };
};

/** Escapes everything a regex would read as syntax, so a rule matches literally */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One loading rule against one model id: `*` is the only wildcard and the whole
 * id must match, case-insensitively (a rule is stored lowercased).
 */
export const modelMatchesPattern = (pattern: string, model: string): boolean => {
    const source = pattern
        .split('*')
        .map(escapeRegExp)
        .join('.*');
    return new RegExp(`^${source}$`, 'i').test(model);
};

// ---- Per-chat template id list --------------------------------------------

export type TemplateIdListNormalization =
    | { readonly ok: true; readonly value: number[] | null }
    | { readonly ok: false; readonly message: string };

const INVALID_TEMPLATE_ID_LIST: TemplateIdListNormalization = {
    ok: false,
    message: `模板启用列表必须是模板 id 的数组或 null（最多 ${MAX_TEMPLATE_SELECTIONS} 个）`,
};

/**
 * null, or positive integer ids deduplicated and sorted ascending; an empty
 * list (or one that is empty after deduplication) means none.
 */
export const normalizeTemplateIdList = (raw: unknown): TemplateIdListNormalization => {
    if (raw === null) return { ok: true, value: null };
    if (!Array.isArray(raw)) return INVALID_TEMPLATE_ID_LIST;
    const ids = new Set<number>();
    for (const entry of raw) {
        if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0) {
            return INVALID_TEMPLATE_ID_LIST;
        }
        ids.add(entry);
    }
    if (ids.size === 0) return { ok: true, value: null };
    if (ids.size > MAX_TEMPLATE_SELECTIONS) return INVALID_TEMPLATE_ID_LIST;
    return { ok: true, value: [...ids].sort((left, right) => left - right) };
};

/** The stored and audit form: canonical JSON, or NULL for "no templates" */
export const canonicalTemplateIdListJson = (list: readonly number[] | null): string | null =>
    list === null ? null : JSON.stringify(list);

export const templateIdListEqual = (
    left: readonly number[] | null,
    right: readonly number[] | null
): boolean => canonicalTemplateIdListJson(left) === canonicalTemplateIdListJson(right);

// ---- Prompt template API DTOs ---------------------------------------------

/** One entry of GET /api/prompt-templates: no full content, only its size and start */
export interface PromptTemplateSummary {
    id: number;
    name: string;
    contentLength: number;
    contentPreview: string;
    modelPatterns: string[];
    sortOrder: number;
    visibility: PromptTemplateVisibility;
    enabled: boolean;
    createdBy: number;
    createdByName: string;
    chatCount: number;
    updatedAt: string;
}

/** GET /api/prompt-templates/:id: the editor needs the whole content */
export interface PromptTemplateDetail extends PromptTemplateSummary {
    content: string;
    createdAt: string;
}

export interface PromptTemplateListResponse {
    templates: PromptTemplateSummary[];
}

export interface PromptTemplateDetailResponse {
    template: PromptTemplateDetail;
}

export interface PromptTemplateCreateRequest {
    name: string;
    content: string;
    modelPatterns: string[];
    visibility: PromptTemplateVisibility;
    sortOrder?: number;
    enabled?: boolean;
}

export type PromptTemplatePatch = Partial<PromptTemplateCreateRequest>;

export interface PromptTemplateDeleteResponse {
    ok: boolean;
}

/** One entry of GET /api/chats/:chatId/prompt-templates */
export interface ChatPromptTemplateSummary extends PromptTemplateSummary {
    content: string;
    enabledInChat: boolean;
    autoMatchesViewerModel: boolean;
}

export interface ChatPromptTemplateListResponse {
    templates: ChatPromptTemplateSummary[];
}

/** A template the server composed into the runtime block, in composition order */
export interface AppliedPromptTemplate {
    id: number;
    name: string;
}
