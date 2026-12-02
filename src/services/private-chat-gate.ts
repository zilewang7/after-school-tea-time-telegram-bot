/**
 * Private-chat allowlist gate (design W2).
 *
 * Group chats are gated strictly by ALLOWED_CHAT_IDS (Fail-Closed). Private
 * chats are allowed for OWNER_USER_ID, explicitly listed positive user ids in
 * ALLOWED_CHAT_IDS, and current members of any whitelisted group (< 0).
 *
 * Membership is checked live via getChatMember (separate Api client without
 * autoRetry, so 429 fails fast instead of blocking updates). Only `unknown`
 * failures (network / 5xx / 5s deadline) fall back to 30-day `spokeWithinDays`;
 * `not_member` and `throttled` never fall back. In-flight lookups are deduped.
 */
import { GrammyError, HttpError, type Api } from 'grammy';
import { match, P } from 'ts-pattern';
import { getAllowedGroupIds, isChatAllowed } from '../config/instance.js';
import { spokeWithinDays } from '../db/queries/panel-registry.js';
import { toTelegramApiAbortSignal } from './telegram-file-service.js';

export type GroupMembership = 'member' | 'not_member' | 'unknown' | 'throttled';

/** What getChatMember answers, as far as membership cares; a grammy ChatMember fits */
export interface MemberStatus {
    status: string;
    is_member?: boolean;
}

/**
 * getChatMember. Throws GrammyError for a Bot API error and HttpError for a
 * network failure, as grammy does; must honour `signal`.
 */
export type MembershipLookup = (chatId: number, userId: number, signal: AbortSignal) => Promise<MemberStatus>;

let lookup: MembershipLookup | null = null;

/** Production wiring: a Bot API client without autoRetry */
export const configurePrivateChatGate = (api: Api): void => {
    lookup = (chatId, userId, signal) => api.getChatMember(chatId, userId, toTelegramApiAbortSignal(signal));
};

/** Offline cases inject a fake; null puts the process back to "no lookup" */
export const setPrivateChatMembershipLookup = (next: MembershipLookup | null): void => {
    lookup = next;
};

const LOOKUP_TIMEOUT_MS = 5000;
/** How far back a spoken message still vouches when the Bot API cannot answer */
const SPOKEN_FALLBACK_DAYS = 30;

class LookupDeadlineError extends Error {
    constructor() {
        super('membership lookup deadline expired');
        this.name = 'LookupDeadlineError';
    }
}

export const classifyMemberStatus = (member: MemberStatus): 'member' | 'not_member' =>
    match(member)
        .returnType<'member' | 'not_member'>()
        .with({ status: P.union('creator', 'administrator', 'member') }, () => 'member')
        .with({ status: 'restricted', is_member: true }, () => 'member')
        .otherwise(() => 'not_member');

const isAbortLike = (error: unknown): boolean =>
    error instanceof LookupDeadlineError ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));

const classifyLookupError = (error: unknown): GroupMembership => {
    if (error instanceof GrammyError) {
        // Rate limit is not an answer; never fall back to stale DB evidence
        if (error.error_code === 429) return 'throttled';
        if (error.error_code >= 500) return 'unknown';
        return 'not_member';
    }
    if (error instanceof HttpError || isAbortLike(error)) return 'unknown';
    console.warn('[private-chat-gate] unexpected membership lookup failure:', error);
    return 'not_member';
};

const lookupWithDeadline = async (
    current: MembershipLookup,
    chatId: number,
    userId: number
): Promise<MemberStatus> => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new LookupDeadlineError());
        }, LOOKUP_TIMEOUT_MS);
    });
    try {
        return await Promise.race([current(chatId, userId, controller.signal), deadline]);
    } finally {
        clearTimeout(timer);
    }
};

/** `chatId:userId` -> the lookup still running, so a burst asks once */
const inFlight = new Map<string, Promise<GroupMembership>>();

export const checkGroupMembership = (chatId: number, userId: number): Promise<GroupMembership> => {
    const current = lookup;
    if (current === null) return Promise.resolve('unknown');
    const key = `${chatId}:${userId}`;
    const pending = inFlight.get(key);
    if (pending !== undefined) return pending;
    const task = (async (): Promise<GroupMembership> => {
        try {
            return classifyMemberStatus(await lookupWithDeadline(current, chatId, userId));
        } catch (error) {
            return classifyLookupError(error);
        }
    })().finally(() => {
        inFlight.delete(key);
    });
    inFlight.set(key, task);
    return task;
};

/** Whether a private-chat user passes the W2 gate (owner, listed, or whitelisted group member) */
export const isPrivateChatAllowed = async (userId: number | undefined): Promise<boolean> => {
    if (userId === undefined || userId <= 0) return false;
    if (isChatAllowed(userId)) return true;
    const groupIds = getAllowedGroupIds();
    if (groupIds.length === 0) return false;

    for (const groupId of groupIds) {
        const membership = await checkGroupMembership(groupId, userId);
        if (membership === 'member') return true;
        if (membership === 'unknown' && (await spokeWithinDays(groupId, userId, SPOKEN_FALLBACK_DAYS))) {
            return true;
        }
    }
    return false;
};

/** Combined incoming Telegram update gate (used by bot.use before autoSave) */
export const shouldAllowIncomingChat = async (
    chatId: number | undefined,
    chatType: string | undefined
): Promise<boolean> => {
    if (chatId === undefined) return false;
    if (isChatAllowed(chatId)) return true;
    if (chatType === 'private') return isPrivateChatAllowed(chatId);
    return false;
};
