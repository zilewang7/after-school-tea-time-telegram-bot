import { useCallback, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { HISTORY_PANEL_AROUND_DEFAULT } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import {
    describeHistoryReadError,
    fetchHistoryAround,
    historyQueryKeys,
} from './history-api';
import {
    aroundHeader,
    aroundItem,
    aroundItemAnchor,
    aroundList,
    aroundPane,
    aroundTitle,
    hitActions,
    hitBadges,
    hitBody,
    hitFooter,
    hitHeader,
    hitSender,
    hitSenderGroup,
    hitTime,
    loadingRow,
    ocrBox,
} from './history.module.css';

export interface HistoryAroundPanelProps {
    readonly chatId: number;
    readonly anchorMessageId: number;
    readonly includeDeleted: boolean;
    readonly isOwner: boolean;
    readonly onClose: () => void;
    readonly onSelectAnchor: (messageId: number) => void;
}

/** Context expansion timeline around a Luoxu search hit. */
export const HistoryAroundPanel = ({
    chatId,
    anchorMessageId,
    includeDeleted,
    isOwner,
    onClose,
    onSelectAnchor,
}: HistoryAroundPanelProps) => {
    const api = usePanelApi();
    const host = useHost();
    const [windowSize, setWindowSize] = useState<number>(HISTORY_PANEL_AROUND_DEFAULT);

    const effectiveIncludeDeleted = isOwner && includeDeleted;

    const aroundQuery = useQuery({
        queryKey: historyQueryKeys.around(chatId, {
            messageId: anchorMessageId,
            before: windowSize,
            after: windowSize,
            includeDeleted: effectiveIncludeDeleted,
        }),
        queryFn: ({ signal }) =>
            fetchHistoryAround(
                api,
                chatId,
                {
                    messageId: anchorMessageId,
                    before: windowSize,
                    after: windowSize,
                    includeDeleted: effectiveIncludeDeleted,
                },
                signal
            ),
    });

    const handleOpenTelegram = useCallback(
        (url: string | null) => {
            if (url === null) return;
            host.ui.haptic.impact('light');
            host.navigation.openUrl(url);
        },
        [host]
    );

    const handleExpandWindow = useCallback(() => {
        host.ui.haptic.selection();
        setWindowSize((current) => (current >= 25 ? 10 : 25));
    }, [host]);

    const handleRetry = useCallback(() => {
        void aroundQuery.refetch();
    }, [aroundQuery]);

    const data = aroundQuery.data ?? null;

    return (
        <aside className={aroundPane} aria-label="上下文展开面板">
            <Card variant="outlined" padding="md">
                <div className={aroundPane}>
                    <div className={aroundHeader}>
                        <h3 className={aroundTitle}>消息 #{anchorMessageId} 前后上下文</h3>
                        <div className={hitActions}>
                            <Button variant="ghost" size="sm" onClick={handleExpandWindow}>
                                {windowSize >= 25 ? '收窄 ±10' : '扩大 ±25'}
                            </Button>
                            <Button variant="ghost" size="sm" onClick={onClose}>
                                关闭
                            </Button>
                        </div>
                    </div>

                    {aroundQuery.isPending ? (
                        <div className={loadingRow}>
                            <Spinner size="sm" label="加载前后上下文" />
                            <span>正在加载前后消息…</span>
                        </div>
                    ) : aroundQuery.isError || data === null ? (
                        <ErrorState
                            title="无法展开上下文"
                            message={describeHistoryReadError(aroundQuery.error)}
                            onRetry={handleRetry}
                            retrying={aroundQuery.isFetching}
                        />
                    ) : data.messages.length === 0 ? (
                        <EmptyState title="暂无可显示的上下文消息" />
                    ) : (
                        <ol className={aroundList}>
                            {data.messages.map((message) => {
                                const isAnchor = message.messageId === data.anchorMessageId;
                                return (
                                    <li
                                        key={message.messageId}
                                        className={joinClassNames(
                                            aroundItem,
                                            isAnchor && aroundItemAnchor
                                        )}
                                    >
                                        <div className={hitHeader}>
                                            <div className={hitSenderGroup}>
                                                <span className={hitSender}>
                                                    {message.senderName}
                                                </span>
                                                {message.senderIsBot ? (
                                                    <Badge tone="accent">Bot</Badge>
                                                ) : null}
                                                {isAnchor ? (
                                                    <Badge tone="success">命中消息</Badge>
                                                ) : null}
                                                {isOwner && message.deleted ? (
                                                    <Badge tone="danger">已删除</Badge>
                                                ) : null}
                                            </div>
                                            <span className={hitTime}>
                                                #{message.messageId}
                                                {message.date !== null
                                                    ? ` · ${formatDateTime(message.date)}`
                                                    : ''}
                                            </span>
                                        </div>

                                        {message.replyToId !== null ? (
                                            <span className={hitTime}>
                                                回复 #{message.replyToId}
                                            </span>
                                        ) : null}

                                        {message.text !== '' ? (
                                            <p className={hitBody}>{message.text}</p>
                                        ) : (
                                            <p className={hitTime}>（无正文，仅媒体或附件）</p>
                                        )}

                                        {message.ocrExcerpt !== null ? (
                                            <div className={ocrBox}>
                                                <strong>图片 OCR：</strong>
                                                {message.ocrExcerpt}
                                            </div>
                                        ) : null}

                                        <div className={hitFooter}>
                                            <div className={hitBadges}>
                                                {message.media !== null ? (
                                                    <Badge tone="neutral">
                                                        媒体: {message.media.type}
                                                        {message.media.fileName !== null
                                                            ? ` (${message.media.fileName})`
                                                            : ''}
                                                    </Badge>
                                                ) : null}
                                            </div>
                                            <div className={hitActions}>
                                                {!isAnchor ? (
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        onClick={() =>
                                                            onSelectAnchor(message.messageId)
                                                        }
                                                    >
                                                        以此为锚点
                                                    </Button>
                                                ) : null}
                                                {message.telegramUrl !== null ? (
                                                    <Button
                                                        variant="secondary"
                                                        size="sm"
                                                        onClick={() =>
                                                            handleOpenTelegram(message.telegramUrl)
                                                        }
                                                    >
                                                        跳转原消息 ↗
                                                    </Button>
                                                ) : null}
                                            </div>
                                        </div>
                                    </li>
                                );
                            })}
                        </ol>
                    )}
                </div>
            </Card>
        </aside>
    );
};
