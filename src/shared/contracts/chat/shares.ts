/**
 * Internal share management API DTOs (`/api/shares`) shared between the panel
 * API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { ChatType } from '../core/common.js';

export type ShareKind = 'reply' | 'conversation';
export type ShareSource = 'user' | 'system';

export const SHARE_LIST_SCOPES = ['mine', 'chat', 'all'] as const;
export type ShareListScope = (typeof SHARE_LIST_SCOPES)[number];

export const SHARE_STATUS_FILTERS = ['active', 'revoked', 'all'] as const;
export type ShareStatusFilter = (typeof SHARE_STATUS_FILTERS)[number];

export const SHARE_LIST_LIMIT_DEFAULT = 20;
export const SHARE_LIST_LIMIT_MAX = 50;
export const SHARE_BATCH_REVOKE_MAX = 50;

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
    lastViewedAt?: string | null;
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

export interface ShareListItem extends ShareLink {
    readonly id: number;
    readonly chatTitle: string | null;
    readonly chatType: ChatType | null;
    readonly createdByName: string;
    readonly lastViewedAt: string | null;
    readonly targetLabel: string;
}

export interface ShareListSummary {
    readonly activeCount: number;
    readonly totalViews: number;
}

export interface ShareListResponse {
    readonly shares: readonly ShareListItem[];
    readonly nextBeforeId: number | null;
    readonly summary: ShareListSummary;
}

export interface ShareBatchRevokeRequest {
    readonly tokens: readonly string[];
}

export interface ShareBatchRevokeResponse {
    readonly revoked: readonly string[];
    readonly alreadyRevoked: readonly string[];
    readonly notFound: readonly string[];
    readonly forbidden: readonly string[];
}

export interface PreparedShareMessageResponse {
    readonly preparedMessageId: string;
    readonly expiresAt: string;
}
