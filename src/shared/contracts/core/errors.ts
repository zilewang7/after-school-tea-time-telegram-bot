/**
 * Canonical panel API error codes shared by the Hono backend and Mini App HTTP client.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export const PANEL_ERROR_CODES = [
    'invalid',
    'unauthorized',
    'forbidden',
    'locked',
    'not_found',
    'conflict',
    'too_large',
    'rate_limited',
    'internal',
    'timeout',
] as const;

export type PanelErrorCode = (typeof PANEL_ERROR_CODES)[number];

/** Fine-grained secondary error codes carried in optional `error.detailCode` */
export const PANEL_ERROR_DETAIL_CODES = [
    'quota_exceeded',
    'upstream_unavailable',
    'feature_disabled',
    'etag_mismatch',
    'sse_limit_reached',
] as const;

export type PanelErrorDetailCode = (typeof PANEL_ERROR_DETAIL_CODES)[number];

export interface PanelErrorBody {
    error: {
        code: PanelErrorCode;
        message: string;
        detailCode?: string;
        currentUpdatedAt?: string | null;
    };
}

const PANEL_ERROR_CODE_SET: ReadonlySet<string> = new Set(PANEL_ERROR_CODES);

export const isPanelErrorCode = (code: string): code is PanelErrorCode => PANEL_ERROR_CODE_SET.has(code);

export const parsePanelErrorCode = (code: string): PanelErrorCode | null =>
    isPanelErrorCode(code) ? code : null;

const PANEL_ERROR_DETAIL_CODE_SET: ReadonlySet<string> = new Set(PANEL_ERROR_DETAIL_CODES);

export const isPanelErrorDetailCode = (code: string): code is PanelErrorDetailCode =>
    PANEL_ERROR_DETAIL_CODE_SET.has(code);

export const parsePanelErrorDetailCode = (code: string): PanelErrorDetailCode | null =>
    isPanelErrorDetailCode(code) ? code : null;
