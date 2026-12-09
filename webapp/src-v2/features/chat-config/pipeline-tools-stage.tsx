import { useCallback, useMemo } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import {
    TOOL_GROUP_DOMAINS,
    TOOL_GROUP_DOMAIN_LABELS,
    toolGroupDomainOf,
    toolGroupHintOf,
    toolGroupLabelOf,
    type ToolGroupDomain,
    type ToolGroupEntry,
    type ToolGroupKey,
    type ToolOverrides,
} from '../../contracts';
import { joinClassNames } from '../../shared';
import { resolveToolTilePresentation, type ToolTileVisualState } from './pipeline-diff';
import {
    domainDotDelivery,
    domainDotHighRisk,
    domainDotMedia,
    domainDotMemory,
    hint,
    linkAction,
    pipelineDomainBlock,
    pipelineDomainDot,
    pipelineDomainHeader,
    pipelineDomainKey,
    pipelineDomainTitle,
    pipelineDomainsGrid,
    pipelineStageCard,
    pipelineStageHeader,
    pipelineStageMeta,
    pipelineStageNumber,
    pipelineStageTitle,
    pipelineToolCalls,
    pipelineToolDot,
    pipelineToolDotAcc,
    pipelineToolDotBad,
    pipelineToolDotLive,
    pipelineToolDotMuted,
    pipelineToolDotOk,
    pipelineToolGrid,
    pipelineToolName,
    pipelineToolNameStrike,
    pipelineToolReason,
    pipelineToolState,
    pipelineToolTile,
    pipelineToolTileDraft,
    pipelineToolTileOff,
    pipelineToolTileOverrideOn,
    pipelineToolTileRestricted,
    pipelineToolTop,
} from './chat-config.module.css';

const domainDotClassOf = (domain: ToolGroupDomain): string =>
    match(domain)
        .with('high_risk_cost', () => domainDotHighRisk)
        .with('media_search', () => domainDotMedia)
        .with('memory_schedule', () => domainDotMemory)
        .with('delivery_ops', () => domainDotDelivery)
        .exhaustive();

const tileDotClassOf = (state: ToolTileVisualState): string =>
    match(state)
        .with('follow-on', () => pipelineToolDotOk)
        .with('override-on', () => pipelineToolDotAcc)
        .with('draft-on', 'draft-off', 'draft-reset', 'owner-only', () => pipelineToolDotLive)
        .with('restricted', () => pipelineToolDotBad)
        .with('follow-off', 'override-off', () => pipelineToolDotMuted)
        .exhaustive();

const tileVariantClassOf = (state: ToolTileVisualState): string | undefined =>
    match(state)
        .returnType<string | undefined>()
        .with('restricted', () => pipelineToolTileRestricted)
        .with('draft-on', 'draft-off', 'draft-reset', () => pipelineToolTileDraft)
        .with('override-on', () => pipelineToolTileOverrideOn)
        .with('follow-off', 'override-off', () => pipelineToolTileOff)
        .with('follow-on', 'owner-only', () => undefined)
        .exhaustive();

export interface PipelineToolsStageProps {
    readonly chatId: number;
    readonly tools: readonly ToolGroupEntry[];
    readonly draftOverrides: ToolOverrides | null;
    readonly usage7dByKey: ReadonlyMap<ToolGroupKey, number>;
    readonly hasUsage7d: boolean;
    readonly writable: boolean;
    readonly isOwner: boolean;
    readonly disabled: boolean;
    readonly onToggleTool: (group: ToolGroupEntry, nextEnabled: boolean) => void;
    readonly onResetAllToEnv: () => void;
}

/**
 * Capability Pipeline Stage 4: 4-domain 15-tool interactive tile grid showing
 * all 4 contract states (`follow-env` / `override` / `restricted` / `reason`)
 * plus live draft deltas and 7d usage counts from existing stats API.
 */
