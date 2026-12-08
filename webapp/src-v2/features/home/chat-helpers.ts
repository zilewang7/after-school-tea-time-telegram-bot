import { hasForbiddenControlChars, type ChatSummary, type ChatType, type PanelUser, type VisibleChatAccess } from '../../contracts';
import type { HostStorage } from '../../host';

export const PINNED_CHATS_STORAGE_KEY = 'kob:v2:pinned-chats' as const;

export type ChatListFilter = 'all' | 'pinned' | 'anomaly' | 'issues' | 'paused' | 'locked';

const CHAT_TYPE_LABELS: Readonly<Record<ChatType, string>> = {
    private: '私聊',
    group: '群',
    supergroup: '超级群',
    channel: '频道',
};

const ACCESS_LABELS: Readonly<Record<VisibleChatAccess, string>> = {
    member: '成员',
    observer: '观察者',
};

export interface ChatNameSource {
    readonly chatId: number;
    readonly type: ChatType | null;
    readonly title: string | null;
    readonly username: string | null;
}

export const chatTypeLabel = (type: ChatType): string => CHAT_TYPE_LABELS[type];

export const accessLabel = (access: VisibleChatAccess): string => ACCESS_LABELS[access];

export const chatNameOf = (chat: ChatNameSource): string =>
    chat.title ?? `${chat.type === null ? '聊天' : chatTypeLabel(chat.type)} ${chat.chatId}`;

export const chatUsernameOf = (chat: ChatNameSource): string | null =>
    chat.username === null || chat.username === '' ? null : `@${chat.username}`;

export const userDisplayName = (user: PanelUser): string =>
    user.lastName === null || user.lastName === '' ? user.firstName : `${user.firstName} ${user.lastName}`;

/** Sanitizes a `?next=` redirect target so only same-origin single-slash app paths are accepted. */
export const sanitizeNextPath = (raw: string | null | undefined): string | null => {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed === '' || !trimmed.startsWith('/')) return null;
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
    if (trimmed.includes('\\') || hasForbiddenControlChars(trimmed, { newlineAndTab: false })) return null;
    const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
    if (pathOnly === '/login') return null;
    return trimmed;
};

/** Returns true when a chat has an operational anomaly worth surfacing (paused or open issues). */
export const isAnomalyChat = (chat: ChatSummary): boolean => chat.paused || chat.openIssues > 0;

export const readPinnedChatIds = (storage: HostStorage): readonly number[] => {
    const raw = storage.readLocal(PINNED_CHATS_STORAGE_KEY);
    if (raw === null || raw === '') return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const ids: number[] = [];
        const seen = new Set<number>();
        for (const item of parsed) {
            if (typeof item === 'number' && Number.isSafeInteger(item) && !seen.has(item)) {
                seen.add(item);
                ids.push(item);
            }
        }
        return ids;
    } catch {
        return [];
    }
};

export const writePinnedChatIds = (storage: HostStorage, ids: readonly number[]): void => {
    storage.writeLocal(PINNED_CHATS_STORAGE_KEY, JSON.stringify(ids));
};

const matchesSearch = (chat: ChatSummary, needle: string): boolean => {
    if (needle === '') return true;
    if (needle.startsWith('@')) {
        const usernameNeedle = needle.slice(1);
        return chat.username !== null && chat.username.toLowerCase().includes(usernameNeedle);
    }
    return (
        chatNameOf(chat).toLowerCase().includes(needle) ||
        (chat.username !== null && chat.username.toLowerCase().includes(needle)) ||
        String(chat.chatId).includes(needle)
    );
};

const matchesFilter = (chat: ChatSummary, filter: ChatListFilter, pinnedSet: ReadonlySet<number>): boolean => {
    switch (filter) {
        case 'all':
            return true;
        case 'pinned':
            return pinnedSet.has(chat.chatId);
        case 'anomaly':
            return isAnomalyChat(chat);
        case 'issues':
            return chat.openIssues > 0;
        case 'paused':
            return chat.paused;
        case 'locked':
            return chat.settingsLocked;
    }
};

/** Filters chats by keyword and status filter, keeping pinned chats at the top. */
export const filterAndSortChats = (
    chats: readonly ChatSummary[],
    options: {
        readonly query: string;
        readonly filter: ChatListFilter;
        readonly pinnedIds: readonly number[];
    }
): readonly ChatSummary[] => {
    const needle = options.query.trim().toLowerCase();
    const pinnedSet = new Set(options.pinnedIds);
    const matched = chats.filter(
        (chat) => matchesFilter(chat, options.filter, pinnedSet) && matchesSearch(chat, needle)
    );
    const pinned: ChatSummary[] = [];
    const regular: ChatSummary[] = [];
    for (const chat of matched) {
        if (pinnedSet.has(chat.chatId)) {
            pinned.push(chat);
        } else {
            regular.push(chat);
        }
    }
    return [...pinned, ...regular];
};
