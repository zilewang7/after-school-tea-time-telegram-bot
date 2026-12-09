import { Fragment, useCallback, useMemo, useState } from 'react';
import type {
    CatalogTraitsReconciliation,
    ModelCatalogEntryView,
    ModelCatalogRefreshResponse,
    ModelTraitReconciliationRow,
} from '../../contracts';
import { useHostHaptics } from '../../host';
import { Badge, Button, Card, SectionHeader } from '../../ui';
import { OpsCatalogEntryControls } from './ops-catalog-entry-controls';
import {
    capabilityFactsOf,
    fieldProvenanceFactsOf,
    formatOpsCount,
    formatPlatformLabel,
    modelCatalogBadgesOf,
    modelReconciliationFactsOf,
    modelTraitsOriginLabelOf,
    reconciliationSummaryTextOf,
    refreshResultSummaryOf,
} from './ops-format';
import {
    actionBarInline,
    badgeRow,
    banner,
    bannerDanger,
    bannerSuccess,
    bannerWarning,
    diffScroll,
    facts,
    factTerm,
    factValue,
    hintText,
    itemTitle,
    list,
    listItem,
    monoText,
    mutedText,
    rowBetween,
    rowWrap,
    stack,
} from './ops-shared.module.css';

export interface OpsRefreshResultPanelProps {
    readonly result: ModelCatalogRefreshResponse;
    readonly mode: 'preview' | 'applied';
    readonly applying: boolean;
    readonly onConfirmApply?: () => void;
    readonly onDiscard?: () => void;
}

/**
 * Full, untruncated model catalog refresh preview / applied diff report.
 * Deliberately renders EVERY priceChange, capabilityChange, warning, and error
 * (removing v1's 6-item silent truncation).
 */
