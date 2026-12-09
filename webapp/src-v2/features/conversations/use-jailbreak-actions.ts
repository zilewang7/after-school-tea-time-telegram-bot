import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { conversationQueryKeys } from './conversation-api';
import {
    deleteJailbreakSession,
    describeJailbreakWriteFailure,
    jailbreakQueryKeys,
    upsertJailbreakSession,
} from './jailbreak-api';

export interface JailbreakUpsertInput {
    readonly rootId: number;
    readonly profileId: number;
    /** Trimmed override, or null to follow the chat model. */
    readonly model: string | null;
}

export interface JailbreakActions {
    readonly pending: boolean;
    readonly errorMessage: string | null;
    readonly clearError: () => void;
    readonly upsert: (input: JailbreakUpsertInput) => Promise<boolean>;
    /** Asks an L2 destructive confirmation first; resolves false when cancelled or failed. */
    readonly close: (rootId: number) => Promise<boolean>;
}

/** PUT / DELETE a tree's `/jb` session, then refresh the sessions index and the chat's trees. */
export const useJailbreakActions = (chatId: number): JailbreakActions => {
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    const refresh = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: jailbreakQueryKeys.sessions(chatId) });
        // Prefix of every tree in this chat (`tree.jailbreak` is part of the tree response)
        void queryClient.invalidateQueries({ queryKey: conversationQueryKeys.list(chatId) });
    }, [chatId, queryClient]);

    const handleError = useCallback(
        (error: unknown) => {
            host.ui.haptic.notify('error');
            setErrorMessage(describeJailbreakWriteFailure(error));
        },
        [host]
    );

    const upsertMutation = useMutation({
        mutationFn: (input: JailbreakUpsertInput) =>
            upsertJailbreakSession(api, chatId, input.rootId, { profileId: input.profileId, model: input.model }),
        onSuccess: (response) => {
            setErrorMessage(null);
            host.ui.haptic.notify('success');
            host.ui.toast({
                message: `/jb 已生效：${response.session.profileName ?? `模板 #${response.session.profileId}`}`,
                tone: 'success',
            });
            refresh();
        },
        onError: handleError,
    });

    const deleteMutation = useMutation({
        mutationFn: (rootId: number) => deleteJailbreakSession(api, chatId, rootId),
        onSuccess: (response) => {
            setErrorMessage(null);
            host.ui.haptic.notify('success');
            host.ui.toast({ message: response.removed ? '已关闭这棵树的 /jb' : '这棵树的 /jb 已经失效', tone: 'success' });
            refresh();
        },
        onError: handleError,
    });

    const upsert = useCallback(
        async (input: JailbreakUpsertInput): Promise<boolean> => {
            try {
                await upsertMutation.mutateAsync(input);
                return true;
            } catch {
                return false;
            }
        },
        [upsertMutation]
    );

    const close = useCallback(
        async (rootId: number): Promise<boolean> => {
            const confirmation = await host.ui.confirm({
                title: `关闭 #${rootId} 的 /jb`,
                message: '关闭后这棵树恢复按群默认提示词与模型回复，兄弟树和其他群不受影响。',
                confirmLabel: '关闭 /jb',
                cancelLabel: '取消',
                intent: 'destructive',
                level: 'L2',
            });
            if (!confirmation.confirmed) return false;
            try {
                await deleteMutation.mutateAsync(rootId);
                return true;
            } catch {
                return false;
            }
        },
        [deleteMutation, host]
    );

    const clearError = useCallback(() => setErrorMessage(null), []);
    const pending = upsertMutation.isPending || deleteMutation.isPending;

    return useMemo(
        () => ({ pending, errorMessage, clearError, upsert, close }),
        [pending, errorMessage, clearError, upsert, close]
    );
};
