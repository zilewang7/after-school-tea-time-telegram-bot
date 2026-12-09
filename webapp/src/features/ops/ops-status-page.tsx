import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type { OpsWidgetProbeRequest, OpsWidgetProbeResponse } from '../../contracts';
import { useHost, useHostHaptics } from '../../host';
import { usePanelApi, usePanelRealtime } from '../../query';
import type { RealtimeManager, RealtimeMode } from '../../realtime';
import { formatShortTime } from '../../shared';
import { Button, Card, ErrorState, Spinner } from '../../ui';
import {
    abortActiveReply,
    opsQueryKeys,
    readResumableRepliesCount,
    type AbortActiveReplyHandler,
    type AbortActiveReplyInput,
} from './ops-api';
import {
    OpsConfigSummaryCard,
    OpsDependenciesCard,
    OpsPlatformsCard,
    OpsStorageCard,
    OpsWidgetProbeCard,
} from './ops-diagnostics-sections';
import { formatOpsBytes, formatOpsCount, formatOpsElapsed, formatOpsUptime } from './ops-format';
import { OpsHomeScreenEntry } from './ops-home-screen-entry';
import { OpsOwnerGuard } from './ops-owner-guard';
import {
    banner,
    bannerDanger,
    bannerInfo,
    bannerSuccess,
    bannerWarning,
    cockpitCrumb,
    cockpitHeader,
    cockpitHeaderActions,
    cockpitHeaderLeft,
    cockpitMainSplit,
    cockpitMetaMono,
    cockpitPrimaryLink,
    cockpitThreeCol,
    cockpitTitle,
    cockpitTitleRow,
    hintText,
    kpiCard,
    kpiCardAccent,
    kpiCardDanger,
    kpiCardLive,
    kpiCardSuccess,
    kpiGrid,
    kpiLabel,
    kpiSub,
    kpiSubWarn,
    kpiValue,
    loadingCenter,
    rowBetween,
    scopeBadgeOwner,
    stack,
} from './ops-shared.module.css';
import { OpsActiveRepliesCard, OpsProcessCard, OpsRecentErrorsCard } from './ops-status-sections';
import { useOpsStatusLive } from './use-ops-status-live';

const DEPENDENCIES_STALE_TIME_MS = 30_000;
const CONFIG_SUMMARY_STALE_TIME_MS = 60_000;

const liveStatusTextOf = (mode: RealtimeMode): string =>
    match(mode)
        .with('sse', () => '实时推送中')
        .with('polling', () => '快状态每 5 秒自动轮询')
        .with('idle', () => '后台已暂停自动刷新')
        .exhaustive();

interface AbortNotice {
    readonly tone: 'success' | 'info' | 'warning' | 'danger';
    readonly text: string;
}

export interface OpsStatusPageProps {
    /** Optional override for Decision 4A emergency abort (useful in tests or custom wiring). */
    readonly onAbortReply?: AbortActiveReplyHandler;
    readonly showSubnav?: boolean;
    /** Realtime transport override (tests); defaults to the app-wide manager. */
    readonly realtimeManager?: RealtimeManager;
}

interface OpsStatusContentProps {
    readonly onAbortReply?: AbortActiveReplyHandler;
    readonly realtimeManager?: RealtimeManager;
}

