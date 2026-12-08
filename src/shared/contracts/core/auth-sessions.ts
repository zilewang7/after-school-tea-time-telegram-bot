/**
 * Multi-device web session management DTOs (`/api/auth/sessions`) shared
 * between the panel API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export interface WebSessionView {
    readonly sessionId: string;
    readonly deviceLabel: string;
    readonly ipHint: string | null;
    readonly createdAt: string;
    readonly lastSeenAt: string;
    readonly expiresAt: string;
    readonly isCurrent: boolean;
}

export interface WebSessionListResponse {
    readonly sessions: readonly WebSessionView[];
}

export interface WebSessionRevokeResponse {
    readonly revoked: boolean;
    readonly revokedCurrent: boolean;
}

export interface WebSessionRevokeOthersResponse {
    readonly revokedCount: number;
}
