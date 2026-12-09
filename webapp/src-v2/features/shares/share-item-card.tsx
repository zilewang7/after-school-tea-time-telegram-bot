import { useCallback } from 'react';
import { Link } from 'react-router';
import type { ShareListItem } from '../../contracts';
import { formatDateTime, formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, ScopeBadge } from '../../ui';
import {
    badgeRow,
    checkbox,
    itemActions,
    metaMono,
    metaRow,
    shareHeader,
    shareItem,
    shareItemReply,
    shareItemRevoked,
    shareItemSelected,
    shareItemTree,
    shareTitleContent,
    shareTitleGroup,
    shareTitleLink,
    shareTitleRow,
    urlLine,
} from './shares.module.css';

export interface ShareItemCardProps {
    readonly item: ShareListItem;
    readonly showChatTitle: boolean;
    readonly selected: boolean;
    readonly copied: boolean;
    readonly revoking: boolean;
    readonly forwarding: boolean;
    readonly onToggleSelect: (token: string) => void;
    readonly onCopyUrl: (item: ShareListItem) => void;
    readonly onOpenUrl: (item: ShareListItem) => void;
    readonly onForward: (item: ShareListItem) => void;
    readonly onRevoke: (item: ShareListItem) => void;
}

const inAppTargetPathOf = (item: ShareListItem): string | null => {
    if (item.kind === 'reply' && item.firstMessageId !== null) {
        return `/c/${item.chatId}/replies/${item.firstMessageId}`;
    }
    if (item.kind === 'conversation' && item.rootId !== null) {
        return `/c/${item.chatId}/conv/${item.rootId}`;
    }
    return null;
};

/** Single share link row/card: tree vs single-reply distinction, view metrics, copy, forward (active only), and revoke. */
export const ShareItemCard = ({
    item,
    showChatTitle,
    selected,
    copied,
    revoking,
    forwarding,
    onToggleSelect,
    onCopyUrl,
    onOpenUrl,
    onForward,
    onRevoke,
}: ShareItemCardProps) => {
    const isRevoked = item.revokedAt !== null;
    const isTreeShare = item.kind === 'conversation';
    const targetPath = inAppTargetPathOf(item);
    const chatLabel = item.chatTitle ?? `聊天 ${item.chatId}`;

    const handleCheckboxChange = useCallback(() => {
        onToggleSelect(item.token);
    }, [item.token, onToggleSelect]);

    const handleCopyClick = useCallback(() => {
        onCopyUrl(item);
    }, [item, onCopyUrl]);

    const handleOpenClick = useCallback(() => {
        onOpenUrl(item);
    }, [item, onOpenUrl]);

    const handleForwardClick = useCallback(() => {
        onForward(item);
    }, [item, onForward]);

    const handleRevokeClick = useCallback(() => {
        onRevoke(item);
    }, [item, onRevoke]);

    return (
        <li
            data-testid={`share-item-${item.token}`}
            data-share-kind={item.kind}
            className={joinClassNames(
                shareItem,
                isTreeShare ? shareItemTree : shareItemReply,
                selected && shareItemSelected,
                isRevoked && shareItemRevoked
            )}
        >
            <div className={shareHeader}>
                <div className={shareTitleGroup}>
                    {item.canRevoke ? (
                        <input
                            type="checkbox"
                            className={checkbox}
                            checked={selected}
                            aria-label={`选择分享 ${item.targetLabel}`}
                            onChange={handleCheckboxChange}
                        />
                    ) : null}
                    <div className={shareTitleContent}>
                        <div className={shareTitleRow}>
                            {targetPath !== null ? (
                                <Link to={targetPath} className={shareTitleLink}>
                                    {item.targetLabel}
                                </Link>
                            ) : (
                                <span className={shareTitleLink}>{item.targetLabel}</span>
                            )}
                            <div className={badgeRow}>
                                <Badge tone={isTreeShare ? 'jb' : 'accent'}>
                                    {isTreeShare ? '整棵树 · 完整对话' : '单条回复'}
                                </Badge>
                                <ScopeBadge scope={isTreeShare ? 'tree' : 'reply'} />
                                <Badge tone={item.source === 'system' ? 'warning' : 'neutral'}>
                                    {item.source === 'system' ? '系统回退' : '用户创建'}
                                </Badge>
                                <Badge tone={isRevoked ? 'danger' : 'success'}>
                                    {isRevoked ? '已撤销' : '有效'}
                                </Badge>
                            </div>
                        </div>
                        <div className={metaRow}>
                            {showChatTitle ? <span>群聊：{chatLabel}</span> : null}
                            <span>创建者：{item.createdByName}</span>
                            <span className={metaMono}>浏览 {item.viewCount} 次</span>
                            <span className={metaMono}>
                                最近浏览：
                                {item.lastViewedAt !== null
                                    ? `${formatRelativeTime(item.lastViewedAt)}（${formatDateTime(item.lastViewedAt)}）`
                                    : '暂无'}
                            </span>
                            <span className={metaMono}>创建于：{formatDateTime(item.createdAt)}</span>
                            {item.revokedAt !== null ? (
                                <span className={metaMono}>撤销于：{formatDateTime(item.revokedAt)}</span>
                            ) : null}
                        </div>
                    </div>
                </div>
            </div>

            <p className={urlLine}>{item.url}</p>

            <div className={itemActions}>
                <Button variant="secondary" size="sm" onClick={handleCopyClick}>
                    {copied ? '已复制链接' : '复制链接'}
                </Button>
                {!isRevoked ? (
                    <>
                        <Button variant="secondary" size="sm" loading={forwarding} onClick={handleForwardClick}>
                            转发到聊天
                        </Button>
                        <Button variant="ghost" size="sm" onClick={handleOpenClick}>
                            打开分享页
                        </Button>
                    </>
                ) : null}
                {item.canRevoke ? (
                    <Button
                        variant="danger"
                        size="sm"
                        loading={revoking}
                        onClick={handleRevokeClick}
                    >
                        撤销
                    </Button>
                ) : null}
            </div>
        </li>
    );
};
