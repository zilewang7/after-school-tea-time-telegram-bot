import { useCallback, useState } from 'react';
import { match } from 'ts-pattern';
import { isPanelApiError, type PanelApiClient } from '../../api';
import type { PreparedShareMessageResponse } from '../../contracts';
import { useHost, type HostBridge, type ShareOpenResult } from '../../host';
import { usePanelApi } from '../../query';
import { copyTextToClipboard } from './conversation-format';
import { telegramShareUrlOf } from './share-helpers';

/** Bot API 8.0 prepared inline message for one active share (requested at click time). */
export const requestPreparedShareMessage = (
    api: PanelApiClient,
    token: string,
    signal?: AbortSignal
): Promise<PreparedShareMessageResponse> =>
    api.requestJson<PreparedShareMessageResponse>({
        method: 'POST',
        path: `/api/shares/${encodeURIComponent(token)}/prepared-message`,
        signal,
    });

export interface ShareForwardTarget {
    readonly token: string;
    readonly url: string;
}

export type ShareForwardOutcome =
    | { readonly kind: 'shared' }
    | { readonly kind: 'cancelled' }
    /** The share was revoked or deleted meanwhile: never hand out its link. */
    | { readonly kind: 'gone'; readonly message: string }
    | {
          readonly kind: 'fallback';
          readonly opened: ShareOpenResult;
          readonly copied: boolean;
          readonly reason: string | null;
      };

const GONE_MESSAGE = '分享链接不存在或已撤销';
const UPSTREAM_FALLBACK_MESSAGE = '暂时无法生成原生转发卡片，请使用链接复制';

type NativeAttempt = 'shared' | 'cancelled' | 'gone' | { readonly reason: string | null };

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

/**
 * "转发到聊天": native `shareMessage` card on Telegram >= 8.0; otherwise (or on 503 / errors)
 * copy the link and open `t.me/share/url`. Cancelling the native picker stays quiet.
 */
export interface ShareForward {
    readonly pendingToken: string | null;
    readonly forward: (target: ShareForwardTarget, shareText: string) => Promise<ShareForwardOutcome>;
}

export const useShareForward = (): ShareForward => {
    const api = usePanelApi();
    const host = useHost();
    const [pendingToken, setPendingToken] = useState<string | null>(null);

    const forward = useCallback(
        async (target: ShareForwardTarget, shareText: string): Promise<ShareForwardOutcome> => {
            setPendingToken(target.token);
            try {
                const attempt = await attemptNativeShare(api, host, target.token);
                return await match(attempt)
                    .returnType<Promise<ShareForwardOutcome>>()
                    .with('shared', async () => {
                        host.ui.haptic.notify('success');
                        host.ui.toast({ message: '已转发分享卡片', tone: 'success' });
                        return { kind: 'shared' };
                    })
                    .with('cancelled', async () => ({ kind: 'cancelled' }))
                    .with('gone', async () => {
                        host.ui.haptic.notify('error');
                        return { kind: 'gone', message: GONE_MESSAGE };
                    })
                    .otherwise(async ({ reason }) => {
                        // Copy first: opening the share page may move focus away from the Mini App
                        const copied = await copyTextToClipboard(target.url);
                        const opened = host.sharing.openShareUrl(telegramShareUrlOf(target.url, shareText));
                        if (reason !== null) {
                            host.ui.haptic.notify('warning');
                            host.ui.toast({ message: copied ? `${reason}；链接已复制` : reason, tone: 'warning' });
                        } else if (copied) {
                            host.ui.toast({ message: '已复制分享链接', tone: 'success' });
                        }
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
