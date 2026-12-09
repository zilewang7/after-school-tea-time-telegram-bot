import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type {
    ModelCatalogEntryView,
    ModelCatalogRefreshResponse,
    ModelTraitReconciliationRow,
} from '../../contracts';
import {
    useHost,
    useHostActionButtons,
    useHostHaptics,
} from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Button, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import { formatOpsCount, modelCatalogMetaTextOf } from './ops-format';
import {
    OpsModelCapabilityCard,
    OpsModelReconciliationCard,
    OpsRefreshResultPanel,
} from './ops-model-catalog-cards';
import { OpsOwnerGuard } from './ops-owner-guard';
import {
    banner,
    bannerDanger,
    chip,
    chipActive,
    chipBar,
    cockpitCrumb,
    cockpitHeader,
    cockpitHeaderActions,
    cockpitHeaderLeft,
    cockpitMetaMono,
    cockpitTitle,
    cockpitTitleRow,
    input,
    list,
    loadingCenter,
    scopeBadgeOwner,
    stack,
} from './ops-shared.module.css';

type CatalogFilterTab = 'all' | 'menu' | 'reference' | 'diffs';

type RefreshPhase =
    | { readonly kind: 'idle' }
    | { readonly kind: 'preview'; readonly result: ModelCatalogRefreshResponse }
    | { readonly kind: 'applied'; readonly result: ModelCatalogRefreshResponse }
    | { readonly kind: 'error'; readonly message: string };

