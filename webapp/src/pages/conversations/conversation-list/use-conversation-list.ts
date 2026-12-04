import { useCallback, useMemo } from 'react';
import { useLocation } from 'react-router';
import type { ApiResult, ConversationListItem } from '../../../api';
import { useApi } from '../../../context/panel-context';
import type { CursorListPage, CursorListState } from '../../../hooks/cursor-list-state';
import { useCursorList } from '../../../hooks/use-cursor-list';
import { conversationListSnapshots } from './conversation-list-snapshots';

export type ConversationListState = CursorListState<ConversationListItem, string | null, number>;

export interface ConversationList {
    state: ConversationListState;
    loadMore: () => void;
    retry: () => void;
    // Background refresh of the newest page, keeping the rows on screen
    reload: () => void;
}

const conversationKey = (item: ConversationListItem): number => item.rootId;

/**
 * One chat's conversation list with cursor pages. Its rows are kept per
 * history entry, so Back returns to them at once (no request) and the scroll
 * position comes back with them.
 */
export const useConversationList = (chatId: number): ConversationList => {
    const api = useApi();
    const { key: entryKey } = useLocation();
    const snapshot = useMemo(
        () => ({ key: `${entryKey}:${chatId}`, store: conversationListSnapshots }),
        [entryKey, chatId]
    );
    const fetchPage = useCallback(
        async (
            targetChatId: number,
            before: string | null,
            signal: AbortSignal
        ): Promise<ApiResult<CursorListPage<ConversationListItem, string | null>>> => {
            const result = await api.getConversations(targetChatId, before, signal);
            if (!result.ok) return result;
            return {
                ok: true,
                data: {
                    items: result.data.conversations,
                    nextCursor: result.data.nextBefore,
                    meta: undefined,
                },
            };
        },
        [api]
    );

    const { state, loadMore, retry, reload } = useCursorList<ConversationListItem, string | null, number>({
        initialParams: chatId,
        initialCursor: null,
        fetchPage,
        itemKey: conversationKey,
        snapshot,
    });

    return useMemo(() => ({ state, loadMore, retry, reload }), [state, loadMore, retry, reload]);
};
