import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { match } from 'ts-pattern';
import { describeReadError, isPanelApiError } from '../../api';
import { useHost, useHostHaptics } from '../../host';
import { usePanelApi } from '../../query';
import { formatShortTime } from '../../shared';
import { Button, Card, ErrorState, Spinner } from '../../ui';
import {
    abortActiveReply,
    opsQueryKeys,
    readResumableRepliesCount,
    type AbortActiveReplyHandler,
    type AbortActiveReplyInput,
} from './ops-api';
import { formatOpsCount, formatOpsUptime, resolveMcpState } from './ops-format';
import { OpsOwnerGuard } from './ops-owner-guard';
import {
    banner,
    bannerDanger,
    bannerInfo,
    bannerSuccess,
    bannerWarning,
    gridTwoCol,
    hintText,
    kpiCard,
    kpiGrid,
    kpiLabel,
    kpiSub,
    kpiValue,
    loadingCenter,
    rowBetween,
    stack,
} from './ops-shared.module.css';
import { OpsActiveRepliesCard, OpsProcessCard, OpsRecentErrorsCard } from './ops-status-sections';

const STATUS_POLL_INTERVAL_MS = 5_000;

interface AbortNotice {
    readonly tone: 'success' | 'info' | 'warning' | 'danger';
    readonly text: string;
}

export interface OpsStatusPageProps {
    /** Optional override for Decision 4A emergency abort (useful in tests or custom wiring). */
    readonly onAbortReply?: AbortActiveReplyHandler;
    readonly showSubnav?: boolean;
}

const useDocumentVisible = (): boolean => {
    const [visible, setVisible] = useState<boolean>(() =>
        typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
    );

    useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onChange = (): void => {
            setVisible(document.visibilityState !== 'hidden');
        };
        document.addEventListener('visibilitychange', onChange);
        return () => {
            document.removeEventListener('visibilitychange', onChange);
        };
    }, []);

    return visible;
};

