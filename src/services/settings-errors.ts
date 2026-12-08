/**
 * What the chat and global settings writes share: who writes, and how a
 * refused write is reported (the panel maps the code one to one).
 */
import type { ChatSettingsErrorCode } from './chat-settings-rules.js';

export interface SettingsActor {
    userId: number;
    isOwner: boolean;
}

export interface ChatSettingsErrorOptions {
    readonly detailCode?: string;
    readonly currentUpdatedAt?: string | null;
}

export class ChatSettingsError extends Error {
    readonly code: ChatSettingsErrorCode;
    readonly detailCode: string | undefined;
    readonly currentUpdatedAt: string | null | undefined;

    constructor(code: ChatSettingsErrorCode, message: string, options: ChatSettingsErrorOptions = {}) {
        super(message);
        this.name = 'ChatSettingsError';
        this.code = code;
        this.detailCode = options.detailCode;
        this.currentUpdatedAt = options.currentUpdatedAt;
    }
}
