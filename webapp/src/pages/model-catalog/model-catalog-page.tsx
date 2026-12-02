import { useCallback, useMemo, useState } from 'react';
import { match } from 'ts-pattern';
import {
    describeWriteFailure,
    type ModelCatalogRefreshResponse,
    type ModelCatalogResponse,
    type ModelTraitReconciliationRow,
} from '../../api';
import { ErrorView, LoadingView } from '../../components/status-views';
import { useMe } from '../../context/me-context';
import { useApi } from '../../context/panel-context';
import { useApiQuery } from '../../hooks/use-api-query';
import { ModelCapabilityCard } from './model-capability-card';
import { modelCatalogMetaTextOf, refreshResultSummaryOf } from './model-catalog-format';
import { ModelReconciliationCard } from './model-reconciliation-card';

type RefreshFeedback =
    | { readonly kind: 'idle' }
    | { readonly kind: 'ok'; readonly result: ModelCatalogRefreshResponse }
    | { readonly kind: 'error'; readonly message: string };

const MAX_DISPLAYED_REFRESH_ITEMS = 6;

interface RefreshFeedbackViewProps {
    feedback: RefreshFeedback;
}

const RefreshFeedbackView = ({ feedback }: RefreshFeedbackViewProps) => {
    if (feedback.kind === 'idle') return null;
    if (feedback.kind === 'error') {
        return <p className="hint">{feedback.message}</p>;
    }
    const { result } = feedback;
    const summary = refreshResultSummaryOf(result);
    return (
        <div className="section">
            <p className="hint">{summary}</p>
            {result.priceChanges.length > 0 && (
                <ul className="list compact">
                    {result.priceChanges.slice(0, MAX_DISPLAYED_REFRESH_ITEMS).map((change) => (
                        <li key={`${change.model}:${change.tier}:${change.summary}`} className="hint">
                            {change.summary}
                        </li>
                    ))}
                </ul>
            )}
            {result.capabilityChanges.length > 0 && (
                <ul className="list compact">
                    {result.capabilityChanges.slice(0, MAX_DISPLAYED_REFRESH_ITEMS).map((change) => (
                        <li key={`${change.model}:${change.summary}`} className="hint">
                            {change.model}：{change.summary}
                        </li>
                    ))}
                </ul>
            )}
            {result.warnings.length > 0 && (
                <ul className="list compact">
                    {result.warnings.slice(0, MAX_DISPLAYED_REFRESH_ITEMS).map((warning) => (
                        <li key={warning} className="hint">
                            警告：{warning}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

interface CatalogContentProps {
    data: ModelCatalogResponse;
    refreshing: boolean;
    feedback: RefreshFeedback;
    onRefresh: () => void;
}

const CatalogContent = ({ data, refreshing, feedback, onRefresh }: CatalogContentProps) => {
    const reconciliationByModel = useMemo(() => {
        const map = new Map<string, ModelTraitReconciliationRow>();
        for (const row of data.reconciliation?.rows ?? []) {
            map.set(row.model.toLowerCase(), row);
        }
        return map;
    }, [data.reconciliation]);

    const menuModels = useMemo(() => data.models.filter((entry) => entry.enabled), [data.models]);
    const referenceModels = useMemo(() => data.models.filter((entry) => !entry.enabled), [data.models]);

    return (
        <>
            <p className="hint">{modelCatalogMetaTextOf(data)}</p>
            <div className="button-row">
                <button
                    type="button"
                    className="button primary"
                    disabled={refreshing}
                    onClick={onRefresh}
                >
                    {refreshing ? '正在拉取并刷新…' : '拉取并刷新价格与能力'}
                </button>
            </div>
            <RefreshFeedbackView feedback={feedback} />
            {data.reconciliation !== undefined && (
                <ModelReconciliationCard reconciliation={data.reconciliation} />
            )}
            <h2 className="section-title">菜单模型（{menuModels.length}）</h2>
            <ul className="list">
                {menuModels.map((entry) => (
                    <ModelCapabilityCard
                        key={entry.id}
                        entry={entry}
                        reconciliationRow={reconciliationByModel.get(entry.id.toLowerCase())}
                    />
                ))}
            </ul>
            {menuModels.length === 0 && <p className="placeholder">目录里还没有已启用的菜单模型。</p>}
            {referenceModels.length > 0 && (
                <>
                    <h2 className="section-title">参考行 / 已停用（{referenceModels.length}）</h2>
                    <p className="hint">仅作运行时能力与价格参考，不出现在聊天菜单中</p>
                    <ul className="list">
                        {referenceModels.map((entry) => (
                            <ModelCapabilityCard
                                key={entry.id}
                                entry={entry}
                                reconciliationRow={reconciliationByModel.get(entry.id.toLowerCase())}
                            />
                        ))}
                    </ul>
                </>
            )}
        </>
    );
};

/** /settings/model-catalog (owner only): model capability catalog and manual refresh */
export const ModelCatalogPage = () => {
    const api = useApi();
    const { me } = useMe();
    const [refreshing, setRefreshing] = useState(false);
    const [feedback, setFeedback] = useState<RefreshFeedback>({ kind: 'idle' });
    // Disabled/reference rows stay visible here: the page is an inventory, not the menu
    const load = useCallback((signal: AbortSignal) => api.getModelCatalog(true, signal), [api]);
    const { state, reload } = useApiQuery(load);

    const handleRefresh = useCallback(() => {
        if (refreshing) return;
        setRefreshing(true);
        setFeedback({ kind: 'idle' });
        void api.refreshModelCatalog().then((outcome) => {
            setRefreshing(false);
            if (!outcome.ok) {
                setFeedback({ kind: 'error', message: describeWriteFailure(outcome.failure).message });
                return;
            }
            setFeedback({ kind: 'ok', result: outcome.data });
            if (outcome.data.outcome === 'ok') {
                reload();
            }
        });
    }, [api, refreshing, reload]);

    return (
        <>
            <header className="page-header">
                <h1>模型能力目录</h1>
                <p className="hint">启动时同步代码 Seed，也可按需从上游拉取最新价格与能力</p>
            </header>
            <section className="section">
                {!me.isOwner && <p className="placeholder">仅机主可以查看模型能力目录</p>}
                {me.isOwner &&
                    match(state)
                        .with({ status: 'loading' }, () => <LoadingView />)
                        .with({ status: 'error' }, ({ failure }) => <ErrorView failure={failure} onRetry={reload} />)
                        .with({ status: 'success' }, ({ data }) => (
                            <CatalogContent
                                data={data}
                                refreshing={refreshing}
                                feedback={feedback}
                                onRefresh={handleRefresh}
                            />
                        ))
                        .exhaustive()}
            </section>
        </>
    );
};
