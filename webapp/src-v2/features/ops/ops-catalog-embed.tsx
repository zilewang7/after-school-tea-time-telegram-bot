import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type { ModelCatalogRefreshResponse, ModelTraitReconciliationRow } from '../../contracts';
import { useHost, useHostHaptics } from '../../host';
import { usePanelApi } from '../../query';
import { Button, Card, ErrorState, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import {
    effortLabelOf,
    formatOpsCount,
    formatOpsTokens,
    formatPlatformLabel,
    modelCatalogMetaTextOf,
    modelSourceLabelOf,
    refreshResultSummaryOf,
} from './ops-format';
import {
    banner,
    bannerDanger,
    catalogSourceDiff,
    catalogStateOff,
    catalogStateOn,
    cockpitHeaderActions,
    cockpitMetaMono,
    dryRunLine,
    dryRunPreviewBox,
    dryRunPreviewTitle,
    hintText,
    itemLink,
    loadingCenter,
    monoText,
    numericCell,
    rowBetween,
    rowWrap,
    scopeBadgeOwner,
    stack,
    table,
    tableScroll,
} from './ops-shared.module.css';

type EmbedRefreshPhase =
    | { readonly kind: 'idle' }
    | { readonly kind: 'preview'; readonly result: ModelCatalogRefreshResponse }
    | { readonly kind: 'applied'; readonly result: ModelCatalogRefreshResponse }
    | { readonly kind: 'error'; readonly message: string };

const compactEffortsOf = (efforts: readonly string[] | undefined, isImage: boolean): string => {
    if (isImage) return '—（生图）';
    if (efforts === undefined || efforts.length === 0) return '—';
    return efforts.map((item) => effortLabelOf(item)).join(' · ');
};

/**
 * Compact owner-only Model Catalog & 2-step `dryRun` refresh table embedded in `/ops/stats`
 * matching `D-Cost.dc.html`, with direct link to the full `/ops/settings/model-catalog` view.
 */
export const OpsCatalogEmbed = () => {
    const api = usePanelApi();
    const host = useHost();
    const haptics = useHostHaptics();
    const queryClient = useQueryClient();

    const [refreshPhase, setRefreshPhase] = useState<EmbedRefreshPhase>({ kind: 'idle' });

    const catalogQuery = useQuery({
        queryKey: opsQueryKeys.modelCatalog(true),
        queryFn: ({ signal }) => api.getModelCatalog(true, signal),
        staleTime: 60_000,
    });

    const previewMutation = useMutation({
        mutationFn: () => api.refreshModelCatalog({ dryRun: true }),
        onSuccess: (result) => {
            haptics.notify(result.outcome === 'failed' ? 'error' : 'success');
            setRefreshPhase({ kind: 'preview', result });
        },
        onError: (error) => {
            haptics.notify('error');
            setRefreshPhase({
                kind: 'error',
                message: isPanelApiError(error) ? describeWriteError(error).message : '预演刷新失败',
            });
        },
    });

    const applyMutation = useMutation({
        mutationFn: () => api.refreshModelCatalog({ dryRun: false }),
        onSuccess: (result) => {
            haptics.notify(result.outcome === 'ok' ? 'success' : 'error');
            if (result.outcome === 'ok') {
                void queryClient.invalidateQueries({ queryKey: opsQueryKeys.modelCatalog(true) });
                void queryClient.invalidateQueries({ queryKey: opsQueryKeys.me() });
            }
            setRefreshPhase({ kind: 'applied', result });
        },
        onError: (error) => {
            haptics.notify('error');
            setRefreshPhase({
                kind: 'error',
                message: isPanelApiError(error) ? describeWriteError(error).message : '应用刷新失败',
            });
        },
    });

    const handleRunPreview = useCallback(() => {
        if (previewMutation.isPending || applyMutation.isPending) return;
        haptics.impact('medium');
        previewMutation.mutate();
    }, [applyMutation.isPending, haptics, previewMutation]);

    const handleConfirmApply = useCallback(async () => {
        if (refreshPhase.kind !== 'preview' || applyMutation.isPending) return;
        const { result } = refreshPhase;
        const total = result.priceChanges.length + result.capabilityChanges.length;
        if (total === 0) return;
        const confirmation = await host.ui.confirm({
            title: '确认应用模型目录变更',
            message: `将写入 ${formatOpsCount(result.priceChanges.length)} 条价格变更和 ${formatOpsCount(result.capabilityChanges.length)} 项能力变更。`,
            confirmLabel: '确认应用',
            cancelLabel: '取消',
            intent: 'default',
            level: 'L2',
        });
        if (!confirmation.confirmed) return;
        applyMutation.mutate();
    }, [applyMutation, host.ui, refreshPhase]);

    const handleRetry = useCallback(() => {
        void catalogQuery.refetch();
    }, [catalogQuery]);

    const data = catalogQuery.data;

    const reconciliationByModel = useMemo(() => {
        const map = new Map<string, ModelTraitReconciliationRow>();
        if (data === undefined) return map;
        for (const row of data.reconciliation.rows) {
            map.set(row.model.toLowerCase(), row);
        }
        return map;
    }, [data]);

    const visibleModels = useMemo(() => {
        if (data === undefined) return [];
        // Show enabled models first, then up to 12 total in the embedded overview
        const enabled = data.models.filter((item) => item.enabled);
        const disabled = data.models.filter((item) => !item.enabled);
        return [...enabled, ...disabled].slice(0, 12);
    }, [data]);

    const pendingCount =
        refreshPhase.kind === 'preview' && refreshPhase.result.outcome === 'ok'
            ? refreshPhase.result.priceChanges.length + refreshPhase.result.capabilityChanges.length
            : 0;

    return (
        <Card>
            <div className={stack}>
                <div className={rowBetween}>
                    <div className={rowWrap}>
                        <strong>模型目录与价格</strong>
                        <span className={scopeBadgeOwner}>仅机主</span>
                        {data !== undefined ? (
                            <span className={cockpitMetaMono}>{modelCatalogMetaTextOf(data)}</span>
                        ) : null}
                    </div>
                    <div className={cockpitHeaderActions}>
                        <Link to="/ops/settings/model-catalog" className={itemLink}>
                            完整目录与对账表 ›
                        </Link>
                        {refreshPhase.kind === 'preview' && pendingCount > 0 ? (
                            <>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={applyMutation.isPending}
                                    onClick={() => setRefreshPhase({ kind: 'idle' })}
                                >
                                    放弃
                                </Button>
                                <Button
                                    variant="primary"
                                    size="sm"
                                    loading={applyMutation.isPending}
                                    onClick={() => {
                                        void handleConfirmApply();
                                    }}
                                >
                                    确认应用 {formatOpsCount(pendingCount)} 项
                                </Button>
                            </>
                        ) : (
                            <Button
                                variant="secondary"
                                size="sm"
                                loading={previewMutation.isPending}
                                disabled={applyMutation.isPending}
                                onClick={handleRunPreview}
                            >
                                {refreshPhase.kind === 'applied'
                                    ? `已应用 · ${refreshPhase.result.catalogVersion}`
                                    : '刷新目录（先预演）'}
                            </Button>
                        )}
                    </div>
                </div>

                {refreshPhase.kind === 'error' ? (
                    <div role="alert" className={`${banner} ${bannerDanger}`}>
                        <span>{refreshPhase.message}</span>
                        <Button variant="ghost" size="sm" onClick={() => setRefreshPhase({ kind: 'idle' })}>
                            关闭
                        </Button>
                    </div>
                ) : null}

                {refreshPhase.kind === 'preview' || refreshPhase.kind === 'applied' ? (
                    <div className={dryRunPreviewBox} role="status">
                        <span className={dryRunPreviewTitle}>{refreshResultSummaryOf(refreshPhase.result)}</span>
                        {refreshPhase.result.priceChanges.map((change, index) => (
                            <span key={`p-${change.model}-${index}`} className={dryRunLine}>
                                ~ {change.model} · {change.tier} · {change.summary}
                            </span>
                        ))}
                        {refreshPhase.result.capabilityChanges.map((change, index) => (
                            <span key={`c-${change.model}-${index}`} className={dryRunLine}>
                                ~ {change.model} · {change.summary}
                            </span>
                        ))}
                        {refreshPhase.result.warnings.map((warning, index) => (
                            <span key={`w-${index}`} className={hintText}>
                                警告：{warning}
                            </span>
                        ))}
                    </div>
                ) : null}

                {catalogQuery.isPending && data === undefined ? (
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在加载模型目录" />
                        <span>正在读取模型目录…</span>
                    </div>
                ) : catalogQuery.isError && data === undefined ? (
                    <ErrorState
                        title="模型目录加载失败"
                        message={
                            isPanelApiError(catalogQuery.error)
                                ? describeReadError(catalogQuery.error)
                                : '无法加载模型目录'
                        }
                        onRetry={handleRetry}
                    />
                ) : data === undefined ? null : (
                    <>
                        <div className={tableScroll}>
                            <table className={table}>
                                <thead>
                                    <tr>
                                        <th>模型</th>
                                        <th>平台</th>
                                        <th>启用</th>
                                        <th>思考档位</th>
                                        <th className={numericCell}>上下文</th>
                                        <th>来源</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visibleModels.map((entry) => {
                                        const rec = reconciliationByModel.get(entry.id.toLowerCase());
                                        const hasDiff = rec !== undefined && rec.diffCount > 0;
                                        return (
                                            <tr key={entry.id}>
                                                <td className={monoText}>{entry.id}</td>
                                                <td>
                                                    {entry.platform !== null
                                                        ? formatPlatformLabel(entry.platform)
                                                        : '—'}
                                                </td>
                                                <td className={entry.enabled ? catalogStateOn : catalogStateOff}>
                                                    {entry.enabled ? '启用' : '停用'}
                                                </td>
                                                <td className={monoText}>
                                                    {compactEffortsOf(
                                                        entry.capabilities.reasoning?.efforts,
                                                        entry.capabilities.kind === 'image'
                                                    )}
                                                </td>
                                                <td className={`${numericCell} ${monoText}`}>
                                                    {formatOpsTokens(entry.capabilities.contextTokens)}
                                                </td>
                                                <td className={hasDiff ? catalogSourceDiff : undefined}>
                                                    {modelSourceLabelOf(entry.source)} · {entry.checkedOn}
                                                    {hasDiff ? ` · ${rec.diffCount} 项差异` : ''}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                        {data.models.length > visibleModels.length ? (
                            <p className={hintText}>
                                已展示前 {visibleModels.length} 个模型，共 {formatOpsCount(data.models.length)} 个。
                                <Link to="/ops/settings/model-catalog" className={itemLink}>
                                    {' '}
                                    查看完整目录与字段来源 ›
                                </Link>
                            </p>
                        ) : null}
                    </>
                )}
            </div>
        </Card>
    );
};
