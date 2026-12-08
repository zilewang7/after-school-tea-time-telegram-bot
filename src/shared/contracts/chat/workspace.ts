/**
 * Conversation workspace virtual file browser & handoff DTOs shared between
 * the panel API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export const WORKSPACE_HANDOFF_PATH = 'handoff.md';
export const WORKSPACE_HANDOFF_PREVIEW_CHARS = 2000;
export const WORKSPACE_PREVIEW_MAX_BYTES = 512 * 1024;

export interface WorkspaceSummaryHint {
    readonly fileCount: number;
    readonly totalBytes: number;
    readonly hasHandoff: boolean;
}

export interface WorkspaceFileSummaryView {
    readonly path: string;
    readonly sizeBytes: number;
    readonly summary: string;
    readonly mimeType: string;
    readonly updatedAt: string;
    readonly isHandoff: boolean;
}

export interface WorkspaceHandoffView {
    readonly path: typeof WORKSPACE_HANDOFF_PATH;
    readonly sizeBytes: number;
    readonly charCount: number;
    readonly previewText: string;
    readonly truncated: boolean;
    readonly updatedAt: string;
}

export interface WorkspaceQuotaStatusView {
    readonly fileCount: number;
    readonly maxFiles: number;
    readonly totalBytes: number;
    readonly maxConversationBytes: number;
    readonly maxFileBytes: number;
}

export interface ConversationWorkspaceResponse {
    readonly chatId: number;
    readonly rootId: number;
    readonly files: readonly WorkspaceFileSummaryView[];
    readonly handoff: WorkspaceHandoffView | null;
    readonly quota: WorkspaceQuotaStatusView;
    readonly canDelete: boolean;
}

export interface WorkspaceFilePreviewResponse {
    readonly path: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly updatedAt: string;
    readonly content: string;
    readonly truncated: boolean;
    readonly lineCount: number;
}

export interface WorkspaceFileDeleteResponse {
    readonly deletedPath: string;
    readonly freedBytes: number;
    readonly quota: WorkspaceQuotaStatusView;
}