const OpsModelCatalogContent = () => {
    const api = usePanelApi();
    const host = useHost();
    const haptics = useHostHaptics();
    const queryClient = useQueryClient();

    const [filterTab, setFilterTab] = useState<CatalogFilterTab>('all');
    const [searchText, setSearchText] = useState('');
    const [refreshPhase, setRefreshPhase] = useState<RefreshPhase>({ kind: 'idle' });

    const catalogQuery = useQuery({
        queryKey: opsQueryKeys.modelCatalog(true),
        queryFn: ({ signal }) => api.getModelCatalog(true, signal),
    });

    const previewMutation = useMutation({
        mutationFn: () => api.refreshModelCatalog({ dryRun: true }),
        onSuccess: (result) => {
            if (result.outcome === 'failed') {
                haptics.notify('error');
            } else {
                haptics.notify('success');
            }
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
            if (result.outcome === 'ok') {
                haptics.notify('success');
                void queryClient.invalidateQueries({ queryKey: opsQueryKeys.modelCatalog(true) });
                void queryClient.invalidateQueries({ queryKey: opsQueryKeys.me() });
            } else {
                haptics.notify('error');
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
        const priceCount = result.priceChanges.length;
        const capCount = result.capabilityChanges.length;
        if (priceCount + capCount === 0) return;

        const confirmation = await host.ui.confirm({
            title: '确认应用模型目录变更',
            message: `将写入 ${formatOpsCount(priceCount)} 条价格变更和 ${formatOpsCount(capCount)} 项能力变更并刷新运行时目录。`,
            confirmLabel: '确认应用变更',
            cancelLabel: '取消',
            intent: 'default',
            level: 'L2',
        });
        if (!confirmation.confirmed) return;
        applyMutation.mutate();
    }, [applyMutation, host.ui, refreshPhase]);

    const handleDiscardRefresh = useCallback(() => {
        haptics.impact('light');
        setRefreshPhase({ kind: 'idle' });
    }, [haptics]);

    const handleSelectFilter = useCallback(
        (next: CatalogFilterTab) => {
            haptics.selection();
            setFilterTab(next);
        },
        [haptics]
    );

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setSearchText(event.target.value);
    }, []);

    const handleRetry = useCallback(() => {
        void catalogQuery.refetch();
    }, [catalogQuery]);

    // Pair native MainButton + SecondaryButton during active dryRun preview with pending changes
    const pendingPreviewChanges =
        refreshPhase.kind === 'preview' && refreshPhase.result.outcome === 'ok'
            ? refreshPhase.result.priceChanges.length + refreshPhase.result.capabilityChanges.length
            : 0;

    const primaryAction = useMemo(
        () =>
            refreshPhase.kind === 'preview' && pendingPreviewChanges > 0
                ? {
                      text: '确认应用变更',
                      enabled: !applyMutation.isPending,
                      loading: applyMutation.isPending,
                      tone: 'primary' as const,
                      onClick: () => {
                          void handleConfirmApply();
                      },
                  }
                : null,
        [applyMutation.isPending, handleConfirmApply, pendingPreviewChanges, refreshPhase.kind]
    );

    const secondaryAction = useMemo(
        () =>
            refreshPhase.kind === 'preview' && pendingPreviewChanges > 0
                ? {
                      text: '放弃预览',
                      enabled: !applyMutation.isPending,
                      tone: 'secondary' as const,
                      onClick: handleDiscardRefresh,
                  }
                : null,
        [applyMutation.isPending, handleDiscardRefresh, pendingPreviewChanges, refreshPhase.kind]
    );

    useHostActionButtons(primaryAction, secondaryAction);

    const data = catalogQuery.data;

    const reconciliationByModel = useMemo(() => {
        const map = new Map<string, ModelTraitReconciliationRow>();
        if (data === undefined) return map;
        for (const row of data.reconciliation.rows) {
            map.set(row.model.toLowerCase(), row);
        }
        return map;
    }, [data]);

    const filteredModels = useMemo<readonly ModelCatalogEntryView[]>(() => {
        if (data === undefined) return [];
        const query = searchText.trim().toLowerCase();
        return data.models.filter((entry) => {
            if (filterTab === 'menu' && !entry.enabled) return false;
            if (filterTab === 'reference' && entry.enabled) return false;
            if (filterTab === 'diffs') {
                const row = reconciliationByModel.get(entry.id.toLowerCase());
                if (row === undefined || row.diffCount === 0) return false;
            }
            if (query === '') return true;
            return (
                entry.id.toLowerCase().includes(query) ||
                entry.label.toLowerCase().includes(query) ||
                (entry.platform?.toLowerCase().includes(query) ?? false)
            );
        });
    }, [data, filterTab, reconciliationByModel, searchText]);

    const menuCount = useMemo(() => (data?.models.filter((item) => item.enabled).length ?? 0), [data]);
    const refCount = useMemo(() => (data?.models.filter((item) => !item.enabled).length ?? 0), [data]);
    const diffModelCount = useMemo(
        () => (data?.reconciliation.rows.filter((row) => row.diffCount > 0).length ?? 0),
        [data]
    );

    if (catalogQuery.isPending) {
        return (
            <Card>
                <div className={loadingCenter}>
                    <Spinner size="sm" label="正在加载模型能力目录" />
                    <span>正在读取模型能力目录…</span>
                </div>
            </Card>
        );
    }

    if (catalogQuery.isError) {
        const message = isPanelApiError(catalogQuery.error)
            ? describeReadError(catalogQuery.error)
            : '无法加载模型能力目录';
        return (
            <Card>
                <ErrorState
                    title="模型目录加载失败"
                    message={message}
                    retrying={catalogQuery.isFetching}
                    onRetry={handleRetry}
                />
            </Card>
        );
    }

    if (data === undefined) return null;

    return (
        <div className={stack}>
            <header className={cockpitHeader}>
                <div className={cockpitHeaderLeft}>
                    <Link to="/ops/stats" className={cockpitCrumb}>
                        运维舱 › 费用与模型目录
                    </Link>
                    <div className={cockpitTitleRow}>
                        <h1 className={cockpitTitle}>模型目录与价格</h1>
                        <span className={scopeBadgeOwner}>仅机主</span>
                        <span className={cockpitMetaMono}>{modelCatalogMetaTextOf(data)}</span>
                    </div>
                </div>
                <div className={cockpitHeaderActions}>
                    <Button
                        variant="primary"
                        size="sm"
                        loading={previewMutation.isPending}
                        disabled={applyMutation.isPending}
                        onClick={handleRunPreview}
                    >
                        {previewMutation.isPending ? '正在拉取上游预演…' : '刷新目录（先预演）'}
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={catalogQuery.isFetching}
                        onClick={handleRetry}
                    >
                        重载目录
                    </Button>
                </div>
            </header>

            <Card>
                <p className={chipBar}>
                    第一步先以 dryRun 模式拉取上游价格与能力差异并全量展示，核对无误后再确认写入数据库。
                </p>
            </Card>

            {refreshPhase.kind === 'error' ? (
                <div role="alert" className={`${banner} ${bannerDanger}`}>
                    <span>{refreshPhase.message}</span>
                    <Button variant="ghost" size="sm" onClick={handleDiscardRefresh}>
                        关闭
                    </Button>
                </div>
            ) : null}

            {refreshPhase.kind === 'preview' ? (
                <OpsRefreshResultPanel
                    result={refreshPhase.result}
                    mode="preview"
                    applying={applyMutation.isPending}
                    onConfirmApply={() => {
                        void handleConfirmApply();
                    }}
                    onDiscard={handleDiscardRefresh}
                />
            ) : null}

            {refreshPhase.kind === 'applied' ? (
                <OpsRefreshResultPanel
                    result={refreshPhase.result}
                    mode="applied"
                    applying={false}
                    onDiscard={handleDiscardRefresh}
                />
            ) : null}

            <OpsModelReconciliationCard
                key={data.reconciliation.catalogVersion}
                reconciliation={data.reconciliation}
            />

            <Card>
                <div className={stack}>
                    <SectionHeader
                        title={`目录模型清单（${formatOpsCount(filteredModels.length)}）`}
                        subtitle="支持按模型 ID、名称或平台快速过滤"
                    />
                    <input
                        type="search"
                        aria-label="搜索模型"
                        className={input}
                        value={searchText}
                        placeholder="搜索模型 ID、显示名或平台…"
                        onChange={handleSearchChange}
                    />
                    <div className={chipBar} role="group" aria-label="模型分类筛选">
                        <button
                            type="button"
                            aria-pressed={filterTab === 'all'}
                            className={joinClassNames(chip, filterTab === 'all' && chipActive)}
                            onClick={() => handleSelectFilter('all')}
                        >
                            全部 ({formatOpsCount(data.models.length)})
                        </button>
                        <button
                            type="button"
                            aria-pressed={filterTab === 'menu'}
                            className={joinClassNames(chip, filterTab === 'menu' && chipActive)}
                            onClick={() => handleSelectFilter('menu')}
                        >
                            菜单模型 ({formatOpsCount(menuCount)})
                        </button>
                        <button
                            type="button"
                            aria-pressed={filterTab === 'reference'}
                            className={joinClassNames(chip, filterTab === 'reference' && chipActive)}
                            onClick={() => handleSelectFilter('reference')}
                        >
                            参考行 / 已停用 ({formatOpsCount(refCount)})
                        </button>
                        <button
                            type="button"
                            aria-pressed={filterTab === 'diffs'}
                            className={joinClassNames(chip, filterTab === 'diffs' && chipActive)}
                            onClick={() => handleSelectFilter('diffs')}
                        >
                            有代码差异 ({formatOpsCount(diffModelCount)})
                        </button>
                    </div>

                    {filteredModels.length === 0 ? (
                        <EmptyState
                            title="没有匹配的模型条目"
                            description="可调整搜索词或切换上方分类筛选。"
                        />
                    ) : (
                        <ul className={list}>
                            {filteredModels.map((entry) => (
                                <OpsModelCapabilityCard
                                    key={entry.id}
                                    entry={entry}
                                    reconciliationRow={reconciliationByModel.get(entry.id.toLowerCase())}
                                />
                            ))}
                        </ul>
                    )}
                </div>
            </Card>
        </div>
    );
};

export interface OpsModelCatalogPageProps {
    readonly showSubnav?: boolean;
}

/** `/ops/settings/model-catalog` & `/ops/catalog`: owner catalog & untruncated dryRun->apply flow. */
export const OpsModelCatalogPage = ({ showSubnav = true }: OpsModelCatalogPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>{() => <OpsModelCatalogContent />}</OpsOwnerGuard>
);
