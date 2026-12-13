/**
 * Instance-role configuration and chat allowlist (design W2).
 *
 * TEST_INSTANCE=1 marks the dev/test container (@WatchFirstBot): it drops
 * pending updates on startup, registers commands only for its allowed chats,
 * skips global profile descriptions and cleans up commands on shutdown, so
 * the shared production group never sees the test bot's commands.
 *
 * ALLOWED_CHAT_IDS (comma-separated) is Fail-Closed:
 * - Unset/empty: only OWNER_USER_ID's private chat passes static checks.
 * - Set: listed group ids (< 0), listed private user ids (> 0), and
 *   OWNER_USER_ID pass static checks; private chats of non-listed users are
 *   additionally gated on membership in any listed group (see private-chat-gate).
 */
import { parseChatIdList } from './chat-id-list.js';
import { getOwnerUserId } from './owner.js';

/**
 * Strict `=== '1'` on purpose, unlike the other switches (env-flag.ts): the
 * flag also picks the database file and the GCS prefix, so only the exact
 * value the compose file sets may mark a container as the test instance.
 */
export const isTestInstance = (): boolean => process.env.TEST_INSTANCE === '1';

interface ParsedAllowlist {
    readonly raw: string | undefined;
    readonly ids: readonly number[];
    readonly idSet: ReadonlySet<number>;
    readonly groupIds: readonly number[];
}

let cachedAllowlist: ParsedAllowlist | null = null;

/** Memoized by raw env value: zero re-parsing in production, dynamic in offline tests */
const currentAllowlist = (): ParsedAllowlist => {
    const raw = process.env.ALLOWED_CHAT_IDS;
    if (cachedAllowlist !== null && cachedAllowlist.raw === raw) return cachedAllowlist;
    const ids = parseChatIdList(raw);
    cachedAllowlist = {
        raw,
        ids,
        idSet: new Set(ids),
        groupIds: ids.filter((chatId) => chatId < 0),
    };
    return cachedAllowlist;
};

/** Explicitly listed chat ids from ALLOWED_CHAT_IDS (empty when unset) */
export const getAllowedChatIds = (): readonly number[] => currentAllowlist().ids;

/** Explicitly listed group/supergroup ids (< 0) from ALLOWED_CHAT_IDS */
export const getAllowedGroupIds = (): readonly number[] => currentAllowlist().groupIds;

/** Whether ALLOWED_CHAT_IDS has at least one valid chat id */
export const isAllowlistConfigured = (): boolean => currentAllowlist().ids.length > 0;

/**
 * Static chat allowlist check (Fail-Closed).
 *
 * Owner's private chat is always allowed when OWNER_USER_ID is configured;
 * any other chat must be explicitly listed in ALLOWED_CHAT_IDS. Private chats
 * of whitelisted group members are handled asynchronously by private-chat-gate
 * (and panel chat-access).
 */
export const isChatAllowed = (chatId: number | undefined): boolean => {
    if (chatId === undefined) return false;
    const ownerUserId = getOwnerUserId();
    if (ownerUserId !== null && chatId === ownerUserId) return true;
    return currentAllowlist().idSet.has(chatId);
};
