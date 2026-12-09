/**
 * Reply-tree `/jb` jailbreak session management DTOs shared between the panel
 * API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { PromptTemplateVisibility } from './prompt-templates.js';

export interface JailbreakSessionView {
    readonly chatId: number;
    readonly rootMessageId: number;
    readonly profileId: number;
    readonly profileName: string | null;
    readonly profileEnabled: boolean;
    readonly model: string | null;
    readonly createdBy: number;
    readonly createdByName: string;
    readonly expiresAt: string;
    readonly remainingMs: number;
    readonly rootExcerpt: string | null;
}

export interface JailbreakPolicyOption {
    readonly id: number;
    readonly name: string;
    readonly visibility: PromptTemplateVisibility;
}

export interface ChatJailbreakSessionsResponse {
    readonly chatId: number;
    readonly defaultTtlHours: number;
    readonly canManage: boolean;
    readonly sessions: readonly JailbreakSessionView[];
    readonly availablePolicies: readonly JailbreakPolicyOption[];
}

export interface UpsertJailbreakSessionRequest {
    readonly profileId: number;
    readonly model?: string | null;
}

export interface UpsertJailbreakSessionResponse {
    readonly session: JailbreakSessionView;
}

export interface DeleteJailbreakSessionResponse {
    readonly removed: boolean;
}
