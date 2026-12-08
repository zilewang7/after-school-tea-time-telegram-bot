/**
 * The signed `start_param` of initData (`?startapp=` of a Direct Link).
 *
 * It is only a hint for where to land, never a permission: public tokens are
 * read through their public APIs, and whatever a chat target names still goes
 * through resolveChatAccess.
 */
import { match } from 'ts-pattern';
import {
    decodeStartParam,
    encodeStartParam,
    type ChatSubPage,
    type OpsStartSubtab,
    type StartParamTarget,
} from '../../shared/contracts/core/start-param.js';

export { decodeStartParam, encodeStartParam, type ChatSubPage, type OpsStartSubtab, type StartParamTarget };

/** Alias for `decodeStartParam` kept for existing panel callers */
export const parseStartParam = decodeStartParam;

/** Where an issue lives: its chatId, null when the issue is missing or has no chat */
export type IssueChatLookup = (issueId: number) => Promise<number | null>;

/** Where an active share link lives: its chatId, null when missing or revoked */
export type ShareChatLookup = (token: string) => Promise<number | null>;

/** The chat a start target points into; null when there is none */
export const resolveHintChatId = async (
    target: StartParamTarget | null,
    lookupIssueChatId: IssueChatLookup,
    lookupShareChatId?: ShareChatLookup
): Promise<number | null> => {
    if (target === null) return null;
    return match(target)
        .with({ kind: 'chat' }, (chatTarget) => Promise.resolve(chatTarget.chatId))
        .with({ kind: 'conversation' }, (conversationTarget) => Promise.resolve(conversationTarget.chatId))
        .with({ kind: 'chatSub' }, (chatSubTarget) => Promise.resolve(chatSubTarget.chatId))
        .with({ kind: 'workspace' }, (workspaceTarget) => Promise.resolve(workspaceTarget.chatId))
        .with({ kind: 'issue' }, (issueTarget) => lookupIssueChatId(issueTarget.issueId))
        .with({ kind: 'reply' }, (replyTarget) => Promise.resolve(replyTarget.chatId))
        // When a share chat lookup is supplied, resolving its chatId lets a silent
        // group member discover membership for that chat in the same /api/me call
        .with({ kind: 'share' }, (shareTarget) =>
            lookupShareChatId === undefined ? Promise.resolve(null) : lookupShareChatId(shareTarget.token)
        )
        .with(
            { kind: 'thinking' },
            { kind: 'search' },
            { kind: 'toolLog' },
            { kind: 'tools' },
            { kind: 'templates' },
            { kind: 'myShares' },
            { kind: 'sessions' },
            { kind: 'ops' },
            () => Promise.resolve(null)
        )
        .exhaustive();
};