const OpsStatusContent = ({ onAbortReply }: { readonly onAbortReply?: AbortActiveReplyHandler }) => {
    const api = usePanelApi();
    const host = useHost();
    const haptics = useHostHaptics();
    const queryClient = useQueryClient();
    const isVisible = useDocumentVisible();

    const [abortingKey, setAbortingKey] = useState<string | null>(null);
    const [abortNotice, setAbortNotice] = useState<AbortNotice | null>(null);

    const statusQuery = useQuery({
        queryKey: opsQueryKeys.status(),
        queryFn: ({ signal }) => api.getStatus(signal),
        refetchInterval: isVisible ? STATUS_POLL_INTERVAL_MS : false,
    });

    const handleManualRefresh = useCallback(() => {
        haptics.impact('light');
        void statusQuery.refetch();
    }, [haptics, statusQuery]);

    const handleRequestAbort = useCallback(
        async (target: AbortActiveReplyInput, label: string) => {
            const confirmResult = await host.ui.confirm({
                title: '紧急中止正在生成的回复',
                message: `确定中止 ${label} 吗？中止后将停止当前模型流并保留已输出内容。`,
                confirmLabel: '紧急中止',
                cancelLabel: '取消',
                intent: 'destructive',
                level: 'L3',
            });
            if (!confirmResult.confirmed) return;

            const key = `${target.chatId}:${target.firstMessageId}`;
            setAbortingKey(key);
            setAbortNotice(null);
            try {
                const outcome =
                    onAbortReply !== undefined
                        ? await onAbortReply(target)
                        : await abortActiveReply(api, target);

                const notice = match(outcome)
                    .with({ outcome: 'aborted' }, ({ message }): AbortNotice => {
                        haptics.notify('success');
                        return { tone: 'success', text: `${label}：${message}` };
                    })
                    .with({ outcome: 'already_finished' }, ({ message }): AbortNotice => {
                        haptics.notify('warning');
                        return { tone: 'info', text: `${label}：${message}` };
                    })
                    .with({ outcome: 'endpoint_pending' }, ({ message }): AbortNotice => {
                        haptics.notify('warning');
                        return { tone: 'warning', text: message };
                    })
                    .with({ outcome: 'failed' }, ({ message }): AbortNotice => {
                        haptics.notify('error');
                        return { tone: 'danger', text: `中止失败：${message}` };
                    })
                    .exhaustive();

                setAbortNotice(notice);
                await queryClient.invalidateQueries({ queryKey: opsQueryKeys.status() });
            } finally {
                setAbortingKey(null);
            }
        },
        [api, haptics, host.ui, onAbortReply, queryClient]
    );

    const data = statusQuery.data;
    const resumableReplies = useMemo(() => (data === undefined ? 0 : readResumableRepliesCount(data)), [data]);
    const mcpStats = useMemo(() => {
        const servers = data?.process?.mcpServers ?? [];
        let online = 0;
        let degraded = 0;
        for (const server of servers) {
            const state = resolveMcpState(server);
            if (state === 'connected') online += 1;
            if (state === 'degraded') degraded += 1;
        }
        return { total: servers.length, online, degraded };
    }, [data?.process?.mcpServers]);

    if (statusQuery.isPending && data === undefined) {
        return (
            <Card>
                <div className={loadingCenter}>
                    <Spinner size="sm" label="正在加载运行状态" />
                    <span>正在获取实时状态…</span>
                </div>
            </Card>
        );
    }

    if (statusQuery.isError && data === undefined) {
        const message = isPanelApiError(statusQuery.error)
            ? describeReadError(statusQuery.error)
            : '无法获取运行状态';
        return (
            <Card>
                <ErrorState
                    title="运行状态加载失败"
                    message={message}
                    retrying={statusQuery.isFetching}
                    onRetry={handleManualRefresh}
                />
            </Card>
        );
    }

    if (data === undefined) return null;

    const noticeBannerClass =
        abortNotice === null
            ? null
            : match(abortNotice.tone)
                  .with('success', () => `${banner} ${bannerSuccess}`)
                  .with('info', () => `${banner} ${bannerInfo}`)
                  .with('warning', () => `${banner} ${bannerWarning}`)
                  .with('danger', () => `${banner} ${bannerDanger}`)
                  .exhaustive();

    return (
        <div className={stack}>
            {statusQuery.isError ? (
                <div role="status" className={`${banner} ${bannerWarning}`}>
                    <span>自动刷新失败，当前显示上次成功同步的状态。</span>
                    <Button variant="secondary" size="sm" onClick={handleManualRefresh}>
                        重试刷新
                    </Button>
                </div>
            ) : null}

            {abortNotice !== null && noticeBannerClass !== null ? (
                <div role="status" className={noticeBannerClass}>
                    <span>{abortNotice.text}</span>
                    <Button variant="ghost" size="sm" onClick={() => setAbortNotice(null)}>
                        关闭
                    </Button>
                </div>
            ) : null}

            <div className={kpiGrid}>
                <div className={kpiCard}>
                    <p className={kpiLabel}>在途回复</p>
                    <p className={kpiValue}>{formatOpsCount(data.active.length)}</p>
                    <p className={kpiSub}>{data.active.length === 0 ? '发版安全（无在途）' : '请待生成完成再发版'}</p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>可续传断点</p>
                    <p className={kpiValue}>{formatOpsCount(resumableReplies)}</p>
                    <p className={kpiSub}>
                        {resumableReplies === 0 ? '无内存断点' : '重建容器后回退为「重试」'}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>MCP 连接</p>
                    <p className={kpiValue}>
                        {formatOpsCount(mcpStats.online)}/{formatOpsCount(mcpStats.total)}
                    </p>
                    <p className={kpiSub}>
                        {mcpStats.degraded > 0 ? `${formatOpsCount(mcpStats.degraded)} 个异常` : '全部正常'}
                    </p>
                </div>
                <div className={kpiCard}>
                    <p className={kpiLabel}>运行时长</p>
                    <p className={kpiValue}>
                        {data.process !== null ? formatOpsUptime(data.process.uptimeSeconds) : '—'}
                    </p>
                    <p className={kpiSub}>最近报错 {formatOpsCount(data.recentErrors.length)} 条</p>
                </div>
            </div>

            <div className={rowBetween}>
                <p className={hintText}>
                    服务器时间 {formatShortTime(data.serverTime)} ·{' '}
                    {isVisible ? '每 5 秒自动刷新' : '后台已暂停自动刷新'}
                </p>
                <Button
                    variant="secondary"
                    size="sm"
                    loading={statusQuery.isFetching}
                    onClick={handleManualRefresh}
                >
                    立即刷新
                </Button>
            </div>

            <div className={gridTwoCol}>
                <OpsActiveRepliesCard
                    replies={data.active}
                    abortingKey={abortingKey}
                    onRequestAbort={(target, label) => {
                        void handleRequestAbort(target, label);
                    }}
                />
                {data.process !== null ? (
                    <OpsProcessCard process={data.process} resumableReplies={resumableReplies} />
                ) : null}
            </div>

            <OpsRecentErrorsCard errors={data.recentErrors} />
        </div>
    );
};

/** `/ops/status`: owner runtime status, resumableReplies, MCP overview, and Decision 4A emergency abort. */
export const OpsStatusPage = ({ onAbortReply, showSubnav = true }: OpsStatusPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>
        {() => <OpsStatusContent onAbortReply={onAbortReply} />}
    </OpsOwnerGuard>
);