const OpsStatusContent = ({ onAbortReply, realtimeManager }: OpsStatusContentProps) => {
    const api = usePanelApi();
    const host = useHost();
    const haptics = useHostHaptics();
    const queryClient = useQueryClient();
    const sharedRealtimeManager = usePanelRealtime();
    const manager = realtimeManager ?? sharedRealtimeManager;

    const [abortingKey, setAbortingKey] = useState<string | null>(null);
    const [abortNotice, setAbortNotice] = useState<AbortNotice | null>(null);
    const [depsRefreshing, setDepsRefreshing] = useState(false);
    const [depsRefreshError, setDepsRefreshError] = useState<string | null>(null);
    const [widgetProbeRunning, setWidgetProbeRunning] = useState(false);
    const [widgetProbeError, setWidgetProbeError] = useState<string | null>(null);
    const [widgetProbeResult, setWidgetProbeResult] = useState<OpsWidgetProbeResponse | null>(null);

    const { statusQuery, liveMode } = useOpsStatusLive(manager);

    const dependenciesQuery = useQuery({
        queryKey: opsQueryKeys.dependencies(),
        queryFn: ({ signal }) => api.getOpsDependencies({ signal }),
        staleTime: DEPENDENCIES_STALE_TIME_MS,
    });

    const configSummaryQuery = useQuery({
        queryKey: opsQueryKeys.configSummary(),
        queryFn: ({ signal }) => api.getOpsConfigSummary(signal),
        staleTime: CONFIG_SUMMARY_STALE_TIME_MS,
    });

    const handleManualRefresh = useCallback(() => {
        haptics.impact('light');
        void statusQuery.refetch();
    }, [haptics, statusQuery]);

    const handleForceRefreshDependencies = useCallback(async () => {
        haptics.impact('light');
        setDepsRefreshing(true);
        setDepsRefreshError(null);
        try {
            const fresh = await api.getOpsDependencies({ refresh: true });
            queryClient.setQueryData(opsQueryKeys.dependencies(), fresh);
            haptics.notify('success');
        } catch (error) {
            haptics.notify('warning');
            const message = isPanelApiError(error)
                ? describeWriteError(error).message
                : error instanceof Error
                  ? error.message
                  : '重新探活失败';
            setDepsRefreshError(message);
        } finally {
            setDepsRefreshing(false);
        }
    }, [api, haptics, queryClient]);

    const handleRunWidgetProbe = useCallback(
        async (request: OpsWidgetProbeRequest) => {
            if (request.mode === 'send') {
                const targetText =
                    request.chatId !== undefined ? `聊天 ${request.chatId}` : '默认 WIDGET_PROBE_CHAT_ID';
                const confirmResult = await host.ui.confirm({
                    title: '发送 Widget 探测消息',
                    message: `将向 ${targetText} 发送一条临时探测 Widget 并立即撤回，确认继续？`,
                    confirmLabel: '发送探测',
                    cancelLabel: '取消',
                    intent: 'default',
                    level: 'L2',
                });
                if (!confirmResult.confirmed) return;
            }
            haptics.impact('light');
            setWidgetProbeRunning(true);
            setWidgetProbeError(null);
            try {
                const response = await api.runOpsWidgetProbe(request);
                setWidgetProbeResult(response);
                haptics.notify(response.sendResult?.ok === false ? 'warning' : 'success');
            } catch (error) {
                haptics.notify('error');
                const message = isPanelApiError(error)
                    ? describeWriteError(error).message
                    : error instanceof Error
                      ? error.message
                      : 'Widget 探测失败';
                setWidgetProbeError(message);
            } finally {
                setWidgetProbeRunning(false);
            }
        },
        [api, haptics, host.ui]
    );

    const handleRequestAbort = useCallback(
        async (target: AbortActiveReplyInput, label: string) => {
            // Decision 4A: Fail-Closed L2 confirmation before issuing stopResponse
            const confirmResult = await host.ui.confirm({
                title: '紧急中止正在生成的回复',
                message: `确定中止 ${label} 吗？中止后将停止当前模型流并保留已输出内容。`,
                confirmLabel: '紧急中止',
                cancelLabel: '取消',
                intent: 'destructive',
                level: 'L2',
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
    const depsData = dependenciesQuery.data;
    const resumableReplies = useMemo(() => (data === undefined ? 0 : readResumableRepliesCount(data)), [data]);

    const longestActiveMs = useMemo(() => {
        if (data === undefined || data.active.length === 0) return null;
        return Math.max(...data.active.map((reply) => reply.elapsedMs));
    }, [data]);

    const recentErrorsBreakdown = useMemo(() => {
        if (data === undefined || data.recentErrors.length === 0) return '近期无失败回复';
        const counts = new Map<string, number>();
        for (const err of data.recentErrors) {
            counts.set(err.errorKind, (counts.get(err.errorKind) ?? 0) + 1);
        }
        return [...counts.entries()]
            .slice(0, 3)
            .map(([kind, count]) => `${kind} ${count}`)
            .join(' · ');
    }, [data]);

    const sqliteSizeText = useMemo(() => {
        const storage = depsData?.storage;
        if (storage === undefined) return '—';
        const mainBytes = (storage.sqliteBytes ?? 0) + (storage.sqliteWalBytes ?? 0);
        return mainBytes > 0 ? formatOpsBytes(mainBytes) : '—';
    }, [depsData?.storage]);

    const sqliteWalSubText = useMemo(() => {
        const storage = depsData?.storage;
        if (storage === undefined) return '等待依赖探活返回存储水位';
        return `WAL ${formatOpsBytes(storage.sqliteWalBytes)} · 媒体 ${formatOpsBytes(storage.mediaBlobBytes)}`;
    }, [depsData?.storage]);

    const processSummaryLine = useMemo(() => {
        if (data?.process === null || data?.process === undefined) return null;
        const parts = [
            data.process.version ?? '版本未知',
            `运行 ${formatOpsUptime(data.process.uptimeSeconds)}`,
        ];
        if (data.process.memory !== undefined) {
            parts.push(`rss ${data.process.memory.rssMb.toFixed(1)} MB`);
            parts.push(`heap ${data.process.memory.heapUsedMb.toFixed(1)} MB`);
        }
        return parts.join(' · ');
    }, [data]);

    const dependenciesErrorMessage = useMemo(() => {
        if (!dependenciesQuery.isError) return null;
        return isPanelApiError(dependenciesQuery.error)
            ? describeReadError(dependenciesQuery.error)
            : '无法获取依赖探活结果';
    }, [dependenciesQuery.error, dependenciesQuery.isError]);

    const configErrorMessage = useMemo(() => {
        if (!configSummaryQuery.isError) return null;
        return isPanelApiError(configSummaryQuery.error)
            ? describeReadError(configSummaryQuery.error)
            : '无法获取脱敏运行时配置';
    }, [configSummaryQuery.error, configSummaryQuery.isError]);

    const handleRetryConfig = useCallback(() => {
        void configSummaryQuery.refetch();
    }, [configSummaryQuery]);

    const handleDismissRefreshError = useCallback(() => {
        setDepsRefreshError(null);
    }, []);

    const handleDismissWidgetProbeError = useCallback(() => {
        setWidgetProbeError(null);
    }, []);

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
            {/* D-Ops Cockpit Header */}
            <header className={cockpitHeader}>
                <div className={cockpitHeaderLeft}>
                    <Link to="/" className={cockpitCrumb}>
                        全部聊天 › 运维舱
                    </Link>
                    <div className={cockpitTitleRow}>
                        <h1 className={cockpitTitle}>运维舱</h1>
                        <span className={scopeBadgeOwner}>仅机主</span>
                        {processSummaryLine !== null ? (
                            <span className={cockpitMetaMono}>{processSummaryLine}</span>
                        ) : null}
                    </div>
                </div>
                <div className={cockpitHeaderActions}>
                    {depsData !== undefined ? (
                        <span className={cockpitMetaMono}>
                            探活 {formatShortTime(depsData.checkedAt)} · 缓存 30s
                        </span>
                    ) : null}
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={statusQuery.isFetching}
                        onClick={handleManualRefresh}
                    >
                        刷新状态
                    </Button>
                    <Link to="/ops/stats" className={cockpitPrimaryLink}>
                        费用与模型目录 ›
                    </Link>
                </div>
            </header>

            <OpsHomeScreenEntry />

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

            {/* 4 Accent-Bordered KPI Cards (D-Ops) */}
            <div className={kpiGrid}>
                <div className={`${kpiCard} ${kpiCardLive}`}>
                    <p className={kpiLabel}>进行中的回复</p>
                    <p className={kpiValue}>{formatOpsCount(data.active.length)}</p>
                    <p className={kpiSub}>
                        {longestActiveMs !== null
                            ? `最长 ${formatOpsElapsed(longestActiveMs)}`
                            : '发版安全（无在途）'}
                    </p>
                </div>
                <div className={`${kpiCard} ${kpiCardAccent}`}>
                    <p className={kpiLabel}>可续写断点</p>
                    <p className={kpiValue}>{formatOpsCount(resumableReplies)}</p>
                    <p className={resumableReplies > 0 ? kpiSubWarn : kpiSub}>
                        {resumableReplies === 0 ? '无内存断点' : '重建容器会丢 → 回退为「重试」'}
                    </p>
                </div>
                <div className={`${kpiCard} ${kpiCardDanger}`}>
                    <p className={kpiLabel}>最近回复错误</p>
                    <p className={kpiValue}>{formatOpsCount(data.recentErrors.length)}</p>
                    <p className={kpiSub}>{recentErrorsBreakdown}</p>
                </div>
                <div className={`${kpiCard} ${kpiCardSuccess}`}>
                    <p className={kpiLabel}>SQLite + WAL</p>
                    <p className={kpiValue}>{sqliteSizeText}</p>
                    <p className={kpiSub}>{sqliteWalSubText}</p>
                </div>
            </div>

            <div className={rowBetween}>
                <p className={hintText}>
                    服务器时间 {formatShortTime(data.serverTime)} · {liveStatusTextOf(liveMode)}
                </p>
            </div>

            {/* Main 3:2 Split: Active Replies + Recent Errors (left) | 6 External Dependencies (right) */}
            <div className={cockpitMainSplit}>
                <div className={stack}>
                    <OpsActiveRepliesCard
                        replies={data.active}
                        abortingKey={abortingKey}
                        onRequestAbort={(target, label) => {
                            void handleRequestAbort(target, label);
                        }}
                    />
                    <OpsRecentErrorsCard errors={data.recentErrors} />
                </div>
                <OpsDependenciesCard
                    data={depsData}
                    isPending={dependenciesQuery.isPending}
                    isRefreshing={depsRefreshing || dependenciesQuery.isFetching}
                    errorMessage={dependenciesErrorMessage}
                    refreshError={depsRefreshError}
                    onRefresh={() => {
                        void handleForceRefreshDependencies();
                    }}
                    onDismissRefreshError={handleDismissRefreshError}
                />
            </div>

            {/* Bottom 3-Column Row: 5 AI Platforms | Storage Watermarks | MCP + Widget Probe */}
            <div className={cockpitThreeCol}>
                <OpsPlatformsCard
                    platforms={depsData?.platforms}
                    isPending={dependenciesQuery.isPending}
                />
                <OpsStorageCard
                    storage={depsData?.storage}
                    isPending={dependenciesQuery.isPending}
                />
                <div className={stack}>
                    {data.process !== null ? (
                        <OpsProcessCard process={data.process} resumableReplies={resumableReplies} />
                    ) : null}
                    <OpsWidgetProbeCard
                        result={widgetProbeResult}
                        isRunning={widgetProbeRunning}
                        errorMessage={widgetProbeError}
                        onRunProbe={(request) => {
                            void handleRunWidgetProbe(request);
                        }}
                        onDismissError={handleDismissWidgetProbeError}
                    />
                </div>
            </div>

            <OpsConfigSummaryCard
                config={configSummaryQuery.data}
                isPending={configSummaryQuery.isPending}
                errorMessage={configErrorMessage}
                onRetry={handleRetryConfig}
            />
        </div>
    );
};

/** `/ops/status`: owner full-stack diagnostics center, dependencies, storage, config, widget probe, and Decision 4A stop. */
export const OpsStatusPage = ({ onAbortReply, showSubnav = true, realtimeManager }: OpsStatusPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>
        {() => <OpsStatusContent onAbortReply={onAbortReply} realtimeManager={realtimeManager} />}
    </OpsOwnerGuard>
);
