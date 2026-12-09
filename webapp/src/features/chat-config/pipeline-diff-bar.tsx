import { useCallback, useState } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import type { ChatAuditEntry } from '../../contracts';
import { formatDateTime, joinClassNames } from '../../shared';
import { auditKeyLabel, formatAuditValue } from './chat-config-utils';
import type { PipelineDiffSign, PipelineDiffSummary } from './pipeline-diff';
import {
    diffApplyBtn,
    diffApplyBtnActive,
    diffAside,
    diffAuditDivider,
    diffAuditHeader,
    diffAuditItem,
    diffAuditLink,
    diffAuditList,
    diffAuditTitle,
    diffBarActions,
    diffBarMeta,
    diffBarNote,
    diffButtonsRow,
    diffCounts,
    diffDetailBox,
    diffDetailChange,
    diffDetailKey,
    diffDetailList,
    diffEmptyText,
    diffFootnote,
    diffHeader,
    diffMobileBar,
    diffMobileDrawer,
    diffMobileExpandBtn,
    diffRevertBtn,
    diffSignAdd,
    diffSignDel,
    diffSignMod,
    diffTitle,
} from './chat-config.module.css';

const signClassOf = (sign: PipelineDiffSign): string =>
    match(sign)
        .with('+', () => diffSignAdd)
        .with('−', () => diffSignDel)
        .with('~', () => diffSignMod)
        .exhaustive();

export interface PipelineDiffPanelProps {
    readonly chatId: number;
    readonly diff: PipelineDiffSummary;
    readonly recentAudit: readonly ChatAuditEntry[];
    readonly writable: boolean;
    readonly valid: boolean;
    readonly saving: boolean;
    readonly justSaved: boolean;
    readonly onRevert: () => void;
    readonly onApply: () => void;
}