export const PipelineToolsStage = ({
    chatId,
    tools,
    draftOverrides,
    usage7dByKey,
    hasUsage7d,
    writable,
    isOwner,
    disabled,
    onToggleTool,
    onResetAllToEnv,
}: PipelineToolsStageProps) => {
    const grouped = useMemo(() => {
        const byDomain = new Map<ToolGroupDomain, ToolGroupEntry[]>();
        for (const domain of TOOL_GROUP_DOMAINS) {
            byDomain.set(domain, []);
        }
        for (const entry of tools) {
            byDomain.get(toolGroupDomainOf(entry.key))?.push(entry);
        }
        return TOOL_GROUP_DOMAINS.map((domain) => ({
            domain,
            label: TOOL_GROUP_DOMAIN_LABELS[domain],
            entries: byDomain.get(domain) ?? [],
        }));
    }, [tools]);

    const { enabledCount, resettableOverrideCount } = useMemo(() => {
        let on = 0;
        let overridden = 0;
        for (const entry of tools) {
            const pres = resolveToolTilePresentation(entry, draftOverrides, isOwner);
            if (pres.effectiveEnabled) on += 1;
            if (!pres.locked && pres.draftOverride !== null) overridden += 1;
        }
        return { enabledCount: on, resettableOverrideCount: overridden };
    }, [draftOverrides, isOwner, tools]);

    const handleTileClick = useCallback(
        (group: ToolGroupEntry) => {
            if (!writable || disabled) return;
            const pres = resolveToolTilePresentation(group, draftOverrides, isOwner);
            if (pres.locked) return;
            onToggleTool(group, !pres.effectiveEnabled);
        },
        [disabled, draftOverrides, isOwner, onToggleTool, writable]
    );

    return (
        <section id="pipeline-stage-4" className={pipelineStageCard} aria-label="阶段 4：工具能力矩阵">
            <div className={pipelineStageHeader}>
                <span className={pipelineStageNumber} aria-hidden="true">
                    4
                </span>
                <h2 className={pipelineStageTitle}>工具 · 4 大域</h2>
                <span className={pipelineStageMeta}>
                    {enabledCount}/{tools.length} 开
                </span>
                {writable && resettableOverrideCount > 0 ? (
                    <button
                        type="button"
                        className={linkAction}
                        disabled={disabled}
                        onClick={onResetAllToEnv}
                    >
                        全部跟随环境
                    </button>
                ) : null}
                <Link to={`/c/${chatId}/settings/tools`} className={linkAction}>
                    筛选矩阵 ›
                </Link>
            </div>

            <p className={hint}>
                {hasUsage7d
                    ? '右上角数字 = 本群近 7 天调用次数 · 点击工具格加入改动草稿，底部 Diff 条一次提交'
                    : '点击工具格加入改动草稿，底部 Diff 条一次原子提交；受限与仅机主项自动锁定'}
            </p>

            <div className={pipelineDomainsGrid}>
                {grouped.map(({ domain, label, entries }) => (
                    <div key={domain} className={pipelineDomainBlock} data-tool-domain={domain}>
                        <div className={pipelineDomainHeader}>
                            <span
                                className={joinClassNames(pipelineDomainDot, domainDotClassOf(domain))}
                                aria-hidden="true"
                            />
                            <span className={pipelineDomainTitle}>{label}</span>
                            <span className={pipelineDomainKey}>{domain}</span>
                        </div>

                        <div className={pipelineToolGrid}>
                            {entries.map((entry) => {
                                const pres = resolveToolTilePresentation(entry, draftOverrides, isOwner);
                                const calls = usage7dByKey.get(entry.key);
                                const callsText = hasUsage7d
                                    ? calls !== undefined && calls > 0
                                        ? `7d ${calls}`
                                        : pres.visualState === 'restricted'
                                          ? '—'
                                          : '0'
                                    : '—';
                                const toolHint = toolGroupHintOf(entry.key);
                                const tooltipParts = [
                                    `${toolGroupLabelOf(entry.key)} (${entry.tools.join(', ')})`,
                                    toolHint,
                                    pres.reasonText,
                                ].filter((part): part is string => part !== null && part !== '');

                                const strikeThrough = !pres.effectiveEnabled && pres.visualState !== 'restricted';
                                const tileDisabled = !writable || disabled || pres.locked;

                                return (
                                    <button
                                        key={entry.key}
                                        type="button"
                                        aria-pressed={pres.effectiveEnabled}
                                        disabled={tileDisabled}
                                        title={tooltipParts.join('\n')}
                                        data-tool-key={entry.key}
                                        data-tool-state={pres.visualState}
                                        className={joinClassNames(
                                            pipelineToolTile,
                                            tileVariantClassOf(pres.visualState)
                                        )}
                                        onClick={() => handleTileClick(entry)}
                                    >
                                        <span className={pipelineToolTop}>
                                            <span
                                                className={joinClassNames(
                                                    pipelineToolDot,
                                                    tileDotClassOf(pres.visualState)
                                                )}
                                                aria-hidden="true"
                                            />
                                            <span
                                                className={joinClassNames(
                                                    pipelineToolName,
                                                    strikeThrough && pipelineToolNameStrike
                                                )}
                                            >
                                                {toolGroupLabelOf(entry.key)}
                                            </span>
                                            <span className={pipelineToolCalls}>{callsText}</span>
                                        </span>
                                        <span className={pipelineToolState}>{pres.stateLabel}</span>
                                        {pres.reasonText !== null && !pres.changed ? (
                                            <span className={pipelineToolReason}>{pres.reasonText}</span>
                                        ) : null}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </div>
        </section>
    );
};
