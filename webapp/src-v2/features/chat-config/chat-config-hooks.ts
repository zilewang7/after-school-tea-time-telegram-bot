import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { promptAddendumValueOf } from '../../contracts';
import { useHost, type HostStorage } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';

const ADDENDUM_DRAFT_KEY_PREFIX = 'kob:v2:addendum-draft:';

const draftKeyFor = (chatId: number): string => `${ADDENDUM_DRAFT_KEY_PREFIX}${chatId}`;

export interface RestoredAddendumDraft {
    readonly text: string;
    readonly restoredFromDraft: boolean;
}

/** Restore an unsaved local addendum draft if it still differs from the saved server value. */
export const restoreAddendumDraft = (
    storage: HostStorage,
    chatId: number,
    savedAddendum: string | null
): RestoredAddendumDraft => {
    const raw = storage.readLocal(draftKeyFor(chatId));
    if (raw === null) {
        return { text: savedAddendum ?? '', restoredFromDraft: false };
    }
    const normalized = promptAddendumValueOf(raw);
    if (normalized === savedAddendum) {
        storage.removeLocal(draftKeyFor(chatId));
        return { text: savedAddendum ?? '', restoredFromDraft: false };
    }
    return { text: raw, restoredFromDraft: true };
};

export const storeAddendumDraft = (
    storage: HostStorage,
    chatId: number,
    draftText: string,
    savedAddendum: string | null
): void => {
    const normalized = promptAddendumValueOf(draftText);
    if (normalized === savedAddendum) {
        storage.removeLocal(draftKeyFor(chatId));
        return;
    }
    storage.writeLocal(draftKeyFor(chatId), draftText);
};

export const clearAddendumDraft = (storage: HostStorage, chatId: number): void => {
    storage.removeLocal(draftKeyFor(chatId));
};

/** Hold closing confirmation while dirty and vertical swipe lock while typing multi-line text. */
export const useChatDraftLifecycleLocks = (dirty: boolean, textFocused: boolean): void => {
    const host = useHost();

    useEffect(() => {
        if (!dirty) return undefined;
        return host.lifecycle.holdClosingConfirmation();
    }, [dirty, host]);

    useEffect(() => {
        if (!textFocused) return undefined;
        return host.lifecycle.holdVerticalSwipeLock();
    }, [textFocused, host]);
};

/** Shared TanStack Query subscriptions for Chat Settings / Tools pages. */
export const useChatConfigQueries = (
    chatId: number | null,
    options: { readonly includeCatalog?: boolean; readonly includeToolStats?: boolean } = {}
) => {
    const api = usePanelApi();
    const validChatId = chatId !== null;
    const resolvedChatId = chatId ?? 0;

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(resolvedChatId),
        queryFn: ({ signal }) => api.getChatDetail(resolvedChatId, signal),
        enabled: validChatId,
    });

    const templatesQuery = useQuery({
        queryKey: panelQueryKeys.chatPromptTemplates(resolvedChatId),
        queryFn: ({ signal }) => api.getChatPromptTemplates(resolvedChatId, signal),
        enabled: validChatId,
    });

    const isOwner = meQuery.data?.isOwner === true;
    const catalogQuery = useQuery({
        queryKey: panelQueryKeys.modelCatalog(false),
        queryFn: ({ signal }) => api.getModelCatalog(false, signal),
        enabled: options.includeCatalog === true && isOwner,
    });

    const toolStatsQuery = useQuery({
        queryKey: panelQueryKeys.stats(resolvedChatId, '7d'),
        queryFn: ({ signal }) => api.getStats(resolvedChatId, '7d', signal),
        enabled: validChatId && options.includeToolStats === true,
        staleTime: 60_000,
    });

    return { meQuery, detailQuery, templatesQuery, catalogQuery, toolStatsQuery };
};