/** Desktop right-column sticky dark Diff panel + recent audit log matching D-Pipeline.dc.html. */
export const PipelineDiffAside = ({
    chatId,
    diff,
    recentAudit,
    writable,
    valid,
    saving,
    justSaved,
    onRevert,
    onApply,
}: PipelineDiffPanelProps) => {
    const canApply = writable && diff.total > 0 && valid && !saving;
    const applyLabel = !writable
        ? '只读'
        : saving
          ? '应用中…'
          : justSaved && diff.total === 0
            ? '已应用'
            : diff.total > 0
              ? `应用 ${diff.total} 处`
              : '应用';

    return (
        <aside className={diffAside} aria-label="配置改动 Diff 与最近审计">
            <div className={diffHeader}>
                <h2 className={diffTitle}>改动 Diff</h2>
                <span className={diffCounts} aria-label={`新增 ${diff.plus} 减少 ${diff.minus} 修改 ${diff.tilde}`}>
                    <span className={diffSignAdd}>+{diff.plus}</span>{' '}
                    <span className={diffSignDel}>−{diff.minus}</span>{' '}
                    <span className={diffSignMod}>~{diff.tilde}</span>
                </span>
            </div>

            {diff.rows.length > 0 ? (
                <ul className={diffDetailList}>
                    {diff.rows.map((row) => (
                        <li key={row.key} className={diffDetailBox}>
                            <div className={diffDetailKey}>
                                <span className={signClassOf(row.sign)}>{row.sign}</span> {row.key}
                            </div>
                            <div className={diffDetailChange}>
                                {row.label}：{row.change}
                            </div>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className={diffEmptyText}>
                    {justSaved
                        ? '已应用 · 线上配置已更新，立即对后续回复生效。'
                        : '与线上一致。点左侧模型或中间工具格开始编辑。'}
                </p>
            )}

            <p className={diffFootnote}>
                提交带 expectedUpdatedAt；若他人先改会返回 409，保留草稿并提示拉取最新。
            </p>

            <div className={diffButtonsRow}>
                <button
                    type="button"
                    className={diffRevertBtn}
                    disabled={diff.total === 0 || saving}
                    onClick={onRevert}
                >
                    还原
                </button>
                <button
                    type="button"
                    className={joinClassNames(diffApplyBtn, canApply && diffApplyBtnActive)}
                    disabled={!canApply}
                    onClick={onApply}
                >
                    {applyLabel}
                </button>
            </div>

            <div className={diffAuditDivider}>
                <div className={diffAuditHeader}>
                    <span className={diffAuditTitle}>最近审计</span>
                    <Link to={`/c/${chatId}/settings/audit`} className={diffAuditLink}>
                        全部 ›
                    </Link>
                </div>
                {recentAudit.length === 0 ? (
                    <p className={diffEmptyText}>暂无配置改动记录</p>
                ) : (
                    <ul className={diffAuditList}>
                        {recentAudit.slice(0, 4).map((entry) => (
                            <li key={entry.id} className={diffAuditItem}>
                                {formatDateTime(entry.createdAt).slice(5)} {entry.actorName} ·{' '}
                                {auditKeyLabel(entry.key)} · {formatAuditValue(entry.key, entry.oldValue)} →{' '}
                                {formatAuditValue(entry.key, entry.newValue)}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </aside>
    );
};

/** Mobile floating sticky Diff bar matching Pipeline.dc.html / Dark-Pipeline.dc.html. */
export const PipelineDiffMobileBar = ({
    diff,
    writable,
    valid,
    saving,
    justSaved,
    onRevert,
    onApply,
}: Omit<PipelineDiffPanelProps, 'chatId' | 'recentAudit'>) => {
    const [expanded, setExpanded] = useState(false);

    const handleToggleDetails = useCallback(() => {
        setExpanded((prev) => !prev);
    }, []);

    const canApply = writable && diff.total > 0 && valid && !saving;
    const noteText =
        justSaved && diff.total === 0
            ? '已应用 · 线上配置已更新'
            : diff.total === 0
              ? '与线上一致'
              : `与线上相比 ${diff.total} 处改动`;

    const applyLabel = !writable
        ? '只读'
        : saving
          ? '应用中…'
          : justSaved && diff.total === 0
            ? '已应用'
            : '应用';

    return (
        <div className={diffMobileBar} role="region" aria-label="未保存改动栏">
            {expanded && diff.rows.length > 0 ? (
                <div className={diffMobileDrawer}>
                    <ul className={diffDetailList}>
                        {diff.rows.map((row) => (
                            <li key={row.key} className={diffDetailBox}>
                                <div className={diffDetailKey}>
                                    <span className={signClassOf(row.sign)}>{row.sign}</span> {row.key}
                                </div>
                                <div className={diffDetailChange}>
                                    {row.label}：{row.change}
                                </div>
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}

            <div className={diffBarActions}>
                <button
                    type="button"
                    className={diffMobileExpandBtn}
                    disabled={diff.rows.length === 0}
                    aria-expanded={expanded}
                    onClick={handleToggleDetails}
                >
                    <span className={diffBarMeta}>
                        <span className={diffCounts}>
                            <span className={diffSignAdd}>+{diff.plus}</span>{' '}
                            <span className={diffSignDel}>−{diff.minus}</span>{' '}
                            <span className={diffSignMod}>~{diff.tilde}</span>
                        </span>
                        <span className={diffBarNote}>
                            {noteText}
                            {diff.rows.length > 0 ? (expanded ? ' ▾' : ' ▴') : ''}
                        </span>
                    </span>
                </button>

                <button
                    type="button"
                    className={diffRevertBtn}
                    disabled={diff.total === 0 || saving}
                    onClick={onRevert}
                >
                    还原
                </button>
                <button
                    type="button"
                    className={joinClassNames(diffApplyBtn, canApply && diffApplyBtnActive)}
                    disabled={!canApply}
                    onClick={onApply}
                >
                    {applyLabel}
                </button>
            </div>
        </div>
    );
};
