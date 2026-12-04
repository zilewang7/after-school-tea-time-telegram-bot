/**
 * Which chats have a reply generating, as far as an open conversation list
 * knows. The chat tab's dot reads it, so the tab bar never polls on its own:
 * only the conversation list page polls `/api/chats/:chatId/active-replies`.
 */
let generatingChatIds: ReadonlySet<number> = new Set();
const listeners = new Set<() => void>();

const notify = (): void => {
    for (const listener of listeners) listener();
};

export const readGeneratingChatIds = (): ReadonlySet<number> => generatingChatIds;

export const setChatGenerating = (chatId: number, generating: boolean): void => {
    const has = generatingChatIds.has(chatId);
    if (has === generating) return;
    const next = new Set(generatingChatIds);
    if (generating) next.add(chatId);
    else next.delete(chatId);
    generatingChatIds = next;
    notify();
};

/** The page that reported this chat is gone: drop its dot */
export const clearGeneratingChat = (chatId: number): void => setChatGenerating(chatId, false);

export const subscribeGeneratingChatIds = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};
