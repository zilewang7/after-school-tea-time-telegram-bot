import { useEffect, useState } from 'react';
import type { ChatActiveReply } from '../../../api';
import { useApi } from '../../../context/panel-context';
import { STATUS_POLL_MS, startVisibilityPolling } from '../../../hooks/visibility-polling';
import { clearGeneratingChat, setChatGenerating } from './generating-store';

export interface ActiveReplies {
    /** The replies of this chat being generated right now */
    active: readonly ChatActiveReply[];
    /** A poll has run and nothing of this chat is generating any more */
    finished: boolean;
}

/** One array for "none": setting it again does not render again */
const NO_REPLIES: readonly ChatActiveReply[] = [];

/**
 * Polls `/api/chats/:chatId/active-replies` while the list says something is
 * generating, pausing when hidden and stopping once no live replies remain.
 * `finished` tells the list to reload once the last reply landed.
 */
export const useActiveReplies = (chatId: number, enabled: boolean): ActiveReplies => {
    const api = useApi();
    const [active, setActive] = useState<readonly ChatActiveReply[]>(NO_REPLIES);
    const [finished, setFinished] = useState(false);

    useEffect(() => {
        if (!enabled) return;
        const stop = startVisibilityPolling({
            intervalMs: STATUS_POLL_MS,
            immediate: true,
            run: async (signal) => {
                const result = await api.getChatActiveReplies(chatId, signal);
                if (signal.aborted) return;
                if (result.ok) {
                    const forChat = result.data.active;
                    setChatGenerating(chatId, forChat.length > 0);
                    setActive(forChat);
                    setFinished(forChat.length === 0);
                }
            },
        });
        return () => {
            stop();
            clearGeneratingChat(chatId);
            // What this polling saw ends with it: the next one, of this chat or
            // another, starts from nothing
            setActive(NO_REPLIES);
            setFinished(false);
        };
    }, [api, chatId, enabled]);

    return { active, finished };
};
