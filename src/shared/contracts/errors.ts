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

export interface PanelErrorBody {
    error: {
        code: PanelErrorCode;
        message: string;
    };
}

const PANEL_ERROR_CODE_SET: ReadonlySet<string> = new Set(PANEL_ERROR_CODES);

export const isPanelErrorCode = (code: string): code is PanelErrorCode => PANEL_ERROR_CODE_SET.has(code);

export const parsePanelErrorCode = (code: string): PanelErrorCode | null =>
    isPanelErrorCode(code) ? code : null;
