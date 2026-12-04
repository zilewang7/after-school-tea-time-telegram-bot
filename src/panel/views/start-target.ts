/**
 * Where the panel should land, from the signed start_param: a chat, a
 * conversation of it, an issue, one bot reply, a public share, or a public
 * long-CoT view, with the requester's access to the chat behind it. Only a
 * hint: the target's own endpoint checks access again.
 *
 * It never tells a requester more than their own link says: an issue whose
 * chat they cannot open reads exactly like a missing one (no chatId, `none`),
 * so `i<N>` links cannot map issues to chats.
 *
 * A reply or conversation target is returned even with `access: 'none'` — the
 * webapp shows a no-permission page rather than guessing; one that does not
 * exist falls back to its chat page.
 *
 * A share or thinking target carries no access at all: the webapp reads it
 * through its public API, whose token is the only permission.
 */
import { match } from 'ts-pattern';
import { MembershipUnavailableError, type ChatAccessResolver } from '../access/chat-access.js';
import type { StartParamTarget } from '../auth/start-param.js';
import type { ChatAccess } from '../types.js';

/**
 * `unavailable`: Telegram rate-limited the membership lookup. The chat's own
 * endpoint answers 503 for the same reason and the panel retries there.
 */
export type StartTargetAccess = ChatAccess | 'unavailable';

export type StartTargetView =
    | { kind: 'chat'; chatId: number; access: StartTargetAccess }
    | { kind: 'conversation'; chatId: number; rootId: number; access: StartTargetAccess }
    | { kind: 'issue'; chatId: number | null; issueId: number; access: StartTargetAccess }
    | { kind: 'reply'; chatId: number; firstMessageId: number; access: StartTargetAccess; focusWidget?: boolean }
    | { kind: 'share'; token: string }
    | { kind: 'thinking'; token: string };

/** Whether a reply of that chat is stored; lets a stale deep link land on the chat instead */
export type ReplyExistsLookup = (chatId: number, firstMessageId: number) => Promise<boolean>;

/** Whether a conversation root of that chat is stored; lets a stale deep link land on the chat instead */
export type ConversationExistsLookup = (chatId: number, rootId: number) => Promise<boolean>;

/** Active share target resolved from DB so members jump straight into the live panel view */
export type ShareStartTarget =
    | { kind: 'reply'; chatId: number; firstMessageId: number; focusWidget: boolean }
    | { kind: 'conversation'; chatId: number; rootId: number };

export type ShareStartTargetLookup = (token: string) => Promise<ShareStartTarget | null>;

const accessOf = async (resolver: ChatAccessResolver, chatId: number): Promise<StartTargetAccess> => {
    try {
        return await resolver.resolve(chatId);
    } catch (error) {
        if (error instanceof MembershipUnavailableError) return 'unavailable';
        throw error;
    }
};

const chatTargetOf = async (chatId: number, resolver: ChatAccessResolver): Promise<StartTargetView> => ({
    kind: 'chat',
    chatId,
    access: await accessOf(resolver, chatId),
});

/** Only a requester who can open the issue's chat learns which chat that is */
const issueTargetOf = async (
    issueId: number,
    issueChatId: number | null,
    resolver: ChatAccessResolver
): Promise<StartTargetView> => {
    const hidden: StartTargetView = { kind: 'issue', chatId: null, issueId, access: 'none' };
    if (issueChatId === null) return hidden;
    const access = await accessOf(resolver, issueChatId);
    const canOpen = access === 'member' || access === 'observer';
    return canOpen ? { kind: 'issue', chatId: issueChatId, issueId, access } : hidden;
};

/** A reply deep link: its own landing when the reply is stored, else the chat page */
const replyTargetOf = async (
    replyTarget: { chatId: number; firstMessageId: number },
    resolver: ChatAccessResolver,
    replyExists: ReplyExistsLookup | undefined
): Promise<StartTargetView> => {
    const access = await accessOf(resolver, replyTarget.chatId);
    if (replyExists !== undefined && !(await replyExists(replyTarget.chatId, replyTarget.firstMessageId))) {
        return { kind: 'chat', chatId: replyTarget.chatId, access };
    }
    return { kind: 'reply', chatId: replyTarget.chatId, firstMessageId: replyTarget.firstMessageId, access };
};

/** A conversation deep link: its own landing when the root is stored, else the chat page */
const conversationTargetOf = async (
    conversationTarget: { chatId: number; rootId: number },
    resolver: ChatAccessResolver,
    conversationExists: ConversationExistsLookup | undefined
): Promise<StartTargetView> => {
    const access = await accessOf(resolver, conversationTarget.chatId);
    if (
        conversationExists !== undefined &&
        !(await conversationExists(conversationTarget.chatId, conversationTarget.rootId))
    ) {
        return { kind: 'chat', chatId: conversationTarget.chatId, access };
    }
    return {
        kind: 'conversation',
        chatId: conversationTarget.chatId,
        rootId: conversationTarget.rootId,
        access,
    };
};

/**
 * A share deep link (`startapp=s<token>`): if the share is active, its target
 * exists, and the requester has `member` or `observer` access to the chat,
 * upgrade directly to the live reply/conversation target in one `/api/me` call.
 * Everyone else (non-members, revoked/missing shares, or rate-limited lookups)
 * receives `{ kind: 'share', token }` and lands on the public SSR snapshot.
 */
const shareTargetOf = async (
    token: string,
    resolver: ChatAccessResolver,
    lookupShare: ShareStartTargetLookup | undefined
): Promise<StartTargetView> => {
    if (lookupShare === undefined) return { kind: 'share', token };
    const shareTarget = await lookupShare(token);
    if (shareTarget === null) return { kind: 'share', token };
    const access = await accessOf(resolver, shareTarget.chatId);
    if (access !== 'member' && access !== 'observer') return { kind: 'share', token };
    if (shareTarget.kind === 'reply') {
        return {
            kind: 'reply',
            chatId: shareTarget.chatId,
            firstMessageId: shareTarget.firstMessageId,
            access,
            ...(shareTarget.focusWidget ? { focusWidget: true } : {}),
        };
    }
    return {
        kind: 'conversation',
        chatId: shareTarget.chatId,
        rootId: shareTarget.rootId,
        access,
    };
};

/** `hintChatId` is the chat the target points into (resolveHintChatId): the chat itself, or the issue's chat */
export const buildStartTarget = (
    target: StartParamTarget | null,
    hintChatId: number | null,
    resolver: ChatAccessResolver,
    replyExists?: ReplyExistsLookup,
    conversationExists?: ConversationExistsLookup,
    lookupShare?: ShareStartTargetLookup
): Promise<StartTargetView | null> => {
    if (target === null) return Promise.resolve(null);
    return match(target)
        .returnType<Promise<StartTargetView>>()
        .with({ kind: 'chat' }, (chatTarget) => chatTargetOf(chatTarget.chatId, resolver))
        .with({ kind: 'conversation' }, (conversationTarget) =>
            conversationTargetOf(conversationTarget, resolver, conversationExists)
        )
        .with({ kind: 'issue' }, (issueTarget) => issueTargetOf(issueTarget.issueId, hintChatId, resolver))
        .with({ kind: 'reply' }, (replyTarget) => replyTargetOf(replyTarget, resolver, replyExists))
        .with({ kind: 'share' }, (shareTarget) => shareTargetOf(shareTarget.token, resolver, lookupShare))
        .with(
            { kind: 'thinking' },
            (thinkingTarget): Promise<StartTargetView> =>
                Promise.resolve({ kind: 'thinking', token: thinkingTarget.token })
        )
        .exhaustive();
};
