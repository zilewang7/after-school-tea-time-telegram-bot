import { useCallback, useState } from 'react';
import { match } from 'ts-pattern';
import { isPanelApiError, type PanelApiClient } from '../../api';
import type { PreparedShareMessageResponse, ShareListItem } from '../../contracts';
import { useHost, type HostBridge, type ShareOpenResult } from '../../host';
import { usePanelApi } from '../../query';
import { copyPlainText } from '../../shared';

// Feature-local copy of the conversations helper: features may not import each other.
const requestPreparedShareMessage = (api: PanelApiClient, token: string): Promise<PreparedShareMessageResponse> =>
    api.requestJson<PreparedShareMessageResponse>({
        method: 'POST',
        path: `/api/shares/${encodeURIComponent(token)}/prepared-message`,
    });

const telegramShareUrlOf = (url: string, text: string): string =>
    `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;

const shareTextOf = (item: ShareListItem): string => {
    const chatLabel = item.chatTitle ?? `聊天 ${item.chatId}`;
    return item.kind === 'reply' ? `来自 ${chatLabel} 的 bot 回复` : `来自 ${chatLabel} 的对话分享`;
};

export type ShareItemForwardOutcome =
    | { readonly kind: 'shared' }
    | { readonly kind: 'cancelled' }
    | { readonly kind: 'gone' }
    | {
          readonly kind: 'fallback';
          readonly opened: ShareOpenResult;
          readonly copied: boolean;
          readonly reason: string | null;
      };

type NativeAttempt = 'shared' | 'cancelled' | 'gone' | { readonly reason: string | null };

const UPSTREAM_FALLBACK_MESSAGE = '暂时无法生成原生转发卡片，请使用链接复制';

const attemptNativeShare = async (api: PanelApiClient, host: HostBridge, token: string): Promise<NativeAttempt> => {
    if (!host.capabilities.nativeShareMessage) return { reason: null };
    let preparedMessageId: string;
    try {
        preparedMessageId = (await requestPreparedShareMessage(api, token)).preparedMessageId;
    } catch (error) {
        if (isPanelApiError(error) && error.status === 404) return 'gone';
        return { reason: isPanelApiError(error) ? (error.serverMessage ?? UPSTREAM_FALLBACK_MESSAGE) : UPSTREAM_FALLBACK_MESSAGE };
    }
    const outcome = await host.sharing.sharePreparedMessage(preparedMessageId);
    return outcome === 'unsupported' ? { reason: null } : outcome;
};

export interface ShareItemForward {
    readonly pendingToken: string | null;
    readonly forward: (item: ShareListItem) => Promise<ShareItemForwardOutcome>;
}

/**
 * "转发到聊天" for an active share: native `shareMessage` card (Telegram >= 8.0), otherwise
 * or on 503 / errors copy the link and open `t.me/share/url`. Cancel stays quiet.
 */
export const useShareItemForward = (): ShareItemForward => {
    const api = usePanelApi();
    const host = useHost();
    const [pendingToken, setPendingToken] = useState<string | null>(null);

    const forward = useCallback(
        async (item: ShareListItem): Promise<ShareItemForwardOutcome> => {
            setPendingToken(item.token);
            try {
                const attempt = await attemptNativeShare(api, host, item.token);
                return await match(attempt)
                    .returnType<Promise<ShareItemForwardOutcome>>()
                    .with('shared', async () => {
                        host.ui.haptic.notify('success');
                        return { kind: 'shared' };
                    })
                    .with('cancelled', async () => ({ kind: 'cancelled' }))
                    .with('gone', async () => {
                        host.ui.haptic.notify('error');
                        return { kind: 'gone' };
                    })
                    .otherwise(async ({ reason }) => {
                        // Copy first: opening the share page may move focus away from the Mini App
                        const copied = await copyPlainText(item.url);
                        const opened = host.sharing.openShareUrl(telegramShareUrlOf(item.url, shareTextOf(item)));
                        if (reason !== null) host.ui.haptic.notify('warning');
                        return { kind: 'fallback', opened, copied, reason };
                    });
            } finally {
                setPendingToken(null);
            }
        },
        [api, host]
    );

    return { pendingToken, forward };
};