export const OpsRefreshResultPanel = ({
    result,
    mode,
    applying,
    onConfirmApply,
    onDiscard,
}: OpsRefreshResultPanelProps) => {
    const summaryText = useMemo(() => refreshResultSummaryOf(result), [result]);
    const totalPendingChanges = result.priceChanges.length + result.capabilityChanges.length;
    const isPreview = mode === 'preview' && result.dryRun;

    const bannerStyle =
        result.outcome === 'failed'
            ? `${banner} ${bannerDanger}`
            : isPreview
              ? `${banner} ${bannerWarning}`
              : `${banner} ${bannerSuccess}`;

    return (
        <Card variant="elevated">
            <div className={stack}>
                <SectionHeader
                    title={isPreview ? '刷新预演差异（dryRun · 尚未写入）' : '刷新已应用结果'}
                    subtitle={`价格表 ${result.priceTableVersion} · 目录 ${result.catalogVersion}`}
                    action={
                        <div className={badgeRow}>
                            <Badge tone="accent">价格变更 {formatOpsCount(result.priceChanges.length)}</Badge>
                            <Badge tone="accent">能力变更 {formatOpsCount(result.capabilityChanges.length)}</Badge>
                            {result.warnings.length > 0 ? (
                                <Badge tone="warning">警告 {formatOpsCount(result.warnings.length)}</Badge>
                            ) : null}
                            {result.errors.length > 0 ? (
                                <Badge tone="danger">错误 {formatOpsCount(result.errors.length)}</Badge>
                            ) : null}
                        </div>
                    }
                />

                <div role="status" className={bannerStyle}>
                    <span>{summaryText}</span>
                </div>

                {result.priceChanges.length > 0 ? (
                    <div className={stack}>
                        <p className={itemTitle}>
                            全部价格变更（{formatOpsCount(result.priceChanges.length)} 条，全量展示）
                        </p>
                        <div className={diffScroll}>
                            <ul className={list}>
                                {result.priceChanges.map((change, index) => (
                                    <li
                                        key={`${change.model}:${change.tier}:${index}`}
                                        className={listItem}
                                    >
                                        <div className={rowBetween}>
                                            <span className={monoText}>{change.model}</span>
                                            <Badge tone={change.tier === 'priority' ? 'warning' : 'neutral'}>
                                                {change.tier === 'priority' ? '优先档' : '标准档'}
                                            </Badge>
                                        </div>
                                        <p className={mutedText}>{change.summary}</p>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                ) : null}

                {result.capabilityChanges.length > 0 ? (
                    <div className={stack}>
                        <p className={itemTitle}>
                            全部能力变更（{formatOpsCount(result.capabilityChanges.length)} 项，全量展示）
                        </p>
                        <div className={diffScroll}>
                            <ul className={list}>
                                {result.capabilityChanges.map((change, index) => (
                                    <li key={`${change.model}:${index}`} className={listItem}>
                                        <div className={rowBetween}>
                                            <span className={monoText}>{change.model}</span>
                                            <div className={badgeRow}>
                                                {change.fields.map((field) => (
                                                    <Badge key={field} tone="neutral">
                                                        {field}
                                                    </Badge>
                                                ))}
                                            </div>
                                        </div>
                                        <p className={mutedText}>{change.summary}</p>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                ) : null}

                {result.warnings.length > 0 ? (
                    <div className={stack}>
                        <p className={itemTitle}>全部警告（{formatOpsCount(result.warnings.length)} 条）</p>
                        <div className={diffScroll}>
                            <ul className={list}>
                                {result.warnings.map((warning, index) => (
                                    <li key={`${index}:${warning}`} className={`${banner} ${bannerWarning}`}>
                                        <span>{warning}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                ) : null}

                {result.errors.length > 0 ? (
                    <div className={stack}>
                        <p className={itemTitle}>全部上游错误（{formatOpsCount(result.errors.length)} 条）</p>
                        <div className={diffScroll}>
                            <ul className={list}>
                                {result.errors.map((err, index) => (
                                    <li key={`${index}:${err}`} className={`${banner} ${bannerDanger}`}>
                                        <span>{err}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                ) : null}

                <div className={actionBarInline}>
                    {onDiscard !== undefined ? (
                        <Button variant="secondary" size="sm" disabled={applying} onClick={onDiscard}>
                            {isPreview ? '放弃预览' : '关闭摘要'}
                        </Button>
                    ) : null}
                    {isPreview && onConfirmApply !== undefined && result.outcome === 'ok' ? (
                        <Button
                            variant="primary"
                            size="sm"
                            loading={applying}
                            disabled={totalPendingChanges === 0}
                            onClick={onConfirmApply}
                        >
                            {totalPendingChanges === 0
                                ? '无变更可应用'
                                : `确认应用这 ${formatOpsCount(totalPendingChanges)} 项变更`}
                        </Button>
                    ) : null}
                </div>
            </div>
        </Card>
    );
};

export interface OpsModelReconciliationCardProps {
    readonly reconciliation: CatalogTraitsReconciliation;
}

/** Code-vs-data reconciliation table ("对账表") summary and expandable per-model diffs. */
export const OpsModelReconciliationCard = ({ reconciliation }: OpsModelReconciliationCardProps) => {
    const haptics = useHostHaptics();
    const [expanded, setExpanded] = useState(reconciliation.totalDiffs > 0);
    const summaryText = useMemo(() => reconciliationSummaryTextOf(reconciliation), [reconciliation]);
    const differingRows = useMemo(
        () => reconciliation.rows.filter((row) => row.diffCount > 0),
        [reconciliation.rows]
    );

    const handleToggle = useCallback(() => {
        haptics.selection();
        setExpanded((prev) => !prev);
    }, [haptics]);

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="代码与目录对账表"
                    subtitle={summaryText}
                    action={
                        differingRows.length > 0 ? (
                            <Button variant="ghost" size="sm" onClick={handleToggle}>
                                {expanded ? '收起差异' : `展开 ${formatOpsCount(differingRows.length)} 项`}
                            </Button>
                        ) : (
                            <Badge tone="success">完全一致</Badge>
                        )
                    }
                />

                {expanded && differingRows.length > 0 ? (
                    <ul className={list}>
                        {differingRows.map((row) => {
                            const diffs = modelReconciliationFactsOf(row);
                            return (
                                <li key={row.model} className={listItem}>
                                    <div className={rowBetween}>
                                        <span className={monoText}>{row.model}</span>
                                        <div className={badgeRow}>
                                            <Badge tone="neutral">{formatPlatformLabel(row.platform)}</Badge>
                                            <Badge tone="neutral">{modelTraitsOriginLabelOf(row.origin)}</Badge>
                                            <Badge tone="warning">{formatOpsCount(row.diffCount)} 项差异</Badge>
                                        </div>
                                    </div>
                                    <dl className={facts}>
                                        {diffs.map((diff) => (
                                            <Fragment key={diff.field}>
                                                <dt className={factTerm}>{diff.label}</dt>
                                                <dd className={factValue}>{diff.detail}</dd>
                                            </Fragment>
                                        ))}
                                    </dl>
                                </li>
                            );
                        })}
                    </ul>
                ) : null}
            </div>
        </Card>
    );
};

export interface OpsModelCapabilityCardProps {
    readonly entry: ModelCatalogEntryView;
    readonly reconciliationRow?: ModelTraitReconciliationRow;
}

/** Expandable single model capability & provenance card. */
export const OpsModelCapabilityCard = ({ entry, reconciliationRow }: OpsModelCapabilityCardProps) => {
    const haptics = useHostHaptics();
    const [showProvenance, setShowProvenance] = useState(false);

    const capabilityFacts = useMemo(() => capabilityFactsOf(entry), [entry]);
    const badges = useMemo(() => modelCatalogBadgesOf(entry), [entry]);
    const provenanceFacts = useMemo(() => fieldProvenanceFactsOf(entry), [entry]);
    const reconciliationDiffs = useMemo(
        () => (reconciliationRow === undefined ? [] : modelReconciliationFactsOf(reconciliationRow)),
        [reconciliationRow]
    );

    const handleToggleProvenance = useCallback(() => {
        haptics.selection();
        setShowProvenance((prev) => !prev);
    }, [haptics]);

    return (
        <li className={listItem}>
            <div className={rowBetween}>
                <div className={rowWrap}>
                    <span className={itemTitle}>{entry.label}</span>
                    <span className={monoText}>{entry.id}</span>
                </div>
                <span className={hintText}>
                    {entry.platform !== null ? `${formatPlatformLabel(entry.platform)} · ` : ''}
                    校对 {entry.checkedOn}
                </span>
            </div>

            <div className={badgeRow}>
                {badges.map((badge) => (
                    <Badge key={badge} tone={badge === '参考行' ? 'neutral' : 'accent'}>
                        {badge}
                    </Badge>
                ))}
                {reconciliationDiffs.length > 0 ? (
                    <Badge tone="warning">{formatOpsCount(reconciliationDiffs.length)} 项代码差异</Badge>
                ) : null}
            </div>

            <OpsCatalogEntryControls entry={entry} />

            <dl className={facts}>
                {capabilityFacts.map((fact) => (
                    <Fragment key={fact.label}>
                        <dt className={factTerm}>{fact.label}</dt>
                        <dd className={factValue}>{fact.value}</dd>
                    </Fragment>
                ))}
            </dl>

            <div className={rowBetween}>
                <span className={hintText}>
                    字段来源（{formatOpsCount(provenanceFacts.length)}）
                </span>
                <Button variant="ghost" size="sm" onClick={handleToggleProvenance}>
                    {showProvenance ? '收起字段来源' : '查看字段来源'}
                </Button>
            </div>

            {showProvenance ? (
                <dl className={facts}>
                    {provenanceFacts.map((fact) => (
                        <Fragment key={fact.field}>
                            <dt className={factTerm}>{fact.label}</dt>
                            <dd className={factValue}>{fact.summary}</dd>
                        </Fragment>
                    ))}
                </dl>
            ) : null}

            {reconciliationDiffs.length > 0 ? (
                <dl className={facts}>
                    {reconciliationDiffs.map((diff) => (
                        <Fragment key={diff.field}>
                            <dt className={factTerm}>差异 · {diff.label}</dt>
                            <dd className={factValue}>{diff.detail}</dd>
                        </Fragment>
                    ))}
                </dl>
            ) : null}
        </li>
    );
};
