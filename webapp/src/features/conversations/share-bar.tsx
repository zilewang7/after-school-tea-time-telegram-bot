import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { match } from 'ts-pattern';
import type { ShareLink } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { Button } from '../../ui';
import {
    conversationQueryKeys,
    createShareLink,
    describeWriteFailureMessage,
    fetchShareLink,
    revokeShareLink,
} from './conversation-api';
import { copyTextToClipboard } from './conversation-format';
import { errorText, hintText, inlineRow } from './conversations.module.css';
import { shareBar, shareUrl } from './reply-detail.module.css';
import { useShareForward } from './share-bar-forward';
import { shareCreateRequestOf, shareQueryOf, shareTextOf, type ShareTarget } from './share-helpers';

export interface ShareBarProps {
    readonly target: ShareTarget;
    readonly chatName: string;
    readonly versionLabel: number | null;
    readonly confirmTitle?: string;
    readonly confirmMessage: string | null;
}

const createLabelOf = (target: ShareTarget): string =>
    match(target.kind)
        .with('reply', () => '分享这条回复')
        .with('conversation', () => '分享整个会话')
        .exhaustive();

const createHintOf = (target: ShareTarget, versionLabel: number | null): string =>
    match(target.kind)
        .with('reply', () =>
            versionLabel === null
                ? '链接公开，拿到链接的人都能查看这条回复'
                : `分享第 ${versionLabel} 版；链接公开，拿到链接的人都能查看`
        )
        .with('conversation', () => '链接公开，拿到链接的人都能查看这段对话')
        .exhaustive();

const createdHintOf = (share: ShareLink): string => {
    const views = share.viewCount > 0 ? ` · 已查看 ${share.viewCount} 次` : '';
    const source = share.source === 'system' ? ' · 由 bot 自动创建' : '';
    return `链接公开，拿到链接的人都能查看${views}${source}`;
};

/** Public share bar for a pinned reply version or a conversation, wired to HostBridge. */
export const ShareBar = ({
    target,
    chatName,
    versionLabel,
    confirmTitle = '创建公开分享链接',
    confirmMessage,
}: ShareBarProps) => {
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();
    const [copied, setCopied] = useState(false);
    const [openedInWindow, setOpenedInWindow] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);

    const shareQuery = useMemo(() => shareQueryOf(target), [target]);
    const queryKey = useMemo(() => conversationQueryKeys.share(shareQuery), [shareQuery]);

    const lookupQuery = useQuery({
        queryKey,
        queryFn: ({ signal }) => fetchShareLink(api, shareQuery, signal),
    });

    const lookedUpShare = lookupQuery.data?.share ?? null;
    // A revoked link must never be offered for forwarding again
    const share = lookedUpShare !== null && lookedUpShare.revokedAt === null ? lookedUpShare : null;
    const shareText = useMemo(() => shareTextOf(chatName, target.kind), [chatName, target.kind]);
    const { pendingToken: forwardingToken, forward } = useShareForward();

    const openShare = useCallback(
        (link: ShareLink) => {
            void forward(link, shareText).then((outcome) =>
                match(outcome)
                    .with({ kind: 'fallback' }, (fallback) => {
                        setOpenedInWindow(fallback.opened === 'window');
                        if (fallback.copied) setCopied(true);
                    })
                    .with({ kind: 'gone' }, (gone) => {
                        setActionError(gone.message);
                        queryClient.setQueryData(queryKey, { share: null });
                    })
                    .otherwise(() => undefined)
            );
        },
        [forward, queryClient, queryKey, shareText]
    );

    const createMutation = useMutation({
        mutationFn: () => createShareLink(api, shareCreateRequestOf(target)),
        onSuccess: (response) => {
            queryClient.setQueryData(queryKey, { share: response.share });
            setActionError(null);
            host.ui.haptic.notify('success');
            openShare(response.share);
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setActionError(describeWriteFailureMessage(error).message);
        },
    });

    const revokeMutation = useMutation({
        mutationFn: (token: string) => revokeShareLink(api, token),
        onSuccess: () => {
            queryClient.setQueryData(queryKey, { share: null });
            setCopied(false);
            setOpenedInWindow(false);
            setActionError(null);
            host.ui.haptic.notify('success');
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setActionError(describeWriteFailureMessage(error).message);
        },
    });

    const busy = createMutation.isPending || revokeMutation.isPending;

    const handleCreate = useCallback(() => {
        void (async () => {
            if (confirmMessage !== null) {
                const outcome = await host.ui.confirm({
                    title: confirmTitle,
                    message: confirmMessage,
                    confirmLabel: '创建链接',
                    level: 'L2',
                });
                if (!outcome.confirmed) return;
            }
            createMutation.mutate();
        })();
    }, [confirmTitle, confirmMessage, host, createMutation]);

    const handleOpen = useCallback(() => {
        if (share !== null) openShare(share);
    }, [openShare, share]);

    const handleCopy = useCallback(() => {
        if (share === null) return;
        void copyTextToClipboard(share.url).then((ok) => {
            if (ok) {
                host.ui.haptic.impact('light');
                setCopied(true);
            }
        });
    }, [share, host]);

    const handleRevoke = useCallback(() => {
        if (share === null) return;
        void (async () => {
            const outcome = await host.ui.confirm({
                title: '取消公开分享',
                message: '撤销后旧分享链接将立即失效，之后重新分享会生成新链接。确认撤销？',
                confirmLabel: '取消分享',
                intent: 'destructive',
                level: 'L2',
            });
            if (!outcome.confirmed) return;
            revokeMutation.mutate(share.token);
        })();
    }, [share, host, revokeMutation]);

    if (lookupQuery.isPending) {
        return <p className={hintText}>正在读取分享状态…</p>;
    }

    if (share === null) {
        return (
            <div className={shareBar}>
                <div className={inlineRow}>
                    <Button variant="primary" size="sm" loading={busy} onClick={handleCreate}>
                        {createLabelOf(target)}
                    </Button>
                </div>
                <p className={hintText}>{createHintOf(target, versionLabel)}</p>
                {actionError !== null ? <p className={errorText}>{actionError}</p> : null}
            </div>
        );
    }

    return (
        <div className={shareBar}>
            <p className={shareUrl}>{share.url}</p>
            <p className={hintText}>{createdHintOf(share)}</p>
            <div className={inlineRow}>
                <Button
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    loading={forwardingToken === share.token}
                    onClick={handleOpen}
                >
                    转发到聊天
                </Button>
                <Button variant="secondary" size="sm" onClick={handleCopy}>
                    {copied ? '已复制' : '复制链接'}
                </Button>
                {share.canRevoke ? (
                    <Button variant="danger" size="sm" loading={revokeMutation.isPending} onClick={handleRevoke}>
                        取消分享
                    </Button>
                ) : null}
            </div>
            {openedInWindow ? (
                <p className={hintText}>当前客户端没有 Telegram 分享面板，可以复制上面的链接发给别人。</p>
            ) : null}
            {actionError !== null ? <p className={errorText}>{actionError}</p> : null}
        </div>
    );
};
