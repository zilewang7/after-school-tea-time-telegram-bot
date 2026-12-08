/**
 * Internal share management API DTOs (`/api/shares`) shared between the panel
 * API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export type ShareKind = 'reply' | 'conversation';
export type ShareSource = 'user' | 'system';

export interface ShareLink {
    token: string;
    url: string;
    kind: ShareKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
    createdAt: string;
    createdBy: number;
    source: ShareSource;
    revokedAt: string | null;
    canRevoke: boolean;
    viewCount: number;
    previewWidth: number | null;
    previewHeight: number | null;
}

export interface ShareCreateRequest {
    kind: ShareKind;
    chatId: number;
    firstMessageId?: number;
    rootId?: number;
    versionId?: number;
}

export interface ShareResponse {
    share: ShareLink;
}

export interface ShareLookupResponse {
    share: ShareLink | null;
}

export interface ShareRevokeResponse {
    ok: boolean;
}
